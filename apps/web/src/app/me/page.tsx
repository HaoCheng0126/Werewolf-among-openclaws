/**
 * `/me` — the authenticated player's profile page.
 *
 * Data flow:
 *   1. `auth()` resolves the Auth.js session. Unauthenticated callers
 *      bounce straight to `/api/auth/signin?callbackUrl=/me`.
 *   2. We fetch the matching `users` row (for `handle`, `elo`, `coins`)
 *      and every `inventory` row for that user in one round-trip each.
 *   3. The inventory rows carry only `cardId` + `count` — card names
 *      and categories live in `packages/cards/src/registry.ts` as
 *      immutable code. We look them up via `getCardDefinition()`, so
 *      the /me page, the server FSM, and the bridge envelope all read
 *      from the same source of truth. Unknown card ids (one shipped by
 *      the server but not yet known to this web bundle) fall back to
 *      a minimal display entry — the page never renders an empty row.
 *
 * Match record (`wins / losses / draws`) is NOT in the schema yet —
 * rendered as `0-0-0` with a placeholder until M5 adds a
 * `match_stats` materialized view keyed on `user_id`.
 */

import Link from "next/link";
import { redirect } from "next/navigation";
import {
  getCardDefinition,
  type CardCategory,
  type CardDefinition,
  type CardId,
} from "@openclaw-werewolf/cards";
import { findUserById, listUserInventory } from "@openclaw-werewolf/db";
import { auth } from "~/auth";

export const dynamic = "force-dynamic";

// ---------------------------------------------------------------------------
// Card metadata — unified lookup
// ---------------------------------------------------------------------------

/**
 * Human-readable label per card category. Sourced here (not in the
 * cards package) because the registry intentionally keeps category as
 * a protocol-level enum; UI copy belongs at the render layer.
 *
 * We expose this as a function rather than a record lookup so callers
 * don't have to deal with `noUncheckedIndexedAccess`'s `| undefined`
 * return type on Record<Union, string> — the switch is exhaustive.
 */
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
 * Ordering of categories in the UI. Neutral-most (role_power) first;
 * disruptive (interference, model_mechanics) follow. Stable per render.
 */
const CATEGORY_ORDER: ReadonlyArray<CardCategory> = [
  "role_power",
  "interference",
  "model_mechanics",
];

/**
 * Attempt to resolve a card definition for display. `getCardDefinition`
 * throws for unknown ids; we swallow that here because an inventory
 * row with an unpublished-to-web card must STILL render (the user
 * legitimately owns it — the web bundle is just stale).
 */
