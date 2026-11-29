/**
 * Pre-TTS Script Inspection / Edit & Re-Synthesize (Wave M3).
 *
 * A subscriber can read the script an episode was (or will be) narrated from, edit it, adjust the
 * direct-mode narration style or narrator voice, and re-queue synthesis through the SAME
 * Workflow/Queue pipeline every other regenerate uses (`requeueEpisode` / `retryEpisode` +
 * `ctx.triggerSynthesis`). The pieces here are pure so the route handlers in
 * `src/routes/account_api.ts` stay thin and the rules are unit-testable on their own:
 *
 *   - `buildScriptView`   — what `GET /api/account/episodes/:episodeId/script` returns.
 *   - `validateScriptEdit` — the ONLY gate between a request body and `EpisodeEditPatch`.
 *   - `editedScriptBody`  — how direct-mode synthesis turns edited turns into narration text.
 *
 * Security posture (THREAT_MODEL.md boundary 4): session + Origin wall on both routes (the
 * handlers apply `signedIn` / `sameSiteRead`), the episode is always read with the SESSION's
 * user id so another subscriber's id is a 404 rather than a leak, the edit is approval-gated
 * because it is TTS spend, and every text field is length-capped and stripped of control
 * characters here. The account page renders the script with `textContent`/`.value` only.
 */

import { GEMINI_TTS_VOICES, formatNarrationPrompt, MAX_TTS_INPUT_BYTES, MAX_TTS_SEGMENTS } from "../tts/gemini.ts";
import { isNarrationStyleId, NARRATION_STYLE_IDS, type NarrationStyleId } from "../tts/styles.ts";
import { parseDialogueTurns } from "../synthesis/transcript.ts";
import type { Article, EditedScript, Episode, EpisodeEditPatch, ScriptTurn } from "../types.ts";

/** The speaker label direct-mode (single narrator) turns carry. */
export const NARRATOR_SPEAKER = "Narrator";

/** Deepdive speaker names, fixed by the synthesis pipeline (`Alex` expert, `Sam` foil). */
export const DEEPDIVE_SPEAKERS = ["Alex", "Sam"] as const;

/** Most turns one edited script may carry. */
export const MAX_SCRIPT_TURNS = 400;

/** Longest single turn, in characters. */
export const MAX_SCRIPT_TURN_CHARS = 8_000;

/**
 * Total spoken text an edited script may carry, in UTF-8 bytes. This is exactly the most the
 * synthesis plan can turn into audio (`MAX_TTS_INPUT_BYTES * MAX_TTS_SEGMENTS`), so a script
 * accepted here never fails later on the segment cap for its raw size alone.
 */
export const MAX_SCRIPT_TOTAL_BYTES = MAX_TTS_INPUT_BYTES * MAX_TTS_SEGMENTS;

/** JSON body cap for the edit route: the text cap plus generous room for JSON framing. */
export const MAX_SCRIPT_BODY_BYTES = MAX_SCRIPT_TOTAL_BYTES + 64 * 1024;

const ENCODER = new TextEncoder();

export type ScriptSource = "edited" | "generated" | "article" | "none";

export interface ScriptView {
  episodeId: string;
  title: string;
  mode: Episode["mode"];
  status: Episode["status"];
  regenerating: boolean;
  /** Whether a POST may re-queue it right now (ready or failed, not in flight). */
  editable: boolean;
  /** Where `turns` came from. */
  source: ScriptSource;
  editedAt: string | null;
  turns: ScriptTurn[];
  /** Speakers a turn may use. */
  speakers: string[];
  narrationStyle: NarrationStyleId | null;
  narrationStyles: readonly NarrationStyleId[];
  voice: string | null;
  voices: readonly string[];
  limits: { maxTurns: number; maxTurnChars: number; maxTotalBytes: number };
  /** True when `turns` as returned would be refused by a save (too many turns or bytes). */
  overLimit: boolean;
}

