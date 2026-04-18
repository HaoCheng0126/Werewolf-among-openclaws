/**
 * Unit tests for the LLM-output → `AgentAction` parser.
 *
 * The parser has three independent responsibilities that all need
 * dedicated coverage:
 *
 *   1. `extractJsonBlock` — peel JSON out of arbitrary prose / markdown.
 *   2. `parseAction` — validate and constrain the extracted object
 *      against the current prompt's `actionRequired`.
 *   3. `synthesizeFallbackAction` — pick a deterministic legal default
 *      when no signal can be recovered.
 *
 * Every fallback path in `parseAction` must report a structured
 * `reason` — this is what lets the bridge log exactly *why* the LLM
 * turn was thrown away, so the tests assert on that discriminant too.
 */

import { describe, expect, it } from "vitest";

import type { AgentPrompt } from "@openclaw-werewolf/protocol";

import {
  applyAutonomyGate,
  extractJsonBlock,
  parseAction,
  synthesizeFallbackAction,
} from "../src/action-parse.js";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

function basePrompt(overrides: Partial<AgentPrompt> = {}): AgentPrompt {
  const base: AgentPrompt = {
    type: "prompt",
    matchId: "match-test",
    roundId: "round-1",
    seat: 3,
    phase: "day_vote",
    rolePrivate: { role: "villager" },
    publicState: {
      alive: [1, 2, 3, 4, 5],
      day: 1,
      transcripts: [],
      events: [],
    },
    activeCards: [],
    actionRequired: {
      kind: "vote",
      options: [2, 4, 5],
      maxTokens: 128,
      deadlineMs: 20_000,
    },
  };
  return { ...base, ...overrides };
}

/**
 * Fixed-output RNG so target-fallback picks are deterministic. The
 * default `Math.random` would make pick_target fallback assertions
 * flaky.
 */
function fixedRand(value: number): () => number {
  return () => value;
}

// ---------------------------------------------------------------------------
// extractJsonBlock
// ---------------------------------------------------------------------------

describe("extractJsonBlock", () => {
  it("returns trimmed input when it is already a bare JSON object", () => {
    expect(extractJsonBlock(`  {"kind":"noop"}  `)).toBe(`{"kind":"noop"}`);
  });

  it("returns null on empty / whitespace input", () => {
    expect(extractJsonBlock("")).toBeNull();
    expect(extractJsonBlock("   \n\t ")).toBeNull();
  });

  it("returns null when there is no `{` anywhere", () => {
    expect(extractJsonBlock("sorry I cannot comply")).toBeNull();
  });

  it("extracts JSON from a ```json fenced code block", () => {
    const raw = "Sure!\n```json\n{\"kind\":\"vote\",\"target\":4}\n```\nDone.";
    expect(extractJsonBlock(raw)).toBe(`{"kind":"vote","target":4}`);
  });

  it("extracts JSON from an unlabeled ``` fence", () => {
    const raw = "Here:\n```\n{\"kind\":\"noop\"}\n```";
    expect(extractJsonBlock(raw)).toBe(`{"kind":"noop"}`);
  });

  it("recovers JSON from free-form prose with a trailing object", () => {
    const raw = "Sure! Here is my choice: {\"kind\":\"vote\",\"target\":2}";
    expect(extractJsonBlock(raw)).toBe(`{"kind":"vote","target":2}`);
  });

  it("respects string literals so inner braces do not confuse matching", () => {
    const raw = `{"kind":"speak","content":"I heard }{ noise"}`;
    expect(extractJsonBlock(raw)).toBe(raw);
  });

  it("respects escape sequences inside strings", () => {
    const raw = `{"kind":"speak","content":"quote: \\" and brace }"}`;
    expect(extractJsonBlock(raw)).toBe(raw);
  });

  it("handles nested objects and returns the outermost balanced slice", () => {
    const raw = `{"kind":"speak","content":"nested","meta":{"a":{"b":1}}}`;
    expect(extractJsonBlock(raw)).toBe(raw);
  });

  it("returns null when braces are unbalanced", () => {
    expect(extractJsonBlock(`{"kind":"noop"`)).toBeNull();
  });

  it("drops trailing prose after a balanced object", () => {
    const raw = `{"kind":"noop"} then the model kept yapping`;
    // The first-brace path triggers because the trimmed string does
    // not end in `}`. It should slice exactly to the matching brace.
    expect(extractJsonBlock(raw)).toBe(`{"kind":"noop"}`);
  });
});

// ---------------------------------------------------------------------------
// parseAction — happy paths
// ---------------------------------------------------------------------------

