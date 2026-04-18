/**
 * HTTP REST routes for the lobby/table flow.
 *
 * Scope:
 *   - `GET  /api/matches`        → `ListMatchesResponse`
 *   - `GET  /api/matches/:id`    → `MatchDetail`
 *   - `POST /api/matches`        → `CreateMatchResponse`
 *
 * The agent bridge never touches HTTP — bridges talk WebSocket to
 * `/ws/agent`. These routes exist so the Next.js web layer can list
 * live matches, fetch a table's seat layout without hard-coding
 * `DEMO_SEATS`, and create a fresh random match from the lobby's
 * "创建" button.
 *
 * Wire format: JSON with `application/json; charset=utf-8`. Errors
 * follow a simple `{ error: { code, message } }` envelope — nothing
 * fancy, because the web layer is the only consumer and it can parse
 * this trivially.
 *
 * The router keeps its responses small: credentials are returned ONCE
 * from POST and never echoed from GET. Any caller who loses them
 * has to create a new match.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CreateMatchRequestSchema,
  type CreateMatchResponse,
  type GetCardAutonomyResponse,
  type HandResponse,
  type ListMatchesResponse,
  type MatchDetail,
  ManualRolePowerPlayRequestSchema,
  type ManualRolePowerPlayResponse,
  PlayCardRequestSchema,
  type PlayCardResponse,
  SetCardAutonomyRequestSchema,
  type SetCardAutonomyResponse,
} from "@openclaw-werewolf/protocol";
import type { MatchManager } from "./match-manager.js";

// ---------------------------------------------------------------------------
// Service-token auth
// ---------------------------------------------------------------------------

/**
 * Shared secret between the Next.js web server and this game server.
 * The web RSC that owns the Auth.js session calls `POST /api/matches`
 * with `Authorization: Bearer ${WEB_SERVICE_TOKEN}` and a body that
 * carries the authenticated creator's identity. The game server does
 * not re-verify the session itself — it trusts the body as long as
 * the service token matches.
 *
 * Threat model: spoofable if the token leaks. Acceptable for dev and
 * single-tenant deployments where web + server sit behind the same
 * trust boundary. Swap for a JWT-from-web-to-server handshake when
 * the boundary expands.
 *
 * The token is read on every request (rather than cached at module
 * load) so tests can set the env var between cases without
 * re-importing this file.
 */
function readServiceToken(): string | null {
  const raw = process.env.WEB_SERVICE_TOKEN;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Extract the bearer token from an `Authorization: Bearer <token>`
 * header. Case-insensitive scheme match, tolerant of extra spaces.
 * Returns `null` if the header is missing or mis-formatted.
 */
function readBearerToken(req: IncomingMessage): string | null {
  const header = req.headers["authorization"];
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1]?.trim();
  return token && token.length > 0 ? token : null;
}

// ---------------------------------------------------------------------------
// Public entrypoint
// ---------------------------------------------------------------------------

/**
 * Try to handle an HTTP request as an `/api/*` route. Returns `true`
 * if the request matched and the response was written, `false` if the
 * caller should continue with its own routing (e.g. `/health`).
 *
 * Non-matching methods on matching paths (e.g. `DELETE /api/matches`)
 * count as "handled" with a 405 — we don't want them falling through
 * to a 404 that implies the route doesn't exist at all.
 */
