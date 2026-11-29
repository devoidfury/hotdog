import { describe, it, expect } from "bun:test";
import {
  shouldRetryLlmError,
  isRetryableHttpStatus,
  parseRetryAfterMs,
  resolveRetryDelayMs,
  hasQuotaSignal,
  isContextOverflowError,
  MAX_RETRY_AFTER_MS,
} from "@core/llm-client/retry.ts";
import { LlmError } from "@core/error.ts";

describe("shouldRetryLlmError", () => {
  it("retries transient http errors", () => {
    expect(shouldRetryLlmError(LlmError.Http("Service unavailable"), 1, 3)).toBe(true);
    expect(shouldRetryLlmError(LlmError.Http("Service unavailable"), 3, 3)).toBe(true);
  });

  it("retries timeout errors", () => {
    expect(shouldRetryLlmError(LlmError.Timeout("timed out"), 1, 3)).toBe(true);
  });

  it("does not retry cancelled errors", () => {
    expect(shouldRetryLlmError(LlmError.Cancelled("cancelled"), 1, 3)).toBe(false);
  });

  it("does not retry non-transient api errors", () => {
    expect(shouldRetryLlmError(LlmError.Api("Bad input"), 1, 3)).toBe(false);
  });

  it("does not retry on the final attempt, even for transient errors", () => {
    // maxRetries: 3 -> attempts 1..4; attempt 4 is final.
    expect(shouldRetryLlmError(LlmError.Http("fail"), 4, 3)).toBe(false);
  });

  it("negative maxRetries clamps to a single attempt", () => {
    expect(shouldRetryLlmError(LlmError.Http("fail"), 1, -1)).toBe(false);
    // And a hypothetical second attempt would also be rejected.
    expect(shouldRetryLlmError(LlmError.Http("fail"), 2, -1)).toBe(false);
  });

  it("never retries non-LlmError failures (callers classify first)", () => {
    expect(shouldRetryLlmError(new Error("socket hang up"), 1, 3)).toBe(false);
    expect(shouldRetryLlmError("boom", 1, 3)).toBe(false);
  });
});

describe("shouldRetryLlmError — api status retry", () => {
  it("retries on retryable HTTP status codes", () => {
    expect(shouldRetryLlmError(LlmError.Api("HTTP 500 (body: Internal Server Error)", 500), 1, 3)).toBe(true);
    expect(shouldRetryLlmError(LlmError.Api("HTTP 429 (body: Too Many Requests)", 429), 1, 3)).toBe(true);
  });

  it("does not retry on non-retryable HTTP status codes", () => {
    expect(shouldRetryLlmError(LlmError.Api("HTTP 301 (body: Moved Permanently)", 301), 1, 3)).toBe(false);
    expect(shouldRetryLlmError(LlmError.Api("HTTP 400 (body: Bad Request)", 400), 1, 3)).toBe(false);
  });

  it("retries on retryable status from the field, independent of the message", () => {
    expect(shouldRetryLlmError(LlmError.Api("upstream error", 503), 1, 3)).toBe(true);
    expect(shouldRetryLlmError(LlmError.Api("rate limited", 429), 1, 3)).toBe(true);
  });

  it("does not retry on non-retryable status from the field", () => {
    expect(shouldRetryLlmError(LlmError.Api("bad input", 400), 1, 3)).toBe(false);
  });

  it("the field is the only status; a contradictory or bare message never parses", () => {
    // Field says 400: the "HTTP 500" in the message text is never consulted.
    expect(shouldRetryLlmError(LlmError.Api("HTTP 500 (body: Internal Server Error)", 400), 1, 3)).toBe(false);
    // No field at all: never retried, whatever the message claims.
    expect(shouldRetryLlmError(LlmError.Api("HTTP 500 (body: Internal Server Error)"), 1, 3)).toBe(false);
  });
});

