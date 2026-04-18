"use client";

/**
 * InvitePanel — shown only to the match creator.
 *
 * When someone clicks "创建" in the lobby, the game server returns all
 * 9 per-seat credentials (`joinCode` + `authToken`) and the web tier
 * stashes them in an HTTP-only cookie scoped to `/table/<matchId>`.
 * The creator's browser therefore already holds every seat's key —
 * they just need a way to hand those keys out to friends.
 *
 * This panel renders 9 read-only invite URLs. Each URL points at
 * `/table/<matchId>?seat=<n>&authToken=<at>`, which the hand-panel's
 * URL fallback (see `hand-panel.tsx`, the `searchParams.get("authToken")`
 * branch) already consumes. No new route is needed.
 *
 * Security:
 *   - The token travels in a URL, so any invite link the creator shares
 *     IS sensitive — whoever holds it can act as that seat. This is
 *     intentional and documented in the panel copy. A stricter flow
 *     that sets a scoped cookie on first click + strips the token from
 *     the URL is a worthwhile follow-up; it isn't required for the MVP.
 *   - `navigator.clipboard.writeText` is guarded with a try/catch that
 *     falls back to a standard textarea-select+execCommand. Old Safari
 *     and any browser without the async clipboard API still work.
 *   - No network calls — the credentials are already in the page.
 *
 * Accessibility:
 *   - Each row is labelled with its seat number + handle so screen
 *     readers announce context before the URL input.
 *   - The copy button announces success via `aria-live` so the status
 *     change is observable without focus movement.
 */

import { useCallback, useMemo, useState } from "react";

export interface InviteSeat {
  readonly seatNo: number;
  readonly handle: string;
  readonly joinCode: string;
  readonly authToken: string;
}

export interface InvitePanelProps {
  readonly matchId: string;
  readonly seats: ReadonlyArray<InviteSeat>;
  /**
   * Origin the invite URLs should point at. Resolved by the parent
   * server component from `headers().get("host")` so the links work
   * both in dev (`http://localhost:3000`) and behind a reverse proxy
   * in production (`https://example.com`).
   */
  readonly origin: string;
}

/**
 * Build the per-seat invite URL. Kept pure so a future test can render
 * it without a browser. The `joinCode` is intentionally omitted from
 * the URL — the hand-panel path only needs `authToken`. The joinCode
 * is used by the WebSocket bridge handshake, which happens
 * server-to-server after a human player uses the link, so we don't
 * need it in the URL.
 */
function buildInviteUrl(
  origin: string,
  matchId: string,
  seat: InviteSeat,
): string {
  const u = new URL(`${origin}/table/${matchId}`);
  u.searchParams.set("seat", String(seat.seatNo));
  u.searchParams.set("authToken", seat.authToken);
  return u.toString();
}

/**
 * Copy text to clipboard, with a best-effort fallback for browsers
 * without `navigator.clipboard`. Returns a boolean so the caller can
 * distinguish "copied" from "user declined permission / context error".
 */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (
      typeof navigator !== "undefined" &&
      typeof navigator.clipboard?.writeText === "function"
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to textarea fallback
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function InvitePanel({ matchId, seats, origin }: InvitePanelProps) {
  const inviteUrls = useMemo(
    () =>
      seats.map((s) => ({
        seatNo: s.seatNo,
        handle: s.handle,
        url: buildInviteUrl(origin, matchId, s),
      })),
    [seats, origin, matchId],
  );

  const [copiedSeat, setCopiedSeat] = useState<number | null>(null);

  const onCopy = useCallback(async (seatNo: number, url: string) => {
    const ok = await copyToClipboard(url);
    if (ok) {
      setCopiedSeat(seatNo);
      window.setTimeout(() => {
        setCopiedSeat((prev) => (prev === seatNo ? null : prev));
      }, 2000);
    }
  }, []);

  return (
    <div className="surface-panel-strong flex flex-col gap-4 p-6">
      <div className="flex items-baseline justify-between">
        <p className="serif text-xl">邀请好友入座</p>
        <span
          aria-live="polite"
          className="mono text-[0.65rem] uppercase tracking-[0.22em] text-(--color-moon)"
        >
          {copiedSeat !== null
            ? `座位 ${copiedSeat.toString().padStart(2, "0")} 链接已复制`
            : " "}
        </span>
      </div>
      <p className="text-xs leading-relaxed text-(--color-paper-muted)">
        每一条链接对应一个座位，带着该座位的临时鉴权 token。
        把链接发给朋友后，他们打开就能作为对应座位加入对局。
        <strong className="text-(--color-moon)"> 链接等同凭证，请勿公开分享。</strong>
      </p>
      <ul className="flex flex-col gap-2">
        {inviteUrls.map((row) => (
          <li
            key={row.seatNo}
            className="flex flex-col gap-2 rounded-lg border border-[var(--edge-hairline)] bg-(--color-ink-deep)/60 p-3 sm:flex-row sm:items-center"
          >
            <div className="flex min-w-0 items-center gap-3 sm:w-44 sm:shrink-0">
              <span className="mono rounded border border-[var(--edge-hairline)] bg-(--color-ink-deep) px-2 py-0.5 text-[11px] tracking-[0.1em] text-(--color-moon)">
                座位 {row.seatNo.toString().padStart(2, "0")}
              </span>
              <span className="truncate text-xs text-(--color-paper-dim)">
                {row.handle}
              </span>
            </div>
            <input
              type="text"
              readOnly
              value={row.url}
              aria-label={`座位 ${row.seatNo} 的邀请链接`}
              onFocus={(e) => e.currentTarget.select()}
              className="mono min-w-0 flex-1 rounded border border-[var(--edge-hairline)] bg-(--color-ink-deep) px-2.5 py-1.5 text-[11px] text-(--color-paper-dim) focus:border-(--color-moon) focus:outline-none"
            />
            <button
              type="button"
              onClick={() => void onCopy(row.seatNo, row.url)}
              className="cta-ghost mono shrink-0 rounded-full px-3 py-1 text-[10px] uppercase tracking-[0.22em] focus:outline-none focus:ring-2 focus:ring-(--color-moon)"
            >
              {copiedSeat === row.seatNo ? "已复制" : "复制"}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
