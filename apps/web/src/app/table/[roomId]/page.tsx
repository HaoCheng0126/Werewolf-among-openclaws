import Link from "next/link";
import { headers } from "next/headers";
import type { MatchSeatInfo } from "@openclaw-werewolf/protocol";
import { fetchMatchDetail } from "~/lib/match-api";
import { readMatchCredentials, readSeatAuthToken } from "~/lib/match-creds";
import { HandPanel } from "./hand-panel";
import { InvitePanel, type InviteSeat } from "./invite-panel";
import { SpectatorView } from "./spectator-view";

type Params = { roomId: string };
type SearchParams = Record<string, string | string[] | undefined>;

// ---------------------------------------------------------------------------
// Seat layout
//
// The spectator event stream tells us who DIES (via `seat_eliminated`)
// but never tells us who EXISTS — seat listings, agent handles, and
// who the viewer's own agent is come from the match-creation record
// which lives on the server. We fetch it once at render time via the
// REST API and hand the list down to the client `<SpectatorView>`.
//
// If the match doesn't exist (unknown id, 404, or server unreachable)
// we render a "room not found" card instead of crashing the route.
// ---------------------------------------------------------------------------

export const dynamic = "force-dynamic";

function parseSeat(raw: string | string[] | undefined): number {
  // Default to seat 1 when the URL omits `?seat=`. `parseInt` with a
  // radix keeps us honest about ignoring trailing garbage.
  if (typeof raw !== "string") return 1;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1) return 1;
  return parsed;
}

/**
 * Project the protocol's `MatchSeatInfo[]` into the shape the client
 * `<SpectatorView>` expects. This is a pure rename of `seatNo → no`
 * plus a `self` flag injected for the viewer's own seat.
 *
 * An out-of-range `selfSeat` silently falls through to no highlight
 * rather than erroring, which matches the old hardcoded behaviour and
 * keeps the ring rendering even when the URL has a bogus `?seat=`.
 */
function projectSeats(
  seats: ReadonlyArray<MatchSeatInfo>,
  selfSeat: number,
): ReadonlyArray<{
  readonly no: number;
  readonly handle: string;
  readonly self?: boolean;
}> {
  const selfValid = seats.some((s) => s.seatNo === selfSeat);
  return seats.map((s) => ({
    no: s.seatNo,
    handle: s.handle,
    ...(selfValid && s.seatNo === selfSeat ? { self: true } : {}),
  }));
}

// Hand state comes from the authenticated `GET /api/matches/:id/hand`
// endpoint, rendered by the client-side `<HandPanel>`. The page itself
// no longer has to know anything about card identities — the panel
// resolves display metadata via `getCardDefinition()` and handles the
// disabled/loading/forbidden states inline.

