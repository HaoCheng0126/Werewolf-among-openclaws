import { z } from "zod";

/**
 * Wire protocol shared between the central game server, the openclaw-wolf
 * bridge CLI, and the web spectator UI. Every message on the wire is
 * validated with one of these schemas — hand-written types would drift.
 */

// ---------- Enums ----------

export const FactionSchema = z.enum(["villagers", "wolves"]);
export type Faction = z.infer<typeof FactionSchema>;

export const RoleSchema = z.enum([
  "villager",
  "werewolf",
  "seer",
  "witch",
  "hunter",
]);
export type Role = z.infer<typeof RoleSchema>;

export const PhaseSchema = z.enum([
  "preparing",
  "night_wolves",
  "night_seer",
  "night_witch",
  "day_reveal",
  "day_speak",
  "day_vote",
  "day_execute",
  "hunter_shot",
  "end",
]);
export type Phase = z.infer<typeof PhaseSchema>;

export const ActionKindSchema = z.enum([
  "speak",
  "vote",
  "pick_target",
  "use_potion",
  "noop",
]);
export type ActionKind = z.infer<typeof ActionKindSchema>;

// ---------- Card system ----------
//
// The card system was re-scoped in M4. Earlier cards were "prompt-layer
// meta tools" (cognitive / expression / metacognitive / meta_info) that
// only reshaped the target's prompt. The new design lets cards directly
// intervene in game rules or LLM internals, so the category set is
// intentionally broader:
//
//   - `role_power`      — role-bound abilities, locked to one role by
//                         `roleLock` in the registry. Witch's poison /
//                         antidote, seer's check, hunter's shot, and
//                         (reusable) wolf_claw all live here.
//   - `interference`    — player-to-player rule-layer disruption that
//                         runs against the FSM (word_limit truncates
//                         target speech, mute skips target's day_speak
//                         turn, wind_reverse flips the remaining speak
//                         queue).
//   - `model_mechanics` — LLM-layer overrides (amnesia shrinks history,
//                         downgrade forces a weaker model, overclock
//                         promotes the caller to a stronger model with
//                         a bigger token budget). Routed through the
//                         bridge call site, not the FSM.
//
// Card *definitions* (display name, description, effect hooks,
// `forceEquip`, `roleLock`, etc.) live in `packages/cards` — this
// schema only pins the *identifiers* so wire validation stays cheap
// and drift-proof.

export const CardCategorySchema = z.enum([
  "role_power",
  "interference",
  "model_mechanics",
]);
export type CardCategory = z.infer<typeof CardCategorySchema>;

/**
 * Card identifier union. Changes to this list require a matching
 * registry entry in `packages/cards/src/registry.ts` — the registry
 * is typed as `Record<CardId, CardDefinition>`, so adding a new id
 * here without a definition is a compile error (and vice versa).
 *
 * Note: there is intentionally no `guard_protect` entry. The current
 * `RoleSchema` does not include a `guard` role and the FSM has no
 * `night_guard` phase, so a 6th role_power card is deferred until the
 * engine grows guard support. The registry ships with 11 cards total
 * (5 role_power + 3 interference + 3 model_mechanics).
 */
export const CardIdSchema = z.enum([
  // role_power (5) — role-bound abilities, forceEquip on the matching role
  "wolf_claw",
  "witch_poison",
  "witch_antidote",
  "seer_check",
  "hunter_shot",
  // interference (3) — FSM-layer rule disruption
  "word_limit",
  "wind_reverse",
  "mute",
  // model_mechanics (3) — LLM-layer overrides
  "amnesia",
  "downgrade",
  "overclock",
]);
export type CardId = z.infer<typeof CardIdSchema>;

// ---------- Agent prompt (server → bridge → openclaw) ----------

export const PublicTranscriptEntrySchema = z.object({
  round: z.number().int().nonnegative(),
  seat: z.number().int().positive(),
  content: z.string(),
  tokens: z.number().int().nonnegative().optional(),
});
export type PublicTranscriptEntry = z.infer<typeof PublicTranscriptEntrySchema>;

export const PublicEventEntrySchema = z.object({
  round: z.number().int().nonnegative(),
  kind: z.string(),
  payload: z.record(z.unknown()),
});
export type PublicEventEntry = z.infer<typeof PublicEventEntrySchema>;

