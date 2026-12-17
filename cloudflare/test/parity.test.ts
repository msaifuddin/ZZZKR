// Replays every call the Python test suite made to the pure functions this port
// mirrors (recorded by a pytest plugin), plus the real car's latest payload, and
// checks the TypeScript version returns the same result.

import { readFileSync, existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { estimateCost, gridEnergy, rateAt } from "../src/analytics";
import { nextRuns, validateSchedule } from "../src/automations";
import { CATALOG, CommandError } from "../src/commands";
import { detect, stoppedBySchedule } from "../src/events";
import { normalise, telemetryRow } from "../src/normalize";
import { inQuietHours } from "../src/notify";
import { useTimeZone } from "../src/util";
import { fileURLToPath } from "node:url";

const load = (f: string) => (existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : []);
const pythonCalls: any[] = load(fileURLToPath(new URL("./fixtures/python-calls.private.json", import.meta.url).href));
const calls: any[] = [...pythonCalls,
  ...load(fileURLToPath(new URL("./fixtures/live-car.private.json", import.meta.url).href))];

function same(a: any, b: any, path = ""): string | null {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)) ? null : `${path}: ${a} != ${b}`;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b ? null : `${path}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`;
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: array/object mismatch`;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (!(k in a)) return `${path}.${k}: missing in TypeScript`;
    if (!(k in b)) return `${path}.${k}: extra in TypeScript`;
    const d = same(a[k], b[k], `${path}.${k}`);
    if (d) return d;
  }
  return null;
}

const arg = (c: any, i: number, name: string, def: any = undefined) => (c.args.length > i ? c.args[i] : name in (c.kwargs || {}) ? c.kwargs[name] : def);

const runners: Record<string, (c: any) => any> = {
  normalise: (c) => normalise(arg(c, 0, "raw"), arg(c, 1, "fetched")),
  telemetry_row: (c) => telemetryRow(arg(c, 0, "state")),
  detect: (c) => detect(arg(c, 0, "prev"), arg(c, 1, "new"), arg(c, 2, "places"), arg(c, 3, "prefs") ?? {}),
  stopped_by_schedule: (c) => stoppedBySchedule(arg(c, 0, "state")),
  estimate_cost: (c) => estimateCost(arg(c, 0, "session"), arg(c, 1, "tariffs"), arg(c, 2, "is_home")),
  grid_energy: (c) => gridEnergy(arg(c, 0, "samples"), arg(c, 1, "started_at", null), arg(c, 2, "ended_at", null)),
  rate_at: (c) => rateAt(arg(c, 0, "tariff"), arg(c, 1, "ts")),
  in_quiet_hours: (c) => inQuietHours(arg(c, 0, "quiet"), arg(c, 1, "ts", undefined) ?? undefined),
  next_runs: (c) => nextRuns(arg(c, 0, "sched"), arg(c, 1, "now"), arg(c, 2, "count", 1)),
};

// The recording is private test data and not committed: generate it first (see cloudflare/README.md).
// Without it this suite is skipped, so a fresh checkout can run the other tests.
describe.skipIf(pythonCalls.length === 0)("parity with the Python implementation (needs the recording)", () => {
  it("has recorded calls to replay", () => {
    expect(calls.length).toBeGreaterThan(1000);
  });

  const groups = new Map<string, any[]>();
  for (const c of calls) groups.set(c.fn, [...(groups.get(c.fn) ?? []), c]);

  for (const [fn, list] of groups) {
    it(`${fn} (${list.length} calls)`, () => {
      const failures: string[] = [];
      for (const c of list) {
        let got: any;
        useTimeZone(c.tz); // the zone the Python call ran in (the default when not recorded)
        if (fn === "verify") got = CATALOG[c.id].verify!(c.args[0], c.args[1]);
        else if (fn === "build") {
          const p = JSON.parse(JSON.stringify(c.args[0]));
          try { got = CATALOG[c.id].build!(p); } catch (e) {
            if (!(e instanceof CommandError) || !c.error) failures.push(`${c.id}: unexpected error ${(e as Error).message}`);
            else if ((e as Error).message !== c.error) failures.push(`${c.id}: error "${(e as Error).message}" != "${c.error}"`);
            continue;
          }
          if (c.error) { failures.push(`${c.id}: expected error ${c.error}`); continue; }
          const d = same(p, c.params_after, "params");
          if (d) failures.push(`${c.id}: ${d}`);
        } else if (fn === "validate") {
          const input = c.args[0];
          let out: any;
          try { out = validateSchedule(JSON.parse(JSON.stringify(input))); } catch (e) { failures.push(`validate threw ${(e as Error).message}`); continue; }
          if (!("id" in input)) { delete out.id; delete c.out.id; }
          got = out;
        } else got = runners[fn](c);
        const d = same(got, c.out, fn);
        if (d) failures.push(d);
        if (failures.length > 5) break;
      }
      useTimeZone(null);
      expect(failures, failures.join("\n")).toEqual([]);
    });
  }
});
