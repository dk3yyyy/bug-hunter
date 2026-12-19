// Structured-output helpers.
// Wraps the AI SDK's structured output (generateText + Output.object; the old
// generateObject is deprecated since SDK 7) with retry + one-shot JSON repair.
// OpenAI-compatible gateways that reject json_schema get the schema in the
// prompt and the same retry/repair/validation loop without Output.object.
// Never logs or includes API keys anywhere.

import { generateText, Output } from "ai";
import type { LanguageModel } from "ai";
import { z } from "zod";

const RETRY_MESSAGE_PATTERN = /429|503|overloaded|rate.?limit|too many/i;

/** True when an error is worth retrying (429 / 5xx / rate-limit / overloaded). */
export function isRetryable(err: unknown): boolean {
  const code = (err as { statusCode?: unknown } | null)?.statusCode;
  if (code === 429 || code === 500 || code === 502 || code === 503 || code === 504) return true;
  if (code === "429" || code === "500" || code === "502" || code === "503" || code === "504") return true;
  const message = (err as { message?: unknown } | null)?.message;
  if (typeof message === "string" && RETRY_MESSAGE_PATTERN.test(message)) {
    return true;
  }
  return false;
}

/**
 * Errors that no retry or "repair" call can fix: bad/missing key, no credit,
 * no access to the model, unknown model. Retrying or re-asking for JSON only
 * doubles the failed (and possibly billed) calls and hides the real cause.
 */
const FATAL_MESSAGE_PATTERN =
  /insufficient (account )?funds|payment required|billing|invalid (x-)?api[ -]?key|incorrect api key|api key not valid|unauthori[sz]ed|authentication|permission denied|forbidden|model .*(not found|does not exist)|no such model/i;

export function isFatalProviderError(err: unknown): boolean {
  const raw = (err as { statusCode?: unknown } | null)?.statusCode;
  const code = typeof raw === "string" ? Number(raw) : raw;
  if (code === 401 || code === 402 || code === 403 || code === 404) return true;
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === "string" && FATAL_MESSAGE_PATTERN.test(message) && !isRetryable(err);
}

/** True when the call was cut off by our own timeout (or another abort), even if wrapped. */
export function isTimeoutError(err: unknown, depth = 0): boolean {
  const e = err as { name?: unknown; cause?: unknown } | null;
  if (!e || depth > 3) return false;
  if (e.name === "TimeoutError" || e.name === "AbortError") return true;
  return isTimeoutError(e.cause, depth + 1);
}

export interface CallUsage {
  inputTokens: number;
  outputTokens: number;
  /** Cache-read input tokens (a subset of inputTokens), when the provider reports them. */
  cachedInputTokens?: number;
}

/**
 * Token usage from a result OR a failed-call error. AI SDK 5+ reports
 * inputTokens/outputTokens (+ inputTokenDetails.cacheReadTokens); SDK 4 used
 * promptTokens/completionTokens, still accepted. Errors such as
 * NoObjectGeneratedError carry the usage of the call that produced bad output,
 * which was still billed — it must count toward the monthly cap.
 */
export function usageFrom(source: unknown): CallUsage | null {
  const u = (source as { usage?: unknown } | null)?.usage as
    | {
        promptTokens?: unknown;
        completionTokens?: unknown;
        inputTokens?: unknown;
        outputTokens?: unknown;
        inputTokenDetails?: { cacheReadTokens?: unknown };
        cachedInputTokens?: unknown;
      }
    | undefined;
  if (!u || typeof u !== "object") return null;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const inputTokens = num(u.inputTokens) || num(u.promptTokens);
  const outputTokens = num(u.outputTokens) || num(u.completionTokens);
  const cached = num(u.inputTokenDetails?.cacheReadTokens) || num(u.cachedInputTokens);
  if (inputTokens + outputTokens <= 0) return null;
  return { inputTokens, outputTokens, ...(cached > 0 ? { cachedInputTokens: cached } : {}) };
}

/** Default per-call timeout when the caller does not pass one. */
export const DEFAULT_LLM_TIMEOUT_MS = 120_000;

/** Exponential backoff with jitter: `250 * 2^attempt + random(0..250)`, capped at 8000ms. */
export function backoffMs(attempt: number): number {
  const base = 250 * 2 ** attempt;
  return Math.min(base + Math.floor(Math.random() * 250), 8000);
}

/**
 * Extract the first balanced `{...}` JSON object from a string, preferring a
 * fenced ```json block when present. Returns null when nothing is found.
 */