export const RolePrivateStateSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("villager") }),
  z.object({
    role: z.literal("werewolf"),
    teammates: z.array(z.number().int().positive()),
  }),
  z.object({
    role: z.literal("seer"),
    checks: z.array(
      z.object({
        round: z.number().int().nonnegative(),
        seat: z.number().int().positive(),
        isWerewolf: z.boolean(),
      }),
    ),
  }),
  z.object({
    role: z.literal("witch"),
    healUsed: z.boolean(),
    poisonUsed: z.boolean(),
    tonightDeathTarget: z.number().int().positive().optional(),
  }),
  z.object({ role: z.literal("hunter") }),
]);
export type RolePrivateState = z.infer<typeof RolePrivateStateSchema>;

export const ActiveCardSchema = z.object({
  id: CardIdSchema,
  category: CardCategorySchema,
  data: z.record(z.unknown()).optional(),
});
export type ActiveCard = z.infer<typeof ActiveCardSchema>;

export const ActionRequestSchema = z.object({
  kind: ActionKindSchema,
  options: z.array(z.number().int().positive()).nullable(),
  maxTokens: z.number().int().positive(),
  deadlineMs: z.number().int().positive(),
});

export const AgentPromptSchema = z.object({
  type: z.literal("prompt"),
  matchId: z.string(),
  roundId: z.string(),
  seat: z.number().int().positive(),
  phase: PhaseSchema,
  rolePrivate: RolePrivateStateSchema,
  publicState: z.object({
    alive: z.array(z.number().int().positive()),
    day: z.number().int().nonnegative(),
    transcripts: z.array(PublicTranscriptEntrySchema),
    events: z.array(PublicEventEntrySchema),
  }),
  activeCards: z.array(ActiveCardSchema),
  actionRequired: ActionRequestSchema,
});
export type AgentPrompt = z.infer<typeof AgentPromptSchema>;

// ---------- Agent response (openclaw → bridge → server) ----------

export const AgentActionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("speak"),
    content: z.string().min(1).max(4000),
  }),
  z.object({
    kind: z.literal("vote"),
    target: z.number().int().positive().nullable(),
    reasoning: z.string().max(2000).optional(),
  }),
  z.object({
    kind: z.literal("pick_target"),
    target: z.number().int().positive(),
    reasoning: z.string().max(2000).optional(),
  }),
  z.object({
    kind: z.literal("use_potion"),
    potion: z.enum(["heal", "poison", "none"]),
    target: z.number().int().positive().nullable(),
    reasoning: z.string().max(2000).optional(),
  }),
  z.object({ kind: z.literal("noop") }),
]);
export type AgentAction = z.infer<typeof AgentActionSchema>;

