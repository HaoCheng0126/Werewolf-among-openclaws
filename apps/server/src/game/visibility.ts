/**
 * Visibility filter — the single source of truth for "can viewer X
 * see event Y". Every read path that leaves the server (bridge
 * prompts, spectator pushes, replay HTTP) MUST go through here.
 *
 * Design rules:
 *   1. Whitelist, not blacklist. Any visibility string that doesn't
 *      parse cleanly is denied to everyone, including dead viewers.
 *      Malformed values indicate a code bug upstream; we don't leak
 *      through bug paths.
 *   2. Phase-independent. The decision is a function of
 *      (parsed visibility, viewer) only. The FSM phase is irrelevant
 *      — the event's visibility tag is set when it's written and
 *      never mutated.
 *   3. Dead-sees-all, except `admin`. Once a seat is eliminated, the
 *      only lever that player has is card play on future matches; in
 *      this engine dead players cannot transmit information to agents,
 *      so the privilege is safe. `admin` is still hidden — it carries
 *      server-internal audit payloads that must never reach clients.
 *   4. Pure. No I/O, no globals, no mutation of inputs.
 */

import type { Faction } from "@openclaw-werewolf/protocol";
import type { MatchEventRecord, Viewer } from "./types.js";

// ---------- parser ----------

type ParsedVisibility =
  | { kind: "public" }
  | { kind: "admin" }
  | { kind: "seat"; seat: number }
  | { kind: "faction"; faction: Faction };

const SEAT_PREFIX = "seat:";
const FACTION_PREFIX = "faction:";
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;

/**
 * Parse a raw `visibility` string into a tagged union, or return
 * `null` if the string is malformed / unknown. The comparison is
 * strict: case-sensitive, no whitespace tolerance, no extra colons.
 */
function parseVisibility(raw: string): ParsedVisibility | null {
  if (raw === "public") return { kind: "public" };
  if (raw === "admin") return { kind: "admin" };

  if (raw.startsWith(SEAT_PREFIX)) {
    const rest = raw.slice(SEAT_PREFIX.length);
    if (!POSITIVE_INT_RE.test(rest)) return null;
    return { kind: "seat", seat: Number.parseInt(rest, 10) };
  }

  if (raw.startsWith(FACTION_PREFIX)) {
    const rest = raw.slice(FACTION_PREFIX.length);
    if (rest === "villagers") return { kind: "faction", faction: "villagers" };
    if (rest === "wolves") return { kind: "faction", faction: "wolves" };
    return null;
  }

  return null;
}

// ---------- decision ----------

function decide(parsed: ParsedVisibility | null, viewer: Viewer): boolean {
  // Malformed → deny for everyone, including the dead.
  if (parsed === null) return false;

  // Admin → deny for everyone, including the dead.
  if (parsed.kind === "admin") return false;

  // Dead-sees-all (post-elimination privilege).
  if (!viewer.alive) return true;

  switch (parsed.kind) {
    case "public":
      return true;
    case "seat":
      return parsed.seat === viewer.seat;
    case "faction":
      return parsed.faction === viewer.faction;
  }
}

// ---------- public API ----------

/**
 * Per-event predicate. Use this when you're streaming events one at
 * a time (e.g. spectator WS push loop). For batch filtering of an
 * already-materialised array, `filterVisibleEvents` is clearer.
 */
export function canSee(
  event: { readonly visibility: string },
  viewer: Viewer,
): boolean {
  return decide(parseVisibility(event.visibility), viewer);
}

/**
 * Batch filter. Returns a new array; input is not mutated. Order is
 * preserved. Empty input returns an empty array.
 *
 * This is the primitive behind the database-backed
 * `queryVisibleEvents(matchId, viewer)` helper — both share the
 * same truth table (verified by `tests/game/visibility.test.ts`).
 */
export function filterVisibleEvents(
  events: readonly MatchEventRecord[],
  viewer: Viewer,
): MatchEventRecord[] {
  const result: MatchEventRecord[] = [];
  for (const event of events) {
    if (canSee(event, viewer)) {
      result.push(event);
    }
  }
  return result;
}