export async function tryHandleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  manager: MatchManager,
  onLog?: (message: string) => void,
): Promise<boolean> {
  const url = req.url;
  if (!url || !url.startsWith("/api/")) return false;

  // Strip query string for matching. We don't use any `?foo=` params
  // on these routes today.
  const path = url.split("?", 1)[0]!;

  // Preflight. The Next.js dev server's RSC fetches run server-side
  // and don't issue CORS preflights, but a client-side form-action
  // fallback might — answer any OPTIONS on an /api/* path with a
  // generic allow-all envelope.
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "600",
    });
    res.end();
    return true;
  }

  try {
    if (path === "/api/matches") {
      if (req.method === "GET") {
        return handleListMatches(res, manager);
      }
      if (req.method === "POST") {
        return await handleCreateMatch(req, res, manager, onLog);
      }
      return sendJsonError(res, 405, "method_not_allowed", req.method ?? "");
    }

    // `/api/matches/:id[/subresource]`
    const detailPrefix = "/api/matches/";
    if (path.startsWith(detailPrefix)) {
      const tail = path.slice(detailPrefix.length);
      // Split on the first "/" only — the matchId itself never
      // contains a slash, so this cleanly separates "<id>" from
      // "<id>/hand" or "<id>/play-card".
      const slashAt = tail.indexOf("/");
      const rawId = slashAt < 0 ? tail : tail.slice(0, slashAt);
      const subpath = slashAt < 0 ? "" : tail.slice(slashAt + 1);
      const matchId = decodeURIComponent(rawId);
      if (!matchId) {
        return sendJsonError(res, 400, "bad_match_id", `"${matchId}"`);
      }

      if (subpath === "") {
        if (req.method === "GET") {
          return handleGetMatch(res, manager, matchId);
        }
        return sendJsonError(res, 405, "method_not_allowed", req.method ?? "");
      }

      if (subpath === "hand") {
        if (req.method === "GET") {
          return handleGetHand(req, res, manager, matchId);
        }
        return sendJsonError(res, 405, "method_not_allowed", req.method ?? "");
      }

      if (subpath === "play-card") {
        if (req.method === "POST") {
          return await handlePlayCard(req, res, manager, matchId, onLog);
        }
        return sendJsonError(res, 405, "method_not_allowed", req.method ?? "");
      }

      if (subpath === "card-autonomy") {
        if (req.method === "GET") {
          return handleGetCardAutonomy(req, res, manager, matchId);
        }
        if (req.method === "POST") {
          return await handleSetCardAutonomy(req, res, manager, matchId, onLog);
        }
        return sendJsonError(res, 405, "method_not_allowed", req.method ?? "");
      }

      if (subpath === "manual-play") {
        if (req.method === "POST") {
          return await handleManualPlay(req, res, manager, matchId, onLog);
        }
        return sendJsonError(res, 405, "method_not_allowed", req.method ?? "");
      }

      return sendJsonError(res, 404, "not_found", path);
    }

    // Unknown /api/* path — treat as handled with a 404 rather than
    // letting the caller fall through to `/health` which would also
    // 404 for unknown paths. Explicit is kinder.
    return sendJsonError(res, 404, "not_found", path);
  } catch (err) {
    // Defensive: any thrown error in a route handler becomes a 500
    // with a terse JSON envelope. Full detail stays in the log.
    const message = err instanceof Error ? err.message : String(err);
    onLog?.(`http route ${req.method} ${path} failed: ${message}`);
    return sendJsonError(res, 500, "internal_error", "unexpected failure");
  }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

function handleListMatches(res: ServerResponse, manager: MatchManager): true {
  const payload: ListMatchesResponse = {
    matches: [...manager.listSummaries()],
  };
  sendJson(res, 200, payload);
  return true;
}

function handleGetMatch(
  res: ServerResponse,
  manager: MatchManager,
  matchId: string,
): true {
  const detail = manager.getDetail(matchId);
  if (!detail) {
    sendJsonError(res, 404, "unknown_match", matchId);
    return true;
  }
  const payload: MatchDetail = detail;
  sendJson(res, 200, payload);
  return true;
}