export const AgentResponseSchema = z.object({
  type: z.literal("action"),
  matchId: z.string(),
  roundId: z.string(),
  seat: z.number().int().positive(),
  action: AgentActionSchema,
  telemetry: z
    .object({
      thinkingMs: z.number().int().nonnegative().optional(),
      tokensIn: z.number().int().nonnegative().optional(),
      tokensOut: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
export type AgentResponse = z.infer<typeof AgentResponseSchema>;

// ---------- Bridge handshake ----------

export const BridgeHelloSchema = z.object({
  type: z.literal("hello"),
  joinCode: z.string().min(4).max(32),
  authToken: z.string().min(16),
  bridgeVersion: z.string(),
  openclawVersion: z.string().optional(),
  model: z.string().optional(),
});
export type BridgeHello = z.infer<typeof BridgeHelloSchema>;

export const BridgeHelloAckSchema = z.object({
  type: z.literal("hello_ack"),
  ok: z.literal(true),
  matchId: z.string(),
  seat: z.number().int().positive(),
});

export const BridgeErrorSchema = z.object({
  type: z.literal("error"),
  code: z.string(),
  message: z.string(),
});

/**
 * Known `BridgeErrorSchema.code` values the server may emit to the
 * bridge. The wire field remains `z.string()` to keep the envelope
 * forward-compatible with future codes (and with third-party bridges
 * that run against older servers), but well-known codes are enumerated
 * here so the server and test-suite can reference them by name.
 *
 * - `autonomy_disabled` — the incoming `AgentResponse` carried a
 *   role_power-shaped action (`pick_target` / `use_potion`) for a seat
 *   whose matching role-power card has `autonomy: "off"` in the
 *   coordinator's per-seat override map. The engine transparently
 *   rewrites the action into the abstain-equivalent (see decision 1.B
 *   in `engine.ts`) and emits this code as a signal to the bridge's
 *   telemetry so a misbehaving policy is visible out-of-band.
 */
export const AUTONOMY_DISABLED_ERROR_CODE = "autonomy_disabled" as const;
export type KnownBridgeErrorCode = typeof AUTONOMY_DISABLED_ERROR_CODE;

// ---------- Server → Bridge envelope ----------

/**
 * Bridge-facing notification: when a human seat owner plays a role
 * power card manually via `POST /api/matches/:id/manual-play`, every
 * bridge whose seat would have been prompted for this awaiting is
 * told "skip — a human resolved this one for you." Without this, the
 * LLM is left holding a prompt whose answer has already been decided
 * server-side.
 *
 * Receipt contract: the bridge MUST discard its outstanding prompt
 * for `(matchId, actorSeat, round)` and NOT reply. A late reply will
 * be silently dropped by the engine's duplicate-response guard, but
 * the bridge should still drop the prompt locally so its policy
 * layer doesn't waste tokens on a decided round.
 *
 * Declared here (before `ServerToBridgeSchema`) so the discriminated
 * union can reference it directly without a forward declaration.
 */
export const ManualPlayBridgeNoticeSchema = z.object({
  type: z.literal("manual_play_resolved"),
  matchId: z.string(),
  round: z.number().int().nonnegative(),
  phase: z.string(),
  /** The seat whose manual play triggered this notice. */
  actorSeat: z.number().int().positive(),
  /** The card that was manually played. */
  cardId: CardIdSchema,
});
export type ManualPlayBridgeNotice = z.infer<
  typeof ManualPlayBridgeNoticeSchema
>;

export const ServerToBridgeSchema = z.discriminatedUnion("type", [
  BridgeHelloAckSchema,
  AgentPromptSchema,
  BridgeErrorSchema,
  z.object({ type: z.literal("match_end"), winnerFaction: FactionSchema }),
  z.object({ type: z.literal("ping") }),
  // Human manual-play notice — see `ManualPlayBridgeNoticeSchema`
  // above for the full contract.
  ManualPlayBridgeNoticeSchema,
]);

export const BridgeToServerSchema = z.discriminatedUnion("type", [
  BridgeHelloSchema,
  AgentResponseSchema,
  z.object({ type: z.literal("pong") }),
  BridgeErrorSchema,
]);

// ---------- Spectator (server → browser) ----------

/**
 * Only "visibility-safe" events should be pushed to spectators. The hub
 * re-filters each event per viewer using match_events.visibility.
 */
export const SpectatorEventSchema = z.object({
  type: z.literal("event"),
  matchId: z.string(),
  seq: z.number().int().nonnegative(),
  phase: PhaseSchema,
  round: z.number().int().nonnegative(),
  kind: z.string(),
  actorSeat: z.number().int().positive().nullable(),
  payload: z.record(z.unknown()),
  ts: z.number().int(), // epoch ms
});
export type SpectatorEvent = z.infer<typeof SpectatorEventSchema>;

// ---------- HTTP API (web ↔ server) ----------
//
// These schemas cover the REST-style lobby/table endpoints that let
// the Next.js app create matches and render spectator tables without
// any match-specific code baked into the frontend. They are NOT part
// of the bridge wire protocol — bridges never touch HTTP — but they
// live in the shared protocol package so the web and server workspaces
// cannot drift on the envelope shape.

/**
 * High-level lifecycle label for a match as seen from the lobby. The
 * server derives this from `coordinator.isStarted()` /
 * `coordinator.isEnded()` plus the bound-seat count so the web layer
 * never has to know the coordinator internals.
 */
export const MatchLifecycleSchema = z.enum([
  "lobby", // created, no seats bound yet
  "waiting", // some seats bound, not all
  "running", // engine started, match in progress
  "ended", // match reached `end` phase
]);
export type MatchLifecycle = z.infer<typeof MatchLifecycleSchema>;

/**
 * Identity of the authenticated player who created a match. Persisted
 * on the match record so the lobby can render "created by @handle" and
 * so the server can attribute the match back to a real `users.id` row
 * instead of a synthetic `u-<code>-<n>` placeholder.
 *
 * `userId` is the UUID from the `users` table (populated by the Auth.js
 * drizzle adapter on GitHub sign-in) and `handle` is the GitHub login
 * mirrored onto `users.handle`. Both are required on creation but the
 * summary field is nullable so pre-auth or demo matches can omit it.
 */
export const MatchCreatorSchema = z.object({
  userId: z.string().min(1),
  handle: z.string().min(1),
});
export type MatchCreator = z.infer<typeof MatchCreatorSchema>;

/**
 * Lightweight summary row shown in the lobby list. `createdAt` is a
 * plain epoch-ms number so the client can render its own relative
 * timestamp without pulling in a date library server-side.
 */
export const MatchSummarySchema = z.object({
  matchId: z.string(),
  state: MatchLifecycleSchema,
  seatCount: z.number().int().positive(),
  boundSeats: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  /**
   * Short public join code that the lobby displays. This is NOT the
   * per-seat bridge join code — bridge codes never appear in any
   * listing; only the creator sees them in the `create` response.
   */
  displayCode: z.string(),
  /**
   * Who created this match. `null` for legacy rows and for the bundled
   * demo match that `apps/server/src/index.ts` spins up at boot (it is
   * not owned by any real user). Populated for every match produced via
   * the authenticated `POST /api/matches` flow.
   */
  createdBy: MatchCreatorSchema.nullable(),
});
export type MatchSummary = z.infer<typeof MatchSummarySchema>;

/**
 * One seat's public-facing row on the table layout. `handle` is a
 * display-only label (never authoritative for matching) and is
 * generated from the assignment's `userId` — the table page only uses
 * it to render the seat ring.
 *
 * Critically, `role` is NOT in this schema — the spectator never sees
 * any seat's role until the match emits a public revealing event.
 */
export const MatchSeatInfoSchema = z.object({
  seatNo: z.number().int().positive(),
  handle: z.string(),
});
export type MatchSeatInfo = z.infer<typeof MatchSeatInfoSchema>;

/**
 * Full response for `GET /api/matches/:id`. Bundles the lifecycle
 * summary with the seat layout so the table page only has to make
 * one round trip.
 */
export const MatchDetailSchema = z.object({
  summary: MatchSummarySchema,
  seats: z.array(MatchSeatInfoSchema),
});
export type MatchDetail = z.infer<typeof MatchDetailSchema>;

/**
 * `POST /api/matches` request body. The client MUST include the
 * authenticated creator payload; the game server never guesses a
 * `userId` or `handle` on its own. The web backend derives this from
 * its Auth.js session before forwarding the request and passes a
 * shared service token in the `Authorization` header so the game
 * server can trust the body.
 *
 * The only board the server currently knows how to shuffle is
 * `STANDARD_9P_BOARD`, so the schema is intentionally small. Add
 * optional fields (board variant, seed, …) here when they land.
 */
export const CreateMatchRequestSchema = z
  .object({
    creator: MatchCreatorSchema,
  })
  .strict();
export type CreateMatchRequest = z.infer<typeof CreateMatchRequestSchema>;

/**
 * One per-seat credential packet returned on match create. Shown ONCE
 * to the creator and never again — a caller who loses these codes has
 * to create a new match.
 */
export const SeatJoinCredentialSchema = z.object({
  seatNo: z.number().int().positive(),
  joinCode: z.string(),
  authToken: z.string(),
});
export type SeatJoinCredential = z.infer<typeof SeatJoinCredentialSchema>;

/**
 * `POST /api/matches` response. Gives the creator everything they need
 * to dispatch 9 bridges at their target seats.
 */
export const CreateMatchResponseSchema = z.object({
  matchId: z.string(),
  summary: MatchSummarySchema,
  seats: z.array(MatchSeatInfoSchema),
  credentials: z.array(SeatJoinCredentialSchema),
});
export type CreateMatchResponse = z.infer<typeof CreateMatchResponseSchema>;

/**
 * `GET /api/matches` response — the lobby page fetches this.
 */
export const ListMatchesResponseSchema = z.object({
  matches: z.array(MatchSummarySchema),
});
export type ListMatchesResponse = z.infer<typeof ListMatchesResponseSchema>;

// ---------- Card play HTTP API (M4) ----------
//
// Cards are declared and their effects resolved in `packages/cards`. The
// wire protocol here only needs to transport a "play this card" request
// from the player's browser to the game server, and a sanitized
// "card_played" spectator event going out the other way.
//
// Authentication: the player presents the SEAT's bridge auth token —
// the same token the owning bridge holds. This is the simplest working
// credential because (a) the web UI already has access to it for the
// creator of a match (returned once at `POST /api/matches`), and (b) it
// keeps the server-side check a single string compare. When multi-human
// matches land and seats get distinct owners, this becomes a per-seat
// user-session check instead.
//
// Privacy: the server-side play handler MUST NOT echo card targets
// chosen during night phases back on the spectator channel. The
// sanitized broadcast event is emitted as a regular `SpectatorEvent`
// with `kind: "card_played"` and walks through the existing
// `visibility` filter before fan-out.

/**
 * `POST /api/matches/:id/play-card` request. The client states the seat
 * it's acting on, proves ownership via the bridge auth token, names the
 * card, and optionally targets another seat.
 *
 * `target` is `null` for self-targeted or untargeted cards (witch's
 * antidote, mute-self, overclock-self …) and a positive seat integer
 * otherwise. The server validates the combination against the card's
 * `targetKind` from `packages/cards`.
 */
export const PlayCardRequestSchema = z
  .object({
    seat: z.number().int().positive(),
    authToken: z.string().min(16),
    cardId: CardIdSchema,
    target: z.number().int().positive().nullable(),
  })
  .strict();
export type PlayCardRequest = z.infer<typeof PlayCardRequestSchema>;

/**
 * Reason codes a play can be rejected with. Kept intentionally coarse:
 * the client only branches on "try again" vs. "give up", and a
 * finer-grained reason is just another surface to keep in sync.
 */
export const PlayCardRejectReasonSchema = z.enum([
  "unknown_match",
  "unknown_card",
  "not_owner",
  "not_in_hand",
  "bad_target",
  "wrong_phase",
  "match_not_started",
  "match_ended",
  "seat_dead",
]);
export type PlayCardRejectReason = z.infer<typeof PlayCardRejectReasonSchema>;

/**
 * Response envelope for a card-play attempt. On success we echo the
 * seat's remaining hand so the UI doesn't have to re-fetch.
 */
export const PlayCardResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    remainingHand: z.array(CardIdSchema),
  }),
  z.object({
    ok: z.literal(false),
    reason: PlayCardRejectReasonSchema,
    message: z.string().optional(),
  }),
]);
export type PlayCardResponse = z.infer<typeof PlayCardResponseSchema>;

