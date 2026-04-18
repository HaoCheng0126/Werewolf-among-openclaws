/**
 * Unit tests for `renderPrompt` — the pure `AgentPrompt → OpenAI
 * messages[]` translator.
 *
 * These tests pin down the wording contract between the bridge and the
 * LLM. If any of these assertions change, the change must be
 * intentional — the action parser on the return path and the mock
 * openclaw server both rely on specific pieces of this output
 * (especially the action trailer).
 */

import { describe, expect, it } from "vitest";

import type { AgentPrompt } from "@openclaw-werewolf/protocol";

import { renderPrompt } from "../src/prompt-render.js";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

/**
 * Build a baseline `AgentPrompt` that is obviously legal under the
 * shared Zod schema. Tests pass `overrides` to twist whichever field
 * they care about without re-declaring the 15-field object each time.
 */
function basePrompt(overrides: Partial<AgentPrompt> = {}): AgentPrompt {
  const base: AgentPrompt = {
    type: "prompt",
    matchId: "match-test",
    roundId: "round-1",
    seat: 3,
    phase: "day_speak",
    rolePrivate: { role: "villager" },
    publicState: {
      alive: [1, 2, 3, 4, 5],
      day: 1,
      transcripts: [],
      events: [],
    },
    activeCards: [],
    actionRequired: {
      kind: "speak",
      options: null,
      maxTokens: 256,
      deadlineMs: 30_000,
    },
  };
  return { ...base, ...overrides };
}

// ---------------------------------------------------------------------------
// Output shape
// ---------------------------------------------------------------------------

