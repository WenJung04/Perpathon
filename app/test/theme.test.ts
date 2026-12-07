import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { currentTheme, setTheme, subscribeTheme, THEME_INIT_SCRIPT, THEME_KEY } from "@/lib/theme";

beforeEach(() => {
  delete document.documentElement.dataset.theme;
  localStorage.clear();
});

describe("the theme on the page", () => {
  it("is dark until somebody picks light", () => {
    expect(currentTheme()).toBe("dark");
  });

  it("switches the page by the data-theme attribute, remembers the choice, and tells whoever listens", () => {
    const heard = vi.fn();
    const stop = subscribeTheme(heard);
    setTheme("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(THEME_KEY)).toBe("light");
    expect(currentTheme()).toBe("light");
    expect(heard).toHaveBeenCalledTimes(1);
    setTheme("dark");
    expect(currentTheme()).toBe("dark");
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    setTheme("light");
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it("still switches when the browser refuses to store anything", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(() => setTheme("light")).not.toThrow();
    expect(currentTheme()).toBe("light");
    vi.restoreAllMocks();
  });

  it("has a head script that restores a saved light choice before the page paints, and leaves dark alone", () => {
    localStorage.setItem(THEME_KEY, "light");
    new Function(THEME_INIT_SCRIPT)();
    expect(document.documentElement.dataset.theme).toBe("light");

    delete document.documentElement.dataset.theme;
    localStorage.setItem(THEME_KEY, "nonsense");
    new Function(THEME_INIT_SCRIPT)();
    expect(document.documentElement.dataset.theme).toBeUndefined();

    localStorage.clear();
    new Function(THEME_INIT_SCRIPT)();
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });
});

// ---- contrast: WCAG 2 relative luminance, computed from the real stylesheet ----

const css = readFileSync(path.join(__dirname, "..", "app", "globals.css"), "utf8");

function tokens(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/--color-([a-z-]+):\s*(#[0-9a-fA-F]{6})/g)) out[m[1]!] = m[2]!;
  return out;
}

const dark = tokens(css.slice(css.indexOf("@theme {"), css.indexOf("}", css.indexOf("@theme {"))));
const lightStart = css.indexOf('html[data-theme="light"] {');
const light = { ...dark, ...tokens(css.slice(lightStart, css.indexOf("}", lightStart))) };

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}
const ratio = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

/** [text, on what]: pairs a visitor really reads. Each needs 4.5:1, the WCAG AA bar for body text. */
const READ: [string, string][] = [
  ["ink", "ground"], ["ink", "panel"], ["ink", "raised"],
  ["body", "ground"], ["body", "panel"],
  ["muted", "ground"], ["muted", "panel"], ["muted", "raised"],
  ["course", "ground"], ["course", "panel"],
  ["long", "ground"], ["long", "panel"], ["short", "ground"], ["short", "panel"],
  ["onaccent", "course"], ["onaccent", "finish"], ["onaccent", "long"], ["onaccent", "short"],
  ["onaccent", "long-hover"], ["onaccent", "short-hover"],
];

describe("the dark theme is the Midnight design, unchanged", () => {
  it("keeps every colour it had before light mode existed", () => {
    expect(dark).toEqual({
      ink: "#ece8df", course: "#d4b062", finish: "#e6c97f", ground: "#07090f", panel: "#0e121b", raised: "#171c28",
      onaccent: "#14100a", long: "#6fcf97", short: "#ef7370", muted: "#8f97ab", body: "#b9bfce", line: "#1d2332",
      rule: "#2f3850", mist: "#c4cadb", rail: "#3a4260", "raised-hover": "#1f2535", "long-hover": "#8adcab", "short-hover": "#f48a87",
    });
  });
});

describe("the light theme overrides every token of the dark one, so no colour is left over from it", () => {
  it("defines the same tokens", () => {
    const lightOnly = tokens(css.slice(lightStart, css.indexOf("}", lightStart)));
    expect(Object.keys(lightOnly).sort()).toEqual(Object.keys(dark).sort());
  });
});

describe.each([
  ["light", light],
  ["dark", dark],
] as const)("contrast, %s theme", (_name, theme) => {
  it.each(READ)("%s on %s reads at 4.5:1 or better", (fg, bg) => {
    expect(ratio(theme[fg]!, theme[bg]!), `${fg} ${theme[fg]} on ${bg} ${theme[bg]}`).toBeGreaterThanOrEqual(4.5);
  });
});
