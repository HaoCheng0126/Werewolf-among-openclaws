/**
 * Per-match seat credential cookie.
 *
 * `POST /api/matches` returns 9 `SeatJoinCredential` packets — one per
 * seat, carrying the `joinCode` a bridge needs to claim a seat and the
 * `authToken` a human player or bridge needs to authenticate subsequent
 * HTTP/WS calls (`/api/matches/:id/hand`, `/api/matches/:id/play-card`,
 * `/ws/agent`, etc.). The game server shows these tokens to the creator
 * exactly once and never again — if the web tier loses them, the only
 * recovery is to create a new match.
 *
 * The tokens are sensitive enough that they must never end up in the
 * URL bar (no `?authToken=…`) nor in browser localStorage (readable by
 * injected scripts). Persisting them as an HTTP-only cookie scoped to
 * the match's table route gives us three useful properties:
 *
 *   1. The cookie is scoped to `path=/table/<matchId>`, so unrelated
 *      pages (lobby, `/me`, error routes) don't even receive it on
 *      their RSC requests — a narrower blast radius if a rogue route
 *      ever logs request headers.
 *   2. `httpOnly: true` keeps the token out of reach of
 *      `document.cookie`, so a hypothetical XSS can't lift it.
 *   3. `sameSite: "lax"` still lets the top-level navigation from the
 *      lobby's `<form action={handleCreateMatch}>` redirect carry the
 *      cookie along on the first GET into `/table/<matchId>`.
 *
 * This module is used ONLY from server-only code paths (server actions
 * and React Server Components). It reads `cookies()` from
 * `next/headers`, which throws at runtime in a client component.
 */

import { cookies } from "next/headers";
import type { SeatJoinCredential } from "@openclaw-werewolf/protocol";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * 24 hours. A match is expected to run for ~30 minutes end-to-end, so
 * a one-day window comfortably spans refreshes, browser restarts, and
 * "come back tomorrow to see the post-game screen" use cases, while
 * preventing tokens from lingering indefinitely after the match ends.
 */
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24;

/**
 * Unique per-match cookie name so a single browser can hold credentials
 * for multiple simultaneous matches without overwriting each other.
 *
 * The match id is URL-safe (ULID-like, `/^[a-zA-Z0-9_-]+$/`) so we
 * don't need to percent-encode it here — the server never issues an id
 * with characters a cookie header can't carry.
 */
function cookieName(matchId: string): string {
  return `oc-match-${matchId}`;
}

/**
 * Scope cookies to `/table/<matchId>` so:
 *   - the lobby RSC doesn't receive them on every list refresh,
 *   - `/me` doesn't receive them at all,
 *   - the table page and its child server actions (future) do.
 *
 * Must match exactly on both the write and the read — cookies with
 * different paths are separate cookies.
 */
function cookiePath(matchId: string): string {
  return `/table/${matchId}`;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * The subset of `SeatJoinCredential` we actually persist. `joinCode`
 * is not needed by the web UI after create (the server already
 * auto-dispatches fake bridges) — but we keep it in the cookie because
 * a future "invite a friend to seat 3" flow will need it on the
 * originator's side, and dropping it now would force a cookie schema
 * migration later.
 */
export type MatchSeatCredential = SeatJoinCredential;

interface MatchCredentialsShape {
  readonly matchId: string;
  readonly credentials: ReadonlyArray<MatchSeatCredential>;
}

// ---------------------------------------------------------------------------
// Write path (server action only)
// ---------------------------------------------------------------------------

/**
 * Persist the per-seat credentials returned by `createMatch(...)` as
 * an HTTP-only cookie scoped to `/table/<matchId>`. Call this from the
 * lobby's server action between `createMatch` and `redirect`, so the
 * browser receives the cookie on the 303 redirect to the table page.
 *
 * Silently no-ops if the credentials array is empty — a zero-seat
 * match can't happen in practice, but we don't want to emit a malformed
 * cookie if the server ever ships an edge case.
 */
export async function persistMatchCredentials(
  matchId: string,
  credentials: ReadonlyArray<MatchSeatCredential>,
): Promise<void> {
  if (credentials.length === 0) return;
  const payload: MatchCredentialsShape = { matchId, credentials };
  const store = await cookies();
  store.set({
    name: cookieName(matchId),
    value: JSON.stringify(payload),
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: cookiePath(matchId),
    maxAge: COOKIE_MAX_AGE_SECONDS,
  });
}

// ---------------------------------------------------------------------------
// Read path (RSC)
// ---------------------------------------------------------------------------

/**
 * Read the per-match credential cookie. Returns `null` when absent or
 * when the cookie body fails a defensive shape check — a corrupt cookie
 * (user editing, protocol drift) should never crash the route.
 *
 * This is intentionally forgiving: we re-validate each credential
 * entry and silently drop malformed ones rather than throwing. The
 * caller sees either a valid array of credentials or `null`, which
 * means "treat the viewer as unauthenticated for this match."
 */
export async function readMatchCredentials(
  matchId: string,
): Promise<MatchCredentialsShape | null> {
  const store = await cookies();
  const raw = store.get(cookieName(matchId));
  if (!raw || raw.value.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw.value);
    if (!isCredentialsShape(parsed)) return null;
    if (parsed.matchId !== matchId) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Convenience helper for the most common read: "what's seat N's auth
 * token in this match?" Returns `null` when the cookie is absent, the
 * match id mismatches, or the seat isn't in the credentials array.
 */
export async function readSeatAuthToken(
  matchId: string,
  seatNo: number,
): Promise<string | null> {
  const creds = await readMatchCredentials(matchId);
  if (!creds) return null;
  const hit = creds.credentials.find((c) => c.seatNo === seatNo);
  return hit ? hit.authToken : null;
}

// ---------------------------------------------------------------------------
// Defensive parsing
// ---------------------------------------------------------------------------

function isCredentialsShape(v: unknown): v is MatchCredentialsShape {
  if (typeof v !== "object" || v === null) return false;
  const obj = v as Record<string, unknown>;
  if (typeof obj.matchId !== "string") return false;
  if (!Array.isArray(obj.credentials)) return false;
  return obj.credentials.every(isSeatCredential);
}

function isSeatCredential(v: unknown): v is MatchSeatCredential {
  if (typeof v !== "object" || v === null) return false;
  const obj = v as Record<string, unknown>;
  return (
    typeof obj.seatNo === "number" &&
    Number.isInteger(obj.seatNo) &&
    obj.seatNo > 0 &&
    typeof obj.joinCode === "string" &&
    typeof obj.authToken === "string"
  );
}
