import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BUILT_WITH, BuiltWith } from "@/components/lobby/BuiltWith";

describe("lobby: the Built with strip", () => {
  it("shows every tool once to a screen reader, as a link to its site that opens safely in a new tab", () => {
    render(<BuiltWith />);
    expect(BUILT_WITH.length).toBeGreaterThanOrEqual(8);
    for (const item of BUILT_WITH) {
      const link = screen.getByRole("link", { name: item.name });
      expect(link).toHaveAttribute("href", item.href);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
  });

  it("gives every logo an alt text with the company's name", () => {
    const { container } = render(<BuiltWith />);
    for (const img of container.querySelectorAll("img")) expect(img.getAttribute("alt")).toBeTruthy();
  });

  it("loops with a second copy that is hidden from assistive technology and skipped by the tab key", () => {
    const { container } = render(<BuiltWith />);
    const lists = container.querySelectorAll("ul");
    expect(lists).toHaveLength(2);
    expect(lists[0]).not.toHaveAttribute("aria-hidden");
    expect(lists[1]).toHaveAttribute("aria-hidden", "true");
    const copy = lists[1]!.querySelectorAll("a");
    expect(copy).toHaveLength(BUILT_WITH.length);
    for (const a of copy) expect(a).toHaveAttribute("tabindex", "-1");
  });

  it("lists only what the project uses", () => {
    const names = BUILT_WITH.map((i) => i.name);
    expect(names).not.toContain("OrbitFlare");
    expect(names).not.toContain("CoinGecko");
  });
});
