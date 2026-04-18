/**
 * CardInventory — unit coverage for per-seat hand tracking and
 * card-play validation.
 *
 * These tests pin the RNG to a deterministic counter so the fill-up
 * order of the top-up pool is reproducible across runs. The forced
 * role cards are asserted explicitly — that is the contract the FSM
 * relies on when it assumes e.g. "a witch always has both potions
 * available at match start".
 */

import { describe, expect, it } from "vitest";

import { CardInventory } from "../../src/bus/card-inventory";
import type { SeatAssignment } from "../../src/game/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ASSIGNMENTS: ReadonlyArray<SeatAssignment> = [
  { seatNo: 1, userId: "u1", role: "werewolf" },
  { seatNo: 2, userId: "u2", role: "witch" },
  { seatNo: 3, userId: "u3", role: "seer" },
  { seatNo: 4, userId: "u4", role: "hunter" },
  { seatNo: 5, userId: "u5", role: "villager" },
];

/**
 * Deterministic RNG factory: returns `0` for every call so the
 * top-up loop always picks the first element of the shrinking pool.
 * Enough for tests that just need reproducibility — we don't care
 * about distribution.
 */
function zeroRng(): () => number {
  return () => 0;
}

function aliveAll(): ReadonlySet<number> {
  return new Set<number>([1, 2, 3, 4, 5]);
}

// ---------------------------------------------------------------------------
// Hand composition
// ---------------------------------------------------------------------------

describe("CardInventory · hand composition", () => {
  it("always gives a werewolf their wolf_claw role card", () => {
    const inv = new CardInventory(ASSIGNMENTS, zeroRng());
    expect(inv.getHand(1)).toContain("wolf_claw");
  });

  it("always gives a witch BOTH potions", () => {
    const inv = new CardInventory(ASSIGNMENTS, zeroRng());
    const hand = inv.getHand(2);
    expect(hand).toContain("witch_poison");
    expect(hand).toContain("witch_antidote");
  });

  it("always gives a seer their seer_check role card", () => {
    const inv = new CardInventory(ASSIGNMENTS, zeroRng());
    expect(inv.getHand(3)).toContain("seer_check");
  });

  it("always gives a hunter their hunter_shot role card", () => {
    const inv = new CardInventory(ASSIGNMENTS, zeroRng());
    expect(inv.getHand(4)).toContain("hunter_shot");
  });

  it("gives a villager no forced role cards, only top-up", () => {
    const inv = new CardInventory(ASSIGNMENTS, zeroRng());
    const hand = inv.getHand(5);
    expect(hand).not.toContain("wolf_claw");
    expect(hand).not.toContain("witch_poison");
    expect(hand).not.toContain("seer_check");
    expect(hand).not.toContain("hunter_shot");
  });

  it("returns a defensive copy — mutating the return value does not leak", () => {
    const inv = new CardInventory(ASSIGNMENTS, zeroRng());
    const first = inv.getHand(1) as string[];
    const firstLen = first.length;
    first.pop();
    const second = inv.getHand(1);
    expect(second.length).toBe(firstLen);
  });

  it("returns an empty array for a seat outside the assigned set", () => {
    const inv = new CardInventory(ASSIGNMENTS, zeroRng());
    expect(inv.getHand(42)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Play validation
// ---------------------------------------------------------------------------

describe("CardInventory · playCard", () => {
  it("refuses to play role_power cards — they are engine-owned", () => {
    const inv = new CardInventory(ASSIGNMENTS, zeroRng());
    const result = inv.playCard(1, "wolf_claw", 2, {
      phase: "night_wolves",
      aliveSeats: aliveAll(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("unknown_card");
    }
  });

  it("rejects a card that isn't in the seat's hand", () => {
    const inv = new CardInventory(ASSIGNMENTS, zeroRng());
    const hand = inv.getHand(5);
    const notInHand = [
      "word_limit",
      "wind_reverse",
      "mute",
      "amnesia",
      "downgrade",
      "overclock",
    ].find((id) => !hand.includes(id as never));
    expect(notInHand).toBeTruthy();
    const result = inv.playCard(5, notInHand as never, null, {
      phase: "day_speak",
      aliveSeats: aliveAll(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("not_in_hand");
    }
  });

  it("rejects a card played in a phase it cannot apply to", () => {
    const inv = new CardInventory(ASSIGNMENTS, zeroRng());
    const holders = ASSIGNMENTS
      .map((a) => a.seatNo)
      .filter((s) => inv.getHand(s).includes("word_limit"));
    if (holders.length === 0) {
      throw new Error("fixture invariant failed: no seat holds word_limit");
    }
    const actor = holders[0]!;
    const target = actor === 1 ? 2 : 1;
    const result = inv.playCard(actor, "word_limit", target, {
      phase: "night_wolves",
      aliveSeats: aliveAll(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("wrong_phase");
    }
  });

  it("rejects a dead actor", () => {
    const inv = new CardInventory(ASSIGNMENTS, zeroRng());
    const result = inv.playCard(5, "word_limit", 1, {
      phase: "day_speak",
      aliveSeats: new Set([1, 2, 3, 4]), // seat 5 excluded
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("seat_dead");
    }
  });

  it("consumes a one-shot card from the hand on success", () => {
    const inv = new CardInventory(ASSIGNMENTS, zeroRng());
    const seat = ASSIGNMENTS
      .map((a) => a.seatNo)
      .find((s) => inv.getHand(s).includes("word_limit"));
    if (!seat) throw new Error("fixture invariant failed");
    const before = inv.getHand(seat).length;
    const target = seat === 1 ? 2 : 1;
    const result = inv.playCard(seat, "word_limit", target, {
      phase: "day_speak",
      aliveSeats: aliveAll(),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.remainingHand.length).toBe(before - 1);
      expect(result.remainingHand).not.toContain("word_limit");
    }
    expect(inv.getHand(seat)).not.toContain("word_limit");
  });
});
