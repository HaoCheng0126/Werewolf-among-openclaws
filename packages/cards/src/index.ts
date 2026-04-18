/**
 * `@openclaw-werewolf/cards` — single source of truth for card
 * definitions and card-driven game logic. Import from this barrel,
 * not from the individual submodules, so future internal
 * reorganisation (splitting the registry across multiple files per
 * category, extracting helpers into their own modules, etc.) stays
 * invisible to consumers.
 *
 * Submodule roles:
 *
 *   - `./types.js`      — type surface: CardContext, CardEffect,
 *                         CardDefinition, ModelOverride, etc. Re-
 *                         exports CardCategory / CardId / Phase /
 *                         Role aliases from the protocol package so
 *                         consumers don't need to remember which
 *                         symbol lives where.
 *   - `./registry.js`   — the 11-card CARD_REGISTRY data table and
 *                         lookup helpers (getCardDefinition,
 *                         listAllCards, listCardsByCategory,
 *                         getForcedCardsForRole).
 *   - `./wolf-claw.js`  — pure multi-wolf kill resolver. Takes per-
 *                         wolf decisions and collapses them into one
 *                         final target via human-priority → majority
 *                         → alpha-wolf tiebreak. The engine calls
 *                         this at the end of night_wolves.
 *   - `./public-stats.js` — pure derivation of `PublicStatsSnapshot`
 *                         from a public event stream + transcripts.
 *                         Used by both the server and the bridge so
 *                         card effect hooks see the same numbers on
 *                         both sides of the wire.
 */
export * from "./types.js";
export * from "./registry.js";
export * from "./wolf-claw.js";
export * from "./public-stats.js";
