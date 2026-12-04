import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // @perpathon/client ships TypeScript sources (and JSON imported with attributes); Next compiles them.
  transpilePackages: ["@perpathon/client"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
