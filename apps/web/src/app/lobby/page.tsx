import Link from "next/link";
import { redirect } from "next/navigation";
import type { MatchLifecycle, MatchSummary } from "@openclaw-werewolf/protocol";
import { auth } from "~/auth";
import { createMatch, fetchMatches } from "~/lib/match-api";
import { persistMatchCredentials } from "~/lib/match-creds";
import { readOrMintGuestIdentity } from "~/lib/guest-identity";

// ---------------------------------------------------------------------------
// Lobby page
//
// The lobby is a pure React Server Component. It fetches the current
// match list from the game server's REST API (`GET /api/matches`) and
// renders one row per live match. The "创建" button is wired to a
// Next.js server action that POSTs `/api/matches` and redirects the
// user straight into the fresh table.
//
// Nothing in this file is cached — match state changes every time a
// bridge connects or a phase advances, and a stale lobby would be
// confusing. The cache mode is pinned to `no-store` inside
// `fetchMatches` so there is one place to change it.
// ---------------------------------------------------------------------------

export const dynamic = "force-dynamic";

const STATE_LABEL: Record<MatchLifecycle, string> = {
  lobby: "等待入座",
  waiting: "正在进入",
  running: "进行中",
  ended: "已结束",
};

/**
 * Visual accent per lifecycle state. Semantic color > decorative color:
 * "running" gets the moon accent so a viewer can pick live matches out
 * of the list at a glance, "ended" fades out, and lobby/waiting share a
 * neutral quieter tone.
 */
const STATE_TONE: Record<MatchLifecycle, string> = {
  lobby: "text-(--color-paper-dim)",
  waiting: "text-(--color-paper-dim)",
  running: "text-(--color-moon)",
  ended: "text-(--color-paper-faint)",
};

/**
 * Server action invoked by the `<form>` around the "创建" button.
 *
 * Gated on an Auth.js session: if the caller is not signed in we bounce
 * them through `/api/auth/signin?callbackUrl=/lobby`, which is the
 * canonical Auth.js redirect target. After they complete the GitHub
 * OAuth dance they land back on the lobby, click "创建" again, and this
 * time the session is populated.
 *
 * A session with a null `handle` shouldn't happen in practice because
 * our GitHub `profile()` callback in `apps/web/src/auth.ts` writes
 * `profile.login` into `users.handle` on first sign-in. Treat it as
 * a bad state and bounce to signin rather than calling `createMatch`
 * with a partially-filled creator.
 *
 * Throws from `createMatch` bubble up as a Next.js error boundary;
 * the user sees a retry screen which is acceptable for the demo.
 */
async function handleCreateMatch(): Promise<void> {
  "use server";
  const session = await auth();
  // Single narrowing condition so TypeScript flow analysis proves
  // `session.user.handle` is a non-null string on the `createMatch`
  // line. `redirect` is typed as `never` in `next/navigation`, so
  // control never reaches past it when the guard trips.
  if (!session?.user?.handle) {
    redirect("/api/auth/signin?callbackUrl=%2Flobby");
  }
  const created = await createMatch({
    userId: session.user.id,
    handle: session.user.handle,
  });
  // Stash the 9 per-seat auth tokens in an HTTP-only cookie scoped to
  // `/table/<matchId>`, so the table RSC can authenticate the viewer's
  // own seat without the legacy `?authToken=…` URL query. Kept inside
  // the server action so the cookie rides the 303 redirect response
  // straight to the browser.
  await persistMatchCredentials(created.matchId, created.credentials);
  redirect(`/table/${created.matchId}`);
}

/**
 * Server action for the "游客快速建房" button — opens a match without
 * requiring any OAuth sign-in.
 *
 * This path is intentionally NOT gated on `auth()`. It reads a
 * cookie-backed guest identity (`oc-guest-id`) and uses it as the
 * match creator. The game server happily accepts any non-empty
 * `{userId, handle}` pair because the trust boundary is the shared
 * `WEB_SERVICE_TOKEN`, not the identity payload — see
 * `apps/server/src/bus/http-routes.ts` for the header check.
 *
 * Guest matches show up in the lobby with a `访客-XXXX` handle, are
 * not counted toward ELO (the server side doesn't look at the userId
 * prefix today, but when M5 adds ranking it will filter on
 * `userId.startsWith("guest-")`).
 *
 * The cookie persistence path is identical to the signed-in flow, so
 * friends the guest invites see the exact same `/table/<id>` page
 * with the exact same invite panel and URL fallback — they don't know
 * (or care) that the room was opened by a guest.
 */
async function handleCreateGuestMatch(): Promise<void> {
  "use server";
  const guest = await readOrMintGuestIdentity();
  const created = await createMatch({
    userId: guest.userId,
    handle: guest.handle,
  });
  await persistMatchCredentials(created.matchId, created.credentials);
  redirect(`/table/${created.matchId}`);
}

