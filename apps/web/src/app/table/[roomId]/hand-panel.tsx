"use client";

/**
 * HandPanel — the logged-in seat holder's hand + "打出" controls for
 * the /table/[roomId] page.
 *
 * This is the human-player face of M4. The bridge loop is the default
 * consumer of a seat's hand (a seat's bridge pulls its hand out of
 * private state and may auto-play cards flagged `defaultAutonomy:
 * "on"`), but human players also want to play cards manually —
 * interference + model_mechanics ship with `defaultAutonomy: "off"`
 * specifically so the human can decide when to fire them.
 *
 * Auth model:
 *   A seat's hand is gated on the per-seat bridge auth token (same
 *   token the bridge uses on `/ws/agent`). In the current demo flow
 *   the creator of a match receives all 9 seat tokens back from
 *   `POST /api/matches`; a follow-up will persist those in an HTTP-only
 *   cookie keyed by (userId, matchId) so this panel can look them up
 *   by seat without a query string.
 *
 *   Until that cookie lands, the panel reads the token from
 *   `?authToken=...` on the URL. When absent, it renders a read-only
 *   placeholder that links the user to the lobby — no stale fake hand,
 *   no half-working buttons.
 *
 * This component is a client component because it polls `GET /hand`
 * on mount + after every play, and because `?authToken=...` is only
 * available on the client router. It never reads `process.env` — the
 * server base URL comes from `resolveGameServerHttpBase()` via the
 * shared `match-api.ts` helpers.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  getCardDefinition,
  type CardCategory,
  type CardDefinition,
  type CardId,
} from "@openclaw-werewolf/cards";
import type {
  CardAutonomyMode,
  ManualRolePowerAction,
  ManualRolePowerRejectReason,
  PlayCardRejectReason,
} from "@openclaw-werewolf/protocol";
import {
  fetchCardAutonomy,
  fetchSeatHand,
  manualPlaySeatCard,
  playSeatCard,
  setSeatCardAutonomy,
} from "~/lib/match-api";

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface HandPanelProps {
  readonly matchId: string;
  /** Seat the viewer identifies as, parsed from `?seat=` on the page. */
  readonly seat: number;
  /**
   * All seats at the table, used to populate the "target" <select>.
   * Passed in from the server so we don't need to refetch the match
   * detail here.
   */
  readonly seats: ReadonlyArray<{
    readonly no: number;
    readonly handle: string;
  }>;
  /**
   * Seat auth token resolved on the server from the HTTP-only cookie
   * `oc-match-<matchId>`. Preferred over the legacy `?authToken=` URL
   * query, which remains as a last-resort fallback for development /
   * manual curl testing only. `null` when the viewer isn't the match
   * creator (or the cookie has expired).
   */
  readonly authToken?: string | null;
}

// ---------------------------------------------------------------------------
// Category metadata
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

/**
 * Explain, per category, what toggling autonomy off actually enforces
 * today (decision 3.γ). `role_power` has hard enforcement via the
 * bridge-side gate (`applyAutonomyGate`) and the engine-side check
 * (decision 1.B). `interference` / `model_mechanics` off is currently
 * informational — the flag surfaces in the LLM prompt but the server
 * does not block those cards from activating. Being explicit about the
 * scope keeps an operator from assuming stronger guarantees than we
 * ship today.
 */
function autonomyTooltip(category: CardCategory): string {
  switch (category) {
    case "role_power":
      return "关闭后该能力本局跳过 (弃权)。开:模型自行决策并触发该能力。";
    case "interference":
    case "model_mechanics":
      return "关闭当前只是信息提示,服务端暂未对此类卡牌执行硬约束。开:模型可在允许的时机自主打出此牌。";
  }
}

function autonomyScopeNote(
  category: CardCategory,
  mode: CardAutonomyMode | undefined,
): string | null {
  if (mode !== "off") return null;
  switch (category) {
    case "role_power":
      return "已关闭 · 本局将弃权";
    case "interference":
    case "model_mechanics":
      return "已关闭 · 仅作提示 (暂无硬约束)";
  }
}