function extractJsonObject(text: string): string | null {
  // Prefer a fenced code block (```json ... ``` or ``` ... ```).
  const fence = text.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
  const candidate = fence ? fence[1] : text;

  const start = candidate.indexOf("{");
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return candidate.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Extract a JSON object from raw model text and validate it against a schema.
 * Returns `{ ok: true, value }` on success, or `{ ok: false, error }`.
 */
export function repairJson<T>(
  schema: z.ZodType<T>,
  text: string,
): { ok: true; value: T } | { ok: false; error: string } {
  const json = extractJsonObject(text);
  if (json === null) {
    return { ok: false, error: "No JSON object found in the response" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    return { ok: false, error: `Invalid JSON: ${(err as Error).message}` };
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    return { ok: false, error: `Schema validation failed: ${result.error.message}` };
  }
  return { ok: true, value: result.data };
}

/**
 * Pull a short schema-validation message out of a failed generateObject error
 * (the AI SDK puts the Zod error on `cause`). Never includes model output text,
 * headers or keys; capped at 1,000 chars. Returns "" for non-validation errors.
 */
export function validationHint(err: unknown): string {
  if (!err || typeof err !== "object") return "";
  const cause = (err as { cause?: unknown }).cause;
  const pick = (e: unknown): string => {
    const m = (e as { message?: unknown } | null)?.message;
    return typeof m === "string" ? m : "";
  };
  const causeMsg = pick(cause);
  const ownMsg = pick(err);
  const msg = causeMsg || (/schema|valid|parse|json|type/i.test(ownMsg) ? ownMsg : "");
  if (!msg || isRetryable(err)) return "";
  return msg.slice(0, 1000);
}

/** Tiny local sleep; avoids importing a timers module in library code. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Generate a validated structured object from the model.
 *
 * Up to 3 attempts with structured output (`Output.object`), retrying retryable errors (429/5xx)
 * with exponential backoff. Only a malformed-output failure (schema/JSON) falls
 * back to one plain `generateText` call whose raw JSON is repaired with
 * `repairJson`. Auth/billing/unknown-model errors and timeouts are thrown as-is,
 * immediately. Every call has a hard timeout, and usage from failed attempts is
 * reported too. Never includes the API key or model output text in errors.
 */
export async function generateStructured<T>(opts: {
  model: LanguageModel;
  schema: z.ZodType<T>;
  system: string;
  prompt: string;
  label?: string;
  /** Hard per-call timeout in ms (default 120s). */
  timeoutMs?: number;
  /**
   * Use the provider's native JSON Schema structured output. Set false for
   * OpenAI-compatible gateways (DeepSeek, OpenRouter, Ollama, OpenCode Go, custom)
   * that reject `response_format: json_schema`; those get the schema in the prompt
   * and a validated JSON parse instead.
   */
  nativeStructuredOutput?: boolean;
  /** Called after every call that reports token usage — including failed ones. */
  onUsage?: (usage: CallUsage) => void;
}): Promise<T> {
  const { model, schema, system, prompt, label, onUsage } = opts;
  const nativeStructured = opts.nativeStructuredOutput !== false;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
  const maxAttempts = 3;
  let lastError: unknown = null;
  const report = (source: unknown): void => {
    const u = usageFrom(source);
    if (u && onUsage) onUsage(u);
  };
  const schemaPrompt =
    `\n\nReturn ONLY one valid JSON object matching this JSON Schema. No markdown, no prose.\n` +
    JSON.stringify(z.toJSONSchema(schema));
  const jsonPrompt = prompt + schemaPrompt;
  const timedOut = (): Error => {
    const e = new Error(
      `generateStructured${label ? ` (${label})` : ""}: model call timed out after ${Math.round(timeoutMs / 1000)}s`,
    );
    e.name = "LlmTimeoutError";
    return e;
  };

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const result = await generateText({
        model,
        ...(nativeStructured ? { output: Output.object({ schema }) } : {}),
        system,
        prompt: nativeStructured ? prompt : jsonPrompt,
        temperature: 0.1,
        maxOutputTokens: 8192,
        // One retry policy (ours, below), with errors we can read: the SDK's own
        // retries wrap the provider error in a RetryError and hide its status.
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(timeoutMs),
      });
      report(result);
      if (nativeStructured) return result.output as T;
      const parsed = repairJson(schema, result.text);
      if (parsed.ok) return parsed.value;
      lastError = new Error(parsed.error);
      break;
    } catch (err) {
      lastError = err;
      report(err);
      if (isTimeoutError(err)) throw timedOut();
      if (isRetryable(err)) {
        if (attempt < maxAttempts - 1) {
          await sleep(backoffMs(attempt));
          continue;
        }
        // Still rate-limited/overloaded after every retry: a repair call would
        // hit the same wall. Surface the provider's own error.
        throw err;
      }
      if (isFatalProviderError(err)) throw err;
      // Malformed output: fall through to the repair path.
      break;
    }
  }

  // One-shot repair: ask for raw JSON again, including the validation
  // error from the failed attempt, then parse + validate ourselves.
  try {
    const hint = validationHint(lastError);
    const result = await generateText({
      model,
      system,
      prompt: jsonPrompt + (hint ? `\n\nYour previous answer failed validation with this error; fix it:\n${hint}` : ""),
      temperature: 0,
      maxOutputTokens: 8192,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(timeoutMs),
    });
    report(result);
    const repaired = repairJson(schema, result.text);
    if (repaired.ok) return repaired.value;
    throw new Error(repaired.error);
  } catch (repairErr) {
    if (isTimeoutError(repairErr)) throw timedOut();
    if (isFatalProviderError(repairErr)) throw repairErr;
    const reason =
      repairErr instanceof Error && repairErr.message ? repairErr.message : "unknown reason";
    throw new Error(
      `generateStructured${label ? ` (${label})` : ""} failed after ${maxAttempts} attempts and one repair pass: ${reason}`,
    );
  }
}
