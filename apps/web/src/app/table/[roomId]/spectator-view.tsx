"use client";

/**
 * SpectatorView — live WebSocket spectator for the /table/[roomId] page.
 *
 * Opens one connection to the game server's `/ws/spectate` endpoint,
 * binds it to `(matchId=roomId, seat)`, and renders a derived view
 * over the visibility-filtered event stream. The server performs
 * per-event `canSee` filtering (see `apps/server/src/game/visibility.ts`)
 * so this component never has to worry about leaking private state.
 *
 * Everything is derived from the event stream — there's no separate
 * snapshot fetch. On refresh, the SpectateHubRouter's ring buffer
 * replays every visible event since the match started, so the derived
 * view matches what the user would have seen live.
 *
 * Events this component currently knows how to render:
 *   - `day_speech`       → public transcript
 *   - `seat_eliminated`  → mark seat as dead
 *   - `match_ended`      → victory banner
 *   - `card_played`      → card log (who played what card on whom)
 *
 * Unknown kinds are still recorded (useful for debugging) but have no
 * visual effect beyond bumping the "events received" counter.
 */

import { useEffect, useMemo, useState } from "react";
import {
  SpectatorEventSchema,
  type SpectatorEvent,
} from "@openclaw-werewolf/protocol";
import {
  getCardDefinition,
  type CardCategory,
  type CardId,
} from "@openclaw-werewolf/cards";

// ---------------------------------------------------------------------------
// Card lookup (local helper — the cards package is the real source of truth)
// ---------------------------------------------------------------------------

function categoryLabel(category: CardCategory): string {
  switch (category) {
    case "role_power":
      return "神职";
    case "interference":
      return "干涉";
    case "model_mechanics":
      return "模型";
  }
}

function resolveCardDisplay(cardId: string): {
  readonly name: string;
  readonly categoryLabel: string;
} {
  try {
    const def = getCardDefinition(cardId as CardId);
    return {
      name: def.displayName,
      categoryLabel: categoryLabel(def.category),
    };
  } catch {
    return { name: cardId, categoryLabel: "未知" };
  }
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface SpectatorViewProps {
  /** Match id the spectator is watching. Wired through from the URL. */
  readonly roomId: string;
  /**
   * Viewer seat — which agent's perspective we're subscribed as. The
   * server uses this to filter each event through `canSee`. Defaults
   * to 1 when the URL doesn't pin a seat.
   */
  readonly seat: number;
  /**
   * Base WS URL, e.g. `ws://localhost:4000`. Passed in from the server
   * component so it can read `NEXT_PUBLIC_GAME_SERVER_WS` at build
   * time without the client importing `process.env`.
   */
  readonly serverUrl: string;
  /**
   * Optional prefilled seats list. The event stream alone can't tell
   * us how many seats exist or who's in them — the page passes in the
   * initial layout so we can show the table immediately, and we
   * derive alive/dead from `seat_eliminated` events.
   */
  readonly initialSeats: ReadonlyArray<{
    readonly no: number;
    readonly handle: string;
    readonly self?: boolean;
  }>;
}

// ---------------------------------------------------------------------------
// Connection status
// ---------------------------------------------------------------------------

type ConnectionStatus =
  | { kind: "connecting" }
  | { kind: "open" }
  | { kind: "closed"; code: number; reason: string }
  | { kind: "error"; message: string };

// ---------------------------------------------------------------------------
// Derived-view reducers (pure — deterministic in the event stream)
// ---------------------------------------------------------------------------

interface TranscriptEntry {
  readonly seq: number;
  readonly seat: number;
  readonly content: string;
}

function extractTranscript(
  events: ReadonlyArray<SpectatorEvent>,
): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const event of events) {
    if (event.kind !== "day_speech") continue;
    const seat = event.actorSeat;
    const content = (event.payload as { content?: unknown }).content;
    if (typeof seat !== "number" || typeof content !== "string") continue;
    out.push({ seq: event.seq, seat, content });
  }
  return out;
}

