import logger from "./logger";
import {
  RepetitionLoopError,
  IncompleteResponseError,
  RateLimitError,
  hasRunawayRepetition,
  createRunawayStringGuard,
} from "./aiGuards";
import { generateOllamaCompletion } from "./ollama";
import { generateGroqCompletion } from "./groq";
import { generateOpenRouterCompletion } from "./openrouter";

// Which AI backend to use when a call doesn't say otherwise. "gemini"
// (default) talks to Google's API via the /api/gemini serverless proxy
// below. "ollama" bypasses everything Gemini-specific (quota tracking, the
// fallback model, schema enforcement) and talks directly to a local Ollama
// server instead — see ollama.js. This env var is now just a fallback for
// any caller that doesn't pass its own `provider` — the actual per-trip
// choice comes from ModelSelector.jsx on the homepage (see formData.provider,
// threaded through tripAI.js into every generateCompletion call).
const DEFAULT_AI_PROVIDER = import.meta.env.VITE_AI_PROVIDER || "gemini";

// Re-exported for anything importing these from "./gemini" — they're
// actually defined in aiGuards.js now so every provider module can use them
// without circularly importing back from this file.
export { RepetitionLoopError, IncompleteResponseError, RateLimitError };

// Two separate models, each with its own free-tier quota. Mirrors the old
// Groq split: the big model handles the full plan (needs real quality),
// the small/lite one handles the cheap feasibility + budget-estimate JSON.
//
// MODEL_LARGE moved off gemini-3.5-flash (2026-09-01): a newer preview-tier
// model with an unusually tight 20-requests/day free quota (confirmed live
// via a real 429) AND a decoder repetition-loop bug that kept recurring
// near-100% of attempts on multiple distinct destinations even after
// schema maxLength caps, a lowered temperature, and fixing a destination-
// string quality issue — none of which reduced the frequency, pointing at
// the model itself rather than anything in this app's prompt/schema.
//
// First tried gemini-2.5-flash, which immediately 404'd live: "This model
// models/gemini-2.5-flash is no longer available to new users." — the
// model lineup had already moved past what research/training data showed.
// Google's own error named the replacement directly: gemini-3.6-flash.
// Following that first-party live signal over further (evidently stale)
// web research.
export const MODEL_LARGE = "gemini-3.6-flash";
export const MODEL_SMALL = "gemini-3.5-flash-lite";

// Gemini enforces its free-tier daily request quota per model (confirmed
// live via multiple real 429s, each naming the specific model in
// quotaDimensions) — so a different model has its own separate 20/day
// allowance, entirely independent of MODEL_LARGE's. Used as an automatic
// fallback in generateCompletion when MODEL_LARGE's quota is exhausted,
// rather than failing the whole generation for the rest of the day.
//
// Moved off gemini-2.5-flash-lite (2026-10-09): 404'd live in production —
// "This model models/gemini-2.5-flash-lite is no longer available to new
// users." Same deprecation pattern as MODEL_LARGE's own migration above.
// Google's error pointed at models/gemini-3.5-flash-lite as the direct
// replacement, but that's already MODEL_SMALL — reusing it here would
// collapse the fallback onto a model that may ALREADY be exhausted (it
// shares no quota with MODEL_LARGE, but it's also the thing every budget/
// feasibility call already draws from), defeating the "separate pool"
// point of having a fallback at all. Using gemini-3.5-flash (the non-lite
// sibling of the confirmed-alive 3.5-flash-lite) instead, on the
// assumption Google keeps a generation's full/lite pair together — still
// unverified live in production, same caveat as before.
export const MODEL_FALLBACK = "gemini-3.5-flash";

const USAGE_STORAGE_KEY = "abhitrip_usage_log";