async function handleCreateMatch(
  req: IncomingMessage,
  res: ServerResponse,
  manager: MatchManager,
  onLog: ((message: string) => void) | undefined,
): Promise<true> {
  // Step 1: verify the shared service token. If `WEB_SERVICE_TOKEN`
  // is unset we refuse every POST — better to hard-fail here than to
  // silently accept anonymous creates in production.
  const expected = readServiceToken();
  if (!expected) {
    onLog?.(
      "POST /api/matches rejected: WEB_SERVICE_TOKEN env var not configured",
    );
    sendJsonError(
      res,
      503,
      "service_token_unconfigured",
      "WEB_SERVICE_TOKEN env var is not set on the game server",
    );
    return true;
  }
  const presented = readBearerToken(req);
  if (presented !== expected) {
    sendJsonError(
      res,
      401,
      "unauthorized",
      "valid Authorization: Bearer <WEB_SERVICE_TOKEN> required",
    );
    return true;
  }

  // Step 2: drain and validate the request body. The schema now
  // requires `{ creator: { userId, handle } }` — the web layer fills
  // this in from its Auth.js session before forwarding.
  let raw: string;
  try {
    raw = await readRequestBody(req);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendJsonError(res, 413, "body_too_large", message);
    return true;
  }

  let parsedJson: unknown;
  try {
    parsedJson = raw.length > 0 ? JSON.parse(raw) : {};
  } catch {
    sendJsonError(res, 400, "bad_json", "body is not valid JSON");
    return true;
  }

  const parseResult = CreateMatchRequestSchema.safeParse(parsedJson);
  if (!parseResult.success) {
    const issue = parseResult.error.issues[0];
    const message = issue
      ? `${issue.path.join(".") || "(root)"}: ${issue.message}`
      : "body does not match CreateMatchRequest";
    sendJsonError(res, 400, "bad_body", message);
    return true;
  }

  // Step 3: hand the validated creator off to the manager.
  const created = manager.createRandomMatch(parseResult.data.creator);
  const detail = manager.getDetail(created.credentials.matchId);
  if (!detail) {
    // Should never happen — createRandomMatch just inserted it.
    sendJsonError(res, 500, "internal_error", "detail lookup missed");
    return true;
  }

  const payload: CreateMatchResponse = {
    matchId: created.credentials.matchId,
    summary: detail.summary,
    seats: detail.seats,
    credentials: [...created.credentials.seats],
  };

  onLog?.(
    `match created via HTTP: ${created.credentials.matchId} ` +
      `(display=${created.credentials.displayCode}, ` +
      `by=@${parseResult.data.creator.handle})`,
  );

  sendJson(res, 201, payload);
  return true;
}

/**
 * `GET /api/matches/:id/hand?seat=N&authToken=T` — private hand
 * inspection.
 *
 * We authenticate purely with the per-seat bridge auth token (the same
 * token `POST /api/matches` returned in `credentials[*].authToken`).
 * This is NOT a lobby route — callers must already have seat ownership
 * to see any data. The shared service token is deliberately NOT
 * required here because a browser tab the creator uses to view their
 * own hand does not (and should not) carry the server-to-server
 * secret.
 *
 * Threat model: leaked per-seat token = opponent can see that seat's
 * hand. Acceptable for demo; tighten with a session-scoped JWT when
 * Auth.js lands fully.
 */
function handleGetHand(
  req: IncomingMessage,
  res: ServerResponse,
  manager: MatchManager,
  matchId: string,
): true {
  const url = req.url ?? "";
  const q = url.indexOf("?");
  const query = q >= 0 ? new URLSearchParams(url.slice(q + 1)) : new URLSearchParams();

  const seatRaw = query.get("seat");
  const authToken = query.get("authToken");
  if (!seatRaw || !authToken) {
    sendJsonError(res, 400, "bad_query", "seat and authToken required");
    return true;
  }
  const seat = Number.parseInt(seatRaw, 10);
  if (!Number.isInteger(seat) || seat <= 0) {
    sendJsonError(res, 400, "bad_query", `invalid seat "${seatRaw}"`);
    return true;
  }

  const coordinator = manager.getCoordinator(matchId);
  if (!coordinator) {
    sendJsonError(res, 404, "unknown_match", matchId);
    return true;
  }

  if (!coordinator.authorizeSeat(seat, authToken)) {
    // Same 401 whether the seat is unknown or the token is wrong — no
    // enumeration oracle.
    sendJsonError(res, 401, "unauthorized", "seat or authToken rejected");
    return true;
  }

  const payload: HandResponse = {
    matchId,
    seat,
    cards: [...coordinator.getHand(seat)],
  };
  sendJson(res, 200, payload);
  return true;
}

/**
 * `POST /api/matches/:id/play-card` — human-initiated card play.
 *
 * Body: `PlayCardRequest` (seat, authToken, cardId, target).
 * Authentication is per-seat (same as `hand`) — no service token
 * required. The coordinator re-validates inside `playCard` so this
 * handler only has to:
 *   1. Parse and validate the body against the Zod schema.
 *   2. Look up the coordinator for `matchId`.
 *   3. Delegate and echo the response.
 *
 * A 200 is returned for BOTH success and domain-level rejection; the
 * caller branches on `response.ok`. A 4xx is only used for malformed
 * input or unknown match — things the client should fix before
 * retrying the same shape.
 */