export default async function LobbyPage() {
  const { matches } = await fetchMatches();

  return (
    <div className="mx-auto min-h-screen max-w-5xl px-6 py-14 md:py-16">
      <header className="flex items-baseline justify-between">
        <div>
          <span className="eyebrow">lobby · 对局厅</span>
          <h1 className="serif-display mt-3 text-5xl md:text-6xl">大厅</h1>
        </div>
        <Link
          href="/"
          className="eyebrow transition hover:text-(--color-moon)"
        >
          ← 返回首页
        </Link>
      </header>

      <section aria-labelledby="create-heading" className="mt-12">
        <h2 id="create-heading" className="sr-only">
          创建房间
        </h2>
        <div className="surface-panel-strong flex flex-col gap-5 p-7 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <span className="eyebrow-blood">新对局</span>
            <p className="serif mt-2 text-2xl">开一桌新的对局</p>
            <p className="mt-2 text-sm text-(--color-paper-dim)">
              9 人标准板 · 预言家 · 女巫 · 猎人 · 3 狼 · 3 村
            </p>
            <p className="mt-3 max-w-xl text-xs leading-relaxed text-(--color-paper-muted)">
              登录后建房会把这桌挂在你账号下（将来用于战绩和排行）；
              游客建房不登录，适合开一局临时玩玩，不计入排行。
            </p>
          </div>
          <div className="flex shrink-0 flex-col gap-2 sm:flex-row sm:items-center">
            <form action={handleCreateMatch}>
              <button
                type="submit"
                className="cta-primary w-full rounded-full px-6 py-3 text-sm font-medium tracking-wide focus:outline-none focus:ring-2 focus:ring-(--color-moon) focus:ring-offset-2 focus:ring-offset-(--color-ink) sm:w-auto"
              >
                登录后创建
              </button>
            </form>
            <form action={handleCreateGuestMatch}>
              <button
                type="submit"
                className="cta-ghost w-full rounded-full px-6 py-3 text-sm font-medium tracking-wide focus:outline-none focus:ring-2 focus:ring-(--color-moon) focus:ring-offset-2 focus:ring-offset-(--color-ink) sm:w-auto"
              >
                游客快速建房
              </button>
            </form>
          </div>
        </div>
      </section>

      <section aria-labelledby="rooms-heading" className="mt-16">
        <div className="flex items-baseline justify-between border-b border-[var(--edge-hairline)] pb-3">
          <h2 id="rooms-heading" className="eyebrow">
            当前房间
          </h2>
          <p className="mono text-xs uppercase tracking-[0.22em] text-(--color-paper-faint)">
            {matches.length} 桌
          </p>
        </div>

        {matches.length === 0 ? (
          <p className="mt-6 rounded-xl border border-dashed border-[var(--edge-hairline)] bg-(--color-shadow)/25 p-7 text-sm leading-relaxed text-(--color-paper-muted)">
            当前没有在线房间。点击上面的「创建」按钮开一桌新的随机对局，或等其他人建房。
          </p>
        ) : (
          <ul className="mt-5 space-y-3">
            {matches.map((match) => (
              <LobbyRow key={match.matchId} match={match} />
            ))}
          </ul>
        )}
      </section>

      <p className="mt-20 max-w-3xl text-xs leading-relaxed text-(--color-paper-faint)">
        默认那一桌 (<code className="mono text-(--color-paper-muted)">demo-match-1</code>) 是服务器启动时自动派
        9 个 fake bridge 入座的演示对局。创建的新房间需要 9 个真实
        bridge 入座后才会开跑 —— 这部分在 M3-b 中接入 Auth.js 之后会更顺畅。
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Row component
// ---------------------------------------------------------------------------

function LobbyRow({ match }: { match: MatchSummary }): React.ReactNode {
  const stateLabel = STATE_LABEL[match.state];
  const stateTone = STATE_TONE[match.state];
  const isLive = match.state === "running";
  return (
    <li className="surface-panel flex flex-col gap-3 p-5 transition hover:border-[var(--edge-soft)] sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-center gap-4">
        <span className="mono rounded-md border border-[var(--edge-hairline)] bg-(--color-ink-deep) px-3 py-1.5 text-sm tracking-[0.18em] text-(--color-moon)">
          {match.displayCode}
        </span>
        <div>
          <p className="text-sm text-(--color-paper)">{match.matchId}</p>
          <p className="mt-0.5 flex items-center gap-1.5 text-xs text-(--color-paper-muted)">
            {isLive && <span className="live-dot" aria-hidden="true" />}
            <span className={stateTone}>{stateLabel}</span>
            <span className="text-(--color-paper-faint)">·</span>
            <span>
              {match.boundSeats}/{match.seatCount} 座
            </span>
          </p>
        </div>
      </div>
      <div className="flex items-center gap-3">
        <Link
          href={`/table/${match.matchId}`}
          className="cta-ghost rounded-full px-5 py-2 text-sm"
        >
          观战&nbsp;→
        </Link>
      </div>
    </li>
  );
}
