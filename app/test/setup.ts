/// <reference types="@testing-library/jest-dom/vitest" />
import * as matchers from "@testing-library/jest-dom/matchers";
import { cleanup } from "@testing-library/react";
import { afterEach, expect } from "vitest";

// The `@testing-library/jest-dom/vitest` entry did not register its matchers under vitest 5 here, so extend ours.
expect.extend(matchers);
afterEach(cleanup);
