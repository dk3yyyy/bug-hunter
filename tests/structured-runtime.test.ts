// generateStructured against the REAL AI SDK (v7) with its mock model — no
// network. Pins the behaviours the review asked for: usage is counted (including
// from failed attempts), malformed output gets exactly one repair call, auth and
// billing errors are thrown immediately (no repair), and a hung call times out.
import { describe, expect, it } from "vitest";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { generateStructured, isFatalProviderError, usageFrom } from "../src/llm/structured";
import { supportsNativeStructuredOutput } from "../src/llm/config";

const schema = z.object({ count: z.number() });

function textResult(text: string, input = 100, output = 20) {
  return {
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop" as const, raw: "stop" },
    usage: {
      inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: output, text: output, reasoning: 0 },
    },
    warnings: [],
  };
}

function call(model: MockLanguageModelV4, timeoutMs?: number) {
  const usage: Array<{ inputTokens: number; outputTokens: number }> = [];
  const promise = generateStructured({
    model,
    schema,
    system: "sys",
    prompt: "give me a count",
    label: "test",
    ...(timeoutMs ? { timeoutMs } : {}),
    onUsage: (u) => usage.push(u),
  });
  return { promise, usage };
}

describe("generateStructured (AI SDK v7 runtime)", () => {
  it("returns the validated object and reports usage", async () => {
    const model = new MockLanguageModelV4({ doGenerate: textResult('{"count": 3}') });
    const { promise, usage } = call(model);
    expect(await promise).toEqual({ count: 3 });
    expect(usage).toEqual([{ inputTokens: 100, outputTokens: 20 }]);
    // maxOutputTokens reaches the provider (v4's maxTokens was silently dropped).
    expect(model.doGenerateCalls[0].maxOutputTokens).toBe(8192);
  });

  it("prompts for JSON instead of native json_schema for OpenAI-compatible providers", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: textResult('```json\n{"count": 7}\n```', 100, 20),
    });
    const usage: Array<{ inputTokens: number; outputTokens: number }> = [];
    const out = await generateStructured({
      model,
      schema,
      system: "sys",
      prompt: "give me a count",
      nativeStructuredOutput: false,
      onUsage: (u) => usage.push(u),
    });
    expect(out).toEqual({ count: 7 });
    expect(model.doGenerateCalls).toHaveLength(1);
    // Nothing that DeepSeek would reject as response_format json_schema.
    expect(model.doGenerateCalls[0].responseFormat).toBeUndefined();
    const sent = JSON.stringify(model.doGenerateCalls[0].prompt);
    expect(sent).toContain("JSON Schema");
    expect(sent).toContain("additionalProperties");
    expect(usage).toEqual([{ inputTokens: 100, outputTokens: 20 }]);
  });

  it("repairs malformed prompt-only JSON once and counts both calls", async () => {
    const m2 = new MockLanguageModelV4({
      doGenerate: [textResult('{"count": "three"}', 100, 20), textResult('{"count": 3}', 120, 10)],
    });
    const usage: Array<{ inputTokens: number; outputTokens: number }> = [];
    const out = await generateStructured({
      model: m2,
      schema,
      system: "sys",
      prompt: "give me a count",
      nativeStructuredOutput: false,
      onUsage: (u) => usage.push(u),
    });
    expect(out).toEqual({ count: 3 });
    expect(m2.doGenerateCalls).toHaveLength(2);
    expect(JSON.stringify(m2.doGenerateCalls[1].prompt)).toContain("failed validation");
    expect(usage.reduce((a, u) => a + u.inputTokens + u.outputTokens, 0)).toBe(250);
  });

  it("repairs malformed output once and counts BOTH calls' tokens", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [textResult('{"count": "three"}', 100, 20), textResult('{"count": 3}', 120, 10)],
    });
    const { promise, usage } = call(model);
    expect(await promise).toEqual({ count: 3 });
    expect(model.doGenerateCalls).toHaveLength(2);
    const total = usage.reduce((a, u) => a + u.inputTokens + u.outputTokens, 0);
    expect(total).toBe(250);
  });

  it("throws a provider auth error immediately, without a repair call", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new APICallError({
          message: "Invalid API key",
          url: "https://api.example.com/v1/chat",
          requestBodyValues: {},
          statusCode: 401,
        });
      },
    });
    const { promise } = call(model);
    await expect(promise).rejects.toMatchObject({ statusCode: 401 });
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it("times out a hung call instead of holding the queue forever", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: (opts) =>
        new Promise((_resolve, reject) => {
          opts.abortSignal?.addEventListener("abort", () => reject(opts.abortSignal?.reason));
        }),
    });
    const { promise } = call(model, 50);
    await expect(promise).rejects.toMatchObject({ name: "LlmTimeoutError" });
  });
});

describe("error classification", () => {
  it("uses native structured output only for providers whose SDK supports json_schema", () => {
    for (const p of ["google", "openai", "anthropic"] as const) expect(supportsNativeStructuredOutput(p)).toBe(true);
    for (const p of ["deepseek", "openrouter", "opencode", "ollama", "openai-compatible"] as const)
      expect(supportsNativeStructuredOutput(p)).toBe(false);
  });

  it("treats 401/402/403/404 and billing text as fatal, 429 as not", () => {
    expect(isFatalProviderError({ statusCode: 401 })).toBe(true);
    expect(isFatalProviderError({ statusCode: 402 })).toBe(true);
    expect(isFatalProviderError(new Error("Insufficient account funds"))).toBe(true);
    expect(isFatalProviderError({ statusCode: 429, message: "quota exceeded, retry" })).toBe(false);
    expect(isFatalProviderError(new Error("No object generated: schema mismatch"))).toBe(false);
  });

  it("reads usage in both SDK shapes, including cache reads", () => {
    expect(usageFrom({ usage: { promptTokens: 5, completionTokens: 2 } })).toEqual({
      inputTokens: 5,
      outputTokens: 2,
    });
    expect(
      usageFrom({ usage: { inputTokens: 10, outputTokens: 3, inputTokenDetails: { cacheReadTokens: 4 } } }),
    ).toEqual({ inputTokens: 10, outputTokens: 3, cachedInputTokens: 4 });
    expect(usageFrom({})).toBeNull();
  });
});
