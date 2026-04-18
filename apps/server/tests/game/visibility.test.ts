/**
 * Visibility invariants — the most load-bearing test in the project.
 *
 * If this file goes red, the game is leaking information between
 * seats and the balance is broken. Every phase × every visibility
 * class × every viewer type must stay green.
 *
 * We test the pure `filterVisibleEvents(events, viewer)` primitive;
 * the DB-backed `queryVisibleEvents` helper (which builds a SQL
 * WHERE clause from the same rules) is layered on top in a later
 * milestone and shares its truth table.
 */

import { describe, expect, it } from "vitest";
import type { Faction, Phase } from "@openclaw-werewolf/protocol";
import { filterVisibleEvents } from "../../src/game/visibility";
import type { MatchEventRecord, Viewer } from "../../src/game/types";

// ---------- helpers ----------

type EventOverrides = Partial<MatchEventRecord> & { visibility: string };

let seq = 0;
function ev(overrides: EventOverrides): MatchEventRecord {
  seq += 1;
  return {
    seq,
    round: 1,
    phase: "day_speak",
    kind: "test",
    actorSeat: null,
    payload: {},
    ...overrides,
  };
}

function alive(seat: number, faction: Faction): Viewer {
  return { seat, alive: true, faction };
}

function dead(seat: number, faction: Faction): Viewer {
  return { seat, alive: false, faction };
}

const ALIVE_WOLF = alive(1, "wolves");
const ALIVE_WOLF_2 = alive(2, "wolves");
const ALIVE_VILLAGER = alive(3, "villagers");
const ALIVE_SEER = alive(4, "villagers"); // seat 4 holds the seer
const DEAD_VILLAGER = dead(5, "villagers");
const DEAD_WOLF = dead(6, "wolves");

// ---------- public ----------

describe("visibility · public", () => {
  const publicEvent = ev({ visibility: "public", kind: "transcript" });

  it("is visible to every alive seat regardless of faction", () => {
    for (const viewer of [ALIVE_WOLF, ALIVE_VILLAGER, ALIVE_SEER]) {
      expect(filterVisibleEvents([publicEvent], viewer)).toEqual([publicEvent]);
    }
  });

  it("is visible to dead seats", () => {
    for (const viewer of [DEAD_VILLAGER, DEAD_WOLF]) {
      expect(filterVisibleEvents([publicEvent], viewer)).toEqual([publicEvent]);
    }
  });
});

// ---------- seat:N ----------

describe("visibility · seat:N", () => {
  const seerCheck = ev({
    visibility: "seat:4",
    phase: "night_seer",
    kind: "seer_check",
    actorSeat: 4,
    payload: { target: 5, isWerewolf: false },
  });

  it("is visible to the named seat when alive", () => {
    expect(filterVisibleEvents([seerCheck], ALIVE_SEER)).toEqual([seerCheck]);
  });

  it("is NOT visible to a different alive seat — even if that seat is the target", () => {
    // Seat 5 is the target of the seer check; it must still be blind
    // to the check result. Only seat 4 (the seer) sees it.
    const targetSeat = alive(5, "villagers");
    expect(filterVisibleEvents([seerCheck], targetSeat)).toEqual([]);
  });

  it("is NOT visible to another alive seat in the same faction", () => {
    // Critical: two wolves. A seat:1 event for wolf 1 must not leak
    // to wolf 2 just because they're teammates. Faction chat uses
    // `faction:wolves` visibility; per-seat privacy is per-seat.
    const wolf1NoteEvent = ev({
      visibility: "seat:1",
      kind: "scratchpad",
      actorSeat: 1,
    });
    expect(filterVisibleEvents([wolf1NoteEvent], ALIVE_WOLF_2)).toEqual([]);
    expect(filterVisibleEvents([wolf1NoteEvent], ALIVE_WOLF)).toEqual([
      wolf1NoteEvent,
    ]);
  });

  it("is visible to any dead seat (dead-sees-all)", () => {
    expect(filterVisibleEvents([seerCheck], DEAD_VILLAGER)).toEqual([
      seerCheck,
    ]);
    expect(filterVisibleEvents([seerCheck], DEAD_WOLF)).toEqual([seerCheck]);
  });

  it("rejects non-numeric N (seat:abc) as default-deny for every viewer", () => {
    const bad = ev({ visibility: "seat:abc" });
    for (const viewer of [
      ALIVE_SEER,
      ALIVE_WOLF,
      ALIVE_VILLAGER,
      DEAD_VILLAGER,
      DEAD_WOLF,
    ]) {
      expect(filterVisibleEvents([bad], viewer)).toEqual([]);
    }
  });

  it("rejects empty N (seat:) as default-deny", () => {
    const bad = ev({ visibility: "seat:" });
    expect(filterVisibleEvents([bad], ALIVE_SEER)).toEqual([]);
    expect(filterVisibleEvents([bad], DEAD_VILLAGER)).toEqual([]);
  });

  it("rejects zero / negative seat numbers", () => {
    for (const bad of [
      ev({ visibility: "seat:0" }),
      ev({ visibility: "seat:-1" }),
    ]) {
      expect(filterVisibleEvents([bad], alive(0, "villagers"))).toEqual([]);
      expect(filterVisibleEvents([bad], ALIVE_SEER)).toEqual([]);
    }
  });
});

