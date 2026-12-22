import { expect, it, vi } from "vitest";
import { CATALOG } from "../src/commands";
import { VehicleService } from "../src/service";
import type { Dict } from "../src/util";

// Runs the last check of a command (one read, then the deadline) against a car that reports `open` at `reportedAt`.
async function check(command: string, open: boolean | null, reportedAt: number) {
  const t = Date.now() / 1000, finish = vi.fn();
  const row = { id: 1, vehicle_id: 1, command, verify_state: JSON.stringify({ eps: ["status"], deadline: t + 5, attempt: 8, base: 6, next_at: t - 1,
    pre_match: null, requested_at: t, params: {}, last_result: null }) };
  const part = { open };
  const svc: Dict = { db: { query: (q: string) => (q.includes("'verifying'") ? [row] : []), update: vi.fn() }, lock: () => ({ run: (f: () => unknown) => f() }),
    poll: async () => ({}), state: new Map([[1, { reported_at: t + reportedAt, sections: { security: { boot: part, frunk: part } } }]]), finish };
  svc.endVerification = (VehicleService.prototype as any).endVerification;
  await VehicleService.prototype.runVerifications.call(svc as unknown as VehicleService, t);
  expect(finish).toHaveBeenCalledTimes(1);
  return finish.mock.calls[0].slice(3, 5);
}

it("does not call an unopened boot a failure", async () => {
  expect(await check("boot_open", false, 1)).toEqual(["done", CATALOG.boot_open.unused_note]);
});
it("confirms an opened boot", async () => {
  expect((await check("boot_open", true, 1))[0]).toBe("verified");
});
it("says the result is unknown when the car has not reported since", async () => {
  expect(await check("boot_open", false, -600)).toEqual(["not_verified", CATALOG.boot_open.stale_note]);
});
it("leaves the frunk as it was", async () => {
  expect(await check("frunk_open", false, 1)).toEqual(["not_verified", "Accepted, but the car still reports the previous state."]);
});
