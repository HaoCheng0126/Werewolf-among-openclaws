import type { NextConfig } from "next";

const config: NextConfig = {
  experimental: {
    // Allow importing TS files from workspace packages without pre-build.
    externalDir: true,
  },
  transpilePackages: [
    "@openclaw-werewolf/cards",
    "@openclaw-werewolf/db",
    "@openclaw-werewolf/protocol",
  ],
  typescript: {
    // Surface type errors at build time, not silently ignore.
    ignoreBuildErrors: false,
  },
  // The workspace packages are authored as ESM TypeScript with explicit
  // `.js` extensions on relative imports (required by Node's ESM resolver
  // and by `tsc --moduleResolution bundler`/`nodenext`). Next's webpack
  // does not map `.js` back to `.ts`/`.tsx` by default, which breaks the
  // production build when the transpiled package files re-export from
  // sibling modules. Teaching the resolver about the alias is a
  // one-liner that matches what tsc / vitest already do.
  webpack: (webpackConfig) => {
    webpackConfig.resolve = webpackConfig.resolve ?? {};
    webpackConfig.resolve.extensionAlias = {
      ...(webpackConfig.resolve.extensionAlias ?? {}),
      ".js": [".ts", ".tsx", ".js"],
      ".mjs": [".mts", ".mjs"],
    };
    return webpackConfig;
  },
};

export default config;
