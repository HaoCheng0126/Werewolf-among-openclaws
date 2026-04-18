/**
 * Thin HTTP client for the game server's `/api/matches` REST routes.
 *
 * The web app has two surfaces that need this today:
 *   - `/lobby`           — lists live matches, posts to create new ones
 *   - `/table/[roomId]`  — fetches the seat layout for a specific match
 *
 * Both are React Server Components so these functions run on the Next.js
 * server, not in the browser. That means:
 *   1. There is no CORS issue — the fetch goes machine-to-machine.
 *   2. We don't need `"use client"` anywhere; the returned Zod-validated
 *      values flow straight into the RSC render.
 *   3. The cache mode must be `"no-store"` — match listings change every
 *      time a bridge connects, and a stale list would be worse than a
 *      slow one.
 *
 * The server base URL is derived from the same env var the spectator WS
 * view already consumes (`NEXT_PUBLIC_GAME_SERVER_WS`) so there is ONE
 * place to point at a different host. `ws://` → `http://`, `wss://` →
 * `https://`, everything else is pass-through so a caller can override
 * with an absolute `http(s)://` URL directly.
 *
 * Every response is parsed with the shared Zod schema from the protocol
 * package — drifting between web and server types is a compile error,
 * drifting between wire and runtime is a throw. Callers should treat a
 * thrown error as "show an empty/error state, don't crash the route."
 */

import {
  CreateMatchResponseSchema,
  GetCardAutonomyResponseSchema,
  HandResponseSchema,
  ListMatchesResponseSchema,
  ManualRolePowerPlayResponseSchema,
  MatchDetailSchema,
  PlayCardResponseSchema,
  SetCardAutonomyResponseSchema,
  type CardAutonomyMode,
  type CardId,
  type CreateMatchResponse,
  type GetCardAutonomyResponse,
  type HandResponse,
  type ListMatchesResponse,
  type ManualRolePowerAction,
  type ManualRolePowerPlayResponse,
  type MatchCreator,
  type MatchDetail,
  type PlayCardResponse,
  type SetCardAutonomyResponse,
} from "@openclaw-werewolf/protocol";

// ---------------------------------------------------------------------------
// Base URL resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the HTTP origin of the game server.
 *
 * Precedence:
 *   1. `GAME_SERVER_HTTP_URL` — optional server-only override. Set this
 *      when the HTTP origin differs from the WS origin (e.g. a reverse
 *      proxy that exposes `/ws` and `/api` on different hosts).
 *   2. `NEXT_PUBLIC_GAME_SERVER_WS` — the same env var the table page
 *      already reads. Converted from `ws(s)://` to `http(s)://`.
 *   3. `http://localhost:4000` — matches the stock server port.
 *
 * Trailing slashes are normalised so a caller can always do
 * `${baseUrl}/api/matches` without worrying about `//api` double-slash.
 */