/**
 * `GET /api/matches/:id/hand?seat=N&authToken=T` — private hand
 * inspection. Returned only to a caller that proves seat ownership
 * via the bridge auth token. The spectator layer NEVER exposes a
 * seat's hand via the public table-detail route; hand composition is
 * per-seat private.
 */
export const HandResponseSchema = z.object({
  matchId: z.string(),
  seat: z.number().int().positive(),
  cards: z.array(CardIdSchema),
});
export type HandResponse = z.infer<typeof HandResponseSchema>;

// ---------------------------------------------------------------------------
// Card autonomy toggle routes
// ---------------------------------------------------------------------------

/**
 * Per-card autonomy mode, wire-level. `"on"` = the LLM for this seat
 * may autonomously decide to play the card during its reasoning turn;
 * `"off"` = the card is strictly human-initiated and the bridge ignores
 * any LLM request to play it.
 *
 * Mirrors `CardAutonomyMode` in `@openclaw-werewolf/cards` — kept in
 * the protocol so the wire schema does not pull a runtime dep on the
 * cards package.
 */
export const CardAutonomyModeSchema = z.enum(["on", "off"]);
export type CardAutonomyMode = z.infer<typeof CardAutonomyModeSchema>;

/**
 * `POST /api/matches/:id/card-autonomy` — flip one card's autonomy
 * mode for the authenticated seat. Same auth pattern as `play-card`:
 * the caller proves seat ownership with the per-seat bridge token
 * returned from `POST /api/matches`.
 *
 * The card must currently be in the seat's hand; toggling autonomy on
 * a card the seat doesn't hold has no game-state meaning and is
 * rejected with `not_in_hand`.
 */
