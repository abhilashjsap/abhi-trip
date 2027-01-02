import { generateOpenAICompatCompletion } from "./openaiCompatProvider";

// OpenRouter's OpenAI-compatible chat completions API, via this app's own
// /api/openrouter proxy (keeps OPENROUTER_API_KEY server-side, same
// reasoning as /api/gemini).
//
// Models confirmed live (2026-11-04, rechecked 2027-01-02) directly against
// OpenRouter's own /api/v1/models endpoint, filtered to id ending ":free" —
// these rotate in and out of OpenRouter's free catalog over time, so
// re-check that endpoint if either ever 404s. nvidia/nemotron-3.5-super-vl:free
// has the largest context window (1M tokens) of the free models that support
// response_format; google/gemma-4-26b-a4b-it:free is the fallback, with its
// own separate quota (the old xingchen-agi/xing4.0-29b-a4b:free fallback was
// dropped from the catalog).
export const OPENROUTER_MODEL_LARGE = "nvidia/nemotron-3.5-super-vl:free";
export const OPENROUTER_MODEL_FALLBACK = "google/gemma-4-26b-a4b-it:free";

// Only forwards the fields openaiCompatProvider.js actually understands —
// see groq.js for why this can't be a blind `...params` spread.
export async function generateOpenRouterCompletion({
  system,
  prompt,
  temperature,
  maxTokens,
  json,
  onChunk,
  model,
}) {
  return generateOpenAICompatCompletion({
    proxyPath: "/api/openrouter",
    providerLabel: "OpenRouter",
    // A per-call model override (set via the model selector's provider.option)
    // wins over the module default, which is Nemotron itself.
    model: model || OPENROUTER_MODEL_LARGE,
    fallbackModel: OPENROUTER_MODEL_FALLBACK,
    system,
    prompt,
    temperature,
    maxTokens,
    json,
    onChunk,
    // These free models reason by default and spend part of the completion
    // budget on hidden chain-of-thought before any visible JSON — confirmed
    // live: left at the default (and even at effort "low"), this reliably
    // burned the ENTIRE budget with finish_reason "length" on large
    // multi-stop generations. Both models report reasoning.mandatory: false
    // in OpenRouter's catalog, so reasoning can be disabled outright via
    // enabled:false, leaving the whole budget for the actual JSON.
    extraBody: { reasoning: { enabled: false } },
  });
}
