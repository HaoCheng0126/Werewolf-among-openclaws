/**
 * Guest identity — lets someone create a match without signing in.
 *
 * The game server's `POST /api/matches` accepts any non-empty
 * `{userId, handle}` as the creator (see `MatchCreatorSchema` in
 * `packages/protocol/src/index.ts`). It doesn't re-verify against the
 * `users` table — the web tier's `WEB_SERVICE_TOKEN` is the trust
 * boundary. That means a cookie-backed guest identity is enough to
 * open a table without touching Postgres or Auth.js.
 *
 * Why a cookie (instead of a per-request random id)?
 *   - A single browser that creates two matches in a row gets ONE
 *     handle across both, so friends see the same "访客-3F7B" both
 *     times. Same mental model as a logged-in user.
 *   - Invite links the guest shared still point at "their" matches
 *     after a refresh, because the creator's cookie is what
 *     `readMatchCredentials` keys on.
 *   - Cleared automatically after 30 days of inactivity — no server
 *     state to garbage-collect.
 *
 * Why NOT stash it in localStorage?
 *   - The match-creation flow is a server action. Server actions read
 *     cookies, not localStorage. Going through the cookie jar keeps
 *     everything on one code path.
 *   - httpOnly means browser JS can't read (or forge) the handle.
 *
 * Threat model notes:
 *   - A guest can mint arbitrary many identities by clearing cookies.
 *     Rate limiting belongs at the reverse-proxy / nginx layer, not
 *     here — this file is the "how to write the cookie" layer, not
 *     the "how to stop abuse" layer.
 *   - The handle is decorative; the engine never believes anything
 *     about identity from it. All authentication inside the match is
 *     via per-seat `authToken`s, which are issued by the game server
 *     at match-creation time.
 */

import { cookies } from "next/headers";
import { randomUUID, randomBytes } from "node:crypto";

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

export interface GuestIdentity {
  readonly userId: string;
  readonly handle: string;
  readonly createdAt: number;
}

const COOKIE_NAME = "oc-guest-id";
// Thirty days. Matches the next-auth session length so a guest's
// "lifetime" feels symmetric with a signed-in user's.
const COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/**
 * Read the guest identity from the request's cookie jar, or mint a
 * fresh one and write it back. Always returns a valid identity, so
 * callers can treat this as "get me the current guest, period" without
 * a null branch.
 *
 * Re-minting also triggers when the existing cookie fails shape
 * validation — a user who hand-edits the cookie value just gets a new
 * random identity on the next server action, no error surfaced.
 */
export async function readOrMintGuestIdentity(): Promise<GuestIdentity> {
  const store = await cookies();
  const raw = store.get(COOKIE_NAME);
  const existing = raw ? tryParseGuestIdentity(raw.value) : null;
  if (existing !== null) return existing;

  const fresh = generateGuestIdentity();
  store.set({
    name: COOKIE_NAME,
    value: JSON.stringify(fresh),
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: COOKIE_MAX_AGE_SECONDS,
  });
  return fresh;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit testing)
// ---------------------------------------------------------------------------

/**
 * Mint a fresh guest identity using Node's CSPRNG. Kept free of
 * `cookies()` / I/O so tests can call it directly.
 *
 * `userId` shape: `guest-<uuid>`. The `guest-` prefix lets downstream
 * log readers distinguish guest matches from GitHub-authenticated ones
 * at a glance, even though the game server treats both identically.
 *
 * `handle` shape: `访客-<4 hex>`. Four hex chars (65,536 possibilities)
 * is plenty for a single lobby — collisions are cosmetic, not
 * security-relevant, because the engine never dedupes on handle.
 */
export function generateGuestIdentity(): GuestIdentity {
  return {
    userId: `guest-${randomUUID()}`,
    handle: `访客-${randomBytes(2).toString("hex").toUpperCase()}`,
    createdAt: Date.now(),
  };
}

/**
 * Parse and validate a stringified guest identity. Returns `null` on
 * any shape violation so the caller can treat "bad cookie" the same as
 * "no cookie" and re-mint silently.
 */
export function tryParseGuestIdentity(raw: string): GuestIdentity | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const rec = parsed as Record<string, unknown>;
  const userId = rec.userId;
  const handle = rec.handle;
  const createdAt = rec.createdAt;
  if (typeof userId !== "string" || userId.length === 0) return null;
  if (typeof handle !== "string" || handle.length === 0) return null;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return null;
  return { userId, handle, createdAt };
}