export const SetCardAutonomyRequestSchema = z
  .object({
    seat: z.number().int().positive(),
    authToken: z.string().min(16),
    cardId: CardIdSchema,
    mode: CardAutonomyModeSchema,
  })
  .strict();
export type SetCardAutonomyRequest = z.infer<
  typeof SetCardAutonomyRequestSchema
>;

/**
 * Reason codes a card-autonomy write can fail with. Kept deliberately
 * coarse — same rationale as `PlayCardRejectReasonSchema`.
 */
export const SetCardAutonomyRejectReasonSchema = z.enum([
  "unknown_match",
  "unknown_card",
  "not_owner",
  "not_in_hand",
  "match_ended",
]);
export type SetCardAutonomyRejectReason = z.infer<
  typeof SetCardAutonomyRejectReasonSchema
>;

/**
 * Response envelope. On success we echo the full autonomy map for the
 * seat so the UI can render the new state without a GET round-trip.
 */
export const SetCardAutonomyResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    entries: z.array(
      z.object({ cardId: CardIdSchema, mode: CardAutonomyModeSchema }),
    ),
  }),
  z.object({
    ok: z.literal(false),
    reason: SetCardAutonomyRejectReasonSchema,
    message: z.string().optional(),
  }),
]);
export type SetCardAutonomyResponse = z.infer<
  typeof SetCardAutonomyResponseSchema
