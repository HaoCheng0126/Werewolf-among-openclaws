import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";
import { inventory, users } from "./schema.js";

export * from "./schema.js";

export type Db = ReturnType<typeof drizzle<typeof schema>>;

let _client: postgres.Sql | null = null;
let _db: Db | null = null;

/**
 * Lazy singleton Drizzle client. Avoids spinning a pool at import time,
 * which matters for RSC / edge bundles that may import the schema without
 * needing a live connection.
 */
export function getDb(url = process.env.DATABASE_URL): Db {
  if (_db) return _db;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Start the DB with `pnpm docker:up` and copy .env.example to .env.",
    );
  }
  _client = postgres(url, { max: 10 });
  _db = drizzle(_client, { schema });
  return _db;
}

export async function closeDb(): Promise<void> {
  if (_client) {
    await _client.end({ timeout: 5 });
    _client = null;
    _db = null;
  }
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------
//
// These exist so web-tier RSC files can read canonical slices of the
// schema without taking a direct dependency on `drizzle-orm`. Every
// helper is a thin wrapper around `getDb()` + a single `select(...)`.
// The point is encapsulation, not abstraction — we deliberately keep
// the return shapes aligned with the raw column names so callers
// only have to remember one spelling.

/** Row shape returned by `findUserById`. */
export interface UserRow {
  readonly id: string;
  readonly name: string | null;
  readonly handle: string | null;
  readonly email: string | null;
  readonly image: string | null;
  readonly elo: number;
  readonly coins: number;
}

/**
 * Look up a single `users` row by id. Returns `null` when the id is
 * unknown — callers should treat that as "signed-in cookie points at
 * a deleted user" and force a re-sign-in.
 */
export async function findUserById(userId: string): Promise<UserRow | null> {
  const rows = await getDb()
    .select({
      id: users.id,
      name: users.name,
      handle: users.handle,
      email: users.email,
      image: users.image,
      elo: users.elo,
      coins: users.coins,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return rows[0] ?? null;
}

/** Row shape returned by `listUserInventory`. */
export interface InventoryRow {
  readonly cardId: string;
  readonly count: number;
}

/**
 * List every inventory row belonging to `userId`. Rows with `count ==
 * 0` ARE returned — the caller decides whether to filter them (the
 * `/me` page hides them, the admin view might not). Order is
 * unspecified because there is no natural sort key; callers that
 * need a stable display order should sort client-side.
 */
export async function listUserInventory(
  userId: string,
): Promise<ReadonlyArray<InventoryRow>> {
  return getDb()
    .select({
      cardId: inventory.cardId,
      count: inventory.count,
    })
    .from(inventory)
    .where(eq(inventory.userId, userId));
}