describe("parseRetryAfterMs", () => {
  it("parses the delta-seconds form", () => {
    expect(parseRetryAfterMs("2")).toBe(2000);
    expect(parseRetryAfterMs("0")).toBe(0);
    expect(parseRetryAfterMs(" 45 ")).toBe(45_000);
  });

  it("clamps to MAX_RETRY_AFTER_MS", () => {
    expect(parseRetryAfterMs("3600")).toBe(MAX_RETRY_AFTER_MS);
    // HTTP-date far in the future clamps too.
    expect(parseRetryAfterMs(new Date(Date.now() + 3_600_000).toUTCString())).toBe(MAX_RETRY_AFTER_MS);
  });

  it("parses the HTTP-date form relative to now", () => {
    const future = new Date(Date.now() + 5000);
    const ms = parseRetryAfterMs(future.toUTCString());
    expect(ms).not.toBeNull();
    expect(ms!).toBeGreaterThanOrEqual(4000);
    expect(ms!).toBeLessThanOrEqual(5000);
  });

  it("clamps a past HTTP-date to 0", () => {
    expect(parseRetryAfterMs(new Date(Date.now() - 60_000).toUTCString())).toBe(0);
  });

  it("returns null for absent or malformed values", () => {
    expect(parseRetryAfterMs(null)).toBeNull();
    expect(parseRetryAfterMs(undefined)).toBeNull();
    expect(parseRetryAfterMs("")).toBeNull();
    expect(parseRetryAfterMs("   ")).toBeNull();
    expect(parseRetryAfterMs("-5")).toBeNull();
    expect(parseRetryAfterMs("12.5")).toBeNull();
    expect(parseRetryAfterMs("soon")).toBeNull();
  });
});

describe("resolveRetryDelayMs", () => {
  it("uses the server hint when present", () => {
    const err = LlmError.Api("HTTP 429 (body: slow down)", 429, 750);
    expect(resolveRetryDelayMs(err, 1000)).toBe(750);
  });

  it("falls back to backoff when the hint is absent", () => {
    expect(resolveRetryDelayMs(LlmError.Api("HTTP 500 (body: boom)", 500), 2000)).toBe(2000);
    expect(resolveRetryDelayMs(LlmError.Http("reset"), 4000)).toBe(4000);
    expect(resolveRetryDelayMs(new Error("raw"), 8000)).toBe(8000);
  });

  it("a zero hint is honored, not treated as absent", () => {
    const err = LlmError.Api("HTTP 429 (body: go)", 429, 0);
    expect(resolveRetryDelayMs(err, 1000)).toBe(0);
  });

  it("caps both inputs: an unbounded ladder step or a hand-built hint cannot hang the loop", () => {
    expect(resolveRetryDelayMs(new Error("raw"), 120_000)).toBe(MAX_RETRY_AFTER_MS);
    // retryAfterMs set directly on an error bypasses parseRetryAfterMs's clamp.
    expect(resolveRetryDelayMs(LlmError.Api("HTTP 429 (body: forever)", 429, 86_400_000), 1000)).toBe(
      MAX_RETRY_AFTER_MS,
    );
  });
});

describe("isRetryableHttpStatus", () => {
  it("retries on 5xx server errors", () => {
    expect(isRetryableHttpStatus(500)).toBe(true);
    expect(isRetryableHttpStatus(502)).toBe(true);
    expect(isRetryableHttpStatus(503)).toBe(true);
    expect(isRetryableHttpStatus(599)).toBe(true);
  });

  it("retries on 429 rate limiting", () => {
    expect(isRetryableHttpStatus(429)).toBe(true);
  });

  it("does not retry on 3xx redirects", () => {
    expect(isRetryableHttpStatus(301)).toBe(false);
    expect(isRetryableHttpStatus(302)).toBe(false);
    expect(isRetryableHttpStatus(399)).toBe(false);
  });

  it("does not retry on 4xx client errors", () => {
    expect(isRetryableHttpStatus(400)).toBe(false);
    expect(isRetryableHttpStatus(401)).toBe(false);
    expect(isRetryableHttpStatus(403)).toBe(false);
    expect(isRetryableHttpStatus(404)).toBe(false);
  });

  it("does not retry on 2xx or 1xx", () => {
    expect(isRetryableHttpStatus(200)).toBe(false);
    expect(isRetryableHttpStatus(201)).toBe(false);
  });
});