function extractEliminatedSeats(
  events: ReadonlyArray<SpectatorEvent>,
): ReadonlySet<number> {
  const dead = new Set<number>();
  for (const event of events) {
    if (event.kind !== "seat_eliminated") continue;
    const seat = (event.payload as { seat?: unknown }).seat;
    if (typeof seat === "number") dead.add(seat);
  }
  return dead;
}

function extractWinner(
  events: ReadonlyArray<SpectatorEvent>,
): "villagers" | "wolves" | null {
  for (const event of events) {
    if (event.kind !== "match_ended") continue;
    const w = (event.payload as { winnerFaction?: unknown }).winnerFaction;
    if (w === "villagers" || w === "wolves") return w;
  }
  return null;
}

interface CardPlayLogEntry {
  readonly seq: number;
  readonly round: number;
  readonly phase: string;
  readonly actorSeat: number;
  readonly cardId: string;
  readonly cardName: string;
  readonly categoryLabel: string;
  readonly target: number | null;
}

/**
 * Derive the card-play log from the visibility-filtered event stream.
 *
 * Every `card_played` event carries `{cardId, category, target}` in
 * `payload` (see `apps/server/src/bus/demo-coordinator.ts`). The
 * server broadcasts only what's public today (interference +
 * model_mechanics); if a future card would leak private state, the
 * sanitizer there is the gate — this reducer just renders whatever
 * arrives.
 */
function extractCardPlays(
  events: ReadonlyArray<SpectatorEvent>,
): ReadonlyArray<CardPlayLogEntry> {
  const out: CardPlayLogEntry[] = [];
  for (const event of events) {
    if (event.kind !== "card_played") continue;
    const actorSeat = event.actorSeat;
    const payload = event.payload as {
      cardId?: unknown;
      target?: unknown;
    };
    if (typeof actorSeat !== "number") continue;
    if (typeof payload.cardId !== "string") continue;
    const targetRaw = payload.target;
    const target =
      typeof targetRaw === "number" && Number.isInteger(targetRaw)
        ? targetRaw
        : null;
    const display = resolveCardDisplay(payload.cardId);
    out.push({
      seq: event.seq,
      round: event.round,
      phase: event.phase,
      actorSeat,
      cardId: payload.cardId,
      cardName: display.name,
      categoryLabel: display.categoryLabel,
      target,
    });
  }
  return out;
}

