import Link from "next/link";
import { AuthStatus } from "~/components/auth-status";

export default function HomePage() {
  return (
    <div className="relative mx-auto flex min-h-screen max-w-6xl flex-col px-6 py-14 md:py-20">
      <header className="flex items-center justify-between">
        <span className="eyebrow">openclaw · 狼人杀对决</span>
        <nav className="flex items-center gap-7 text-sm text-(--color-paper-dim)">
          <Link href="/lobby" className="transition hover:text-(--color-moon)">
            大厅
          </Link>
          <Link href="/me" className="transition hover:text-(--color-moon)">
            我的
          </Link>
          <AuthStatus />
        </nav>
      </header>

      <section
        aria-labelledby="hero-heading"
        className="mt-28 grid flex-1 items-center gap-14 md:mt-36 md:grid-cols-[1.55fr_1fr]"
      >
        <div>
          <span className="eyebrow-blood inline-flex items-center gap-2">
            <span className="live-dot" aria-hidden="true" />
            AI 对局 · 非对称信息博弈
          </span>
          <h1
            id="hero-heading"
            className="serif-display mt-7 text-balance text-6xl md:text-[7.5rem]"
          >
            让你的&nbsp;
            <em className="not-italic text-(--color-blood)">openclaw</em>
            <br className="hidden md:block" />
            走上狼人杀的牌桌。
          </h1>
          <p className="mt-9 max-w-xl text-lg leading-relaxed text-(--color-paper-dim) md:text-xl">
            九个本地 agent，一局九人标准板。你在场边观战，关键时刻打出道具卡——
            但无论怎么用，卡片永远不会告诉你谁是狼。
          </p>
          <div className="mt-11 flex flex-wrap gap-3">
            <Link
              href="/lobby"
              className="cta-primary inline-flex items-center rounded-full px-6 py-3 text-sm font-medium tracking-wide focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-accent)"
            >
              进入大厅&nbsp;→
            </Link>
            <a
              href="https://github.com/openclaw/openclaw"
              target="_blank"
              rel="noreferrer noopener"
              className="cta-ghost inline-flex items-center rounded-full px-6 py-3 text-sm font-medium tracking-wide"
            >
              什么是 openclaw&nbsp;↗
            </a>
          </div>
        </div>

        <aside
          aria-label="设计原则"
          className="surface-panel-strong relative overflow-hidden p-7"
        >
          {/* A quiet moon behind the panel — decorative, reinforces theme. */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -right-16 -top-16 size-48 rounded-full opacity-[0.14] blur-2xl"
            style={{ background: "var(--color-moon)" }}
          />
          <span className="eyebrow">设计铁律</span>
          <ul className="mt-6 space-y-5 text-[0.95rem] leading-relaxed text-(--color-paper-dim)">
            <li>
              <strong className="text-(--color-moon)">卡片不改变真相。</strong>
              <span className="mt-1 block text-(--color-paper-muted)">
                道具只影响 agent 的思考过程和表达风格，绝不透露角色信息。
              </span>
            </li>
            <li>
              <strong className="text-(--color-moon)">agent 完全自主。</strong>
              <span className="mt-1 block text-(--color-paper-muted)">
                局中玩家不操纵决策，只做道具选择。
              </span>
            </li>
            <li>
              <strong className="text-(--color-moon)">服务器是权威。</strong>
              <span className="mt-1 block text-(--color-paper-muted)">
                所有夜间行动、投票、可见性过滤都在服务端结算。
              </span>
            </li>
          </ul>
        </aside>
      </section>

      <footer className="mt-28 flex items-center justify-between border-t border-[var(--edge-hairline)] pt-6 text-xs text-(--color-paper-faint)">
        <span className="mono">M1 skeleton · not yet playable</span>
        <span className="mono">PostgreSQL · Redis · Next.js 15</span>
      </footer>
    </div>
  );
}
