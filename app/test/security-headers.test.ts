// @vitest-environment node
import { describe, expect, it } from "vitest";
import nextConfig from "../next.config";

describe("security headers", () => {
  it("are sent on every page and API route", async () => {
    const rules = await nextConfig.headers?.();
    expect(rules, "next.config has no headers()").toBeDefined();
    const all = rules!.find((rule) => rule.source === "/:path*");
    expect(all, "no rule for every path").toBeDefined();
    const headers = Object.fromEntries(all!.headers.map((h) => [h.key.toLowerCase(), h.value]));

    // The page signs wallet transactions: no other site may frame it (clickjacking).
    expect(headers["content-security-policy"]).toBe("frame-ancestors 'none'");
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(headers["permissions-policy"]).toMatch(/camera=\(\)/);
    expect(headers["permissions-policy"]).toMatch(/microphone=\(\)/);
    expect(headers["permissions-policy"]).toMatch(/geolocation=\(\)/);
  });

  it("do not restrict where scripts, styles, images or connections may come from (that is a CSP of its own)", async () => {
    const rules = await nextConfig.headers?.();
    const csp = rules!.flatMap((r) => r.headers).filter((h) => h.key.toLowerCase() === "content-security-policy");
    for (const h of csp) expect(h.value).not.toMatch(/script-src|default-src|connect-src|img-src|style-src|font-src/);
  });
});