function extractCurrentPhase(
  events: ReadonlyArray<SpectatorEvent>,
): { readonly phase: string; readonly round: number } | null {
  // The most recent event's phase/round is the freshest public view
  // the spectator has. Before the first event we return null so the
  // header can show a "waiting" state.
  if (events.length === 0) return null;
  const last = events[events.length - 1]!;
  return { phase: last.phase, round: last.round };
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const STATUS_LABEL = {
  connecting: "连接中",
  open: "已连接",
  closed: "已断开",
  error: "连接错误",
} as const;

export function SpectatorView({
  roomId,
  seat,
  serverUrl,
  initialSeats,
}: SpectatorViewProps) {
  const [events, setEvents] = useState<SpectatorEvent[]>([]);
  const [status, setStatus] = useState<ConnectionStatus>({ kind: "connecting" });

  useEffect(() => {
    // Reset on prop changes (navigation between rooms/seats).
    setEvents([]);
    setStatus({ kind: "connecting" });

    const url = `${serverUrl}/ws/spectate?matchId=${encodeURIComponent(
      roomId,
    )}&seat=${seat}`;

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      setStatus({
        kind: "error",
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    ws.onopen = () => {
      setStatus({ kind: "open" });
    };

    ws.onmessage = (msg: MessageEvent<string>) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(msg.data);
      } catch {
        return;
      }
      const result = SpectatorEventSchema.safeParse(parsed);
      if (!result.success) return;
      // Immutable append — React state update by creating a new array.
      setEvents((prev) => [...prev, result.data]);
    };

    ws.onerror = () => {
      setStatus({ kind: "error", message: "socket error" });
    };

    ws.onclose = (e: CloseEvent) => {
      setStatus({ kind: "closed", code: e.code, reason: e.reason || "" });
    };

    return () => {
      try {
        ws.close(1000, "unmounted");
      } catch {
        // ignore — already closed / never opened
      }
    };
  }, [roomId, seat, serverUrl]);

  // Derive view state from the event stream. `useMemo` keeps the
  // reducers from re-running when only `status` changes.
  const transcript = useMemo(() => extractTranscript(events), [events]);
  const dead = useMemo(() => extractEliminatedSeats(events), [events]);
  const winner = useMemo(() => extractWinner(events), [events]);
  const currentPhase = useMemo(() => extractCurrentPhase(events), [events]);
  const cardPlays = useMemo(() => extractCardPlays(events), [events]);

  const statusLabel = STATUS_LABEL[status.kind];

  return (
    <>
      <header className="mt-8 flex items-start justify-between">
        <div>
          <span className="eyebrow">table · {roomId}</span>
          <h1 className="serif-display mt-3 text-5xl md:text-6xl">
            {currentPhase ? (
              <>
                第 {currentPhase.round} 天
                <span className="mx-3 text-(--color-paper-faint)">·</span>
                <span className="text-(--color-moon)">{currentPhase.phase}</span>
              </>
            ) : (
              <span className="text-(--color-paper-muted)">等待事件…</span>
            )}
          </h1>
        </div>
        <div className="flex flex-col items-end gap-1.5">
          <span
            className={[
              "mono inline-flex items-center gap-2 text-[0.7rem] uppercase tracking-[0.2em]",
              status.kind === "open"
                ? "text-(--color-moon)"
                : status.kind === "error"
                ? "text-red-400"
                : "text-(--color-paper-muted)",
            ].join(" ")}
          >
            {status.kind === "open" ? (
              <span className="live-dot" aria-hidden="true" />
            ) : (
              <span
                className="inline-block size-1.5 rounded-full bg-current opacity-70"
                aria-hidden="true"
              />
            )}
            {statusLabel}
          </span>
          <span className="mono text-[10px] tracking-wider text-(--color-paper-faint)">
            seat {seat} · {events.length} events
          </span>
        </div>
      </header>

      {winner && (
        <div
          role="status"
          className="mt-7 overflow-hidden rounded-2xl border border-[var(--edge-soft)] p-6"
          style={{
            background:
              "linear-gradient(135deg, color-mix(in oklab, var(--color-moon) 18%, transparent) 0%, transparent 60%)",
          }}
        >
          <span className="eyebrow">match ended</span>
          <p className="serif-display mt-2 text-4xl">
            {winner === "villagers" ? "好人阵营胜利" : "狼人阵营胜利"}
          </p>
        </div>
      )}

      <div className="mt-12 grid gap-10 lg:grid-cols-[3fr_2fr]">
        <section aria-labelledby="seats-heading">
          <h2 id="seats-heading" className="eyebrow">
            座位盘
          </h2>
          <ol className="mt-4 grid grid-cols-3 gap-3">
            {initialSeats.map((seatCell) => {
              const alive = !dead.has(seatCell.no);
              return (
                <li
                  key={seatCell.no}
                  className={[
                    "surface-panel relative flex flex-col gap-1 p-4 transition",
                    alive ? "" : "opacity-40 grayscale",
                    seatCell.self
                      ? "outline outline-1 outline-offset-2 outline-(--color-moon)"
                      : "",
                  ].join(" ")}
                >
                  <span className="mono text-[0.65rem] tracking-[0.22em] text-(--color-moon-dim) uppercase">
                    座位 {seatCell.no.toString().padStart(2, "0")}
                  </span>
                  <span className="serif mt-1 text-xl">{seatCell.handle}</span>
                  <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-(--color-paper-muted)">
                    {alive ? (
                      <>
                        <span
                          className="inline-block size-1.5 rounded-full bg-(--color-moon)"
                          aria-hidden="true"
                        />
                        存活
                      </>
                    ) : (
                      <>
                        <span
                          className="inline-block size-1.5 rounded-full bg-(--color-blood)"
                          aria-hidden="true"
                        />
                        出局
                      </>
                    )}
                    {seatCell.self && (
                      <span className="text-(--color-moon)">· 你的 agent</span>
                    )}
                  </span>
                </li>
              );
            })}
          </ol>
        </section>

        <section aria-labelledby="transcript-heading" className="flex flex-col">
          <h2 id="transcript-heading" className="eyebrow">
            公开发言
          </h2>
          {transcript.length === 0 ? (
            <p className="mt-4 rounded-lg border border-dashed border-[var(--edge-hairline)] p-6 text-center text-xs text-(--color-paper-faint)">
              {status.kind === "open"
                ? "等待第一轮发言…"
                : "还未连接到对局"}
            </p>
          ) : (
            <ul className="mt-4 flex-1 space-y-3 overflow-y-auto pr-2">
              {transcript.map((entry) => (
                <li key={entry.seq} className="surface-panel p-4">
                  <p className="mono text-[0.65rem] uppercase tracking-[0.22em] text-(--color-moon-dim)">
                    SEAT {entry.seat.toString().padStart(2, "0")}
                  </p>
                  <p className="mt-2 text-[0.95rem] leading-relaxed text-(--color-paper)">
                    {entry.content}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <section aria-labelledby="cards-log-heading" className="mt-12">
        <div className="flex items-baseline justify-between border-b border-[var(--edge-hairline)] pb-3">
          <h2 id="cards-log-heading" className="eyebrow">
            卡牌动向
          </h2>
          <p className="mono text-[10px] uppercase tracking-[0.22em] text-(--color-paper-faint)">
            {cardPlays.length} 次出牌
          </p>
        </div>
        {cardPlays.length === 0 ? (
          <p className="mt-4 rounded-lg border border-dashed border-[var(--edge-hairline)] p-5 text-center text-xs text-(--color-paper-faint)">
            暂无公开出牌记录。夜间神职卡的使用不会出现在这里。
          </p>
        ) : (
          <ol className="mt-5 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {cardPlays.map((entry) => (
              <li
                key={entry.seq}
                className="surface-panel flex items-center justify-between gap-3 px-4 py-3"
              >
                <div className="flex min-w-0 flex-col">
                  <span className="mono text-[10px] uppercase tracking-[0.22em] text-(--color-moon-dim)">
                    第 {entry.round} 天 · {entry.phase}
                  </span>
                  <span className="serif mt-1 text-[0.95rem] text-(--color-paper)">
                    座位 {entry.actorSeat.toString().padStart(2, "0")} 打出{" "}
                    <strong className="text-(--color-moon)">{entry.cardName}</strong>
                    {entry.target !== null && entry.target !== entry.actorSeat
                      ? ` → 座位 ${entry.target.toString().padStart(2, "0")}`
                      : ""}
                  </span>
                </div>
                <span className="mono whitespace-nowrap rounded-full border border-[var(--edge-hairline)] bg-(--color-ink-deep) px-2.5 py-1 text-[10px] tracking-wide text-(--color-moon-dim)">
                  {entry.categoryLabel}
                </span>
              </li>
            ))}
          </ol>
        )}
      </section>

      {status.kind === "error" && (
        <p className="mt-6 text-xs text-red-400">
          连接错误：{status.message}
        </p>
      )}
      {status.kind === "closed" && (
        <p className="mt-6 text-xs text-(--color-paper-faint)">
          连接已关闭 · code={status.code}
          {status.reason && ` · ${status.reason}`}
        </p>
      )}
    </>
  );
}
