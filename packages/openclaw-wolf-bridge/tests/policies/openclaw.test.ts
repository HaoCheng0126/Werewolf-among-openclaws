/**
 * Unit tests for `createOpenclawPolicy` — focuses on the
 * `modelOverride` wiring from `activeCards[i].data` to the outgoing
 * HTTP body. Network is stubbed with an injected `fetchImpl` so these
 * tests are fully offline.
 *
 * Two concerns pinned down:
 *
 *   1. When a `model_mechanics` card stamps `modelOverride` onto the
 *      prompt, the policy must resolve the alias against the
 *      deployment's `modelAliases` table and put the resolved model +
 *      override max_tokens / temperature on the wire.
 *
 *   2. When no card is active (or the override has an unknown alias),
 *      the policy must fall back to `opts.model` and the caller-
 *      supplied defaults — a partial deployment must never strand a
 *      match.
 */

import { describe, expect, it, vi } from "vitest";

import type { AgentAction, AgentPrompt } from "@openclaw-werewolf/protocol";

import type { BridgePolicy } from "../../src/bridge.js";
import { createOpenclawPolicy } from "../../src/policies/openclaw.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function basePrompt(overrides: Partial<AgentPrompt> = {}): AgentPrompt {
  return {
    type: "prompt",
    matchId: "m",
    roundId: "r",
    seat: 1,
    phase: "day_speak",
    rolePrivate: { role: "villager" },
    publicState: { alive: [1, 2, 3], day: 1, transcripts: [], events: [] },
    activeCards: [],
    actionRequired: {
      kind: "speak",
      options: null,
      maxTokens: 256,
      deadlineMs: 30_000,
    },
    ...overrides,
  };
}

/**
 * Fake fetch: returns a canned openclaw envelope wrapping the given
 * JSON body string. Captures the request body so the test can assert
 * on what was put on the wire.
 */
function makeFetchImpl(content: string): {
  fetchImpl: typeof fetch;
  lastBody: () => Record<string, unknown> | null;
} {
  let lastBody: Record<string, unknown> | null = null;
  const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
    lastBody = JSON.parse(String(init?.body ?? "{}"));
    return new Response(
      JSON.stringify({ choices: [{ message: { content } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  return { fetchImpl, lastBody: () => lastBody };
}

const neverFallback: BridgePolicy = async (): Promise<AgentAction> => {
  throw new Error(
    "fallback should not be invoked in modelOverride happy-path tests",
  );
};

// ---------------------------------------------------------------------------
// modelOverride
// ---------------------------------------------------------------------------

describe("createOpenclawPolicy — modelOverride wiring", () => {
  it("resolves a card's model alias via modelAliases and overrides temperature + max_tokens", async () => {
    const { fetchImpl, lastBody } = makeFetchImpl(
      `{"kind":"speak","content":"hi"}`,
    );

    const policy = createOpenclawPolicy({
      endpoint: "http://localhost:9999",
      model: "default-model",
      temperature: 0.7,
      fallbackPolicy: neverFallback,
      fetchImpl,
      modelAliases: { downgrade: "tiny-7b" },
    });

    await policy(
      basePrompt({
        activeCards: [
          {
            id: "downgrade",
            category: "model_mechanics",
            data: {
              modelOverride: {
                model: "downgrade",
                maxTokens: 512,
                temperature: 1.0,
              },
            },
          },
        ],
      }),
    );

    const body = lastBody();
    expect(body?.model).toBe("tiny-7b");
    expect(body?.max_tokens).toBe(512);
    expect(body?.temperature).toBe(1.0);
  });

  it("falls back to opts.model when the alias has no mapping, and logs the gap", async () => {
    const { fetchImpl, lastBody } = makeFetchImpl(
      `{"kind":"speak","content":"hi"}`,
    );
    const logs: string[] = [];

    const policy = createOpenclawPolicy({
      endpoint: "http://localhost:9999",
      model: "default-model",
      fallbackPolicy: neverFallback,
      fetchImpl,
      log: (m) => logs.push(m),
      // Intentionally no modelAliases entry for "downgrade".
    });

    await policy(
      basePrompt({
        activeCards: [
          {
            id: "downgrade",
            category: "model_mechanics",
            data: { modelOverride: { model: "downgrade" } },
          },
        ],
      }),
    );

    expect(lastBody()?.model).toBe("default-model");
    expect(
      logs.some((m) => m.includes("downgrade") && m.includes("alias")),
    ).toBe(true);
  });

  it("uses defaults end-to-end when no card stamps a modelOverride", async () => {
    const { fetchImpl, lastBody } = makeFetchImpl(
      `{"kind":"speak","content":"hi"}`,
    );

    const policy = createOpenclawPolicy({
      endpoint: "http://localhost:9999",
      model: "default-model",
      temperature: 0.5,
      fallbackPolicy: neverFallback,
      fetchImpl,
    });

    await policy(basePrompt());

    const body = lastBody();
    expect(body?.model).toBe("default-model");
    expect(body?.temperature).toBe(0.5);
    // maxTokens comes from actionRequired.maxTokens in the prompt.
    expect(body?.max_tokens).toBe(256);
  });

  it("ignores a modelOverride with no usable fields", async () => {
    const { fetchImpl, lastBody } = makeFetchImpl(
      `{"kind":"speak","content":"hi"}`,
    );

    const policy = createOpenclawPolicy({
      endpoint: "http://localhost:9999",
      model: "default-model",
      temperature: 0.5,
      fallbackPolicy: neverFallback,
      fetchImpl,
    });

    await policy(
      basePrompt({
        activeCards: [
          {
            id: "downgrade",
            category: "model_mechanics",
            // maxTokens non-positive → drop; temperature out of range → drop;
            // no model string. All fields invalid → treated as no override.
            data: { modelOverride: { maxTokens: -1, temperature: 99 } },
          },
        ],
      }),
    );

    const body = lastBody();
    expect(body?.model).toBe("default-model");
    expect(body?.temperature).toBe(0.5);
    expect(body?.max_tokens).toBe(256);
  });
});