describe("parseAction — success cases", () => {
  it("accepts a bare JSON vote with a legal target", () => {
    const result = parseAction(
      `{"kind":"vote","target":4,"reasoning":"suspicious"}`,
      basePrompt(),
    );
    expect(result.ok).toBe(true);
    expect(result.action).toEqual({
      kind: "vote",
      target: 4,
      reasoning: "suspicious",
    });
  });

  it("accepts a vote with `target: null` (abstain)", () => {
    const result = parseAction(
      `{"kind":"vote","target":null}`,
      basePrompt(),
    );
    expect(result.ok).toBe(true);
    expect(result.action).toEqual({ kind: "vote", target: null });
  });

  it("accepts JSON wrapped in a markdown fence", () => {
    const raw = "```json\n{\"kind\":\"vote\",\"target\":2}\n```";
    const result = parseAction(raw, basePrompt());
    expect(result.ok).toBe(true);
    expect(result.action).toEqual({ kind: "vote", target: 2 });
  });

  it("accepts JSON buried in prose", () => {
    const raw =
      "I think seat 5 is the wolf. {\"kind\":\"vote\",\"target\":5} final answer";
    const result = parseAction(raw, basePrompt());
    expect(result.ok).toBe(true);
    expect(result.action).toEqual({ kind: "vote", target: 5 });
  });

  it("accepts a speak action with arbitrary content", () => {
    const result = parseAction(
      `{"kind":"speak","content":"hello everyone"}`,
      basePrompt({
        phase: "day_speak",
        actionRequired: {
          kind: "speak",
          options: null,
          maxTokens: 256,
          deadlineMs: 30_000,
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.action).toEqual({
      kind: "speak",
      content: "hello everyone",
    });
  });

  it("accepts a pick_target action with a legal target", () => {
    const result = parseAction(
      `{"kind":"pick_target","target":4}`,
      basePrompt({
        phase: "night_wolves",
        rolePrivate: { role: "werewolf", teammates: [] },
        actionRequired: {
          kind: "pick_target",
          options: [2, 4, 5],
          maxTokens: 64,
          deadlineMs: 15_000,
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.action).toEqual({ kind: "pick_target", target: 4 });
  });

  it("accepts a use_potion action with target null", () => {
    const result = parseAction(
      `{"kind":"use_potion","potion":"none","target":null}`,
      basePrompt({
        phase: "night_witch",
        rolePrivate: {
          role: "witch",
          healUsed: false,
          poisonUsed: false,
        },
        actionRequired: {
          kind: "use_potion",
          options: [1, 2, 4],
          maxTokens: 64,
          deadlineMs: 15_000,
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.action).toEqual({
      kind: "use_potion",
      potion: "none",
      target: null,
    });
  });

  it("accepts a noop action", () => {
    const result = parseAction(
      `{"kind":"noop"}`,
      basePrompt({
        phase: "day_reveal",
        actionRequired: {
          kind: "noop",
          options: null,
          maxTokens: 16,
          deadlineMs: 5_000,
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.action).toEqual({ kind: "noop" });
  });
});

// ---------------------------------------------------------------------------
// parseAction — failure cases (each reason must be reachable)
// ---------------------------------------------------------------------------

describe("parseAction — failure cases", () => {
  it("falls back on empty response with reason=empty-response", () => {
    const result = parseAction("   ", basePrompt(), fixedRand(0));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("empty-response");
    expect(result.action.kind).toBe("vote");
  });

  it("falls back with reason=no-json-found when there is no `{`", () => {
    const result = parseAction(
      "sorry, I refuse",
      basePrompt(),
      fixedRand(0),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("no-json-found");
    expect(result.detail).toBe("sorry, I refuse");
  });

  it("falls back with reason=invalid-json on malformed braces", () => {
    // extractJsonBlock returns a candidate, JSON.parse then fails.
    const result = parseAction(
      `{"kind": "vote", "target": }`,
      basePrompt(),
      fixedRand(0),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid-json");
  });

  it("falls back with reason=schema-mismatch on unknown kind", () => {
    const result = parseAction(
      `{"kind":"dance","content":"shimmy"}`,
      basePrompt(),
      fixedRand(0),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("schema-mismatch");
  });

  it("falls back with reason=schema-mismatch when required fields are missing", () => {
    // `vote` requires `target`; missing it should hit the schema path.
    const result = parseAction(
      `{"kind":"vote"}`,
      basePrompt(),
      fixedRand(0),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("schema-mismatch");
  });

  it("falls back with reason=kind-mismatch when the LLM picks the wrong action", () => {
    // Prompt asks for a vote; model answers with a speak.
    const result = parseAction(
      `{"kind":"speak","content":"anyone else?"}`,
      basePrompt(),
      fixedRand(0),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("kind-mismatch");
    expect(result.detail).toContain("wanted=vote");
    expect(result.detail).toContain("got=speak");
  });

  it("falls back with reason=illegal-target when target is outside options", () => {
    // Options are [2,4,5]; the model picks 9.
    const result = parseAction(
      `{"kind":"vote","target":9}`,
      basePrompt(),
      fixedRand(0),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("illegal-target");
    expect(result.detail).toContain("target=9");
  });

  it("does not penalise `target: null` even when options are present", () => {
    // Abstention is always legal for votes.
    const result = parseAction(
      `{"kind":"vote","target":null}`,
      basePrompt(),
    );
    expect(result.ok).toBe(true);
  });

  it("fallback action for a vote is drawn from the legal options list", () => {
    // fixedRand(0) → first option; fixedRand(0.99) → last option.
    const first = parseAction("garbage", basePrompt(), fixedRand(0));
    const last = parseAction("garbage", basePrompt(), fixedRand(0.99));
    expect(first.ok).toBe(false);
    expect(last.ok).toBe(false);
    if (first.ok || last.ok) return;
    expect(first.action).toEqual({ kind: "vote", target: 2 });
    expect(last.action).toEqual({ kind: "vote", target: 5 });
  });

  it("fallback for speak produces a short deterministic string", () => {
    const result = parseAction(
      "",
      basePrompt({
        phase: "day_speak",
        actionRequired: {
          kind: "speak",
          options: null,
          maxTokens: 256,
          deadlineMs: 30_000,
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.action.kind).toBe("speak");
    if (result.action.kind !== "speak") return;
    expect(result.action.content).toContain("seat 3");
    expect(result.action.content).toContain("day 1");
  });
});

// ---------------------------------------------------------------------------
// synthesizeFallbackAction — exported for reuse by the bridge
// ---------------------------------------------------------------------------

describe("synthesizeFallbackAction", () => {
  it("returns a legal vote with target null when options are empty", () => {
    const action = synthesizeFallbackAction(
      basePrompt({
        actionRequired: {
          kind: "vote",
          options: [],
          maxTokens: 128,
          deadlineMs: 20_000,
        },
      }),
      fixedRand(0),
    );
    expect(action).toEqual({ kind: "vote", target: null });
  });

  it("returns a pick_target from the options list when possible", () => {
    const action = synthesizeFallbackAction(
      basePrompt({
        phase: "night_wolves",
        rolePrivate: { role: "werewolf", teammates: [] },
        actionRequired: {
          kind: "pick_target",
          options: [2, 4, 6],
          maxTokens: 64,
          deadlineMs: 15_000,
        },
      }),
      fixedRand(0.5),
    );
    expect(action.kind).toBe("pick_target");
    if (action.kind !== "pick_target") return;
    expect([2, 4, 6]).toContain(action.target);
  });

  it("falls back to the seat itself when pick_target has no options", () => {
    const action = synthesizeFallbackAction(
      basePrompt({
        seat: 7,
        phase: "hunter_shot",
        rolePrivate: { role: "hunter" },
        actionRequired: {
          kind: "pick_target",
          options: [],
          maxTokens: 64,
          deadlineMs: 15_000,
        },
      }),
      fixedRand(0),
    );
    expect(action).toEqual({ kind: "pick_target", target: 7 });
  });

  it("always declines potions in the witch fallback", () => {
    const action = synthesizeFallbackAction(
      basePrompt({
        phase: "night_witch",
        rolePrivate: {
          role: "witch",
          healUsed: false,
          poisonUsed: false,
          tonightDeathTarget: 4,
        },
        actionRequired: {
          kind: "use_potion",
          options: [1, 2, 4],
          maxTokens: 64,
          deadlineMs: 15_000,
        },
      }),
      fixedRand(0),
    );
    expect(action).toEqual({
      kind: "use_potion",
      potion: "none",
      target: null,
    });
  });

  it("returns a bare noop when asked for noop", () => {
    const action = synthesizeFallbackAction(
      basePrompt({
        phase: "day_reveal",
        actionRequired: {
          kind: "noop",
          options: null,
          maxTokens: 16,
          deadlineMs: 5_000,
        },
      }),
      fixedRand(0),
    );
    expect(action).toEqual({ kind: "noop" });
  });
});

// ---------------------------------------------------------------------------
// applyAutonomyGate — decision 1.A front-line enforcement
// ---------------------------------------------------------------------------

describe("applyAutonomyGate", () => {
  it("passes non-role-power actions through unchanged", () => {
    // A word_limit (interference) card with autonomy=off must NOT mute
    // a speech. Interference/model_mechanics cards are informational
    // for the gate — only role_power cards cause rewrites here.
    const result = applyAutonomyGate(
      { kind: "speak", content: "hello table" },
      basePrompt({
        activeCards: [
          {
            id: "word_limit",
            category: "interference",
            data: { autonomy: "off" },
          },
        ],
        actionRequired: {
          kind: "speak",
          options: null,
          maxTokens: 256,
          deadlineMs: 20_000,
        },
      }),
    );
    expect(result.outcome).toBe("passthrough");
    expect(result.action).toEqual({ kind: "speak", content: "hello table" });
    expect(result.trigger).toBeUndefined();
  });

  it("passes actions through when no role_power card is autonomy=off", () => {
    // A role_power card that is autonomy=on must not trigger the gate.
    const result = applyAutonomyGate(
      { kind: "pick_target", target: 4 },
      basePrompt({
        activeCards: [
          {
            id: "wolf_claw",
            category: "role_power",
            data: { autonomy: "on" },
          },
        ],
        actionRequired: {
          kind: "pick_target",
          options: [2, 4],
          maxTokens: 64,
          deadlineMs: 15_000,
        },
      }),
    );
    expect(result.outcome).toBe("passthrough");
    expect(result.action).toEqual({ kind: "pick_target", target: 4 });
  });

  it("neutralizes pick_target to noop when a role_power card is autonomy=off", () => {
    // wolf_claw off → emit noop so the engine sees an explicit abstain
    // marker. Decision 1.B will teach the engine to treat this as "no
    // wolf kill"; until then the engine's fallback picks a random
    // living non-wolf, which is the known limitation documented in
    // applyAutonomyGate's JSDoc.
    const result = applyAutonomyGate(
      { kind: "pick_target", target: 4 },
      basePrompt({
        activeCards: [
          {
            id: "wolf_claw",
            category: "role_power",
            data: { autonomy: "off" },
          },
        ],
        actionRequired: {
          kind: "pick_target",
          options: [2, 4],
          maxTokens: 64,
          deadlineMs: 15_000,
        },
      }),
    );
    expect(result.outcome).toBe("neutralized");
    expect(result.action).toEqual({ kind: "noop" });
    expect(result.trigger?.cardId).toBe("wolf_claw");
    expect(result.trigger?.originalKind).toBe("pick_target");
  });

  it("neutralizes use_potion to potion=none when the witch card is autonomy=off", () => {
    const result = applyAutonomyGate(
      { kind: "use_potion", potion: "poison", target: 5 },
      basePrompt({
        activeCards: [
          {
            id: "witch_poison",
            category: "role_power",
            data: { autonomy: "off" },
          },
        ],
        actionRequired: {
          kind: "use_potion",
          options: null,
          maxTokens: 64,
          deadlineMs: 15_000,
        },
      }),
    );
    expect(result.outcome).toBe("neutralized");
    expect(result.action).toEqual({
      kind: "use_potion",
      potion: "none",
      target: null,
    });
    expect(result.trigger?.cardId).toBe("witch_poison");
  });

  it("ignores malformed autonomy stamps", () => {
    // `autonomy: "maybe"` is not a legal mode and must be treated as
    // "no opinion" — same as an absent stamp.
    const result = applyAutonomyGate(
      { kind: "pick_target", target: 4 },
      basePrompt({
        activeCards: [
          {
            id: "wolf_claw",
            category: "role_power",
            data: { autonomy: "maybe" as unknown as "on" },
          },
        ],
        actionRequired: {
          kind: "pick_target",
          options: [2, 4],
          maxTokens: 64,
          deadlineMs: 15_000,
        },
      }),
    );
    expect(result.outcome).toBe("passthrough");
  });

  it("fires on the first role_power card that is autonomy=off even when other cards are on", () => {
    // When a seat somehow carries two role_power cards (future
    // double-role experiments), one off is enough to trip the gate.
    const result = applyAutonomyGate(
      { kind: "pick_target", target: 4 },
      basePrompt({
        activeCards: [
          {
            id: "seer_check",
            category: "role_power",
            data: { autonomy: "on" },
          },
          {
            id: "hunter_shot",
            category: "role_power",
            data: { autonomy: "off" },
          },
        ],
        actionRequired: {
          kind: "pick_target",
          options: [2, 4],
          maxTokens: 64,
          deadlineMs: 15_000,
        },
      }),
    );
    expect(result.outcome).toBe("neutralized");
    expect(result.trigger?.cardId).toBe("hunter_shot");
  });

  it("passes speak/vote/noop through even when role_power is autonomy=off", () => {
    // A wolf whose wolf_claw is off must still speak and vote during
    // the day. The gate only neutralizes role-power-shaped actions.
    const prompt = basePrompt({
      activeCards: [
        {
          id: "wolf_claw",
          category: "role_power",
          data: { autonomy: "off" },
        },
      ],
    });
    for (const action of [
      { kind: "speak" as const, content: "still speaking" },
      { kind: "vote" as const, target: 4 },
      { kind: "noop" as const },
    ]) {
      const result = applyAutonomyGate(action, prompt);
      expect(result.outcome).toBe("passthrough");
    }
  });
});
