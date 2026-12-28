import { GoogleGenAI } from "@google/genai";

// Server-side only — never prefixed with VITE_, so Vite never bundles it
// into client JS. This is what actually fixes both the CORS problem
// (browsers can't call generativelanguage.googleapis.com directly — no
// Access-Control-Allow-Origin) and the pre-existing API-key-in-the-bundle
// exposure risk in one move.
const apiKey = process.env.GEMINI_API_KEY;

// No official enum-to-token mapping exists for gemini-2.5's thinkingBudget —
// these are reasonable approximations of the same intent as the 3.x
// thinkingLevel names (0 disables thinking entirely, -1 is dynamic/model-
// chosen; range is 0-24576 per Google's docs).
const THINKING_BUDGET_BY_LEVEL = {
  MINIMAL: 0,
  LOW: 1024,
  MEDIUM: 4096,
  HIGH: 16384,
};

function buildThinkingConfig(model, thinkingLevel) {
  if (model.startsWith("gemini-2.")) {
    return { thinkingBudget: THINKING_BUDGET_BY_LEVEL[thinkingLevel] ?? 1024 };
  }
  return { thinkingLevel };
}

export default {
  async fetch(request) {
    if (request.method !== "POST") {
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }

    if (!apiKey) {
      return Response.json(
        { error: "Server is missing GEMINI_API_KEY." },
        { status: 500 }
      );
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body." }, { status: 400 });
    }

    const {
      system,
      prompt,
      temperature = 0.7,
      maxTokens = 4096,
      json = false,
      schema,
      model,
      thinkingLevel = "LOW",
      stream = false,
    } = body || {};

    if (!prompt || !model) {
      return Response.json(
        { error: "Missing required fields: prompt, model." },
        { status: 400 }
      );
    }

    const client = new GoogleGenAI({ apiKey });

    const config = {
      systemInstruction: system,
      temperature,
      maxOutputTokens: maxTokens,
      // Thinking tokens are drawn from the same maxOutputTokens budget as
      // the visible response — with thinking left uncapped, it can eat most
      // of the budget and leave the actual JSON truncated mid-string. The
      // config field for controlling this differs by model generation:
      // gemini-3.x wants the newer thinkingLevel enum and rejects the older
      // thinkingBudget; gemini-2.5.x is the reverse ("Gemini 2.5 series
      // models don't support thinkingLevel; use thinkingBudget instead" —
      // Google's own docs) and errors if sent thinkingLevel.
      thinkingConfig: buildThinkingConfig(model, thinkingLevel),
      ...(json ? { responseMimeType: "application/json" } : {}),
      // Structural validation server-side, on top of the loose JSON
      // mode above — the model can no longer emit a response that's
      // shaped wrong (missing fields, wrong types), only content that's
      // wrong. Requires responseMimeType: "application/json" (set above
      // whenever schema is passed, since callers only pass a schema
      // alongside json: true).
      ...(json && schema ? { responseSchema: schema } : {}),
    };

    if (stream) {
      // Streamed as plain text chunks as they arrive from Gemini. A NUL
      // byte can never appear in valid JSON/text output, so it's used as a
      // sentinel marking the start of a trailing usage-metadata blob —
      // lets the client tell "content" from "bookkeeping" in one body
      // without a heavier framing format (SSE, NDJSON) for what's still
      // fundamentally a single response being trickled out.
      let streamResult;
      try {
        streamResult = await client.models.generateContentStream({
          model,
          contents: prompt,
          config,
        });
      } catch (err) {
        const status = typeof err?.status === "number" ? err.status : 502;
        return Response.json(
          { error: err?.message || "Gemini request failed." },
          { status }
        );
      }

      const encoder = new TextEncoder();
      const readable = new ReadableStream({
        async start(controller) {
          let lastUsage = null;
          // Gemini can stop generating for reasons other than a clean
          // finish (hitting maxOutputTokens, a safety filter, recitation,
          // etc.) and, when streaming, just ends the chunk sequence with no
          // exception thrown — the caller only sees a truncated fragment
          // with no explanation, mistakable for a healthy short response.
          // Tracking the last candidate's finishReason lets the client
          // distinguish those from an actually-complete generation.
          let finishReason = null;
          try {
            for await (const chunk of streamResult) {
              if (chunk.text) controller.enqueue(encoder.encode(chunk.text));
              if (chunk.usageMetadata) lastUsage = chunk.usageMetadata;
              const reason = chunk.candidates?.[0]?.finishReason;
              if (reason) finishReason = reason;
            }
            controller.enqueue(
              encoder.encode("\u0000" + JSON.stringify({ usageMetadata: lastUsage, finishReason }))
            );
            console.log("[usage]", model, `max=${maxTokens}`, finishReason, JSON.stringify(lastUsage));
            controller.close();
          } catch (err) {
            controller.error(err);
          }
        },
      });

      return new Response(readable, {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    try {
      const response = await client.models.generateContent({
        model,
        contents: prompt,
        config,
      });

      console.log("[usage]", model, `max=${maxTokens}`, response.candidates?.[0]?.finishReason, JSON.stringify(response.usageMetadata));

      return Response.json({
        text: response.text,
        usageMetadata: response.usageMetadata || null,
        finishReason: response.candidates?.[0]?.finishReason || null,
      });
    } catch (err) {
      const status = typeof err?.status === "number" ? err.status : 502;
      return Response.json(
        { error: err?.message || "Gemini request failed." },
        { status }
      );
    }
  },
};
