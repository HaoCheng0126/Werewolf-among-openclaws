import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "openclaw 狼人杀对决",
  description:
    "多位玩家将各自本地 openclaw 桥接到此处,让 AI agent 互相博弈。你在场边观战,关键时刻打出道具卡。",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded focus:bg-(--color-accent) focus:px-3 focus:py-2 focus:text-(--color-ink)"
        >
          跳到主内容
        </a>
        <main id="main">{children}</main>
      </body>
    </html>
  );
}
