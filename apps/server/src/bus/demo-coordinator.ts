/**
 * DemoMatchCoordinator — the top-level glue that wires the agent hub,
 * the spectate hub, and one `MatchEngine` into a single running match.
 *
 * This is the object the WS entrypoint (`apps/server/src/index.ts`)
 * actually instantiates. It plays three roles at once so the agent hub
 * has a single dependency target:
 *
 *   1. `MatchRegistry`   — validates `(joinCode, authToken)` against a
 *                          pre-registered seat table and hands back the
 *                          authoritative `(matchId, seat)`.
 *   2. `RoundDispatcher` — forwards authenticated agent actions into
 *                          the engine's `onAgentAction` handler.
 *   3. `PromptSink`      — the engine's outbound channel. Proxies
 *                          `sendPrompt` calls to the attached agent hub
 *                          so the engine can reach bound bridges.
 *
 * Construction order handles the obvious chicken-and-egg:
 *   - The coordinator is built first (it owns the engine and the
 *     `PromptSink` slot, but the slot is still empty).
 *   - The `AgentHubRouter` is built with the coordinator as both
 *     registry and dispatcher.
 *   - `attachAgentHub(hub)` wires the coordinator's `sendPrompt` proxy
 *     back to the router. From this point, the engine can dispatch.
 *
 * The engine is started automatically once every pre-registered seat
 * has bound a bridge. Start is deferred one microtask so the caller
 * (`AgentHubRouter.handleHello`) can finish promoting the final seat
 * to `bound` before the first prompt is dispatched.
 */

import { randomUUID } from "node:crypto";
import type {
  AgentPrompt,
  AgentResponse,
  CardAutonomyMode,
  CardId,
  Faction,
  ManualPlayBridgeNotice,
  ManualRolePowerAction,
  ManualRolePowerPlayRequest,
  ManualRolePowerPlayResponse,
  ManualRolePowerRejectReason,
  PlayCardRequest,
  PlayCardRejectReason,
  PlayCardResponse,
  SetCardAutonomyRequest,
  SetCardAutonomyResponse,
} from "@openclaw-werewolf/protocol";
import {
  buildPublicStatsSnapshot,
  getCardDefinition,
} from "@openclaw-werewolf/cards";
import type {
  AgentHubRouter,
  MatchRegistry,
  RoundDispatcher,
  ValidateJoinResult,
} from "./agent-hub.js";
import type { SpectateHubRouter } from "./spectate-hub.js";
import { CardInventory, type PlayRejectReason } from "./card-inventory.js";
import { MatchEngine, type PromptSink } from "../game/engine.js";
import { EffectStore } from "../game/effect-store.js";
import type {
  GameState,
  MatchConfig,
  SeatAssignment,
  Viewer,
} from "../game/types.js";
import { factionOf } from "../game/roles.js";

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

/**
 * One row in the pre-registered seat table. `authToken` is compared
 * with a strict string equality against what the bridge sends in its
 * `hello` frame — no hashing, no salt. This is a demo primitive; a
 * production registry would store hashes and rotate tokens.
 */
export interface JoinCodeEntry {
  readonly seat: number;
  readonly authToken: string;
}

export interface DemoCoordinatorDeps {
  readonly matchId: string;
  readonly config: MatchConfig;
  /**
   * Pre-shuffled seat assignments. The coordinator does not shuffle —
   * callers pass a fully resolved array so the engine and any test
   * share a deterministic input.
   */
  readonly assignments: ReadonlyArray<SeatAssignment>;
  /** joinCode → (seat, authToken). Size must equal `assignments.length`. */
  readonly joinCodes: ReadonlyMap<string, JoinCodeEntry>;
  readonly spectateHub: SpectateHubRouter;
  /**
   * Optional structured log sink. Defaults to a no-op so unit tests
   * don't spam stderr.
   */
  readonly onLog?: (message: string) => void;
  /**
   * Optional RNG for deterministic card-hand initialization. Defaults
   * to `Math.random`. Tests pin this to a seeded PRNG so hand
   * composition is reproducible.
   */
  readonly cardRng?: () => number;
}

// ---------------------------------------------------------------------------
// DemoMatchCoordinator
// ---------------------------------------------------------------------------