// ---------- faction:X ----------

describe("visibility · faction:X", () => {
  const wolfChat = ev({
    visibility: "faction:wolves",
    phase: "night_wolves",
    kind: "wolf_chat",
    payload: { body: "刀 4 号" },
  });

  it("faction:wolves is visible to every alive wolf", () => {
    expect(filterVisibleEvents([wolfChat], ALIVE_WOLF)).toEqual([wolfChat]);
    expect(filterVisibleEvents([wolfChat], ALIVE_WOLF_2)).toEqual([wolfChat]);
  });

  it("faction:wolves is NOT visible to alive villagers (including the seer)", () => {
    expect(filterVisibleEvents([wolfChat], ALIVE_VILLAGER)).toEqual([]);
    expect(filterVisibleEvents([wolfChat], ALIVE_SEER)).toEqual([]);
  });

  it("faction:villagers is visible to alive villagers only", () => {
    const villagerMemo = ev({ visibility: "faction:villagers" });
    expect(filterVisibleEvents([villagerMemo], ALIVE_VILLAGER)).toEqual([
      villagerMemo,
    ]);
    expect(filterVisibleEvents([villagerMemo], ALIVE_SEER)).toEqual([
      villagerMemo,
    ]);
    expect(filterVisibleEvents([villagerMemo], ALIVE_WOLF)).toEqual([]);
  });

  it("is visible to every dead seat regardless of their living faction", () => {
    // A dead villager observing post-mortem sees faction:wolves.
    expect(filterVisibleEvents([wolfChat], DEAD_VILLAGER)).toEqual([wolfChat]);
    expect(filterVisibleEvents([wolfChat], DEAD_WOLF)).toEqual([wolfChat]);
  });

  it("rejects unknown faction names as default-deny", () => {
    for (const bad of [
      ev({ visibility: "faction:zombies" }),
      ev({ visibility: "faction:" }),
      ev({ visibility: "faction:Villagers" }), // case-sensitive
    ]) {
      expect(filterVisibleEvents([bad], ALIVE_VILLAGER)).toEqual([]);
      expect(filterVisibleEvents([bad], ALIVE_WOLF)).toEqual([]);
      // Dead viewers ALSO get denied — malformed is not a positive grant.
      expect(filterVisibleEvents([bad], DEAD_VILLAGER)).toEqual([]);
    }
  });
});

// ---------- admin ----------

describe("visibility · admin", () => {
  const adminAudit = ev({
    visibility: "admin",
    kind: "role_assignment_audit",
    payload: { assignments: { 1: "werewolf", 4: "seer" } },
  });

  it("is never visible to any alive seat", () => {
    for (const viewer of [ALIVE_WOLF, ALIVE_VILLAGER, ALIVE_SEER]) {
      expect(filterVisibleEvents([adminAudit], viewer)).toEqual([]);
    }
  });

  it("is never visible to dead seats either — dead-sees-all does NOT include admin", () => {
    for (const viewer of [DEAD_VILLAGER, DEAD_WOLF]) {
      expect(filterVisibleEvents([adminAudit], viewer)).toEqual([]);
    }
  });
});