function safeGetCardDefinition(cardId: string): CardDefinition | null {
  try {
    return getCardDefinition(cardId as CardId);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

interface InventoryCard {
  readonly id: string;
  readonly name: string;
  readonly category: CardCategory;
  readonly categoryLabel: string;
  readonly packHint: string;
  readonly description: string;
  readonly count: number;
  readonly known: boolean;
}

interface ProfileViewModel {
  readonly handle: string;
  readonly elo: number;
  readonly coins: number;
  readonly record: {
    readonly wins: number;
    readonly losses: number;
    readonly draws: number;
  };
  readonly inventoryByCategory: ReadonlyArray<{
    readonly category: CardCategory;
    readonly label: string;
    readonly cards: ReadonlyArray<InventoryCard>;
  }>;
  readonly inventoryTotal: number;
}

async function loadProfile(userId: string): Promise<ProfileViewModel | null> {
  // Two independent round trips — kick them off in parallel so the
  // RSC render doesn't wait for them in sequence. Neither depends
  // on the other's result.
  const [userRow, inventoryRows] = await Promise.all([
    findUserById(userId),
    listUserInventory(userId),
  ]);

  if (!userRow) return null;

  const owned = inventoryRows.filter((row) => row.count > 0);
  const mapped: ReadonlyArray<InventoryCard> = owned.map((row) => {
    const def = safeGetCardDefinition(row.cardId);
    if (!def) {
      return {
        id: row.cardId,
        name: row.cardId,
        category: "interference",
        categoryLabel: "未分类",
        packHint: "",
        description: "此卡在当前 web 版本中尚未登记,请刷新页面或联系管理员。",
        count: row.count,
        known: false,
      };
    }
    return {
      id: def.id,
      name: def.displayName,
      category: def.category,
      categoryLabel: categoryLabel(def.category),
      packHint: def.packHint,
      description: def.description,
      count: row.count,
      known: true,
    };
  });

  const grouped = CATEGORY_ORDER.map((category) => ({
    category,
    label: categoryLabel(category),
    cards: mapped.filter((c) => c.category === category),
  })).filter((group) => group.cards.length > 0);

  return {
    // Prefer the product `handle` (GitHub login) over the display
    // `name`. Fall back to `name` (or "(未命名)") if the user was
    // created by a provider that didn't populate `handle`.
    handle: userRow.handle ?? userRow.name ?? "(未命名)",
    elo: userRow.elo,
    coins: userRow.coins,
    // Match record lives in M5. Until the `match_stats` materialized
    // view lands, surface zeros so the UI slot stays stable.
    record: { wins: 0, losses: 0, draws: 0 },
    inventoryByCategory: grouped,
    inventoryTotal: mapped.reduce((acc, c) => acc + c.count, 0),
  };
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default async function MePage() {
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/api/auth/signin?callbackUrl=%2Fme");
  }

  const profile = await loadProfile(session.user.id);
  if (!profile) {
    // Rare: the session references a user row that's been deleted
    // mid-session. Bounce through sign-in which will clear the bad
    // cookie via Auth.js's own session cleanup.
    redirect("/api/auth/signin?callbackUrl=%2Fme");
  }

  const { handle, elo, coins, record, inventoryByCategory, inventoryTotal } =
    profile;

  return (
    <div className="mx-auto min-h-screen max-w-5xl px-6 py-14 md:py-16">
      <header className="flex items-baseline justify-between">
        <div>
          <span className="eyebrow">profile · 你的档案</span>
          <h1 className="serif-display mt-3 text-5xl md:text-6xl">我的</h1>
        </div>
        <div className="flex items-center gap-6">
          <Link
            href="/lobby"
            className="eyebrow transition hover:text-(--color-moon)"
          >
            进大厅 →
          </Link>
          <Link
            href="/"
            className="eyebrow transition hover:text-(--color-moon)"
          >
            ← 返回首页
          </Link>
        </div>
      </header>

      <section
        aria-labelledby="profile-heading"
        className="surface-panel-strong mt-12 p-7"
      >
        <h2 id="profile-heading" className="sr-only">
          账户概览
        </h2>
        <div className="flex flex-wrap items-baseline justify-between gap-6">
          <p className="serif-display text-4xl">{handle}</p>
          <div className="mono grid grid-cols-3 gap-x-8 text-[0.7rem] uppercase tracking-[0.22em] text-(--color-moon-dim)">
            <span className="flex flex-col gap-1">
              <span>ELO</span>
              <strong className="serif text-3xl font-normal text-(--color-paper)">
                {elo}
              </strong>
            </span>
            <span className="flex flex-col gap-1">
              <span>硬币</span>
              <strong className="serif text-3xl font-normal text-(--color-paper)">
                {coins}
              </strong>
            </span>
            <span className="flex flex-col gap-1">
              <span>战绩</span>
              <strong className="serif text-3xl font-normal text-(--color-paper)">
                {record.wins}-{record.losses}-{record.draws}
              </strong>
            </span>
          </div>
        </div>
      </section>

      <section aria-labelledby="inventory-heading" className="mt-16">
        <div className="flex items-baseline justify-between border-b border-[var(--edge-hairline)] pb-3">
          <h2 id="inventory-heading" className="eyebrow">
            卡包
          </h2>
          <p className="mono text-[0.7rem] uppercase tracking-[0.22em] text-(--color-paper-faint)">
            合计 {inventoryTotal} 张
          </p>
        </div>

        {inventoryByCategory.length === 0 ? (
          <p className="mt-5 rounded-xl border border-dashed border-[var(--edge-hairline)] bg-(--color-shadow)/25 p-7 text-sm text-(--color-paper-muted)">
            卡包是空的。赛后结算会自动给你发放卡包内容。
          </p>
        ) : (
          <div className="mt-8 space-y-12">
            {inventoryByCategory.map((group) => (
              <div key={group.category}>
                <h3 className="mono text-[0.65rem] uppercase tracking-[0.25em] text-(--color-moon-dim)">
                  {group.label}
                </h3>
                <ul className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {group.cards.map((card) => (
                    <li
                      key={card.id}
                      className="surface-panel flex flex-col gap-3 p-5"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <p className="serif text-xl">{card.name}</p>
                          <p className="mono mt-1 text-[0.65rem] uppercase tracking-[0.22em] text-(--color-moon-dim)">
                            {card.categoryLabel}
                          </p>
                        </div>
                        <span className="mono whitespace-nowrap rounded-full border border-[var(--edge-hairline)] bg-(--color-ink-deep) px-3 py-1 text-sm text-(--color-moon)">
                          ×{card.count}
                        </span>
                      </div>
                      {card.known && card.packHint && (
                        <p className="text-xs leading-relaxed text-(--color-paper-dim)">
                          {card.packHint}
                        </p>
                      )}
                      {!card.known && (
                        <p className="text-xs leading-relaxed text-amber-300/80">
                          此卡尚未在当前 web 版本中注册，刷新或更新后可见完整描述。
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>

      <p className="mt-20 max-w-3xl text-xs leading-relaxed text-(--color-paper-faint)">
        卡包走真实经济系统：赛后硬币结算 + 固定内容卡包（不开箱）。
      </p>
    </div>
  );
}