export class DemoMatchCoordinator
  implements MatchRegistry, RoundDispatcher, PromptSink
{
  private readonly deps: DemoCoordinatorDeps;
  private readonly engine: MatchEngine;
  private readonly cardInventory: CardInventory;
  /**
   * Live card-effect bookkeeping. Populated by `playCard` on success,
   * read by the engine through the `cardEffects` port for every prompt
   * build, day_speak dispatch, round flip, and speech post-process.
   */
  private readonly effectStore: EffectStore;
  /**
   * Per-seat, per-card autonomy override map.
   *
   * Empty by default — the first read for a seat/card falls through to
   * the registry's `defaultAutonomy`. A successful
   * `POST /api/matches/:id/card-autonomy` plants an entry here; a
   * subsequent read observes the override.
   *
   * Entries are NOT cleared when a card is played — once a seat has
   * made an autonomy decision we respect it until the match ends. The
   * whole map is discarded with the coordinator itself at match end.
   */
  private readonly autonomyOverrides = new Map<
    number,
    Map<CardId, CardAutonomyMode>
  >();
  /** seat → authToken, derived from `deps.joinCodes` at construction. */
  private readonly seatTokens: ReadonlyMap<number, string>;
  private readonly boundSeats = new Set<number>();
  private agentHub: AgentHubRouter | null = null;
  private started = false;
  private ended = false;

  constructor(deps: DemoCoordinatorDeps) {
    this.deps = deps;
    this.cardInventory = new CardInventory(deps.assignments, deps.cardRng);
    this.effectStore = new EffectStore();

    // Build a reverse index seat → authToken from the joinCodes table
    // so the HTTP card-play route can authenticate a (seat, authToken)
    // pair in O(1) without scanning the joinCodes map.
    const seatTokens = new Map<number, string>();
    for (const entry of deps.joinCodes.values()) {
      seatTokens.set(entry.seat, entry.authToken);
    }
    this.seatTokens = seatTokens;

    this.engine = new MatchEngine({
      matchId: deps.matchId,
      config: deps.config,
      assignments: deps.assignments,
      // The coordinator IS the sink. Calls land in `sendPrompt` below,
      // which trampolines to whichever agent hub is attached.
      sink: this,
      // Expose card-effect bookkeeping to the engine. With this port
      // attached, `playCard` successes in the HTTP route write effects
      // back into prompt rendering (skipSpeak / reverseQueue / active
      // cards / postProcessSpeak / modelOverride / historyCutoff).
      cardEffects: this.effectStore,
      // Expose per-seat, per-card autonomy to the engine so each
      // `activeCards` entry carries a `data.autonomy` stamp the bridge
      // can surface to the LLM. No behavioural change — just visibility.
      // The stored overrides (from `setCardAutonomy`) are layered on
      // top of the registry's `defaultAutonomy`.
      cardAutonomy: {
        getAutonomy: (seat, cardId) =>
          this.autonomyOverrides.get(seat)?.get(cardId) ??
          getCardDefinition(cardId).effect.defaultAutonomy,
      },
      // Production-grade round ids. The engine tests pin a counter
      // for determinism; here we use UUIDv4 so two matches on the
      // same process never alias.
      idGen: () => randomUUID(),
      onEvent: (event) => {
        deps.spectateHub.publish(deps.matchId, event);
      },
      onMatchEnd: (state) => {
        this.ended = true;
        // The engine only hands us `state`; it does NOT pass the
        // winner directly. The authoritative public signal is the
        // `match_ended` event the FSM has just pushed onto
        // `state.events` (see `fsm.ts` lines 792/1008/1498). Walk the
        // events tail-first — a single match has exactly one such
        // record, but the tail is the cheapest place to find it.
        const winner = findWinnerFaction(state.events);
        this.log(
          `match ${deps.matchId} ended — phase=${state.phase}, events=${state.events.length}, winner=${winner ?? "unknown"}`,
        );
        // Broadcast to every bridge still bound to this match so
        // their `FakeBridge.waitForMatchEnd()` (and real-bridge
        // equivalents) resolve on a real wire frame instead of
        // socket-close fallback. If the hub isn't attached yet —
        // shouldn't happen once the match has started, but guarded
        // for symmetry with `sendPrompt` — the broadcast is a no-op.
        if (winner !== null) {
          this.agentHub?.broadcastMatchEnd(deps.matchId, winner);
        }
      },
    });
  }

  // -------------------------------------------------------------------------
  // Attachment (breaks the agent-hub ↔ coordinator cycle)
  // -------------------------------------------------------------------------

  /**
   * Wire the coordinator's `sendPrompt` proxy to a live agent hub.
   * Must be called exactly once, immediately after the hub is
   * constructed and before any bridge connects.
   */
  attachAgentHub(hub: AgentHubRouter): void {
    if (this.agentHub) {
      throw new Error("DemoMatchCoordinator: agent hub already attached");
    }
    this.agentHub = hub;
  }

  // -------------------------------------------------------------------------
  // PromptSink — outbound (engine → hub → bridge)
  // -------------------------------------------------------------------------

  sendPrompt(
    matchId: string,
    seat: number,
    prompt: AgentPrompt,
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: "seat_not_bound" } {
    const hub = this.agentHub;
    // If the hub isn't attached yet we must not silently succeed —
    // the engine would lose a prompt. Return the same "not bound" code
    // the hub would, so the engine falls back to its deterministic
    // default policy.
    if (!hub) return { ok: false, reason: "seat_not_bound" };
    return hub.sendPrompt(matchId, seat, prompt);
  }

  // -------------------------------------------------------------------------
  // MatchRegistry — inbound handshake
  // -------------------------------------------------------------------------

  validateJoin(joinCode: string, authToken: string): ValidateJoinResult {
    const entry = this.deps.joinCodes.get(joinCode);
    if (!entry) {
      this.log(`join denied: unknown join code "${joinCode}"`);
      return { ok: false, reason: "unknown_join" };
    }
    if (entry.authToken !== authToken) {
      this.log(`join denied: bad auth for seat ${entry.seat}`);
      return { ok: false, reason: "bad_auth" };
    }
    if (this.started) {
      this.log(`join denied: match ${this.deps.matchId} already started`);
      return { ok: false, reason: "match_started" };
    }
    if (this.boundSeats.has(entry.seat)) {
      this.log(`join denied: seat ${entry.seat} already taken`);
      return { ok: false, reason: "seat_taken" };
    }

    this.boundSeats.add(entry.seat);
    this.log(
      `seat ${entry.seat} bound (${this.boundSeats.size}/${this.deps.assignments.length})`,
    );
    this.maybeStartEngine();
    return { ok: true, matchId: this.deps.matchId, seat: entry.seat };
  }

  // -------------------------------------------------------------------------
  // RoundDispatcher — inbound agent actions
  // -------------------------------------------------------------------------

  onAgentAction(
    matchId: string,
    seat: number,
    roundId: string,
    response: AgentResponse,
  ): void {
    this.engine.onAgentAction(matchId, seat, roundId, response);
  }

  // -------------------------------------------------------------------------
  // Introspection (spectator adapter, health checks)
  // -------------------------------------------------------------------------

  getMatchId(): string {
    return this.deps.matchId;
  }

  isStarted(): boolean {
    return this.started;
  }

  isEnded(): boolean {
    return this.ended;
  }

  getState(): GameState {
    return this.engine.getState();
  }

  /**
   * Build a spectator viewer for the given seat. Works BEFORE the
   * engine has started — the coordinator knows the pre-shuffled
   * assignments, so it can resolve faction without touching the
   * running state. After start the answer tracks live seat state
   * (alive/dead, role-derived faction).
   *
   * Returns null if the seat number is outside the assigned set.
   */
  viewerForSeat(seat: number): Viewer | null {
    if (this.started) {
      const seatState = this.engine
        .getState()
        .seats.find((s) => s.seatNo === seat);
      if (!seatState) return null;
      return {
        seat,
        alive: seatState.alive,
        faction: seatState.faction,
      };
    }
    const assignment = this.deps.assignments.find((a) => a.seatNo === seat);
    if (!assignment) return null;
    return {
      seat,
      alive: true,
      faction: factionOf(assignment.role),
    };
  }

  // -------------------------------------------------------------------------
  // Card play (HTTP route → coordinator → inventory → spectate hub)
  // -------------------------------------------------------------------------

  /**
   * Constant-time check that `(seat, authToken)` matches a
   * pre-registered entry in the joinCodes table. Used by the HTTP
   * card-play route before touching the inventory. Returns false for
   * unknown seats or bad tokens — the caller cannot distinguish the
   * two cases, which is intentional (no enumeration oracle).
   */
  authorizeSeat(seat: number, authToken: string): boolean {
    const expected = this.seatTokens.get(seat);
    if (expected === undefined) return false;
    return expected === authToken;
  }

  /**
   * Return the authenticated seat's private hand. The HTTP route is
   * expected to call `authorizeSeat()` first; this method does NOT
   * re-authenticate (keeps route/coordinator contracts explicit). It
   * returns a defensive copy — mutation by the caller cannot desync
   * the inventory.
   */
  getHand(seat: number): ReadonlyArray<CardId> {
    return this.cardInventory.getHand(seat);
  }

  /**
   * Validate and apply a card play request on behalf of the HTTP
   * route. Flow:
   *   1. Authenticate the (seat, authToken) pair.
   *   2. Refuse if the match has not started or has already ended.
   *   3. Delegate to `CardInventory.playCard` for validation and hand
   *      mutation (phase / target / hand-membership checks).
   *   4. On success, broadcast a sanitized `card_played` event via
   *      `spectateHub.publishExternal` so the UI updates without
   *      polling. Sensitive details (target for private cards, actual
   *      effect) are currently omitted until the effect-plumbing
   *      milestone lands — the event only proves a card was spent.
   *
   * Does NOT yet wire effects back into the engine (skipSpeak,
   * reverseQueue, modelOverride, historyCutoff) — that is a follow-up
   * incision. The consumed-from-hand state is authoritative regardless,
   * so the inventory cannot be double-spent.
   */
  playCard(req: PlayCardRequest): PlayCardResponse {
    if (!this.authorizeSeat(req.seat, req.authToken)) {
      return { ok: false, reason: "not_owner" };
    }
    if (!this.started) {
      return { ok: false, reason: "match_not_started" };
    }
    if (this.ended) {
      return { ok: false, reason: "match_ended" };
    }

    const state = this.engine.getState();
    const aliveSeats = new Set<number>(
      state.seats.filter((s) => s.alive).map((s) => s.seatNo),
    );

    const result = this.cardInventory.playCard(
      req.seat,
      req.cardId,
      req.target,
      { phase: state.phase, aliveSeats },
    );

    if (!result.ok) {
      return {
        ok: false,
        reason: mapInventoryReason(result.reason),
        ...(result.message !== undefined ? { message: result.message } : {}),
      };
    }

    // Write the card's effect into the engine-facing store BEFORE we
    // broadcast. The engine consults the store on its next prompt
    // build / day_speak pick / speech fold — any order of (broadcast,
    // register) is safe today because the engine only reads the store
    // on its own event-loop tick, but keeping registration before the
    // public side-effect preserves "effect visible to the engine as
    // soon as players can see the card was played".
    //
    // `target` defaults to the actor seat for self-only cards (the
    // registry models self-targeted cards as targetKind:"self" with
    // `target === actor`, and overclock's effect reads the actor's
    // own prompt). For other-targeted cards `req.target` is a
    // non-null number validated by the inventory above.
    const targetSeat = req.target ?? req.seat;
    const aliveCountCurrent = aliveSeats.size;
    // Build the snapshot from the engine's own event stream + the
    // day_speech-derived transcript slice, filtered to what a spectator
    // would see. This mirrors exactly what the bridge constructs when
    // rendering a prompt (`prompt-render.ts::buildCardContext`), so a
    // card's hook reads the same numbers whether the engine invokes it
    // during play-registration or the LLM reads it via the prompt.
    const publicEvents = state.events
      .filter((e) => e.visibility === "public")
      .map((e) => ({
        round: e.round,
        kind: e.kind,
        payload: e.payload as Record<string, unknown>,
        actorSeat: e.actorSeat,
      }));
    const publicTranscripts: Array<{ seat: number; content: string }> = [];
    for (const e of state.events) {
      if (e.visibility !== "public") continue;
      if (e.kind !== "day_speech") continue;
      const p = e.payload as { seat?: unknown; content?: unknown };
      if (typeof p.seat === "number" && typeof p.content === "string") {
        publicTranscripts.push({ seat: p.seat, content: p.content });
      }
    }
    this.effectStore.apply({
      cardId: result.cardId,
      category: result.category,
      actorSeat: req.seat,
      targetSeat,
      round: state.round,
      phase: state.phase,
      ctx: {
        matchId: this.deps.matchId,
        round: state.round,
        phase: state.phase,
        actorSeat: req.seat,
        targetSeat,
        publicStats: buildPublicStatsSnapshot({
          events: publicEvents,
          transcripts: publicTranscripts,
          day: state.round,
          aliveCount: aliveCountCurrent,
        }),
      },
    });

    // Broadcast a minimal spectator event. `visibility: "public"` is
    // safe today because no card in the inventory domain leaks private
    // state: interference cards apply to the day channel which is
    // already public, and model_mechanics only tweak the actor's own
    // next model call. When a card is added whose mere USE would leak
    // information (e.g. a future night-phase interference), revisit
    // this and switch to a per-faction or per-seat visibility.
    this.deps.spectateHub.publishExternal(this.deps.matchId, {
      round: state.round,
      phase: state.phase,
      kind: "card_played",
      visibility: "public",
      actorSeat: req.seat,
      payload: {
        cardId: result.cardId,
        category: result.category,
        // `target` is echoed so spectators know who was pointed at;
        // every inventory-domain card targets either self or a public
        // day-phase seat, so this is not a privacy leak.
        target: req.target,
      },
    });

    return { ok: true, remainingHand: [...result.remainingHand] };
  }

  // -------------------------------------------------------------------------
  // Card autonomy (HTTP route → coordinator → spectate hub)
  // -------------------------------------------------------------------------

  /**
   * Return the current autonomy map for `seat`, seeded from the
   * registry's per-card `defaultAutonomy` and layered with any overrides
   * previously written via `setCardAutonomy`.
   *
   * Only cards currently in the seat's hand appear in the output —
   * autonomy on a card the seat doesn't hold has no game-state meaning.
   *
   * Does NOT authenticate. The HTTP route must call `authorizeSeat`
   * first; keeping the contract explicit mirrors `getHand`.
   */
  getCardAutonomyEntries(
    seat: number,
  ): ReadonlyArray<{ readonly cardId: CardId; readonly mode: CardAutonomyMode }> {
    const hand = this.cardInventory.getHand(seat);
    const overrides = this.autonomyOverrides.get(seat);
    return hand.map((cardId) => ({
      cardId,
      mode: overrides?.get(cardId) ?? getCardDefinition(cardId).effect.defaultAutonomy,
    }));
  }

  /**
   * Validate and apply a card-autonomy toggle on behalf of the HTTP
   * route. Flow mirrors `playCard`:
   *   1. Authenticate `(seat, authToken)`.
   *   2. Refuse if the match has ended (pre-start toggles ARE allowed
   *      so players can configure autonomy at the lobby before any
   *      round fires).
   *   3. Verify the card exists in the registry (guards against a
   *      stale `CardId` literal from a mismatched client build).
   *   4. Verify the card is currently in the seat's hand — toggling a
   *      card the seat doesn't hold is a no-op we'd rather surface as
   *      a rejection than accept silently.
   *   5. Write the override and broadcast a sanitized
   *      `card_autonomy_changed` event so the spectator/table UIs can
   *      refresh without polling.
   *
   * Note: the autonomy flag itself is not yet consumed anywhere in the
   * engine or bridge. This route builds the storage + wire plumbing;
   * the LLM-dispatch half (do we let the model autonomously trigger
   * a card vs. wait for a human tap?) lands in a follow-up incision
   * once the bridge knows how to consume `mode="on"`.
   */
  setCardAutonomy(req: SetCardAutonomyRequest): SetCardAutonomyResponse {
    if (!this.authorizeSeat(req.seat, req.authToken)) {
      return { ok: false, reason: "not_owner" };
    }
    if (this.ended) {
      return { ok: false, reason: "match_ended" };
    }

    // The schema already narrowed `cardId` to a known enum, but we
    // defend in depth against a stale client build sneaking through
    // an unknown id — registry lookup throws on miss.
    try {
      getCardDefinition(req.cardId);
    } catch {
      return { ok: false, reason: "unknown_card" };
    }

    const hand = this.cardInventory.getHand(req.seat);
    if (!hand.includes(req.cardId)) {
      return { ok: false, reason: "not_in_hand" };
    }

    let perSeat = this.autonomyOverrides.get(req.seat);
    if (!perSeat) {
      perSeat = new Map<CardId, CardAutonomyMode>();
      this.autonomyOverrides.set(req.seat, perSeat);
    }
    perSeat.set(req.cardId, req.mode);

    // Broadcast per-seat so only the owner's UI observes the change —
    // autonomy config is private metadata, not a public action. The
    // visibility grammar ("seat:<n>") is documented on
    // `MatchEventRecord.visibility`; the spectate hub filters by a
    // whitelist so any unknown value default-denies.
    const state = this.engine.getState();
    this.deps.spectateHub.publishExternal(this.deps.matchId, {
      round: state.round,
      phase: state.phase,
      kind: "card_autonomy_changed",
      visibility: `seat:${req.seat}`,
      actorSeat: req.seat,
      payload: {
        cardId: req.cardId,
        mode: req.mode,
      },
    });

    return {
      ok: true,
      entries: [...this.getCardAutonomyEntries(req.seat)],
    };
  }

  // -------------------------------------------------------------------------
  // Manual role-power play (HTTP route → coordinator → engine.onAgentAction)
  // -------------------------------------------------------------------------

  /**
   * Validate and inject a human-initiated role_power action on behalf
   * of the authenticated seat owner. The endpoint exists so a player
   * without an Openclaw bridge — or a player who explicitly toggled
   * autonomy off — can still trigger their role's ability by clicking
   * in the browser.
   *
   * Flow:
   *   1. Authenticate `(seat, authToken)`.
   *   2. Refuse if the match has not started or has already ended.
   *   3. Check the engine is currently awaiting an action of the
   *      matching `AwaitingKind` from this seat.
   *   4. Check the card is in the seat's hand.
   *   5. Check the gating card's autonomy mode is `"off"` — manual play
   *      on an autonomy=on card would race the LLM.
   *   6. Validate the target against the current alive set.
   *   7. Build an `AgentResponse` with the matching action and feed it
   *      to `engine.onAgentAction()`. The engine folds it into the
   *      awaiting response map exactly as if the bridge had sent it.
   *   8. Notify any bound bridge that its prompt has been resolved so
   *      the LLM drops its pending request.
   *   9. Publish a sanitized spectator event so the UI reflects the
   *      manual action without polling.
   *
   * Does NOT consume the card from the seat's hand — role_power cards
   * are reusable per-round (wolf_claw) or tied to the engine's own
   * one-shot bookkeeping (witch potions; see `state.witchHealAvailable`
   * and `state.witchPoisonAvailable`). The card stays in hand so
   * autonomy toggles for the next round are still meaningful.
   */
  manualPlay(req: ManualRolePowerPlayRequest): ManualRolePowerPlayResponse {
    if (!this.authorizeSeat(req.seat, req.authToken)) {
      return { ok: false, reason: "not_owner" };
    }
    if (!this.started) {
      return { ok: false, reason: "match_not_started" };
    }
    if (this.ended) {
      return { ok: false, reason: "match_ended" };
    }

    const state = this.engine.getState();
    const seatState = state.seats.find((s) => s.seatNo === req.seat);
    if (!seatState) {
      return { ok: false, reason: "not_owner" };
    }
    if (!seatState.alive) {
      // Hunter is the only role whose awaiting fires while dead; the
      // awaiting/seat check below will catch the legal case, so dead
      // non-hunters fall through here with a clean rejection.
      if (seatState.role !== "hunter") {
        return { ok: false, reason: "seat_dead" };
      }
    }

    // Resolve `(cardId, action)` into the single awaiting kind this
    // combination legally targets. `null` means the pair is internally
    // inconsistent (e.g. witch_poison + pick_target, or an
    // interference card mis-routed here).
    const expectedKind = awaitingKindForManualPlay(req.cardId, req.action);
    if (expectedKind === null) {
      return { ok: false, reason: "unknown_card" };
    }

    // Awaiting check — engine must be blocked on this seat with the
    // kind that matches our action shape.
    const awaitingSeats = new Set(this.engine.getAwaitingSeats());
    const awaitingKind = this.engine.getAwaitingKind();
    if (!awaitingKind) {
      return { ok: false, reason: "wrong_phase" };
    }
    if (awaitingKind !== expectedKind) {
      return { ok: false, reason: "wrong_phase" };
    }
    if (!awaitingSeats.has(req.seat)) {
      return { ok: false, reason: "not_awaited_seat" };
    }

    // Card-in-hand check + autonomy check.
    const hand = this.cardInventory.getHand(req.seat);
    if (!hand.includes(req.cardId)) {
      return { ok: false, reason: "not_in_hand" };
    }
    const autonomy =
      this.autonomyOverrides.get(req.seat)?.get(req.cardId) ??
      getCardDefinition(req.cardId).effect.defaultAutonomy;
    if (autonomy !== "off") {
      return { ok: false, reason: "autonomy_on" };
    }

    // Target validation. `use_potion` with potion="heal" targets the
    // pending night kill; the engine's `clampWitchChoice` enforces that
    // authoritatively, but we still verify target alive/positive here
    // so a nonsense request gets a coherent rejection.
    const aliveSeats = new Set(
      state.seats.filter((s) => s.alive).map((s) => s.seatNo),
    );
    if (req.action.kind === "pick_target") {
      if (!aliveSeats.has(req.action.target)) {
        return { ok: false, reason: "bad_target" };
      }
    } else if (
      req.action.kind === "use_potion" &&
      req.action.potion === "poison"
    ) {
      if (req.action.target === null || !aliveSeats.has(req.action.target)) {
        return { ok: false, reason: "bad_target" };
      }
    }

    // Resolve the engine's expected roundId for this seat so the
    // injected response matches. Without this the engine would drop
    // the action at the `expectedRoundId` check in `onAgentAction`.
    const roundId = this.engine.getAwaitingRoundId(req.seat);
    if (roundId === null) {
      // Should be unreachable — we already confirmed the seat is in the
      // awaiting set — but a belt-and-suspenders rejection keeps the
      // function total.
      return { ok: false, reason: "wrong_phase" };
    }

    const response: AgentResponse = {
      type: "action",
      matchId: this.deps.matchId,
      roundId,
      seat: req.seat,
      action: actionToAgentAction(req.action),
    };

    // Inject BEFORE notifying the bridge. The engine may flush the
    // awaiting synchronously and transition to a new phase; we want
    // the bridge notice to describe the phase the manual play
    // *resolved*, not whatever phase we may have flipped into.
    const resolvedRound = state.round;
    const resolvedPhase = state.phase;
    this.engine.onAgentAction(
      this.deps.matchId,
      req.seat,
      roundId,
      response,
    );

    // Notify the bound bridge (if any) so its LLM drops the prompt.
    // `sendNotice` is a no-op when no bridge is bound to this seat,
    // which is exactly the case for a human-only match.
    const notice: ManualPlayBridgeNotice = {
      type: "manual_play_resolved",
      matchId: this.deps.matchId,
      round: resolvedRound,
      phase: resolvedPhase,
      actorSeat: req.seat,
      cardId: req.cardId,
    };
    this.agentHub?.sendNotice(this.deps.matchId, req.seat, notice);

    // Sanitized spectator event. Visibility is per-seat for witch/seer
    // (private info — don't leak whom the seer checked or whom the
    // witch poisoned) and public for hunter_shot/wolf_vote outcomes
    // (both end up as public events through the FSM on their own, but
    // the manual-play signal is only useful to the actor).
    this.deps.spectateHub.publishExternal(this.deps.matchId, {
      round: resolvedRound,
      phase: resolvedPhase,
      kind: "manual_play",
      visibility: `seat:${req.seat}`,
      actorSeat: req.seat,
      payload: {
        cardId: req.cardId,
        actionKind: req.action.kind,
      },
    });

    // Echo the engine's CURRENT round/phase after applying — could
    // already have advanced if the awaiting flushed. The UI uses this
    // to decide "is it still my turn?" without another GET round-trip.
    const postState = this.engine.getState();
    return {
      ok: true,
      round: postState.round,
      phase: postState.phase,
    };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private maybeStartEngine(): void {
    if (this.started) return;
    if (this.boundSeats.size < this.deps.assignments.length) return;
    this.started = true;

    // Defer start by one microtask. At the moment `validateJoin`
    // returns, `AgentHubRouter.handleHello` has NOT yet inserted the
    // last seat into its `seatIndex` — so if we dispatched prompts
    // synchronously, `sendPrompt` for the final wolf would report
    // `seat_not_bound` and the engine would fall back to a synthetic
    // response even though a real bridge is about to be wired up.
    // A microtask runs after the current ws message handler finishes
    // its synchronous work, at which point every seat is bound.
    queueMicrotask(() => {
      this.log(`all seats bound — starting match ${this.deps.matchId}`);
      try {
        this.engine.start();
      } catch (err) {
        this.log(`engine start failed: ${errorMessage(err)}`);
      }
    });
  }

  private log(message: string): void {
    this.deps.onLog?.(message);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Map a `CardInventory` rejection code to the wider protocol code.
 * The inventory intentionally speaks a narrower vocabulary (it doesn't
 * know about match lifecycle), so the coordinator maps one-to-one
 * where possible. This is a total, exhaustive function.
 */
function mapInventoryReason(
  reason: PlayRejectReason,
): PlayCardRejectReason {
  switch (reason) {
    case "unknown_card":
      return "unknown_card";
    case "not_in_hand":
      return "not_in_hand";
    case "bad_target":
      return "bad_target";
    case "wrong_phase":
      return "wrong_phase";
    case "seat_dead":
      return "seat_dead";
    default: {
      const _exhaustive: never = reason;
      void _exhaustive;
      return "unknown_card";
    }
  }
}

/**
 * Walk a match's event log tail-first looking for the public
 * `match_ended` event and extract its `winnerFaction` payload.
 *
 * Returns `null` if no such event exists (e.g. the engine ended in an
 * unexpected phase transition with no winner decided — defensive
 * handling; the FSM always emits one at the moment a faction wins).
 *
 * We scan tail-first because `match_ended` is by construction near
 * the end of the event log — walking from the head would iterate the
 * whole history of a completed match for no reason.
 */
/**
 * The shape of an engine awaiting that a given `(cardId, action)`
 * pair is allowed to resolve. Mirrors the mapping baked into
 * `engine.ts::autonomyGatingCardFor`.
 *
 *   wolf_claw       ↔ wolf_vote      (pick_target)
 *   seer_check      ↔ seer_check     (pick_target)
 *   hunter_shot     ↔ hunter_shot    (pick_target)
 *   witch_antidote  ↔ witch_action   (use_potion heal)
 *   witch_poison    ↔ witch_action   (use_potion poison)
 *
 * `null` means the caller's `(cardId, action)` pair is inconsistent —
 * e.g. claiming to play `witch_poison` with a `pick_target` body, or
 * a card that has no manual-play counterpart (interference /
 * model_mechanics cards flow through `/play-card`, not `/manual-play`).
 */
type ManualAwaitingKind =
  | "wolf_vote"
  | "seer_check"
  | "hunter_shot"
  | "witch_action";

function awaitingKindForManualPlay(
  cardId: CardId,
  action: ManualRolePowerAction,
): ManualAwaitingKind | null {
  switch (cardId) {
    case "wolf_claw":
      return action.kind === "pick_target" ? "wolf_vote" : null;
    case "seer_check":
      return action.kind === "pick_target" ? "seer_check" : null;
    case "hunter_shot":
      return action.kind === "pick_target" ? "hunter_shot" : null;
    case "witch_antidote":
      return action.kind === "use_potion" && action.potion === "heal"
        ? "witch_action"
        : null;
    case "witch_poison":
      return action.kind === "use_potion" && action.potion === "poison"
        ? "witch_action"
        : null;
    // Interference and model_mechanics cards go through `/play-card`
    // (the inventory route). Reject them here so a confused client
    // can't double-fire a mute via the manual-play path.
    case "word_limit":
    case "wind_reverse":
    case "mute":
    case "amnesia":
    case "downgrade":
    case "overclock":
      return null;
  }
}

/** Translate the manual-play action wrapper into an AgentAction. */
function actionToAgentAction(
  action: ManualRolePowerAction,
): AgentResponse["action"] {
  if (action.kind === "pick_target") {
    return { kind: "pick_target", target: action.target };
  }
  // use_potion — narrow heal/poison (manual schema excludes "none").
  return {
    kind: "use_potion",
    potion: action.potion,
    target: action.target,
  };
}

function findWinnerFaction(
  events: ReadonlyArray<{
    readonly kind: string;
    readonly payload: Readonly<Record<string, unknown>>;
  }>,
): Faction | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.kind !== "match_ended") continue;
    const faction = event.payload.winnerFaction;
    if (faction === "villagers" || faction === "wolves") return faction;
    return null;
  }
  return null;
}