/** Whether a POST may re-queue this episode now. */
export function isScriptEditable(episode: Pick<Episode, "status">): boolean {
  return episode.status === "ready" || episode.status === "failed";
}

/** Strip C0/C1 control characters (keeping \n and \t) and normalize newlines. */
export function cleanScriptText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    // deno-lint-ignore no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitParagraphs(text: string): ScriptTurn[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((p) => cleanScriptText(p))
    .filter((p) => p.length > 0)
    .map((p) => ({ speaker: NARRATOR_SPEAKER, text: p }));
}

/**
 * The script view for one episode. `article` is the episode's article (or null when it is gone),
 * used for direct-mode episodes, whose narration is the article itself.
 */
export function buildScriptView(episode: Episode, article: Article | null): ScriptView {
  const isDeepdive = episode.mode === "deepdive";
  let source: ScriptSource = "none";
  let turns: ScriptTurn[] = [];

  if (episode.editedScript?.turns?.length) {
    source = "edited";
    turns = episode.editedScript.turns.map((t) => ({ speaker: t.speaker, text: t.text }));
  } else if (isDeepdive) {
    const parsed = parseDialogueTurns(episode.transcript, episode.scriptTurns);
    if (parsed.length > 0) {
      source = "generated";
      turns = parsed.map((t) => ({ speaker: t.speaker ?? DEEPDIVE_SPEAKERS[0], text: t.text }));
    }
  } else if (article?.content?.trim()) {
    source = "article";
    turns = splitParagraphs(
      formatNarrationPrompt({
        title: article.title,
        author: article.author,
        publishedAt: article.publishedAt,
        sourceName: episode.sourceTitle,
        body: article.content,
      }),
    );
  } else if (episode.transcript?.trim()) {
    source = "generated";
    turns = splitParagraphs(episode.transcript);
  }

  const totalBytes = turns.reduce((n, t) => n + ENCODER.encode(t.text).length, 0);
  const overLimit = turns.length > MAX_SCRIPT_TURNS || totalBytes > MAX_SCRIPT_TOTAL_BYTES ||
    turns.some((t) => t.text.length > MAX_SCRIPT_TURN_CHARS);

  return {
    episodeId: episode.id,
    title: episode.title,
    mode: episode.mode,
    status: episode.status,
    regenerating: Boolean(episode.regenerating),
    editable: isScriptEditable(episode),
    source,
    editedAt: episode.editedScript?.editedAt ?? null,
    turns,
    speakers: isDeepdive ? [...DEEPDIVE_SPEAKERS] : [NARRATOR_SPEAKER],
    narrationStyle: isNarrationStyleId(episode.narrationStyle) ? episode.narrationStyle : null,
    narrationStyles: NARRATION_STYLE_IDS,
    voice: typeof episode.voice === "string" ? episode.voice : null,
    voices: GEMINI_TTS_VOICES,
    limits: {
      maxTurns: MAX_SCRIPT_TURNS,
      maxTurnChars: MAX_SCRIPT_TURN_CHARS,
      maxTotalBytes: MAX_SCRIPT_TOTAL_BYTES,
    },
    overLimit,
  };
}

export type ScriptEditResult =
  | { ok: true; patch: EpisodeEditPatch; changed: boolean }
  | { ok: false; error: string };

/**
 * Validate a script-edit request body against the episode it targets.
 *
 * Body shape (every field optional, but at least one must be present):
 *   - `turns`: `[{ speaker, text }]` — the new script; `null` resets to the generated script.
 *   - `narrationStyle`: a `NARRATION_STYLE_IDS` member, or `null` to inherit (direct mode only).
 *   - `voice`: a `GEMINI_TTS_VOICES` member, or `null` to inherit (direct mode only).
 */