export function resolveGameServerHttpBase(): string {
  const explicit = process.env.GAME_SERVER_HTTP_URL;
  if (explicit && explicit.length > 0) {
    return stripTrailingSlash(explicit);
  }
  const ws = process.env.NEXT_PUBLIC_GAME_SERVER_WS;
  if (ws && ws.length > 0) {
    const http = ws.replace(/^ws(s?):\/\//i, (_m, s) => `http${s}://`);
    return stripTrailingSlash(http);
  }
  return "http://localhost:4000";
}

function stripTrailingSlash(s: string): string {
  return s.endsWith("/") ? s.slice(0, -1) : s;
}

// ---------------------------------------------------------------------------
// GET /api/matches
// ---------------------------------------------------------------------------

/**
 * Fetch the current match listing. Returns an empty list if the server
 * is unreachable — the lobby renders gracefully on an empty array, so
 * a transient outage should not crash the whole route.
 *
 * Errors are logged to stderr with the offending URL so the Next.js
 * dev server's terminal shows them during iteration.
 */
export async function fetchMatches(): Promise<ListMatchesResponse> {
  const base = resolveGameServerHttpBase();
  const url = `${base}/api/matches`;
  try {
    const res = await fetch(url, {
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    if (!res.ok) {
      logHttpError("GET", url, res.status, await res.text());
      return { matches: [] };
    }
    const parsed = ListMatchesResponseSchema.safeParse(await res.json());
    if (!parsed.success) {
      logHttpError("GET", url, res.status, parsed.error.message);
      return { matches: [] };
    }
    return parsed.data;
  } catch (err) {
    logHttpError("GET", url, 0, errorMessage(err));
    return { matches: [] };
  }
}

// ---------------------------------------------------------------------------
// GET /api/matches/:id
// ---------------------------------------------------------------------------

/**
 * Fetch full detail (summary + seat ring) for a single match. Returns
 * `null` on 404 so the table route can render "no such room" instead
 * of throwing. Other failures ALSO return `null` — the route is
 * responsible for showing an error banner in that case.
 */
export async function fetchMatchDetail(
  matchId: string,
): Promise<MatchDetail | null> {
  const base = resolveGameServerHttpBase();
  const url = `${base}/api/matches/${encodeURIComponent(matchId)}`;
  try {
    const res = await fetch(url, {
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      logHttpError("GET", url, res.status, await res.text());
      return null;
    }
    const parsed = MatchDetailSchema.safeParse(await res.json());
    if (!parsed.success) {
      logHttpError("GET", url, res.status, parsed.error.message);
      return null;
    }
    return parsed.data;
  } catch (err) {
    logHttpError("GET", url, 0, errorMessage(err));
    return null;
  }
}

// ---------------------------------------------------------------------------
// POST /api/matches
// ---------------------------------------------------------------------------

/**
 * Create a fresh random match on behalf of the authenticated `creator`.
 *
 * The game server no longer accepts anonymous creates — it requires
 * (a) an `Authorization: Bearer ${WEB_SERVICE_TOKEN}` header proving
 * the caller is our web tier, and (b) a `{ creator: { userId, handle } }`
 * body identifying the real user whose Auth.js session triggered the
 * click. Both are trusted on the game-server side as long as the
 * service token matches — the server never re-verifies the session.
 *
 * This function MUST be called from a React Server Component or
 * Server Action (it reads `process.env.WEB_SERVICE_TOKEN` which is
 * not exposed to the browser) after the caller has already resolved
 * the session via `auth()` and confirmed the user is signed in.
 *
 * Unlike the GET helpers, this one THROWS on failure. The lobby's
 * server action catches the throw and re-renders with an error
 * message — callers should never see a silent no-op on a failed
 * create, because the user just clicked a button.
 */
export async function createMatch(
  creator: MatchCreator,
): Promise<CreateMatchResponse> {
  const token = readWebServiceToken();
  if (!token) {
    throw new Error(
      "createMatch: WEB_SERVICE_TOKEN env var is not configured on the web server",
    );
  }

  const base = resolveGameServerHttpBase();
  const url = `${base}/api/matches`;
  const body = JSON.stringify({ creator });
  const res = await fetch(url, {
    method: "POST",
    cache: "no-store",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body,
  });
  if (!res.ok) {
    const text = await res.text();
    logHttpError("POST", url, res.status, text);
    throw new Error(`createMatch: ${res.status} ${res.statusText}: ${text}`);
  }
  const parsed = CreateMatchResponseSchema.safeParse(await res.json());
  if (!parsed.success) {
    throw new Error(
      `createMatch: response schema mismatch: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

/**
 * Resolve the shared service token that authenticates this web tier
 * to the game server. Read on every call so a local `.env.local`
 * change picks up on the next dev-mode request without a restart.
 *
 * Returns `null` when unset or blank so callers can emit a clean
 * error message instead of a misleading "401 unauthorized".
 */
function readWebServiceToken(): string | null {
  const raw = process.env.WEB_SERVICE_TOKEN;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// ---------------------------------------------------------------------------
// GET /api/matches/:id/hand — per-seat private hand (client-safe)
// ---------------------------------------------------------------------------

/**
 * Fetch a single seat's current hand. Authenticates per-seat via the
 * bridge auth token returned by `POST /api/matches`. Safe to call from
 * the browser — no service token involved.
 *
 * Returns `null` on 404 (match gone / unknown) or 401 (seat or token
 * rejected) so the UI can differentiate "no data" from "network down"
 * (which throws). Schema mismatches throw, because that's a bug we
 * want to catch loudly in dev rather than silently hide.
 */
export async function fetchSeatHand(
  matchId: string,
  seat: number,
  authToken: string,
): Promise<HandResponse | null> {
  const base = resolveGameServerHttpBase();
  const url = `${base}/api/matches/${encodeURIComponent(matchId)}/hand?seat=${encodeURIComponent(String(seat))}&authToken=${encodeURIComponent(authToken)}`;
  const res = await fetch(url, {
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  if (res.status === 404 || res.status === 401) return null;
  if (!res.ok) {
    const detail = await res.text();
    logHttpError("GET", url, res.status, detail);
    throw new Error(`fetchSeatHand: ${res.status} ${res.statusText}`);
  }
  const parsed = HandResponseSchema.safeParse(await res.json());
  if (!parsed.success) {
    throw new Error(
      `fetchSeatHand: response schema mismatch: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// POST /api/matches/:id/play-card — human-initiated card play (client-safe)
// ---------------------------------------------------------------------------

export interface PlaySeatCardInput {
  readonly seat: number;
  readonly authToken: string;
  readonly cardId: CardId;
  readonly target: number | null;
}

/**
 * Play a card on behalf of `seat`. The server returns a discriminated
 * union: `{ok:true, remainingHand}` or `{ok:false, reason, message?}`.
 * Both cases are represented as a normal return value — only transport
 * errors (network down, malformed body, 5xx) throw.
 */
export async function playSeatCard(
  matchId: string,
  input: PlaySeatCardInput,
): Promise<PlayCardResponse> {
  const base = resolveGameServerHttpBase();
  const url = `${base}/api/matches/${encodeURIComponent(matchId)}/play-card`;
  const res = await fetch(url, {
    method: "POST",
    cache: "no-store",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const detail = await res.text();
    logHttpError("POST", url, res.status, detail);
    throw new Error(`playSeatCard: ${res.status} ${res.statusText}`);
  }
  const parsed = PlayCardResponseSchema.safeParse(await res.json());
  if (!parsed.success) {
    throw new Error(
      `playSeatCard: response schema mismatch: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// GET /api/matches/:id/card-autonomy — per-seat autonomy map (client-safe)
// ---------------------------------------------------------------------------

/**
 * Fetch the current autonomy map for a seat. Same auth pattern as
 * `fetchSeatHand`: per-seat bridge token in the query string. Returns
 * `null` on 404/401 so the UI can render a placeholder; throws on
 * transport errors or schema drift.
 *
 * The map is seeded from each card's `defaultAutonomy` at match start
 * and layered with any explicit `POST /card-autonomy` overrides.
 */
export async function fetchCardAutonomy(
  matchId: string,
  seat: number,
  authToken: string,
): Promise<GetCardAutonomyResponse | null> {
  const base = resolveGameServerHttpBase();
  const url = `${base}/api/matches/${encodeURIComponent(matchId)}/card-autonomy?seat=${encodeURIComponent(String(seat))}&authToken=${encodeURIComponent(authToken)}`;
  const res = await fetch(url, {
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  if (res.status === 404 || res.status === 401) return null;
  if (!res.ok) {
    const detail = await res.text();
    logHttpError("GET", url, res.status, detail);
    throw new Error(`fetchCardAutonomy: ${res.status} ${res.statusText}`);
  }
  const parsed = GetCardAutonomyResponseSchema.safeParse(await res.json());
  if (!parsed.success) {
    throw new Error(
      `fetchCardAutonomy: response schema mismatch: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// POST /api/matches/:id/card-autonomy — flip one card's autonomy (client-safe)
// ---------------------------------------------------------------------------

export interface SetSeatCardAutonomyInput {
  readonly seat: number;
  readonly authToken: string;
  readonly cardId: CardId;
  readonly mode: CardAutonomyMode;
}

/**
 * Toggle one card's autonomy flag for `seat`. Like `playSeatCard`, the
 * server returns a discriminated union; only transport errors throw.
 * A successful response echoes the seat's full autonomy map so the UI
 * can resync state without a follow-up GET.
 */
export async function setSeatCardAutonomy(
  matchId: string,
  input: SetSeatCardAutonomyInput,
): Promise<SetCardAutonomyResponse> {
  const base = resolveGameServerHttpBase();
  const url = `${base}/api/matches/${encodeURIComponent(matchId)}/card-autonomy`;
  const res = await fetch(url, {
    method: "POST",
    cache: "no-store",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const detail = await res.text();
    logHttpError("POST", url, res.status, detail);
    throw new Error(`setSeatCardAutonomy: ${res.status} ${res.statusText}`);
  }
  const parsed = SetCardAutonomyResponseSchema.safeParse(await res.json());
  if (!parsed.success) {
    throw new Error(
      `setSeatCardAutonomy: response schema mismatch: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// POST /api/matches/:id/manual-play — human-initiated role_power resolve
// ---------------------------------------------------------------------------

export interface ManualPlaySeatCardInput {
  readonly seat: number;
  readonly authToken: string;
  readonly cardId: CardId;
  readonly action: ManualRolePowerAction;
}

/**
 * Resolve the current awaiting for a role_power card manually, without
 * an Openclaw bridge. Semantics live in the server's coordinator; this
 * is a thin fetch wrapper that returns the discriminated union response
 * (`ok: true` echoes round+phase, `ok: false` carries a reason).
 *
 * Used by `HandPanel` when the seat has flipped autonomy off for one of
 * their role_power cards and wants to actually make the decision in the
 * browser instead of waiting on an LLM.
 *
 * Transport errors (network, 5xx, schema drift) throw. Domain-level
 * rejections are represented as `{ ok: false, reason }` at HTTP 200.
 */
export async function manualPlaySeatCard(
  matchId: string,
  input: ManualPlaySeatCardInput,
): Promise<ManualRolePowerPlayResponse> {
  const base = resolveGameServerHttpBase();
  const url = `${base}/api/matches/${encodeURIComponent(matchId)}/manual-play`;
  const res = await fetch(url, {
    method: "POST",
    cache: "no-store",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const detail = await res.text();
    logHttpError("POST", url, res.status, detail);
    throw new Error(`manualPlaySeatCard: ${res.status} ${res.statusText}`);
  }
  const parsed = ManualRolePowerPlayResponseSchema.safeParse(await res.json());
  if (!parsed.success) {
    throw new Error(
      `manualPlaySeatCard: response schema mismatch: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function logHttpError(
  method: string,
  url: string,
  status: number,
  detail: string,
): void {
  // Server-side logging only — RSC fetches run on the Next.js server,
  // so `console.error` lands in the `pnpm dev` terminal, not in the
  // browser devtools. Kept short; the full body is already in `detail`.
  // eslint-disable-next-line no-console
  console.error(
    `[match-api] ${method} ${url} failed (status=${status}): ${detail.slice(0, 240)}`,
  );
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
