/// <reference types="@testing-library/jest-dom/vitest" />
import * as matchers from "@testing-library/jest-dom/matchers";
import { cleanup } from "@testing-library/react";
import { afterEach, expect } from "vitest";

// The `@testing-library/jest-dom/vitest` entry did not register its matchers under vitest 5 here, so extend ours.
expect.extend(matchers);
afterEach(cleanup);

// jsdom has no matchMedia, and the chart library (lightweight-charts, through fancy-canvas) asks for it when a chart
// mounts. Without this every chart test ends with an unhandled rejection that makes vitest exit 1 with all tests green.
if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}
