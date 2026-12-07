import type { NextConfig } from "next";

/**
 * Sent with every page and API answer. The site asks wallets to sign transactions, so no other site may frame it
 * (clickjacking), and the browser is told not to guess content types, to share only the origin when it links out, and
 * that the page never needs the camera, microphone or location. No script/style/connect restrictions: wallet
 * extensions and the chart library inject their own, and a wrong CSP would break the site for everyone.
 */
const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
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