describe("renderPrompt — output shape", () => {
  it("emits exactly two messages: system then user", () => {
    const { messages } = renderPrompt(basePrompt());
    expect(messages).toHaveLength(2);
    expect(messages[0]?.role).toBe("system");
    expect(messages[1]?.role).toBe("user");
  });

  it("exposes the action trailer as a side-output", () => {
    const { actionTrailer, messages } = renderPrompt(basePrompt());
    expect(actionTrailer).toMatch(/^\(System: action=/);
    // The user message always ends with the trailer verbatim.
    expect(messages[1]?.content.endsWith(actionTrailer)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// System message
// ---------------------------------------------------------------------------

describe("renderPrompt — system message", () => {
  it("pins the LLM to the seat number and role", () => {
    const { messages } = renderPrompt(
      basePrompt({ seat: 7, rolePrivate: { role: "werewolf", teammates: [2] } }),
    );
    const system = messages[0]?.content ?? "";
    expect(system).toContain("seat 7");
    expect(system).toContain(`"werewolf"`);
  });

  it("demands a single JSON object with no markdown fences", () => {
    const { messages } = renderPrompt(basePrompt());
    const system = messages[0]?.content ?? "";
    expect(system).toContain("single JSON object");
    expect(system).toContain("No markdown fences");
  });

  it("includes the per-kind response format for `speak`", () => {
    const { messages } = renderPrompt(basePrompt());
    const system = messages[0]?.content ?? "";
    expect(system).toContain(`"kind":"speak"`);
    expect(system).toContain(`"content":`);
  });

  it("includes the per-kind response format for `vote`", () => {
    const { messages } = renderPrompt(
      basePrompt({
        phase: "day_vote",
        actionRequired: {
          kind: "vote",
          options: [2, 4, 6],
          maxTokens: 128,
          deadlineMs: 20_000,
        },
      }),
    );
    const system = messages[0]?.content ?? "";
    expect(system).toContain(`"kind":"vote"`);
    expect(system).toContain(`"target":`);
  });

  it("includes the per-kind response format for `use_potion`", () => {
    const { messages } = renderPrompt(
      basePrompt({
        phase: "night_witch",
        rolePrivate: {
          role: "witch",
          healUsed: false,
          poisonUsed: false,
          tonightDeathTarget: 5,
        },
        actionRequired: {
          kind: "use_potion",
          options: [1, 2, 4],
          maxTokens: 128,
          deadlineMs: 20_000,
        },
      }),
    );
    const system = messages[0]?.content ?? "";
    expect(system).toContain(`"kind":"use_potion"`);
    expect(system).toContain(`"potion":`);
  });
});

// ---------------------------------------------------------------------------
// User message sections
// ---------------------------------------------------------------------------

describe("renderPrompt — user message", () => {
  it("lists living seats as a comma-separated `seat N` sequence", () => {
    const { messages } = renderPrompt(
      basePrompt({ publicState: { alive: [2, 5, 8], day: 2, transcripts: [], events: [] } }),
    );
    const user = messages[1]?.content ?? "";
    expect(user).toContain("## Living seats");
    expect(user).toContain("seat 2, seat 5, seat 8");
  });

  it("omits the private-knowledge section entirely for villagers", () => {
    const { messages } = renderPrompt(basePrompt());
    const user = messages[1]?.content ?? "";
    expect(user).not.toContain("## Private knowledge");
  });

  it("lists werewolf teammates when there is more than one wolf", () => {
    const { messages } = renderPrompt(
      basePrompt({
        rolePrivate: { role: "werewolf", teammates: [4, 9] },
      }),
    );
    const user = messages[1]?.content ?? "";
    expect(user).toContain("## Private knowledge");
    expect(user).toContain("seats: 4, 9");
  });

  it("tells a lonely wolf they are alone", () => {
    const { messages } = renderPrompt(
      basePrompt({ rolePrivate: { role: "werewolf", teammates: [] } }),
    );
    const user = messages[1]?.content ?? "";
    expect(user).toContain("only werewolf");
  });

  it("renders seer past divinations with WEREWOLF / not a werewolf labels", () => {
    const { messages } = renderPrompt(
      basePrompt({
        rolePrivate: {
          role: "seer",
          checks: [
            { round: 0, seat: 2, isWerewolf: true },
            { round: 1, seat: 7, isWerewolf: false },
          ],
        },
      }),
    );
    const user = messages[1]?.content ?? "";
    expect(user).toContain("night 0: seat 2 → WEREWOLF");
    expect(user).toContain("night 1: seat 7 → not a werewolf");
  });

  it("tells a fresh seer they have not divined anyone", () => {
    const { messages } = renderPrompt(
      basePrompt({ rolePrivate: { role: "seer", checks: [] } }),
    );
    const user = messages[1]?.content ?? "";
    expect(user).toContain("not divined anyone");
  });

  it("surfaces the witch's potion status and tonight's kill target", () => {
    const { messages } = renderPrompt(
      basePrompt({
        phase: "night_witch",
        rolePrivate: {
          role: "witch",
          healUsed: false,
          poisonUsed: true,
          tonightDeathTarget: 6,
        },
      }),
    );
    const user = messages[1]?.content ?? "";
    expect(user).toContain("Heal potion: available");
    expect(user).toContain("Poison potion: USED");
    expect(user).toContain("seat 6");
  });

  it("omits the tonight-kill line for the witch when no one is dying", () => {
    const { messages } = renderPrompt(
      basePrompt({
        phase: "night_witch",
        rolePrivate: {
          role: "witch",
          healUsed: false,
          poisonUsed: false,
        },
      }),
    );
    const user = messages[1]?.content ?? "";
    expect(user).toContain("## Private knowledge");
    expect(user).not.toMatch(/Tonight's wolf kill target/);
  });

  it("renders public events with terse scalar payload hints", () => {
    const { messages } = renderPrompt(
      basePrompt({
        publicState: {
          alive: [1, 2, 3],
          day: 1,
          transcripts: [],
          events: [
            {
              round: 1,
              kind: "night_death",
              payload: { victim: 5, method: "fang", extra: { nested: true } },
            },
          ],
        },
      }),
    );
    const user = messages[1]?.content ?? "";
    expect(user).toContain("round 1: night_death");
    expect(user).toContain("victim=5");
    expect(user).toContain("method=fang");
    // Nested / non-scalar payload fields are deliberately dropped to
    // keep the prompt terse.
    expect(user).not.toContain("nested");
  });

  it("truncates long transcripts with an ellipsis", () => {
    const longContent = "x".repeat(600);
    const { messages } = renderPrompt(
      basePrompt({
        publicState: {
          alive: [1, 2, 3],
          day: 1,
          events: [],
          transcripts: [{ round: 1, seat: 2, content: longContent }],
        },
      }),
    );
    const user = messages[1]?.content ?? "";
    // 400-char cap → 399 chars + ellipsis.
    expect(user).toContain(`${"x".repeat(399)}…`);
    // The full 600-char string must NOT appear.
    expect(user).not.toContain("x".repeat(600));
  });

  it("shows the active-cards section only when cards are attached", () => {
    const withoutCards = renderPrompt(basePrompt()).messages[1]?.content ?? "";
    expect(withoutCards).not.toContain("## Active cards on you");

    const withCards =
      renderPrompt(
        basePrompt({
          activeCards: [{ id: "word_limit", category: "interference" }],
        }),
      ).messages[1]?.content ?? "";
    expect(withCards).toContain("## Active cards on you");
    expect(withCards).toContain("word_limit");
    expect(withCards).toContain("interference");
  });

  it("renders `[autonomy: on]` / `[autonomy: off]` per active card when the server stamps `data.autonomy`", () => {
    // Two active cards, one with each mode, so we exercise both suffixes
    // in the same render. The engine's `CardAutonomyPort` stamps this
    // field onto `activeCards[i].data`; we just confirm the bridge
    // forwards the information into the LLM-visible bullet list.
    const { messages } = renderPrompt(
      basePrompt({
        activeCards: [
          {
            id: "word_limit",
            category: "interference",
            data: { autonomy: "on" },
          },
          {
            id: "wolf_claw",
            category: "role_power",
            data: { autonomy: "off" },
          },
        ],
      }),
    );
    const user = messages[1]?.content ?? "";
    expect(user).toContain("- word_limit (interference) [autonomy: on]");
    expect(user).toContain("- wolf_claw (role_power) [autonomy: off]");
  });

  it("omits the autonomy suffix when `data.autonomy` is absent or malformed", () => {
    // Three rendering paths: no `data`, empty `data`, and a bogus value
    // — none of them should produce an `[autonomy: ...]` annotation.
    const { messages } = renderPrompt(
      basePrompt({
        activeCards: [
          { id: "word_limit", category: "interference" },
          { id: "amnesia", category: "model_mechanics", data: {} },
          {
            id: "wolf_claw",
            category: "role_power",
            data: { autonomy: "maybe" },
          },
        ],
      }),
    );
    const user = messages[1]?.content ?? "";
    expect(user).toContain("## Active cards on you");
    expect(user).not.toContain("[autonomy:");
  });

  it("truncates events/transcripts by historyCutoff when an amnesia-style card is active", () => {
    // Day 3, amnesia with maxDaysBack=1 → keep rounds >= 2 only.
    const { messages } = renderPrompt(
      basePrompt({
        publicState: {
          alive: [1, 2, 3],
          day: 3,
          events: [
            { round: 1, kind: "night_death", payload: { victim: 9 } },
            { round: 2, kind: "day_vote_decision", payload: { target: 7 } },
            { round: 3, kind: "night_death", payload: { victim: 4 } },
          ],
          transcripts: [
            { round: 1, seat: 2, content: "day1-speech" },
            { round: 2, seat: 3, content: "day2-speech" },
            { round: 3, seat: 5, content: "day3-speech" },
          ],
        },
        activeCards: [
          {
            id: "amnesia",
            category: "model_mechanics",
            data: { historyCutoff: { maxDaysBack: 1 } },
          },
        ],
      }),
    );
    const user = messages[1]?.content ?? "";
    // Day 3 and day 2 events/transcripts survive; day 1 is truncated away.
    expect(user).toContain("round 2: day_vote_decision");
    expect(user).toContain("round 3: night_death");
    expect(user).not.toContain("victim=9");
    expect(user).toContain("day2-speech");
    expect(user).toContain("day3-speech");
    expect(user).not.toContain("day1-speech");
  });

  it("leaves events/transcripts untouched when no historyCutoff is attached", () => {
    const { messages } = renderPrompt(
      basePrompt({
        publicState: {
          alive: [1, 2, 3],
          day: 3,
          events: [{ round: 1, kind: "night_death", payload: { victim: 9 } }],
          transcripts: [{ round: 1, seat: 2, content: "day1-speech" }],
        },
      }),
    );
    const user = messages[1]?.content ?? "";
    expect(user).toContain("victim=9");
    expect(user).toContain("day1-speech");
  });

  it("includes an explicit `Your current task` section per action kind", () => {
    const { messages } = renderPrompt(
      basePrompt({
        phase: "day_vote",
        actionRequired: {
          kind: "vote",
          options: [2, 4, 6],
          maxTokens: 128,
          deadlineMs: 20_000,
        },
      }),
    );
    const user = messages[1]?.content ?? "";
    expect(user).toContain("## Your current task");
    expect(user).toContain("day-vote");
  });
});

// ---------------------------------------------------------------------------
// Action trailer
// ---------------------------------------------------------------------------

describe("renderPrompt — action trailer", () => {
  it("emits `options=[2,4,6]` for a vote with live targets", () => {
    const { actionTrailer } = renderPrompt(
      basePrompt({
        phase: "day_vote",
        actionRequired: {
          kind: "vote",
          options: [2, 4, 6],
          maxTokens: 128,
          deadlineMs: 20_000,
        },
      }),
    );
    expect(actionTrailer).toBe(
      "(System: action=vote, options=[2,4,6], maxTokens=128)",
    );
  });

  it("emits `options=[none]` when the server sends a null options list", () => {
    const { actionTrailer } = renderPrompt(basePrompt());
    expect(actionTrailer).toBe(
      "(System: action=speak, options=[none], maxTokens=256)",
    );
  });

  it("carries the action kind and maxTokens through unchanged", () => {
    const { actionTrailer } = renderPrompt(
      basePrompt({
        phase: "night_wolves",
        rolePrivate: { role: "werewolf", teammates: [] },
        actionRequired: {
          kind: "pick_target",
          options: [2, 5, 8],
          maxTokens: 64,
          deadlineMs: 15_000,
        },
      }),
    );
    expect(actionTrailer).toBe(
      "(System: action=pick_target, options=[2,5,8], maxTokens=64)",
    );
  });
});