// The free tier's actual binding constraint is a hard REQUEST COUNT per day
// (confirmed live via a real 429: quotaId
// GenerateRequestsPerDayPerProjectPerModel-FreeTier, quotaValue "20" for
// gemini-3.5-flash) — not a token budget, which is why this only tracks
// request counts now rather than cumulative tokens. Every attempt that
// reaches the network counts, including retries, since a retry after a
// repetition-loop or incomplete-response guard is a genuine completed
// Gemini call, not a free do-over.
function readTodayUsageRaw() {
  const today = new Date().toISOString().slice(0, 10);
  try {
    const raw = localStorage.getItem(USAGE_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    // Normalize rather than trust the stored shape outright — a browser
    // that used an earlier build today (pre-dating this request-count
    // tracking) has `{date, usage: {...}}` cached with no `requests` key at
    // all, same date, which crashed getTodayRequestCounts() on destructuring
    // (blank-screened the whole app right after unlocking, since
    // UsageDashboard renders immediately and nothing catches the throw).
    if (parsed?.date === today) {
      return { date: today, requests: parsed.requests || {} };
    }
  } catch {
    // Corrupted or inaccessible storage — fall through to a fresh start.
  }
  return { date: today, requests: {} };
}

function writeTodayUsageRaw(data) {
  try {
    localStorage.setItem(USAGE_STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Storage full or unavailable — usage tracking is best-effort only.
  }
}

/** Reads today's recorded REQUEST COUNT per model — the real quota ceiling. */
export function getTodayRequestCounts() {
  const { requests } = readTodayUsageRaw();
  return {
    [MODEL_LARGE]: requests[MODEL_LARGE] || 0,
    [MODEL_SMALL]: requests[MODEL_SMALL] || 0,
    [MODEL_FALLBACK]: requests[MODEL_FALLBACK] || 0,
  };
}

/** Call once per actual network attempt to Gemini (including retries) —
 * that's what the daily quota actually meters, regardless of outcome. */
function recordRequest(model) {
  const data = readTodayUsageRaw();
  data.requests[model] = (data.requests[model] || 0) + 1;
  writeTodayUsageRaw(data);
}

/**
 * Classifies whether an error is worth retrying. Only transient issues
 * (network blips, 5xx server errors, timeouts) qualify — rate limits (429)
 * and auth failures (401/403) never do, since retrying those either wastes
 * quota or can never succeed.
 */
function isRetryableError(status) {
  if (status === 429 || status === 401 || status === 403) return false;
  // 503 is Gemini's "model temporarily overloaded" response — explicitly
  // described as usually transient, so it's worth retrying like any other
  // 5xx.
  if (typeof status === "number" && status >= 500) return true;
  // Network-level failures (fetch threw, no response at all) arrive here
  // with status undefined.
  if (!status) return true;
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Gemini's free tier enforces TWO separate 429 conditions per model — a
// generous daily cap (confirmed live: 20 requests/day) and a much tighter
// per-minute burst cap (confirmed live: 5 requests/minute, quotaId
// "GenerateRequestsPerMinutePerProjectPerModel-FreeTier") — both surface as
// an identical HTTP 429 with no distinct field, only distinguishable by
// grepping the error body's quotaId/metric text. Conflating them was a real
// bug: a brief per-minute burst (e.g. a multi-stop trip's parallel per-
// destination calls all landing in the same second) was being treated as
// "this model is done for today" and permanently burning the fallback
// model's own separate quota, when waiting out Google's own suggested
// retryDelay (a few seconds) and retrying the SAME model would have worked.
function parseRateLimitInfo(message) {
  if (!message) return { isPerMinute: false, retryAfterMs: null };
  const isPerMinute = /PerMinute/i.test(message);
  const retryMatch = message.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
  const retryAfterMs = retryMatch ? Math.ceil(parseFloat(retryMatch[1]) * 1000) : null;
  return { isPerMinute, retryAfterMs };
}

/**
 * Calls Gemini via our own /api/gemini serverless proxy and returns the raw
 * text content. The proxy exists because generativelanguage.googleapis.com
 * doesn't send CORS headers for browser-origin requests — calling it
 * directly from the client fails with "Failed to fetch" regardless of
 * whether the API key or model name is valid. The proxy holds the API key
 * server-side and forwards the request, which also keeps the key out of
 * the client bundle entirely (an improvement over the old Groq setup,
 * which called the API directly from the browser with the key exposed).
 *
 * Automatically retries transient failures (network errors, 5xx) with
 * exponential backoff — up to 2 retries (3 attempts total). Rate limits and
 * auth errors are never retried; they surface immediately.
 * @param {Object} params
 * @param {string} params.system - system instruction
 * @param {string} params.prompt - user prompt
 * @param {number} [params.temperature=0.7]
 * @param {number} [params.maxTokens=4096]
 * @param {boolean} [params.json=false] - request JSON output
 * @param {Object} [params.schema] - Gemini responseSchema; only applied
 *   when json is true. Enforces structural validity server-side instead of
 *   just hoping the model's prose-described JSON shape holds up.
 * @param {string} [params.model=MODEL_LARGE] - which Gemini model to use
 * @param {string} [params.fallbackModel] - if the primary model's daily
 *   quota is exhausted (429), OR it burns through all its own retries on
 *   transient failures (503 overload, repetition loops, incomplete
 *   responses) without ever succeeding, automatically switch to this model
 *   instead of failing outright — Gemini enforces quota per-model, and a
 *   demand spike or decoding hiccup on one model doesn't necessarily affect
 *   a different one. Only switches once. Unverified in production so far:
 *   whichever model is passed as the fallback might itself be unavailable,
 *   quota-exhausted, or simply produce lower-quality content — this is a
 *   best-effort extra chance, not a guarantee.
 * @param {string} [params.thinkingLevel="LOW"] - MINIMAL/LOW/MEDIUM/HIGH.
 *   Thinking tokens draw from the same maxTokens budget as the visible
 *   response, so keeping this low leaves more room for the actual output
 *   instead of it getting truncated mid-generation.
 * @param {(text: string) => void} [params.onChunk] - when provided, the
 *   request streams and this is called with the full accumulated text so
 *   far as each piece arrives (not just the delta), so the UI can just
 *   render whatever it's given. The full generation isn't structurally
 *   valid JSON until the stream completes — this is for a "feels alive"
 *   progress preview, not incremental parsing.
 *
 * @param {{type: "gemini"} | {type: "ollama", model: string} | {type: "groq"} | {type: "openrouter"}} [params.provider] -
 *   per-call override of which backend to use, e.g. formData.provider as
 *   set by ModelSelector.jsx on the homepage. When this picks "ollama",
 *   "groq", or "openrouter", schema/model/fallbackModel/thinkingLevel are
 *   Gemini-specific and handled per that provider's own module instead (see
 *   groq.js/openrouter.js — both support schema enforcement and most
 *   support streaming, unlike Ollama, but neither has Gemini's exact
 *   thinkingLevel concept). Falls back to DEFAULT_AI_PROVIDER
 *   (VITE_AI_PROVIDER) when omitted, for any caller that hasn't been
 *   updated to pass one explicitly.
 */
export async function generateCompletion({ provider, ...params }) {
  const effectiveType = provider?.type || DEFAULT_AI_PROVIDER;
  if (effectiveType === "ollama") {
    return generateOllamaCompletion({ ...params, model: provider?.model });
  }
  if (effectiveType === "groq") {
    return generateGroqCompletion(params);
  }
  if (effectiveType === "openrouter") {
    // provider.model lets the homepage pick a specific OpenRouter model by
    // name (e.g. nemotron-3.5-super-vl:free) instead of the module default.
    return generateOpenRouterCompletion({ ...params, model: provider?.model });
  }
  return generateGeminiCompletion(params);
}

async function generateGeminiCompletion({
  system,
  prompt,
  temperature = 0.7,
  maxTokens = 4096,
  json = false,
  schema,
  model = MODEL_LARGE,
  fallbackModel,
  thinkingLevel = "LOW",
  onChunk,
}) {
  // Gemini's 503 "model overloaded" errors are explicitly billed as usually
  // temporary, so this gets a bit more patience than a plain network blip:
  // 3 retries with growing backoff (700ms/1400ms/2800ms, ~4.9s total) before
  // giving up. Mutable (not const): a fallback-model switch grants a full
  // fresh retry budget (see modelSwitchedAtAttempt below) so the fallback
  // gets a fair shot regardless of how many of the primary's own retries
  // were already spent by the time it kicks in.
  let maxRetries = 1; // one retry per call, fallback included
  let lastErr;
  let lastStatus;
  let usedFallback = false;
  // The outer `attempt` index at the moment of the most recent model
  // switch (0 if never switched) — lets backoff/retry-budget math for the
  // CURRENT model start fresh instead of inheriting wherever the previous
  // model's attempt count left off. Without this, a late switch (primary
  // exhausted all 4 of its own attempts first) left the fallback with only
  // 1 attempt before giving up, AND any 503 on that one attempt would use
  // an already-escalated backoff (700ms * 2^6+ — tens of seconds) instead
  // of starting back at 700ms.
  let modelSwitchedAtAttempt = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const attemptOnModel = attempt - modelSwitchedAtAttempt;
    try {
      logger.debug("Calling Gemini proxy", { model, json, stream: !!onChunk, attempt: attemptOnModel + 1 });
      // Counts against the daily quota the moment the request goes out,
      // regardless of how it resolves — a 429/503/guard-rejected attempt
      // still consumed one of the day's 20 allowed calls to this model.
      recordRequest(model);

      const res = await fetch("/api/gemini", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system, prompt, temperature, maxTokens, json, schema, model, thinkingLevel,
          stream: !!onChunk,
        }),
      });

      let content, usageMetadata, finishReason;

      if (onChunk) {
        if (!res.ok) {
          const data = await res.json().catch(() => null);
          const err = new Error(data?.error || `Proxy request failed (${res.status})`);
          err.status = res.status;
          throw err;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const feedRunawayStringGuard = createRunawayStringGuard();
        let full = "";

        // eslint-disable-next-line no-constant-condition
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const piece = decoder.decode(value, { stream: true });
          let delta = "";
          // A NUL byte (never valid in the JSON/text content itself) marks
          // the trailing usage-metadata blob api/gemini.js appends after
          // the real content — see that file for why.
          const sentinelIdx = piece.indexOf("\u0000");
          if (sentinelIdx !== -1) {
            const visible = piece.slice(0, sentinelIdx);
            if (visible) {
              delta = visible;
              full += visible;
              onChunk(full);
            }
            try {
              const tail = JSON.parse(piece.slice(sentinelIdx + 1));
              usageMetadata = tail.usageMetadata;
              finishReason = tail.finishReason;
            } catch {
              // Best-effort only — losing the usage figure for this call
              // doesn't affect the actual generated content.
            }
          } else {
            delta = piece;
            full += piece;
            onChunk(full);
          }

          if (
            (delta && feedRunawayStringGuard(delta)) ||
            hasRunawayRepetition(full)
          ) {
            reader.cancel().catch(() => {});
            throw new RepetitionLoopError(
              "The AI got stuck repeating itself instead of finishing the response."
            );
          }
        }

        // Gemini can end the chunk sequence early — hitting maxOutputTokens,
        // a safety filter, recitation, etc., or (observed live: a 22-char
        // fragment, just `{"weather": {"months":`) the upstream connection
        // itself getting cut before Gemini's own final chunk ever arrives —
        // without ever throwing, leaving `full` a truncated fragment with no
        // indication anything went wrong. A genuinely complete generation
        // always ends with an explicit finishReason of STOP; treat anything
        // else, including it never arriving at all, as incomplete. This can
        // in principle false-positive if the trailing metadata blob itself
        // gets split across two stream reads (making finishReason silently
        // fail to parse even on an otherwise-complete generation), but that
        // only costs one extra retry — far cheaper than handing truncated
        // JSON to the caller as if it were done.
        if (finishReason !== "STOP") {
          throw new IncompleteResponseError(
            `The AI stopped before finishing (${finishReason || "no finish signal received"}).`,
            finishReason
          );
        }

        content = full;
      } else {
        const data = await res.json().catch(() => null);

        if (!res.ok) {
          const err = new Error(data?.error || `Proxy request failed (${res.status})`);
          err.status = res.status;
          throw err;
        }

        content = data?.text;
        usageMetadata = data?.usageMetadata;
        finishReason = data?.finishReason;

        // Same class of failure as the streaming path (see the comments
        // above) can happen here too — regenerateSection/regenerateItinerary
        // Day use this non-streaming branch and share the exact schemas that
        // have already produced runaway/repeating fields live.
        if (
          content &&
          (hasRunawayRepetition(content) || createRunawayStringGuard()(content))
        ) {
          throw new RepetitionLoopError(
            "The AI got stuck repeating itself instead of finishing the response."
          );
        }

        if (finishReason !== "STOP") {
          throw new IncompleteResponseError(
            `The AI stopped before finishing (${finishReason || "no finish signal received"}).`,
            finishReason
          );
        }
      }

      if (!content) {
        throw new Error("Empty response from Gemini");
      }

      if (usageMetadata) {
        const { promptTokenCount, candidatesTokenCount, totalTokenCount } = usageMetadata;
        logger.info(
          `Gemini usage [${model}] — prompt: ${promptTokenCount}, ` +
            `completion: ${candidatesTokenCount}, total: ${totalTokenCount}`
        );
      }

      return content;
    } catch (err) {
      lastErr = err;
      lastStatus = err?.status;

      // Same request + same token cap = same cut-off, so never resend it.
      if (/max_tokens|length/i.test(err?.finishReason || "")) break;

      const rateLimitInfo = lastStatus === 429 ? parseRateLimitInfo(err.message) : null;
      const isPerMinuteRateLimit = !!rateLimitInfo?.isPerMinute;

      // A 429 with no per-minute marker means THIS model's DAILY quota is
      // exhausted — retrying the same model is pointless (it'll just 429
      // again until tomorrow), but quota is enforced per-model, so a
      // different model has its own separate allowance. Switch once, and
      // give it its own full 4-attempt budget (see modelSwitchedAtAttempt
      // above) rather than whatever's left of the primary's — it deserves a
      // fair shot regardless of how late the switch happens to land.
      if (lastStatus === 429 && !isPerMinuteRateLimit && fallbackModel && !usedFallback && attempt === 0) {
        logger.error(`Quota exhausted for ${model}, falling back to ${fallbackModel}:`, err);
        model = fallbackModel;
        usedFallback = true;
        modelSwitchedAtAttempt = attempt + 1;
        maxRetries = 1;
        continue;
      }

      const isRepetitionLoop = err instanceof RepetitionLoopError;
      const isIncomplete = err instanceof IncompleteResponseError;
      // A per-minute 429 is just a brief shared-quota burst (the API key is
      // shared across every visitor, and this app itself can trip it with
      // its own parallel per-destination calls — see
      // generateMultiStopTripPlan) — worth retrying the SAME model after
      // Google's own suggested delay instead of immediately burning the
      // fallback model's separate quota on what clears up in a few seconds.
      const isTransient =
        isRepetitionLoop || isIncomplete || isRetryableError(lastStatus) || isPerMinuteRateLimit;

      if (attempt < maxRetries && isTransient) {
        // Neither a repetition loop nor an early non-STOP finish is a
        // network/server issue — a fresh sampling attempt is very unlikely
        // to hit the same problem, so there's no reason to wait before
        // retrying. Backoff is keyed off attemptOnModel (not the raw outer
        // attempt) so it restarts at 700ms after a model switch instead of
        // continuing to escalate from wherever the previous model left off.
        const backoffMs = isPerMinuteRateLimit
          ? Math.min(Math.max(rateLimitInfo.retryAfterMs || 7000, 1000), 15000)
          : isRepetitionLoop || isIncomplete
            ? 0
            : 700 * 2 ** attemptOnModel; // 700ms, 1400ms, 2800ms
        logger.error(
          `Gemini call failed (${model}, attempt ${attemptOnModel + 1} of ${maxRetries - modelSwitchedAtAttempt + 1}), retrying in ${backoffMs}ms:`,
          err
        );
        await sleep(backoffMs);
        continue;
      }

      // The primary model burned through all its own retries without ever
      // giving a clean DAILY-quota signal (a non-per-minute 429) — observed
      // live as a run of 503 "high demand" overload errors interleaved with
      // incomplete-response guards (neither lets the daily-quota branch
      // above fire), and also reachable now if a per-minute throttle somehow
      // persists across every retry's wait. A demand spike hammering one
      // model's backend doesn't necessarily touch a different model's, so
      // it's worth a full fresh retry budget on the fallback before failing
      // outright — NOT just one last-chance slot
      // (confirmed live: a late switch with only 1 slot left meant one
      // unlucky repetition-loop on the fallback ended the whole generation,
      // when a 2nd or 3rd fresh attempt would very likely have succeeded).
      // Skip for 401/403 — those are API-key/config problems that would
      // hit the fallback identically, not anything model-specific.
      if (isTransient && fallbackModel && !usedFallback && attempt === 0 && lastStatus !== 401 && lastStatus !== 403) {
        logger.error(`${model} exhausted its retries, falling back to ${fallbackModel}:`, err);
        model = fallbackModel;
        usedFallback = true;
        modelSwitchedAtAttempt = attempt + 1;
        maxRetries = 1;
        continue;
      }

      break;
    }
  }

  logger.error("Gemini API call failed:", lastErr);

  if (lastErr instanceof RepetitionLoopError) {
    throw new Error(
      usedFallback
        ? "The AI kept getting stuck repeating itself on both the main and backup models. Please try again."
        : "The AI kept getting stuck repeating itself and couldn't finish. Please try again."
    );
  }

  if (lastErr instanceof IncompleteResponseError) {
    throw new Error(
      usedFallback
        ? `Both the main and backup models kept stopping before finishing (${
            lastErr.finishReason || "no finish signal received"
          }). Please try again.`
        : `The AI kept stopping before finishing its response (${
            lastErr.finishReason || "no finish signal received"
          }). Please try again.`
    );
  }

  if (lastStatus === 429) {
    throw new RateLimitError(
      usedFallback
        ? "Gemini's free-tier rate limit has been reached for this app — even the backup model's daily quota is exhausted. Please wait a bit and try again."
        : "Gemini's free-tier rate limit has been reached for this app. Please wait a bit and try again."
    );
  }

  if (lastStatus === 401 || lastStatus === 403 || lastStatus === 500) {
    throw new Error("The AI service isn't configured correctly. Check the server's Gemini API key.");
  }

  if (lastStatus === 503) {
    throw new Error(
      usedFallback
        ? "Both the main and backup Gemini models are temporarily overloaded right now. Please try again shortly."
        : "Gemini's servers are temporarily overloaded. This usually clears up within a minute or two — please try again shortly."
    );
  }

  throw new Error("Failed to generate response from AI. Please try again.");
}