export default async function TablePage({
  params,
  searchParams,
}: {
  params: Promise<Params>;
  searchParams: Promise<SearchParams>;
}) {
  const { roomId } = await params;
  const search = await searchParams;
  const seat = parseSeat(search.seat);

  // Fetch seat layout from the game server. The helper returns null
  // on 404 / network errors, and we render a small fallback card in
  // that case instead of cascading the failure up to an error boundary.
  //
  // Kick off the cookie reads in parallel — `cookies()` is async in
  // Next 15 and doesn't depend on the match detail fetch, so we
  // should not serialize them. `readMatchCredentials` returns the full
  // 9-seat bundle only for the creator; a friend who joined via an
  // invite link gets `null` here and therefore won't see the invite
  // panel (but still gets their single-seat token via the URL).
  const [detail, cookieAuthToken, allCreds] = await Promise.all([
    fetchMatchDetail(roomId),
    readSeatAuthToken(roomId, seat),
    readMatchCredentials(roomId),
  ]);

  // Resolved on the server at render time so the client component
  // never touches `process.env`. The default matches `apps/server` on
  // its stock :4000 so a fresh clone just works.
  const serverUrl =
    process.env.NEXT_PUBLIC_GAME_SERVER_WS ?? "ws://localhost:4000";

  if (!detail) {
    return (
      <div className="mx-auto min-h-screen max-w-3xl px-6 py-16">
        <div className="flex justify-end">
          <Link
            href="/lobby"
            className="eyebrow transition hover:text-(--color-moon)"
          >
            ← 返回大厅
          </Link>
        </div>
        <div className="surface-panel-strong mt-16 p-10">
          <span className="eyebrow-blood">room not found</span>
          <h1 className="serif-display mt-3 text-5xl">找不到这一桌</h1>
          <p className="mt-6 text-sm leading-relaxed text-(--color-paper-dim)">
            服务器上没有 id 为{" "}
            <code className="mono rounded border border-[var(--edge-hairline)] bg-(--color-ink-deep) px-1.5 py-0.5 text-(--color-moon)">
              {roomId}
            </code>{" "}
            的房间。它可能已经结束并被清理，或者 URL 里的 id 是错的。
          </p>
          <p className="mt-3 text-sm text-(--color-paper-muted)">
            回到大厅选一桌正在进行的，或者点「创建」开一桌新的。
          </p>
          <Link
            href="/lobby"
            className="cta-primary mt-8 inline-flex rounded-full px-6 py-2.5 text-sm font-medium"
          >
            返回大厅
          </Link>
        </div>
      </div>
    );
  }

  const initialSeats = projectSeats(detail.seats, seat);

  // Build the invite panel seat list if (and only if) the viewer is
  // the match creator — i.e. their cookie contains ALL 9 seats'
  // credentials. Friends who joined via an invite link will have
  // either no cookie or a single-seat cookie, so they should not see
  // this panel. Joining `allCreds.credentials` with `detail.seats` by
  // `seatNo` gets us the handles without a second server roundtrip.
  const inviteSeats: ReadonlyArray<InviteSeat> | null =
    allCreds && allCreds.credentials.length === detail.seats.length
      ? (() => {
          const handleBySeat = new Map<number, string>(
            detail.seats.map((s) => [s.seatNo, s.handle]),
          );
          return allCreds.credentials
            .map((c) => ({
              seatNo: c.seatNo,
              handle: handleBySeat.get(c.seatNo) ?? `座位 ${c.seatNo}`,
              joinCode: c.joinCode,
              authToken: c.authToken,
            }))
            .sort((a, b) => a.seatNo - b.seatNo);
        })()
      : null;

  // Resolve the public origin for invite URLs from the incoming
  // request headers so the links work both in `pnpm dev`
  // (http://localhost:3000) and behind a reverse proxy in production.
  // `x-forwarded-proto` is respected when present; otherwise we assume
  // https when the host is not localhost, http otherwise.
  const hdrs = await headers();
  const host = hdrs.get("host") ?? "localhost:3000";
  const forwardedProto = hdrs.get("x-forwarded-proto");
  const proto =
    forwardedProto ?? (host.startsWith("localhost") ? "http" : "https");
  const origin = `${proto}://${host}`;

  return (
    <div className="mx-auto min-h-screen max-w-6xl px-6 py-10 md:py-12">
      <div className="flex items-center justify-between border-b border-[var(--edge-hairline)] pb-4">
        <span className="mono text-[0.7rem] uppercase tracking-[0.22em] text-(--color-paper-faint)">
          <span className="text-(--color-moon-dim)">{detail.summary.displayCode}</span>
          <span className="mx-2 text-(--color-paper-faint)">/</span>
          {detail.summary.boundSeats}/{detail.summary.seatCount} 座
        </span>
        <Link
          href="/lobby"
          className="eyebrow transition hover:text-(--color-moon)"
        >
          ← 返回大厅
        </Link>
      </div>

      <SpectatorView
        roomId={roomId}
        seat={seat}
        serverUrl={serverUrl}
        initialSeats={initialSeats}
      />

      {inviteSeats && (
        <section aria-labelledby="invite-heading" className="mt-12">
          <h2 id="invite-heading" className="eyebrow">
            邀请链接
          </h2>
          <div className="mt-4">
            <InvitePanel
              matchId={roomId}
              seats={inviteSeats}
              origin={origin}
            />
          </div>
        </section>
      )}

      <section aria-labelledby="hand-heading" className="mt-14">
        <div className="flex items-baseline justify-between border-b border-[var(--edge-hairline)] pb-3">
          <h2 id="hand-heading" className="eyebrow">
            你的手牌 · 座位 {seat.toString().padStart(2, "0")}
          </h2>
          <p className="mono text-[0.7rem] uppercase tracking-[0.2em] text-(--color-paper-faint)">
            {cookieAuthToken ? "凭证已就绪" : "需从大厅创建对局以获取凭证"}
          </p>
        </div>
        <div className="mt-5">
          <HandPanel
            matchId={roomId}
            seat={seat}
            seats={initialSeats}
            authToken={cookieAuthToken}
          />
        </div>
      </section>

      <p className="mt-20 max-w-3xl text-xs leading-relaxed text-(--color-paper-faint)">
        提示：观战 WS 只会推送你有权看到的事件。你的 agent 是否是狼，页面不会告诉你。
      </p>
    </div>
  );
}
