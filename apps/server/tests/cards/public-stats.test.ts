/**
 * Unit tests for `buildPublicStatsSnapshot`.
 *
 * The helper is pure, so we test it directly with in-memory events /
 * transcripts rather than wiring a real engine. Two shapes are
 * exercised:
 *
 *   - The server-side `MatchEventRecord` shape (`actorSeat` at the
 *     top level, `payload: { target }`) — what the engine stores.
 *   - The bridge-side `PublicEventEntry` shape (`actorSeat` absent,
 *     `payload: { voter, target }`) — what the bridge builds from the
 *     prompt envelope, where `actorSeat` has been folded into
 *     `payload.voter` by the server event renderer.
 *
 * Both shapes must produce the same `voteHistoryLastDay`. That's the
 * invariant the card-hook contract rests on.
 */

import { describe, it, expect } from "vitest";
import { buildPublicStatsSnapshot } from "@openclaw-werewolf/cards";

describe("buildPublicStatsSnapshot", () => {
  it("returns an empty snapshot when there are no events or transcripts", () => {
    const snap = buildPublicStatsSnapshot({
      events: [],
      transcripts: [],
      day: 1,
      aliveCount: 9,
    });
    expect(snap).toEqual({
      totalWordsBySeat: {},
      voteHistoryLastDay: [],
      aliveCount: 9,
      day: 1,
    });
  });

  it("sums transcript content length per seat", () => {
    const snap = buildPublicStatsSnapshot({
      events: [],
      transcripts: [
        { seat: 1, content: "hi there" }, // 8
        { seat: 1, content: "more" }, // 4
        { seat: 3, content: "solo" }, // 4
      ],
      day: 2,
      aliveCount: 6,
    });
    expect(snap.totalWordsBySeat).toEqual({ 1: 12, 3: 4 });
  });

  it("keeps only the most recent day's votes in voteHistoryLastDay (server shape)", () => {
    const snap = buildPublicStatsSnapshot({
      events: [
        {
          round: 1,
          kind: "day_vote_cast",
          actorSeat: 2,
          payload: { target: 7 },
        },
        {
          round: 2,
          kind: "day_vote_cast",
          actorSeat: 3,
          payload: { target: 5 },
        },
        {
          round: 2,
          kind: "day_vote_cast",
          actorSeat: 4,
          payload: { target: 5 },
        },
        // Irrelevant events should be filtered out.
        { round: 2, kind: "day_speech", payload: { seat: 5, content: "..." } },
        {
          round: 2,
          kind: "day_vote_decision",
          payload: { target: 5, votes: 2 },
        },
      ],
      transcripts: [],
      day: 2,
      aliveCount: 8,
    });
    expect(snap.voteHistoryLastDay).toEqual([
      { voter: 3, target: 5 },
      { voter: 4, target: 5 },
    ]);
  });

  it("falls back to payload.voter when actorSeat is absent (bridge shape)", () => {
    const snap = buildPublicStatsSnapshot({
      events: [
        {
          round: 3,
          kind: "day_vote_cast",
          payload: { voter: 6, target: 2 },
        },
        {
          round: 3,
          kind: "day_vote_cast",
          payload: { voter: 7, target: null },
        },
      ],
      transcripts: [],
      day: 3,
      aliveCount: 5,
    });
    expect(snap.voteHistoryLastDay).toEqual([
      { voter: 6, target: 2 },
      { voter: 7, target: null },
    ]);
  });

  it("silently drops malformed vote entries rather than throwing", () => {
    const snap = buildPublicStatsSnapshot({
      events: [
        {
          round: 1,
          kind: "day_vote_cast",
          actorSeat: 1,
          payload: { target: 3 },
        },
        // Missing voter and bogus target — should be dropped.
        { round: 1, kind: "day_vote_cast", payload: { target: "nope" } },
        // Non-integer target — should be dropped.
        {
          round: 1,
          kind: "day_vote_cast",
          actorSeat: 2,
          payload: { target: 2.5 },
        },
      ],
      transcripts: [],
      day: 1,
      aliveCount: 9,
    });
    expect(snap.voteHistoryLastDay).toEqual([{ voter: 1, target: 3 }]);
  });

  it("preserves aliveCount and day verbatim", () => {
    const snap = buildPublicStatsSnapshot({
      events: [],
      transcripts: [],
      day: 5,
      aliveCount: 3,
    });
    expect(snap.aliveCount).toBe(3);
    expect(snap.day).toBe(5);
  });
});
