import { describe, expect, it } from "vitest";
import { fromLocal, local } from "../src/util";

describe("Sydney local time (cached offset)", () => {
  it("matches Intl across daylight-saving changes", () => {
    const f = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    // Every 37 minutes for two years, covering both DST transitions each year.
    for (let t = Date.UTC(2025, 0, 1) / 1000; t < Date.UTC(2027, 0, 1) / 1000; t += 2220) {
      const p: Record<string, string> = {};
      for (const x of f.formatToParts(new Date(t * 1000))) p[x.type] = x.value;
      const l = local(t);
      expect([l.year, l.month, l.day, l.hour, l.minute, l.second]).toEqual([+p.year, +p.month, +p.day, +p.hour, +p.minute, +p.second]);
    }
  });
  it("round-trips fromLocal", () => {
    const t = fromLocal(2026, 11, 29, 7, 30);
    expect([local(t).hour, local(t).minute]).toEqual([7, 30]);
  });
});