>;

/**
 * `GET /api/matches/:id/card-autonomy?seat=N&authToken=T` — read the
 * current autonomy map for the authenticated seat. Each entry covers
 * one card currently in the seat's hand; cards the seat doesn't hold
 * are omitted because they have no meaningful autonomy state.
 *
 * First read after match start seeds every entry from the registry's
 * `defaultAutonomy`; subsequent writes via the POST route may shift
 * individual entries.
 */
export const GetCardAutonomyResponseSchema = z.object({
  matchId: z.string(),
  seat: z.number().int().positive(),
  entries: z.array(
    z.object({ cardId: CardIdSchema, mode: CardAutonomyModeSchema }),
  ),
});
export type GetCardAutonomyResponse = z.infer<
  typeof GetCardAutonomyResponseSchema
>;

// ---------------------------------------------------------------------------
// Manual role-power card play — scaffold for decision 3.β
// ---------------------------------------------------------------------------
//
// Context: `autonomy: "off"` on a role_power card silences the LLM's
// ability to trigger that card this round. But a human seat owner may
// still want to TRIGGER the card manually — e.g. a witch who wants to
// pause, think, and then decide to poison seat 3 themselves. Today the
// only manual-play path is `POST /api/matches/:id/play-card`, which
// targets interference cards and does not resolve role-power semantics
// (no phase/awaiting gating, no seer_check_result event, etc.).
//
// This section scaffolds the wire shapes a future manual-role-power
// route will accept. Nothing in the server or bridge consumes these
// yet — the shapes live here so:
//
//   - The web layer can import and start building UI without waiting
//     on engine work.
//   - The bridge can add a `manual_override` notification kind to its
//     server-to-bridge union in the same release.
//   - Reviewers can assess the wire shape before anyone writes a
//     committed implementation.
//
// Intentional non-goals for this scaffold:
//   - NOT adding a Zod schema to the top-level bridge unions.
//     `BridgeToServerSchema` / `ServerToBridgeSchema` stay closed; we'll
//     extend those when the bridge-side handler lands.
//   - NOT exporting the HTTP route path as a constant. The string
//     lives in `apps/server/src/bus/http-routes.ts` alongside the
//     sibling routes, mirroring how `card-autonomy` is handled.
//
// Shape decisions:
//   - Request mirrors `PlayCardRequest` (seat, authToken, cardId,
//     target) so the UI can share a form component. We add an explicit
//     `actionKind` discriminator so the handler can validate
//     "matches current awaiting" without peeking at the cardId
//     registry.
//   - Response is a discriminated union on `ok`. On success we echo
//     the state snapshot the client would need to refresh (round,
//     phase) so the UI doesn't race against the next WebSocket event.
//   - Reject reasons extend `PlayCardRejectReasonSchema`'s vocabulary
//     with three role-power-specific codes that make sense only here.

