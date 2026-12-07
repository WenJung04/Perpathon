// Light and dark: <html data-theme="light"> switches the colour tokens in app/globals.css; without it the page is the dark
// "Midnight" theme. The choice is kept in localStorage and restored by a tiny script in the <head> before the page paints,
// so there is no flash. Dark is the default whatever the visitor's system says: it is the design the site was made in.
// No React in this file: the root layout (a server component) imports the head script from here. The hook is in hooks/useTheme.ts.
export type Theme = "dark" | "light";

export const THEME_KEY = "perpathon-theme";
const THEME_EVENT = "perpathon-theme";
/** The browser UI colour (mobile address bar) of each theme: the page ground. */
export const THEME_COLOR: Record<Theme, string> = { dark: "#07090f", light: "#f3f5f9" };

/** Run in the <head> before first paint: puts a saved "light" back on the page (anything else stays dark). */
export const THEME_INIT_SCRIPT = `(function(){try{if(localStorage.getItem(${JSON.stringify(THEME_KEY)})==="light"){document.documentElement.dataset.theme="light";var m=document.querySelector('meta[name="theme-color"]');if(m)m.setAttribute("content",${JSON.stringify(THEME_COLOR.light)});}}catch(e){}})();`;

/** The theme on the page right now. */
export function currentTheme(): Theme {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

/** Switch the page, remember it (if the browser lets us) and tell the listeners (the chart repaints itself). */
export function setTheme(theme: Theme): void {
  if (theme === "light") document.documentElement.dataset.theme = "light";
  else delete document.documentElement.dataset.theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLOR[theme]);
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // private mode or storage blocked: the switch still works for this visit
  }
  window.dispatchEvent(new Event(THEME_EVENT));
}

export function subscribeTheme(onChange: () => void): () => void {
  window.addEventListener(THEME_EVENT, onChange);
  return () => window.removeEventListener(THEME_EVENT, onChange);
}

/** What the price chart needs as plain strings (it draws on a canvas, which cannot read CSS variables). */
export type ChartColors = { background: string; text: string; grid: string; up: string; down: string; entry: string };

const DARK_CHART: ChartColors = { background: "#0e121b", text: "#8f97ab", grid: "#161c2a", up: "#6fcf97", down: "#ef7370", entry: "#d4b062" };

/** The chart colours of the theme on the page now, read from the same tokens as everything else. */
export function chartColors(): ChartColors {
  if (typeof document === "undefined") return DARK_CHART;
  const style = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  return {
    background: read("--color-panel", DARK_CHART.background),
    text: read("--color-muted", DARK_CHART.text),
    grid: read("--chart-grid", DARK_CHART.grid),
    up: read("--color-long", DARK_CHART.up),
    down: read("--color-short", DARK_CHART.down),
    entry: read("--color-course", DARK_CHART.entry),
  };
}
