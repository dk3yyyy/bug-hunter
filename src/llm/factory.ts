// Provider → AI SDK model. Pure (no env import) so the server (models.ts) and the
// CLI share one implementation instead of two copies that could drift.
//
// Every OpenAI-flavoured provider uses `.chat(model)` (Chat Completions). Since
// AI SDK 5, `createOpenAI()(model)` targets OpenAI's Responses API, which
// OpenRouter, DeepSeek, OpenCode, Ollama and other compatible servers do not
// implement.
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";
import type { ModelConfig } from "./config";

/**
 * `sessionId` should be stable for one conversation (a hunt), so OpenCode Go can
 * route and cache: it rejects requests without `x-opencode-session` with
 * 400 MissingSessionID.
 */
export function modelFromConfig(cfg: ModelConfig, sessionId: string): LanguageModel {
  switch (cfg.provider) {
    case "google":
      return createGoogleGenerativeAI({ apiKey: cfg.apiKey })(cfg.model);
    case "anthropic":
      return createAnthropic({ apiKey: cfg.apiKey })(cfg.model);
    case "openai":
      return createOpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseUrl || undefined }).chat(cfg.model);
    case "opencode":
      return createOpenAI({
        apiKey: cfg.apiKey,
        baseURL: cfg.baseUrl,
        headers: {
          // Required by the Go endpoint (400 MissingSessionID otherwise).
          "x-opencode-session": sessionId,
          // Go asks clients to identify themselves rather than look like a raw SDK.
          "user-agent": "bug-hunter/1.0",
        },
      }).chat(cfg.model);
    case "ollama":
      return createOpenAI({ apiKey: cfg.apiKey || "ollama", baseURL: cfg.baseUrl }).chat(cfg.model);
    case "openrouter":
    case "deepseek":
    case "openai-compatible":
      return createOpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseUrl }).chat(cfg.model);
  }
}
