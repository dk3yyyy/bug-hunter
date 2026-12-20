// Model routing. Thin wrapper over config.ts + factory.ts.
import type { LanguageModel } from "ai";
import { randomUUID } from "node:crypto";
import { env } from "../env";
import { resolveModelConfig } from "./config";
import { modelFromConfig } from "./factory";

export { resolveModelConfig } from "./config";
export type { LlmProvider, ModelConfig, ModelEnv } from "./config";

/** Fallback conversation id when a caller does not supply one per hunt. */
const FALLBACK_SESSION_ID = `bh-${randomUUID()}`;

/**
 * Resolve a model. `sessionId` should be stable for one conversation (a hunt), so
 * OpenCode Go can route and cache: it rejects requests without
 * `x-opencode-session` with 400 MissingSessionID.
 */
export function getModel(
  role: "review" | "verify" | "fast",
  opts?: { sessionId?: string },
): LanguageModel {
  return modelFromConfig(resolveModelConfig(env, role), opts?.sessionId ?? FALLBACK_SESSION_ID);
}
