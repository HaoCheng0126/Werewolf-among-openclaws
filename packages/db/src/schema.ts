import {
  pgTable,
  uuid,
  text,
  integer,
  timestamp,
  boolean,
  jsonb,
  primaryKey,
  index,
} from "drizzle-orm/pg-core";

/**
 * Users — authenticated players.
 *
 * This table is BOTH:
 *   1. The Auth.js user table (consumed by `@auth/drizzle-adapter` in
 *      `apps/web/src/auth.ts`). That means the columns `id`, `name`,
 *      `email`, `emailVerified`, `image` are required by the adapter
 *      contract and MUST NOT be renamed or made non-nullable without
 *      simultaneously updating the adapter config.
 *   2. The openclaw-werewolf domain user table. `handle` is our product
 *      identifier (shown in the lobby and on seats), `coins`/`elo` are
 *      game-state, and `createdAt` is the account creation timestamp.
 *
 * `handle` is nullable on purpose: Auth.js creates the row first with
 * only `name` + `email`, and we backfill `handle` from the OAuth
 * provider's username via the `events.createUser` hook in `auth.ts`.
 * A nullable column is the cleanest way to accept that two-step write.
 *
 * `image` replaces the old `avatar_url` column — same data, but aligned
 * with the Auth.js adapter's expected column name.
 */
export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  // --- Auth.js adapter columns ---
  name: text("name"),
  email: text("email").unique(),
  emailVerified: timestamp("email_verified", { withTimezone: true }),
  image: text("image"),
  // --- Domain columns ---
  handle: text("handle").unique(),
  coins: integer("coins").notNull().default(0),
  elo: integer("elo").notNull().default(1000),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * Auth.js — OAuth account links.
 *
 * One row per (user, provider) link. Owned by the Auth.js drizzle
 * adapter; we never touch it ourselves, we just keep it in the same
 * schema file so drizzle-kit generates one migration for everything.
 */
export const accounts = pgTable(
  "accounts",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    provider: text("provider").notNull(),
    providerAccountId: text("provider_account_id").notNull(),
    refresh_token: text("refresh_token"),
    access_token: text("access_token"),
    expires_at: integer("expires_at"),
    token_type: text("token_type"),
    scope: text("scope"),
    id_token: text("id_token"),
    session_state: text("session_state"),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.provider, t.providerAccountId] }),
  }),
);

/**
 * Auth.js — server-side sessions.
 *
 * Used when the Auth.js session strategy is `"database"`. If we ever
 * switch to `"jwt"` this table stays empty but remains available for a
 * schema rollback.
 */
export const sessions = pgTable("sessions", {
  sessionToken: text("session_token").primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expires: timestamp("expires", { withTimezone: true }).notNull(),
});

/**
 * Auth.js — magic-link verification tokens.
 *
 * Unused today (we only have GitHub OAuth) but part of the adapter
 * contract. Included so a future email provider can drop straight in.
 */
export const verificationTokens = pgTable(
  "verification_tokens",
  {
    identifier: text("identifier").notNull(),
    token: text("token").notNull(),
    expires: timestamp("expires", { withTimezone: true }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.identifier, t.token] }),
  }),
);

/**
 * Inventory — per-user card counts.
 * Card definitions are NOT stored in the DB; they live in
 * `apps/server/src/cards/registry.ts` as immutable code.
 */
export const inventory = pgTable(
  "inventory",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    cardId: text("card_id").notNull(),
    count: integer("count").notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.cardId] }),
  }),
);

/**
 * Matches — one werewolf game.
 * `state` is the top-level FSM state stored as text; `config` captures
 * the board layout (roles, timers) at match-creation time so replays
 * stay reproducible even if the default config changes.
 */
export const matches = pgTable("matches", {
  id: uuid("id").defaultRandom().primaryKey(),
  joinCode: text("join_code").notNull().unique(),
  state: text("state").notNull().default("preparing"),
  config: jsonb("config").notNull(),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => users.id),
  startedAt: timestamp("started_at", { withTimezone: true }),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  winnerFaction: text("winner_faction"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * Seats — one row per seat in a match.
 * Role is nullable until the match starts (reveal at game_start).
 * Deck = the 3 cards the player chose pre-match.
 */
export const matchSeats = pgTable(
  "match_seats",
  {
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    seatNo: integer("seat_no").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    role: text("role"),
    alive: boolean("alive").notNull().default(true),
    eliminatedAtRound: integer("eliminated_at_round"),
    deck: jsonb("deck").notNull().default([]),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.matchId, t.seatNo] }),
    userIdx: index("match_seats_user_idx").on(t.userId),
  }),
);

/**
 * Match events — append-only event log. Every state-mutating thing
 * (role assignment, night kill, vote, speech, card use) becomes a row.
 *
 * `visibility` is the ACL:
 *   'public'          — anyone can see (public speech, public vote)
 *   'seat:<n>'        — only that seat (private seer result, private scratchpad)
 *   'faction:wolves'  — werewolf team only (night wolf chat)
 *   'admin'           — server-internal; never sent to clients
 *
 * All reads MUST go through a `queryVisibleEvents(matchId, viewer)` helper.
 */
export const matchEvents = pgTable(
  "match_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    round: integer("round").notNull().default(0),
    phase: text("phase").notNull(),
    kind: text("kind").notNull(),
    visibility: text("visibility").notNull(),
    actorSeat: integer("actor_seat"),
    payload: jsonb("payload").notNull(),
    ts: timestamp("ts", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    matchSeqIdx: index("match_events_match_seq_idx").on(t.matchId, t.seq),
    visibilityIdx: index("match_events_vis_idx").on(t.matchId, t.visibility),
  }),
);

/**
 * Card uses — for audit and post-game stats.
 */
export const matchCardUses = pgTable("match_card_uses", {
  id: uuid("id").defaultRandom().primaryKey(),
  matchId: uuid("match_id")
    .notNull()
    .references(() => matches.id, { onDelete: "cascade" }),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  seatNo: integer("seat_no").notNull(),
  cardId: text("card_id").notNull(),
  appliedToRound: integer("applied_to_round").notNull(),
  appliedToPhase: text("applied_to_phase").notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }).notNull().defaultNow(),
});

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Match = typeof matches.$inferSelect;
export type MatchSeat = typeof matchSeats.$inferSelect;
export type MatchEvent = typeof matchEvents.$inferSelect;
