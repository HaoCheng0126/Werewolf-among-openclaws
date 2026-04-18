/**
 * EffectStore — unit coverage for each card-effect hook.
 *
 * These tests pin behaviour of the port methods the engine consults:
 *   - skipSpeak (mute)
 *   - reverseQueue (wind_reverse) with round-scoped latch
 *   - listActiveCardsFor (modelOverride + historyCutoff surfacing via
 *     the `data` channel of ActiveCardRender)
 *   - applyPostProcessSpeak (word_limit truncation)
 *   - onSeatPrompted / onRoundChange duration semantics
 *
 * Effects are driven through the real card registry, not a stub — the
 * whole point of this module is to faithfully reflect the registry's
 * declared hooks, and a stub registry would hide a drift.
 */

import { describe, expect, it } from "vitest";

import type {
  CardContext,
  CardId,
  CardCategory,
} from "@openclaw-werewolf/cards";
import type { Phase } from "@openclaw-werewolf/protocol";

import { EffectStore } from "../../src/game/effect-store";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function ctxFor(
  actorSeat: number,
  targetSeat: number,
  round = 1,
  phase: Phase = "day_speak",
): CardContext {
  return {
    matchId: "m_test",
    round,
    phase,
    actorSeat,
    targetSeat,
    publicStats: {
      totalWordsBySeat: {},
      voteHistoryLastDay: [],
      aliveCount: 9,
      day: round,
    },
  };
}

function applyCard(
  store: EffectStore,
  cardId: CardId,
  actorSeat: number,
  targetSeat: number,
  round = 1,
  phase: Phase = "day_speak",
): void {
  const category: CardCategory = cardIdToCategory(cardId);
  store.apply({
    cardId,
    category,
    actorSeat,
    targetSeat,
    round,
    phase,
    ctx: ctxFor(actorSeat, targetSeat, round, phase),
  });
}

function cardIdToCategory(id: CardId): CardCategory {
  if (id === "word_limit" || id === "wind_reverse" || id === "mute") {
    return "interference";
  }
  if (id === "amnesia" || id === "downgrade" || id === "overclock") {
    return "model_mechanics";
  }
  return "role_power";
}

// ---------------------------------------------------------------------------
// skipSpeak (mute)
// ---------------------------------------------------------------------------