describe("hasQuotaSignal", () => {
  it("matches documented codes in error.code / error.type", () => {
    expect(hasQuotaSignal(429, '{"error":{"code":"insufficient_quota","message":"Quota exceeded"}}')).toBe(true);
    expect(hasQuotaSignal(403, '{"error":{"type":"quota_exceeded"}}')).toBe(true);
    expect(hasQuotaSignal(429, '{"error":{"code":"INSUFFICIENT-QUOTA"}}')).toBe(true);
    expect(hasQuotaSignal(429, '{"error":{"code":"gpt-model:billing_quota_exceeded"}}')).toBe(true);
  });

  it("matches top-level code / type fields", () => {
    expect(hasQuotaSignal(403, '{"code":"quota_limit_reached"}')).toBe(true);
    expect(hasQuotaSignal(429, '{"type":"resource-exhausted"}')).toBe(true);
  });

  it("does not match a quota phrase outside the structured fields", () => {
    // The whole point: an ambiguous 429/403 is never falsely labeled.
    expect(hasQuotaSignal(429, '{"error":{"message":"your quota was exceeded, come back later"}}')).toBe(false);
    expect(hasQuotaSignal(429, "slow down insufficient_quota")).toBe(false);
  });

  it("only qualifies 429 and 403", () => {
    expect(hasQuotaSignal(400, '{"error":{"code":"insufficient_quota"}}')).toBe(false);
    expect(hasQuotaSignal(503, '{"error":{"code":"insufficient_quota"}}')).toBe(false);
  });
});

describe("shouldRetryLlmError — quota-exhausted", () => {
  it("never retries a quota-flagged 429 or 403", () => {
    const e429 = LlmError.Api("HTTP 429 (body: ...)", 429);
    e429.quotaExhausted = true;
    expect(shouldRetryLlmError(e429, 1, 5)).toBe(false);

    const e403 = LlmError.Api("HTTP 403 (body: ...)", 403);
    e403.quotaExhausted = true;
    expect(shouldRetryLlmError(e403, 1, 5)).toBe(false);
  });

  it("still retries a bare 429 throttle", () => {
    expect(shouldRetryLlmError(LlmError.Api("HTTP 429 (body: slow down)", 429), 1, 5)).toBe(true);
  });
});

describe("isContextOverflowError", () => {
  const api = (msg: string) => LlmError.Api(msg, 400);

  it("matches the local-backend overflow wordings", () => {
    // llama.cpp server
    expect(
      isContextOverflowError(api('HTTP 501 (body: {"error":"the request exceeds the available context size, try increasing it"})')),
    ).toBe(true);
    // vLLM / OpenRouter
    expect(
      isContextOverflowError(api("HTTP 400 (body: This model's maximum context length is 8192 tokens. However, you requested 9123 tokens.)")),
    ).toBe(true);
    // Ollama explicit overflow
    expect(
      isContextOverflowError(api("HTTP 400 (body: prompt too long; exceeded max context length by 1234 tokens)")),
    ).toBe(true);
    // LM Studio
    expect(
      isContextOverflowError(api("HTTP 400 (body: tokens to keep from the initial prompt is greater than the context length)")),
    ).toBe(true);
    // OpenAI
    expect(
      isContextOverflowError(api('HTTP 400 (body: {"error":{"message":"Your input exceeds the context window of this model"}})')),
    ).toBe(true);
    // Together / newer vLLM wording
    expect(
      isContextOverflowError(api("HTTP 400 (body: The input (265330 tokens) is longer than the model's context length (262144 tokens).)")),
    ).toBe(true);
  });

  it("does not match unrelated errors or non-api failures", () => {
    expect(isContextOverflowError(api("HTTP 400 (body: bad request)"))).toBe(false);
    expect(isContextOverflowError(LlmError.Timeout("Chat request timed out after 600s"))).toBe(false);
    // Raw errors are the caller's to classify first; never string-matched.
    expect(isContextOverflowError(new Error("maximum context length is 8 tokens"))).toBe(false);
  });

  it("never burns transport retries on an overflow (even a 5xx-shaped one)", () => {
    const e = LlmError.Api('HTTP 500 (body: {"error":"the request exceeds the available context size, try increasing it"})', 500);
    expect(shouldRetryLlmError(e, 1, 5)).toBe(false);
  });
});