// ---------- malformed ----------

describe("visibility · malformed is default-deny (whitelist, not blacklist)", () => {
  const malformedCases = [
    "",
    " ",
    "public ", // trailing space — not exactly "public"
    "PUBLIC", // case-sensitive
    "unknown:xyz",
    "seat",
    "seat:1:extra",
    ":1",
    "faction",
    "garbage",
  ];

  it.each(malformedCases)("denies %j for alive viewers", (raw) => {
    const e = ev({ visibility: raw });
    expect(filterVisibleEvents([e], ALIVE_SEER)).toEqual([]);
    expect(filterVisibleEvents([e], ALIVE_WOLF)).toEqual([]);
  });

  it.each(malformedCases)("denies %j for dead viewers too", (raw) => {
    const e = ev({ visibility: raw });
    expect(filterVisibleEvents([e], DEAD_VILLAGER)).toEqual([]);
    expect(filterVisibleEvents([e], DEAD_WOLF)).toEqual([]);
  });
});

// ---------- batch semantics ----------

describe("filterVisibleEvents · batch semantics", () => {
  it("preserves input order", () => {
    const events = [
      ev({ seq: 10, visibility: "public", kind: "a" }),
      ev({ seq: 11, visibility: "seat:4", kind: "b" }),
      ev({ seq: 12, visibility: "public", kind: "c" }),
      ev({ seq: 13, visibility: "admin", kind: "d" }),
      ev({ seq: 14, visibility: "public", kind: "e" }),
    ];
    const result = filterVisibleEvents(events, ALIVE_SEER);
    expect(result.map((e) => e.kind)).toEqual(["a", "b", "c", "e"]);
  });

  it("does not mutate the input array", () => {
    const events = [
      ev({ visibility: "public" }),
      ev({ visibility: "admin" }),
    ];
    const snapshot = [...events];
    filterVisibleEvents(events, ALIVE_VILLAGER);
    expect(events).toEqual(snapshot);
    expect(events.length).toBe(2);
  });

  it("returns a new array instance (not the same reference)", () => {
    const events = [ev({ visibility: "public" })];
    const result = filterVisibleEvents(events, ALIVE_VILLAGER);
    expect(result).not.toBe(events);
  });

  it("returns an empty array for empty input", () => {
    expect(filterVisibleEvents([], ALIVE_SEER)).toEqual([]);
  });
});

// ---------- phase independence ----------

describe("visibility · phase does not influence the filter", () => {
  // The filter must decide based on (visibility, viewer) alone. If a
  // future refactor accidentally couples phase to visibility, this
  // test catches it before the game starts leaking across phases.
  const allPhases: Phase[] = [
    "preparing",
    "night_wolves",
    "night_seer",
    "night_witch",
    "day_reveal",
    "day_speak",
    "day_vote",
    "day_execute",
    "hunter_shot",
    "end",
  ];

  it("a public event is visible in every phase", () => {
    for (const phase of allPhases) {
      const e = ev({ visibility: "public", phase });
      expect(filterVisibleEvents([e], ALIVE_VILLAGER)).toEqual([e]);
    }
  });

  it("a seat:4 event is visible to seat 4 in every phase", () => {
    for (const phase of allPhases) {
      const e = ev({ visibility: "seat:4", phase });
      expect(filterVisibleEvents([e], ALIVE_SEER)).toEqual([e]);
      expect(filterVisibleEvents([e], ALIVE_WOLF)).toEqual([]);
    }
  });

  it("an admin event is invisible in every phase to every viewer", () => {
    for (const phase of allPhases) {
      const e = ev({ visibility: "admin", phase });
      for (const viewer of [
        ALIVE_WOLF,
        ALIVE_VILLAGER,
        ALIVE_SEER,
        DEAD_VILLAGER,
        DEAD_WOLF,
      ]) {
        expect(filterVisibleEvents([e], viewer)).toEqual([]);
      }
    }
  });
});