describe("EffectStore · skipSpeak", () => {
  it("reports skipSpeak on the muted seat during day_speak", () => {
    const store = new EffectStore();
    applyCard(store, "mute", 1, 5);
    expect(store.hasSkipSpeak(5, 1)).toBe(true);
  });

  it("does not affect seats other than the target", () => {
    const store = new EffectStore();
    applyCard(store, "mute", 1, 5);
    expect(store.hasSkipSpeak(3, 1)).toBe(false);
    expect(store.hasSkipSpeak(1, 1)).toBe(false);
  });

  it("expires after the target is prompted (turn duration)", () => {
    const store = new EffectStore();
    applyCard(store, "mute", 1, 5);
    store.onSeatPrompted(5, 1, "day_speak");
    expect(store.hasSkipSpeak(5, 1)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// reverseQueue (wind_reverse)
// ---------------------------------------------------------------------------

describe("EffectStore · reverseQueue", () => {
  it("returns false when no wind_reverse has been played", () => {
    const store = new EffectStore();
    expect(store.isReverseQueueActive(1)).toBe(false);
  });

  it("stays active across multiple calls within the same round", () => {
    const store = new EffectStore();
    applyCard(store, "wind_reverse", 1, 1);
    // engine's pickNextSpeaker will call this once per speaker; every
    // call in the same round must see the latch
    expect(store.isReverseQueueActive(1)).toBe(true);
    expect(store.isReverseQueueActive(1)).toBe(true);
    expect(store.isReverseQueueActive(1)).toBe(true);
  });

  it("clears on round change", () => {
    const store = new EffectStore();
    applyCard(store, "wind_reverse", 1, 1);
    store.onRoundChange(2);
    expect(store.isReverseQueueActive(2)).toBe(false);
  });

  it("reports inactive (and self-clears) when queried on a later round without onRoundChange", () => {
    const store = new EffectStore();
    applyCard(store, "wind_reverse", 1, 1);
    // Engine queries on round 2 before onRoundChange has fired — the
    // store must not leak a stale latch into the new round.
    expect(store.isReverseQueueActive(2)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// listActiveCardsFor (modelOverride + historyCutoff surfacing)
// ---------------------------------------------------------------------------

describe("EffectStore · listActiveCardsFor", () => {
  it("surfaces amnesia on the target with historyCutoff in data", () => {
    const store = new EffectStore();
    applyCard(store, "amnesia", 1, 4);
    const list = store.listActiveCardsFor(4, "day_speak", 1);
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe("amnesia");
    expect(list[0]!.category).toBe("model_mechanics");
    expect(list[0]!.data).toEqual({ historyCutoff: { maxDaysBack: 1 } });
  });

  it("surfaces downgrade with modelOverride payload", () => {
    const store = new EffectStore();
    applyCard(store, "downgrade", 1, 4);
    const list = store.listActiveCardsFor(4, "day_vote", 1);
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe("downgrade");
    expect(list[0]!.data?.modelOverride).toMatchObject({
      model: "downgrade",
      maxTokens: 512,
    });
  });

  it("surfaces overclock on the CASTER (self-target)", () => {
    const store = new EffectStore();
    // overclock is targetKind: "self" — actorSeat === targetSeat
    applyCard(store, "overclock", 3, 3);
    const listActor = store.listActiveCardsFor(3, "day_speak", 1);
    expect(listActor).toHaveLength(1);
    expect(listActor[0]!.id).toBe("overclock");
    // Other seats must not see it
    const listOther = store.listActiveCardsFor(5, "day_speak", 1);
    expect(listOther).toHaveLength(0);
  });

  it("excludes cards whose canApplyDuring does not include the queried phase", () => {
    const store = new EffectStore();
    // word_limit's canApplyDuring is day_speak only
    applyCard(store, "word_limit", 1, 4);
    const speakList = store.listActiveCardsFor(4, "day_speak", 1);
    expect(speakList).toHaveLength(1);
    const voteList = store.listActiveCardsFor(4, "day_vote", 1);
    expect(voteList).toHaveLength(0);
  });

  it("expires the card after the target seat is prompted (turn duration)", () => {
    const store = new EffectStore();
    applyCard(store, "amnesia", 1, 4);
    store.onSeatPrompted(4, 1, "day_speak");
    expect(store.listActiveCardsFor(4, "day_speak", 1)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// applyPostProcessSpeak (word_limit)
// ---------------------------------------------------------------------------

describe("EffectStore · applyPostProcessSpeak", () => {
  it("truncates target speech to 10 visual chars when word_limit is live", () => {
    const store = new EffectStore();
    applyCard(store, "word_limit", 1, 4);
    const long = "我觉得四号是狼人因为他在第一天就跳预言家这明显是狼跳";
    const out = store.applyPostProcessSpeak(4, 1, "day_speak", long);
    expect(out.length).toBeLessThanOrEqual(10);
    expect(out.endsWith("…")).toBe(true);
  });

  it("passes through untouched when no post-process card is active on the seat", () => {
    const store = new EffectStore();
    const out = store.applyPostProcessSpeak(4, 1, "day_speak", "hello world");
    expect(out).toBe("hello world");
  });

  it("passes through when the active card is on a different seat", () => {
    const store = new EffectStore();
    applyCard(store, "word_limit", 1, 4);
    const out = store.applyPostProcessSpeak(
      2,
      1,
      "day_speak",
      "abcdefghijklmnopqrstu",
    );
    expect(out).toBe("abcdefghijklmnopqrstu");
  });
});

// ---------------------------------------------------------------------------
// Duration semantics
// ---------------------------------------------------------------------------

describe("EffectStore · duration", () => {
  it("keeps the reverseQueue latch alive across multiple onSeatPrompted calls in the same round", () => {
    const store = new EffectStore();
    // wind_reverse is duration="round" but doesn't appear in
    // listActiveCardsFor (it's a latch, not an effect on a seat). We
    // verify round-duration via isReverseQueueActive survival.
    applyCard(store, "wind_reverse", 1, 1);
    store.onSeatPrompted(1, 1, "day_speak");
    store.onSeatPrompted(2, 1, "day_speak");
    expect(store.isReverseQueueActive(1)).toBe(true);
  });

  it("drops the reverseQueue latch after onRoundChange", () => {
    const store = new EffectStore();
    applyCard(store, "wind_reverse", 1, 1);
    store.onRoundChange(2);
    expect(store.isReverseQueueActive(2)).toBe(false);
  });

  it("onRoundChange is idempotent when called with the same round", () => {
    const store = new EffectStore();
    applyCard(store, "amnesia", 1, 4);
    store.onRoundChange(1); // same as initial
    // Turn effect must still be live — we haven't prompted seat 4 yet
    expect(store.listActiveCardsFor(4, "day_speak", 1)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Defensive: role_power cards must not land in the store
// ---------------------------------------------------------------------------

describe("EffectStore · defensive", () => {
  it("refuses role_power cards silently", () => {
    const store = new EffectStore();
    store.apply({
      cardId: "wolf_claw",
      category: "role_power",
      actorSeat: 1,
      targetSeat: 2,
      round: 1,
      phase: "night_wolves",
      ctx: ctxFor(1, 2, 1, "night_wolves"),
    });
    expect(store.size()).toBe(0);
    expect(store.listActiveCardsFor(2, "night_wolves", 1)).toHaveLength(0);
  });
});