/**
 * The action shape the caller claims they want to commit. This
 * mirrors the role_power-shaped subset of `AgentActionSchema` — the
 * same shapes the engine already ingests from the LLM — so the
 * manual route produces exactly the same downstream effect as an
 * autonomy=on play would. Speak/vote/noop are NOT valid here: those
 * have no card backing and already flow through the existing agent
 * channel.
 *
 * Note the `potion: "none"` shape is deliberately absent. Manually
 * "playing a card" to produce an explicit skip is a contradiction in
 * terms — the caller should simply not invoke this route at all if
 * they want the witch to abstain. An abstain under autonomy=off is
 * what the engine's gate already produces by default.
 */
export const ManualRolePowerActionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("pick_target"),
    target: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("use_potion"),
    potion: z.enum(["heal", "poison"]),
    target: z.number().int().positive().nullable(),
  }),
]);
export type ManualRolePowerAction = z.infer<
  typeof ManualRolePowerActionSchema
>;

/**
 * `POST /api/matches/:id/manual-play` (proposed) — human-initiated
 * role_power card play. Authenticated with the per-seat bridge token,
 * same as `/play-card` and `/card-autonomy`.
 *
 * Semantics the server MUST enforce when the route lands:
 *   1. `authorizeSeat(seat, authToken)` — rejection is "not_owner".
 *   2. The match is currently awaiting an action of a shape that
 *      matches `action.kind` from exactly this seat. Otherwise:
 *      "wrong_phase" (the awaiting is something else) or
 *      "not_awaited_seat" (correct phase, wrong seat).
 *   3. The card is in the seat's hand AND its current autonomy mode
 *      is "off". Playing a card that is still autonomous would race
 *      the LLM — rejection is "autonomy_on" so the UI can suggest
 *      toggling autonomy first.
 *   4. Target constraints (alive, not-self for some cards, etc.) are
 *      the same as the LLM path. Rejection is "bad_target".
 *
 * On success the engine folds the action into the awaiting response
 * map exactly as if the LLM had sent it, skipping the bridge entirely.
 */
export const ManualRolePowerPlayRequestSchema = z
  .object({
    seat: z.number().int().positive(),
    authToken: z.string().min(16),
    cardId: CardIdSchema,
    action: ManualRolePowerActionSchema,
  })
  .strict();
export type ManualRolePowerPlayRequest = z.infer<
  typeof ManualRolePowerPlayRequestSchema
>;

/**
 * Reject reasons extend PlayCardRejectReasonSchema with three
 * role-power-specific codes. `autonomy_on` is the defining new one —
 * the whole point of this route is "I have autonomy off, I want to
 * play this now." The two "wrong awaiting" codes let the UI give a
 * targeted error (offer to wait vs. offer to switch seats).
 */
export const ManualRolePowerRejectReasonSchema = z.enum([
  "unknown_match",
  "unknown_card",
  "not_owner",
  "not_in_hand",
  "bad_target",
  "wrong_phase",
  "not_awaited_seat",
  "autonomy_on",
  "match_not_started",
  "match_ended",
  "seat_dead",
]);
export type ManualRolePowerRejectReason = z.infer<
  typeof ManualRolePowerRejectReasonSchema
>;

/**
 * Response envelope. On success we echo the `round` and `phase` the
 * engine is in immediately after folding the action — the caller's
 * subsequent "is it still my turn?" question has a local answer
 * without another GET. We do NOT echo the remaining hand here
 * (different from `PlayCardResponse`) because a role_power card
 * play does not consume the card; autonomy flips on/off but the card
 * stays in hand for the next round.
 */
export const ManualRolePowerPlayResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    round: z.number().int().nonnegative(),
    phase: z.string(),
  }),
  z.object({
    ok: z.literal(false),
    reason: ManualRolePowerRejectReasonSchema,
    message: z.string().optional(),
  }),
]);
export type ManualRolePowerPlayResponse = z.infer<
  typeof ManualRolePowerPlayResponseSchema
>;

// NOTE: `ManualPlayBridgeNoticeSchema` is defined near the top of this
// file (adjacent to `ServerToBridgeSchema`) so the discriminated union
// can reference it without a forward declaration. Kept here as a
// comment only for discoverability when reading the manual-play
// section bottom-up.
