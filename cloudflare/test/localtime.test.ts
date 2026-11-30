import { describe, expect, it } from "vitest";
import { fromLocal } from "../src/util";

// Expected values from Python: datetime(..., tzinfo=ZoneInfo("Australia/Sydney")).timestamp()
describe("fromLocal matches Python around clock changes", () => {
  it("repeated time (clocks go back) is the first occurrence", () => expect(fromLocal(2027, 4, 4, 2, 30)).toBe(1806766200));
  it("skipped time (clocks go forward) uses the earlier offset", () => expect(fromLocal(2027, 10, 3, 2, 30)).toBe(1822494600));
  it("ordinary times", () => {
    expect(fromLocal(2027, 4, 4, 1, 30)).toBe(1806762600);
    expect(fromLocal(2027, 10, 3, 1, 50)).toBe(1822492200);
  });
});