// Human-readable copy for the small set of reject reasons the panel
// may surface. The server's `reason` enum is stable (see
// `PlayCardRejectReasonSchema`); we don't need to cover every value
// but we should never silently shrug off a failure.
function rejectReasonLabel(reason: PlayCardRejectReason): string {
  switch (reason) {
    case "unknown_match":
      return "房间已不存在";
    case "unknown_card":
      return "未知卡牌";
    case "not_owner":
      return "座位鉴权失败";
    case "not_in_hand":
      return "这张卡不在你的手牌里";
    case "bad_target":
      return "目标座位不合法";
    case "wrong_phase":
      return "当前阶段不能打这张卡";
    case "match_not_started":
      return "对局还没开始";
    case "match_ended":
      return "对局已结束";
    case "seat_dead":
      return "座位已出局";
  }
}

/**
 * Human-readable copy for the manual-role-power reject enum. Shares
 * most codes with `PlayCardRejectReason` but adds three that only the
 * manual-play flow can produce (`autonomy_on`, `not_awaited_seat`,
 * `wrong_phase` in the sense "this role's awaiting is not live").
 */
function manualRejectLabel(reason: ManualRolePowerRejectReason): string {
  switch (reason) {
    case "unknown_match":
      return "房间已不存在";
    case "unknown_card":
      return "这张卡不支持手动使用";
    case "not_owner":
      return "座位鉴权失败";
    case "not_in_hand":
      return "这张卡不在你的手牌里";
    case "bad_target":
      return "目标座位不合法";
    case "wrong_phase":
      return "当前阶段不是该能力的使用时机";
    case "not_awaited_seat":
      return "当前不在等待你的决策";
    case "autonomy_on":
      return "请先关闭该卡自治";
    case "match_not_started":
      return "对局还没开始";
    case "match_ended":
      return "对局已结束";
    case "seat_dead":
      return "座位已出局";
  }
}

/**
 * Build the manual-play action payload for one of the five role_power
 * cards. Returns `null` for cards that do not support manual play
 * (interference / model_mechanics) — those should use `/play-card`.
 *
 * Target semantics per card:
 *   - wolf_claw / seer_check / hunter_shot / witch_poison → target required
 *   - witch_antidote → target is intentionally `null` (server resolves
 *     the actual heal target from the wolves' kill for this round)
 */
function buildManualAction(
  cardId: CardId,
  target: number | null,
): ManualRolePowerAction | null {
  switch (cardId) {
    case "wolf_claw":
    case "seer_check":
    case "hunter_shot":
      if (target === null) return null;
      return { kind: "pick_target", target };
    case "witch_poison":
      if (target === null) return null;
      return { kind: "use_potion", potion: "poison", target };
    case "witch_antidote":
      return { kind: "use_potion", potion: "heal", target: null };
    default:
      return null;
  }
}

/**
 * Does this card support the manual-play route? role_power only — the
 * other two categories go through `/play-card` (which consumes a card
 * from the hand), not through the manual awaiting-resolve route.
 */
function supportsManualPlay(def: CardDefinition): boolean {
  return def.category === "role_power";
}

/**
 * Cards where the server needs a target seat from the user (vs.
 * witch_antidote where target=null is always correct).
 */
function manualPlayNeedsTarget(cardId: CardId): boolean {
  return (
    cardId === "wolf_claw" ||
    cardId === "seer_check" ||
    cardId === "hunter_shot" ||
    cardId === "witch_poison"
  );
}

// ---------------------------------------------------------------------------
// Per-card target decision
// ---------------------------------------------------------------------------

/**
 * Work out, for a given card definition, whether a target seat must
 * be supplied by the player. The server re-validates (we never trust
 * this), but the UI needs this to render a <select> vs. omit it.
 */
function requiresExplicitTarget(def: CardDefinition): boolean {
  return def.effect.targetKind === "other";
}

/**
 * Resolve the target seat to submit. Self-only / untargeted cards
 * return `null`; other-targeted cards return the chosen seat number.
 */
function resolveTarget(
  def: CardDefinition,
  selfSeat: number,
  chosen: number | null,
): number | null {
  if (def.effect.targetKind === "self") return selfSeat;
  if (def.effect.targetKind === "other") return chosen;
  // "none" / future untargeted categories: always null.
  return null;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

type LoadState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "loaded"; hand: ReadonlyArray<CardId> }
  | { kind: "forbidden" }
  | { kind: "error"; message: string };

interface PlayFeedback {
  readonly kind: "success" | "error";
  readonly message: string;
}