async function handlePlayCard(
  req: IncomingMessage,
  res: ServerResponse,
  manager: MatchManager,
  matchId: string,
  onLog: ((message: string) => void) | undefined,
): Promise<true> {
  let raw: string;
  try {
    raw = await readRequestBody(req);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendJsonError(res, 413, "body_too_large", message);
    return true;
  }

  let parsedJson: unknown;
  try {
    parsedJson = raw.length > 0 ? JSON.parse(raw) : {};
  } catch {
    sendJsonError(res, 400, "bad_json", "body is not valid JSON");
    return true;
  }

  const parseResult = PlayCardRequestSchema.safeParse(parsedJson);
  if (!parseResult.success) {
    const issue = parseResult.error.issues[0];
    const message = issue
      ? `${issue.path.join(".") || "(root)"}: ${issue.message}`
      : "body does not match PlayCardRequest";
    sendJsonError(res, 400, "bad_body", message);
    return true;
  }

  const coordinator = manager.getCoordinator(matchId);
  if (!coordinator) {
    // Mirror the PlayCardResponse shape so the UI only has one branch
    // to handle for "match doesn't exist or is gone".
    const payload: PlayCardResponse = {
      ok: false,
      reason: "unknown_match",
    };
    sendJson(res, 200, payload);
    return true;
  }

  const response = coordinator.playCard(parseResult.data);
  if (!response.ok && response.reason === "not_owner") {
    onLog?.(
      `play-card auth rejected: match=${matchId} seat=${parseResult.data.seat}`,
    );
  }
  sendJson(res, 200, response);
  return true;
}

/**
 * `GET /api/matches/:id/card-autonomy?seat=N&authToken=T` — read the
 * current autonomy map for the authenticated seat. Same auth pattern
 * as `hand` (per-seat bridge token in the query string). Returns one
 * entry per card in the seat's hand, seeded from the registry's
 * `defaultAutonomy` and layered with any prior POST overrides.
 */
function handleGetCardAutonomy(
  req: IncomingMessage,
  res: ServerResponse,
  manager: MatchManager,
  matchId: string,
): true {
  const url = req.url ?? "";
  const q = url.indexOf("?");
  const query =
    q >= 0 ? new URLSearchParams(url.slice(q + 1)) : new URLSearchParams();

  const seatRaw = query.get("seat");
  const authToken = query.get("authToken");
  if (!seatRaw || !authToken) {
    sendJsonError(res, 400, "bad_query", "seat and authToken required");
    return true;
  }
  const seat = Number.parseInt(seatRaw, 10);
  if (!Number.isInteger(seat) || seat <= 0) {
    sendJsonError(res, 400, "bad_query", `invalid seat "${seatRaw}"`);
    return true;
  }

  const coordinator = manager.getCoordinator(matchId);
  if (!coordinator) {
    sendJsonError(res, 404, "unknown_match", matchId);
    return true;
  }

  if (!coordinator.authorizeSeat(seat, authToken)) {
    // Same 401 whether the seat is unknown or the token is wrong — no
    // enumeration oracle.
    sendJsonError(res, 401, "unauthorized", "seat or authToken rejected");
    return true;
  }

  const payload: GetCardAutonomyResponse = {
    matchId,
    seat,
    entries: [...coordinator.getCardAutonomyEntries(seat)],
  };
  sendJson(res, 200, payload);
  return true;
}

/**
 * `POST /api/matches/:id/card-autonomy` — flip one card's autonomy
 * mode for the authenticated seat.
 *
 * Mirrors `handlePlayCard`: Zod-validate the body, resolve the
 * coordinator, delegate to the domain method, and always return 200
 * for domain-level results (success or rejection). A 4xx is only used
 * for malformed input or a matchId that doesn't exist at all.
 */
async function handleSetCardAutonomy(
  req: IncomingMessage,
  res: ServerResponse,
  manager: MatchManager,
  matchId: string,
  onLog: ((message: string) => void) | undefined,
): Promise<true> {
  let raw: string;
  try {
    raw = await readRequestBody(req);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendJsonError(res, 413, "body_too_large", message);
    return true;
  }

  let parsedJson: unknown;
  try {
    parsedJson = raw.length > 0 ? JSON.parse(raw) : {};
  } catch {
    sendJsonError(res, 400, "bad_json", "body is not valid JSON");
    return true;
  }

  const parseResult = SetCardAutonomyRequestSchema.safeParse(parsedJson);
  if (!parseResult.success) {
    const issue = parseResult.error.issues[0];
    const message = issue
      ? `${issue.path.join(".") || "(root)"}: ${issue.message}`
      : "body does not match SetCardAutonomyRequest";
    sendJsonError(res, 400, "bad_body", message);
    return true;
  }

  const coordinator = manager.getCoordinator(matchId);
  if (!coordinator) {
    // Mirror the response shape so the UI has one branch for
    // "match doesn't exist / is gone".
    const payload: SetCardAutonomyResponse = {
      ok: false,
      reason: "unknown_match",
    };
    sendJson(res, 200, payload);
    return true;
  }

  const response = coordinator.setCardAutonomy(parseResult.data);
  if (!response.ok && response.reason === "not_owner") {
    onLog?.(
      `card-autonomy auth rejected: match=${matchId} seat=${parseResult.data.seat}`,
    );
  }
  sendJson(res, 200, response);
  return true;
}

