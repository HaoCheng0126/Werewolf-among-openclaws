/**
 * Static role metadata. The protocol's `Role` enum only names the
 * roles; this file pins their faction and night ability so the FSM
 * and the visibility filter don't each need to hard-code the mapping.
 *
 * Everything here is immutable and has no runtime dependencies.
 */

import type { Faction, Role } from "@openclaw-werewolf/protocol";

/**
 * Which night phase a role participates in.
 *   - "wolves": wakes in `night_wolves` to vote on a kill target
 *   - "seer":   wakes in `night_seer` to check one seat's alignment
 *   - "witch":  wakes in `night_witch` to optionally heal/poison
 *   - null:     no active night ability
 *              (hunter's shot fires on-death, not at night)
 */
export type NightAction = "wolves" | "seer" | "witch" | null;

export interface RoleDef {
  readonly role: Role;
  readonly faction: Faction;
  readonly nightAction: NightAction;
}

export const ROLE_DEFS: Readonly<Record<Role, RoleDef>> = {
  villager: {
    role: "villager",
    faction: "villagers",
    nightAction: null,
  },
  werewolf: {
    role: "werewolf",
    faction: "wolves",
    nightAction: "wolves",
  },
  seer: {
    role: "seer",
    faction: "villagers",
    nightAction: "seer",
  },
  witch: {
    role: "witch",
    faction: "villagers",
    nightAction: "witch",
  },
  hunter: {
    role: "hunter",
    faction: "villagers",
    // Hunter shot is triggered by the elimination event, not by a
    // scheduled night phase — so no entry in the night rotation.
    nightAction: null,
  },
};

export function factionOf(role: Role): Faction {
  return ROLE_DEFS[role].faction;
}

/**
 * 9 人标准板 · 3 狼 + 3 神 + 3 村 = 9.
 *
 * Matches the lobby copy in `apps/web/src/app/page.tsx` ("3 狼 · 3 村").
 * The original plan draft said "4 村民" which totals 10 — this is the
 * corrected configuration. If you want a different board, keep the
 * total at exactly 9 and pass a different array to the match creator.
 */
export const STANDARD_9P_BOARD: ReadonlyArray<Role> = [
  "werewolf",
  "werewolf",
  "werewolf",
  "seer",
  "witch",
  "hunter",
  "villager",
  "villager",
  "villager",
] as const;
