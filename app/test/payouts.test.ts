// @vitest-environment node
import { describe, expect, it } from "vitest";
import { creatorFee, distributable, equalShare, nobodySurvived, owedTo, payoutOf, survivorPayouts } from "@/lib/payouts";
import { leagueView } from "./markets-fixtures";

const league = leagueView;

// ---- payouts: the program's own unit-test numbers (claim.rs, math.rs) ----
describe("payouts, as claim.rs and math.rs compute them", () => {
  it("takes the creator fee first: 5% of a 40 mUSDC pot leaves 38 to share", () => {
    expect(creatorFee(40_000_000n, 500)).toBe(2_000_000n);
    expect(distributable(40_000_000n, 500)).toBe(38_000_000n);
    expect(creatorFee(40_000_000n, 0)).toBe(0n);
    expect(creatorFee(1_000_000n, 10_000)).toBe(1_000_000n);
  });

  it("splits the pool among survivors by final chips, floored (the program's 25,333,333 / 12,666,666)", () => {
    expect(payoutOf(38_000_000n, 2_000n, 3_000n)).toBe(25_333_333n);
    expect(payoutOf(38_000_000n, 1_000n, 3_000n)).toBe(12_666_666n);
    expect(payoutOf(38_000_000n, 1n, 0n)).toBe(0n);
    expect(equalShare(38_000_000n, 4)).toBe(9_500_000n);
    expect(equalShare(38_000_000n, 0)).toBe(0n);
  });

  const finished = () =>
    league({ totalFinalEquity: 3_000n }, [
      { status: "SURVIVOR", finalEquity: 2_000n },
      { status: "SURVIVOR", finalEquity: 1_000n },
      { status: "CUT", outAtCheckpoint: 1 },
      { status: "LIQUIDATED", outAtCheckpoint: 1 },
    ]);

  it("owes a survivor their share and a cut or liquidated runner nothing", () => {
    const l = finished();
    expect(l.players.map((p) => owedTo(l, p))).toEqual([25_333_333n, 12_666_666n, 0n, 0n]);
  });

  it("owes a runner who is not a survivor nothing, whatever chips the account still records (claim.rs pays SURVIVOR slots only)", () => {
    const l = league({ totalFinalEquity: 3_000n }, [
      { status: "SURVIVOR", finalEquity: 2_000n },
      { status: "CUT", finalEquity: 1_000n },
      { status: "LIQUIDATED", finalEquity: 1_000n },
    ]);
    expect(l.players.map((p) => owedTo(l, p))).toEqual([25_333_333n, 0n, 0n]);
  });

  it("lists the survivors with their payouts, biggest final chips first", () => {
    const l = finished();
    expect(survivorPayouts(l).map((r) => [r.slot.index, r.amount])).toEqual([
      [0, 25_333_333n],
      [1, 12_666_666n],
    ]);
  });

  it("splits equally among everyone who joined when nobody survived (R18)", () => {
    const l = league({}, [{ status: "CUT" }, { status: "LIQUIDATED" }, { status: "CUT" }, { status: "CUT" }]);
    expect(nobodySurvived(l)).toBe(true);
    expect(l.players.map((p) => owedTo(l, p))).toEqual([9_500_000n, 9_500_000n, 9_500_000n, 9_500_000n]);
    expect(survivorPayouts(l)).toEqual([]);
  });

  it("owes nothing before the race is finished", () => {
    const l = { ...finished(), status: "LIVE" as const };
    expect(l.players.map((p) => owedTo(l, p))).toEqual([0n, 0n, 0n, 0n]);
  });
});
