import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // @perpathon/client ships TypeScript sources (and JSON imported with attributes); Next compiles them.
  transpilePackages: ["@perpathon/client"],
  turbopack: {
    // Anchor's browser build requires `fs` inside NodeWallet.local() (never called here): give browsers an empty module.
    resolveAlias: { fs: { browser: "./lib/stubs/empty.ts" } },
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