export function HandPanel({
  matchId,
  seat,
  seats,
  authToken: serverAuthToken = null,
}: HandPanelProps) {
  const searchParams = useSearchParams();
  // Prefer the server-resolved cookie token; fall back to the URL
  // query only when the cookie is absent, so `?authToken=…` remains
  // usable for curl/debug without leaking into day-to-day browser URLs.
  const authToken =
    serverAuthToken ?? searchParams?.get("authToken") ?? null;

  const [loadState, setLoadState] = useState<LoadState>({ kind: "idle" });
  const [selectedTargets, setSelectedTargets] = useState<
    Readonly<Record<string, number>>
  >({});
  const [feedback, setFeedback] = useState<PlayFeedback | null>(null);
  const [busyCardId, setBusyCardId] = useState<CardId | null>(null);
  // Per-card autonomy map. `undefined` value = not yet loaded (renders
  // as a disabled switch); "on" / "off" = loaded mode. Kept separate from
  // the hand load state because the GET autonomy request may resolve a
  // beat later, and we want the hand to render even if autonomy fails.
  const [autonomy, setAutonomy] = useState<
    Readonly<Record<string, CardAutonomyMode>>
  >({});
  const [autonomyBusy, setAutonomyBusy] = useState<CardId | null>(null);
  // Manual-play busy marker is separate from `busyCardId` because a
  // seat might hammer both buttons (play-card vs. manual-play) on the
  // same card row and we want each to independently show its spinner.
  const [manualBusyCardId, setManualBusyCardId] = useState<CardId | null>(
    null,
  );

  // Load hand on mount / when inputs change. Client-side only; the
  // RSC never touches this path because authToken is URL-scoped.
  const reload = useCallback(async () => {
    if (!authToken) {
      setLoadState({ kind: "forbidden" });
      return;
    }
    setLoadState({ kind: "loading" });
    try {
      const res = await fetchSeatHand(matchId, seat, authToken);
      if (!res) {
        setLoadState({ kind: "forbidden" });
        return;
      }
      setLoadState({ kind: "loaded", hand: res.cards });
    } catch (err) {
      setLoadState({
        kind: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }, [matchId, seat, authToken]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Load autonomy map separately. Failure here is non-fatal — the card
  // list still renders; the toggles just stay disabled until the user
  // reloads the page. We swallow the error in production and log it for
  // debugging.
  useEffect(() => {
    if (!authToken) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetchCardAutonomy(matchId, seat, authToken);
        if (cancelled || !res) return;
        const next: Record<string, CardAutonomyMode> = {};
        for (const entry of res.entries) {
          next[entry.cardId] = entry.mode;
        }
        setAutonomy(next);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("[hand-panel] autonomy load failed", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authToken, matchId, seat]);

  const onToggleAutonomy = useCallback(
    async (cardId: CardId, currentMode: CardAutonomyMode) => {
      if (!authToken) return;
      const next: CardAutonomyMode = currentMode === "on" ? "off" : "on";
      setAutonomyBusy(cardId);
      try {
        const res = await setSeatCardAutonomy(matchId, {
          seat,
          authToken,
          cardId,
          mode: next,
        });
        if (res.ok) {
          const merged: Record<string, CardAutonomyMode> = {};
          for (const entry of res.entries) {
            merged[entry.cardId] = entry.mode;
          }
          setAutonomy(merged);
        } else {
          setFeedback({
            kind: "error",
            message: `切换自治失败 · ${res.reason}`,
          });
        }
      } catch (err) {
        setFeedback({
          kind: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setAutonomyBusy(null);
      }
    },
    [authToken, matchId, seat],
  );

  // Other seats, for the target selector. Self is excluded even when
  // still alive because `targetKind:"other"` forbids self-targeting.
  const targetableSeats = useMemo(
    () => seats.filter((s) => s.no !== seat),
    [seats, seat],
  );

  const onPickTarget = useCallback((cardId: string, target: number) => {
    setSelectedTargets((prev) => ({ ...prev, [cardId]: target }));
  }, []);

  /**
   * Fire a manual-play request for a role_power card with autonomy off.
   * Mirrors `onPlay` but hits `/manual-play` (which injects directly
   * into the engine's awaiting map instead of pulling a card from the
   * hand). Success surface is a success toast; failures surface the
   * server's reason via `manualRejectLabel`.
   */
  const onManualPlay = useCallback(
    async (def: CardDefinition) => {
      if (!authToken) return;
      const needsTarget = manualPlayNeedsTarget(def.id);
      const chosen = selectedTargets[def.id] ?? null;
      if (needsTarget && chosen === null) {
        setFeedback({ kind: "error", message: "请先选一个目标座位" });
        return;
      }
      const action = buildManualAction(def.id, chosen);
      if (!action) {
        setFeedback({ kind: "error", message: "这张卡不支持手动使用" });
        return;
      }
      setManualBusyCardId(def.id);
      setFeedback(null);
      try {
        const res = await manualPlaySeatCard(matchId, {
          seat,
          authToken,
          cardId: def.id,
          action,
        });
        if (res.ok) {
          setFeedback({
            kind: "success",
            message: `已手动使用 ${def.displayName}（回合 ${res.round} · ${res.phase}）`,
          });
        } else {
          setFeedback({
            kind: "error",
            message: res.message ?? manualRejectLabel(res.reason),
          });
        }
      } catch (err) {
        setFeedback({
          kind: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setManualBusyCardId(null);
      }
    },
    [authToken, matchId, seat, selectedTargets],
  );

  const onPlay = useCallback(
    async (def: CardDefinition) => {
      if (!authToken) return;
      const chosenTarget = selectedTargets[def.id] ?? null;
      const target = resolveTarget(def, seat, chosenTarget);
      // Client-side guard — the server re-checks but this keeps the
      // button honest about whether it will even be accepted.
      if (requiresExplicitTarget(def) && target === null) {
        setFeedback({ kind: "error", message: "请先选一个目标座位" });
        return;
      }
      setBusyCardId(def.id);
      setFeedback(null);
      try {
        const res = await playSeatCard(matchId, {
          seat,
          authToken,
          cardId: def.id,
          target,
        });
        if (res.ok) {
          setLoadState({ kind: "loaded", hand: res.remainingHand });
          setFeedback({
            kind: "success",
            message: `已打出${def.displayName}`,
          });
        } else {
          setFeedback({
            kind: "error",
            message: res.message ?? rejectReasonLabel(res.reason),
          });
        }
      } catch (err) {
        setFeedback({
          kind: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setBusyCardId(null);
      }
    },
    [authToken, matchId, seat, selectedTargets],
  );

  // Render branches ---------------------------------------------------------

  if (loadState.kind === "forbidden") {
    return (
      <div className="rounded-xl border border-dashed border-[var(--edge-soft)] bg-(--color-shadow)/30 p-6">
        <span className="eyebrow">hand · restricted</span>
        <p className="mt-3 text-sm leading-relaxed text-(--color-paper-dim)">
          只有座位持有者才能看到手牌。请从大厅重新创建一桌对局以写入凭证 cookie，
          或在调试场景下带上 <code className="mono text-(--color-moon)">?authToken=…</code> 参数访问本页。
        </p>
      </div>
    );
  }

  if (loadState.kind === "error") {
    return (
      <div className="rounded-xl border border-red-400/40 bg-red-500/10 p-6">
        <p className="mono text-[0.65rem] uppercase tracking-[0.22em] text-red-300">
          hand · error
        </p>
        <p className="mt-3 text-sm text-(--color-paper-dim)">
          读取手牌失败：{loadState.message}
        </p>
        <button
          type="button"
          onClick={() => void reload()}
          className="cta-ghost mono mt-4 rounded-full px-4 py-1 text-xs uppercase tracking-[0.22em]"
        >
          重试
        </button>
      </div>
    );
  }

  if (loadState.kind !== "loaded") {
    return (
      <p className="eyebrow">加载手牌中…</p>
    );
  }

  if (loadState.hand.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-[var(--edge-hairline)] bg-(--color-shadow)/25 p-6 text-sm text-(--color-paper-muted)">
        手牌为空。赛后结算会给你发放新卡包。
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {feedback && (
        <div
          role="status"
          className={[
            "rounded-lg border px-4 py-2 text-xs",
            feedback.kind === "success"
              ? "border-(--color-accent)/50 bg-(--color-accent)/10 text-(--color-accent)"
              : "border-red-400/40 bg-red-500/10 text-red-200",
          ].join(" ")}
        >
          {feedback.message}
        </div>
      )}
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {loadState.hand.map((cardId, idx) => {
          let def: CardDefinition;
          try {
            def = getCardDefinition(cardId);
          } catch {
            return (
              <li
                key={`${cardId}-${idx}`}
                className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-4"
              >
                <p className="mono text-[10px] uppercase tracking-widest text-amber-300">
                  unknown card · {cardId}
                </p>
              </li>
            );
          }
          const needsTarget = requiresExplicitTarget(def);
          const chosen = selectedTargets[cardId];
          const disabled =
            busyCardId === cardId ||
            (needsTarget && (chosen === undefined || chosen === null));
          return (
            <li
              key={`${cardId}-${idx}`}
              className="surface-panel flex flex-col gap-3 p-4"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="serif text-xl">{def.displayName}</p>
                  <p className="mono mt-1 text-[0.65rem] uppercase tracking-[0.22em] text-(--color-moon-dim)">
                    {categoryLabel(def.category)}
                  </p>
                </div>
                {(() => {
                  const mode = autonomy[cardId];
                  const pending = autonomyBusy === cardId;
                  const on = mode === "on";
                  const label = mode === undefined ? "…" : on ? "自治开" : "自治关";
                  const tone =
                    mode === undefined
                      ? "border-(--color-paper)/20 text-(--color-paper)/40"
                      : on
                        ? "border-(--color-accent)/50 bg-(--color-accent)/15 text-(--color-accent)"
                        : "border-(--color-paper)/25 text-(--color-paper)/70";
                  return (
                    <button
                      type="button"
                      aria-pressed={on}
                      disabled={mode === undefined || pending}
                      onClick={() =>
                        mode !== undefined && void onToggleAutonomy(cardId, mode)
                      }
                      className={[
                        "mono shrink-0 rounded-full border px-3 py-1 text-[10px] uppercase tracking-widest transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-60",
                        tone,
                      ].join(" ")}
                      title={autonomyTooltip(def.category)}
                    >
                      {pending ? "切换中…" : label}
                    </button>
                  );
                })()}
              </div>
              {(() => {
                const note = autonomyScopeNote(def.category, autonomy[cardId]);
                if (note === null) return null;
                return (
                  <p className="mono text-[10px] uppercase tracking-widest text-(--color-paper)/45">
                    {note}
                  </p>
                );
              })()}
              <p className="text-xs leading-relaxed text-(--color-paper)/70">
                {def.packHint}
              </p>
              {needsTarget ? (
                <label className="flex flex-col gap-1">
                  <span className="mono text-[10px] uppercase tracking-widest text-(--color-paper)/55">
                    目标座位
                  </span>
                  <select
                    value={chosen ?? ""}
                    onChange={(e) => {
                      const v = Number.parseInt(e.target.value, 10);
                      if (Number.isInteger(v)) onPickTarget(cardId, v);
                    }}
                    className="mono rounded-md border border-(--color-paper)/20 bg-(--color-ink) px-2 py-1 text-xs text-(--color-paper)"
                  >
                    <option value="">— 选座位 —</option>
                    {targetableSeats.map((s) => (
                      <option key={s.no} value={s.no}>
                        座位 {s.no.toString().padStart(2, "0")} · {s.handle}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <p className="mono text-[10px] uppercase tracking-widest text-(--color-paper)/40">
                  无需选择目标 ·{" "}
                  {def.effect.targetKind === "self" ? "作用于自身" : "全局"}
                </p>
              )}
              <button
                type="button"
                disabled={disabled}
                onClick={() => void onPlay(def)}
                className="cta-primary rounded-full px-4 py-2 text-xs font-medium tracking-[0.18em] uppercase focus:outline-none focus:ring-2 focus:ring-(--color-moon) disabled:cursor-not-allowed disabled:opacity-40"
              >
                {busyCardId === cardId ? "出牌中…" : "打出"}
              </button>
              {supportsManualPlay(def) && autonomy[cardId] === "off" && (() => {
                const needsTarget = manualPlayNeedsTarget(cardId);
                const manualDisabled =
                  manualBusyCardId === cardId ||
                  (needsTarget && (chosen === undefined || chosen === null));
                return (
                  <button
                    type="button"
                    disabled={manualDisabled}
                    onClick={() => void onManualPlay(def)}
                    title="自治已关闭 · 由你亲自决定这张神职卡的本回合使用"
                    className="rounded-full border border-(--color-moon)/60 px-4 py-2 text-xs font-medium tracking-[0.18em] uppercase text-(--color-moon) transition hover:bg-(--color-moon)/10 focus:outline-none focus:ring-2 focus:ring-(--color-moon) disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {manualBusyCardId === cardId ? "使用中…" : "立即使用"}
                  </button>
                );
              })()}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