/**
 * `POST /api/matches/:id/manual-play` — human-initiated role_power
 * card play (decision 3.β).
 *
 * The endpoint lets a seat owner without an Openclaw bridge — or a
 * seat owner who deliberately flipped autonomy to `"off"` for one of
 * their role_power cards — resolve the current awaiting themselves by
 * clicking in the browser. The coordinator's `manualPlay` re-validates
 * (phase, awaiting seat, card in hand, autonomy off, target alive) and
 * injects a synthetic `AgentResponse` into the engine, then notifies
 * the bound bridge so its LLM drops the now-decided prompt.
 *
 * Mirrors `/play-card` / `/card-autonomy` in shape: 200 for both
 * success and domain-level rejection (`ok: boolean` + `reason`), 4xx
 * only for malformed input or a matchId the server doesn't know.
 */
async function handleManualPlay(
  req: IncomingMessage,
  res: ServerResponse,
  manager: MatchManager,
  matchId: string,
  onLog: ((message: string) => void) | undefined,
): Promise<true> {
  let raw: string;
  try {
    raw = await readRequestBody(req);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendJsonError(res, 413, "body_too_large", message);
    return true;
  }

  let parsedJson: unknown;
  try {
    parsedJson = raw.length > 0 ? JSON.parse(raw) : {};
  } catch {
    sendJsonError(res, 400, "bad_json", "body is not valid JSON");
    return true;
  }

  const parseResult = ManualRolePowerPlayRequestSchema.safeParse(parsedJson);
  if (!parseResult.success) {
    const issue = parseResult.error.issues[0];
    const message = issue
      ? `${issue.path.join(".") || "(root)"}: ${issue.message}`
      : "body does not match ManualRolePowerPlayRequest";
    sendJsonError(res, 400, "bad_body", message);
    return true;
  }

  const coordinator = manager.getCoordinator(matchId);
  if (!coordinator) {
    const payload: ManualRolePowerPlayResponse = {
      ok: false,
      reason: "unknown_match",
    };
    sendJson(res, 200, payload);
    return true;
  }

  const response = coordinator.manualPlay(parseResult.data);
  if (!response.ok && response.reason === "not_owner") {
    onLog?.(
      `manual-play auth rejected: match=${matchId} seat=${parseResult.data.seat}`,
    );
  }
  sendJson(res, 200, response);
  return true;
}

// ---------------------------------------------------------------------------
// JSON I/O helpers
// ---------------------------------------------------------------------------

/**
 * Read the request body as UTF-8 text, capped at 64 KiB. Larger
 * bodies are rejected — none of the match-creation paths need more
 * than a few hundred bytes, and an unbounded drain is a DoS surface.
 */
async function readRequestBody(req: IncomingMessage): Promise<string> {
  const MAX = 64 * 1024;
  return new Promise<string>((resolve, reject) => {
    let buf = "";
    let aborted = false;
    req.on("data", (chunk: Buffer | string) => {
      if (aborted) return;
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (buf.length > MAX) {
        aborted = true;
        reject(new Error(`request body exceeds ${MAX} bytes`));
      }
    });
    req.on("end", () => {
      if (!aborted) resolve(buf);
    });
    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
  });
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body).toString(),
    // Allow the Next.js dev server (and any other same-origin web
    // client) to call these endpoints directly from the browser. In
    // practice RSC fetches run on the Next.js server and never hit
    // CORS, but a client-side form-action fallback would — so we set
    // a permissive header here rather than guessing at origin.
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(body);
}

function sendJsonError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
): true {
  sendJson(res, status, { error: { code, message } });
  return true;
}