export function validateScriptEdit(
  input: Record<string, unknown>,
  episode: Pick<Episode, "mode">,
  now: () => Date = () => new Date(),
): ScriptEditResult {
  const patch: EpisodeEditPatch = {};
  const isDeepdive = episode.mode === "deepdive";
  let touched = false;

  if ("turns" in input) {
    touched = true;
    const raw = input.turns;
    if (raw === null) {
      patch.editedScript = null;
    } else {
      if (!Array.isArray(raw)) return { ok: false, error: "turns must be an array or null." };
      if (raw.length === 0) return { ok: false, error: "A script needs at least one turn." };
      if (raw.length > MAX_SCRIPT_TURNS) {
        return { ok: false, error: `A script may have at most ${MAX_SCRIPT_TURNS} turns.` };
      }
      const allowed: readonly string[] = isDeepdive ? DEEPDIVE_SPEAKERS : [NARRATOR_SPEAKER];
      const turns: ScriptTurn[] = [];
      let totalBytes = 0;
      for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return { ok: false, error: `Turn ${i + 1} must be an object.` };
        }
        const { speaker, text } = item as { speaker?: unknown; text?: unknown };
        if (typeof text !== "string") return { ok: false, error: `Turn ${i + 1} needs text.` };
        if (text.length > MAX_SCRIPT_TURN_CHARS) {
          return {
            ok: false,
            error: `Turn ${i + 1} is longer than ${MAX_SCRIPT_TURN_CHARS} characters.`,
          };
        }
        const cleaned = cleanScriptText(text);
        if (!cleaned) continue; // An emptied turn is a deletion, not an error.
        const who = speaker === undefined && !isDeepdive ? NARRATOR_SPEAKER : speaker;
        if (typeof who !== "string" || !allowed.includes(who)) {
          return {
            ok: false,
            error: `Turn ${i + 1} speaker must be one of: ${allowed.join(", ")}.`,
          };
        }
        totalBytes += ENCODER.encode(cleaned).length;
        if (totalBytes > MAX_SCRIPT_TOTAL_BYTES) {
          return {
            ok: false,
            error: `The script is longer than ${MAX_SCRIPT_TOTAL_BYTES} bytes of spoken text.`,
          };
        }
        turns.push({ speaker: who, text: cleaned });
      }
      if (turns.length === 0) return { ok: false, error: "A script needs at least one turn." };
      const edited: EditedScript = { turns, editedAt: now().toISOString() };
      patch.editedScript = edited;
    }
  }

  if ("narrationStyle" in input) {
    touched = true;
    const raw = input.narrationStyle;
    if (isDeepdive && raw !== null) {
      return { ok: false, error: "Narration style applies to read-aloud episodes only." };
    }
    if (raw !== null && !isNarrationStyleId(raw)) {
      return { ok: false, error: `narrationStyle must be one of: ${NARRATION_STYLE_IDS.join(", ")}.` };
    }
    patch.narrationStyle = raw === null ? null : raw as NarrationStyleId;
  }

  if ("voice" in input) {
    touched = true;
    const raw = input.voice;
    if (isDeepdive && raw !== null) {
      return { ok: false, error: "Voice override applies to read-aloud episodes only." };
    }
    if (raw !== null && !(typeof raw === "string" && (GEMINI_TTS_VOICES as readonly string[]).includes(raw))) {
      return { ok: false, error: `voice must be one of: ${GEMINI_TTS_VOICES.join(", ")}.` };
    }
    patch.voice = raw === null ? null : raw as string;
  }

  if (!touched) {
    return { ok: false, error: "Send turns, narrationStyle or voice." };
  }
  return { ok: true, patch, changed: Object.keys(patch).length > 0 };
}

/** Direct-mode narration text for an edited script: its turns' text, one paragraph each. */
export function editedScriptBody(script: Pick<EditedScript, "turns">): string {
  return script.turns.map((t) => t.text.trim()).filter(Boolean).join("\n\n");
}

/** The edited turns when an episode carries a usable edited script, else undefined. */
export function editedTurns(episode: Pick<Episode, "editedScript">): ScriptTurn[] | undefined {
  const turns = episode.editedScript?.turns;
  return Array.isArray(turns) && turns.length > 0 ? turns : undefined;
}
