import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../src/db";
import { compareVersions, parseReleases, Updates, URL as RELEASE_URL, VERSION, versionKey } from "../src/updates";

const db = (updates: any = {}) => {
  const store: Record<string, any> = { updates };
  return { getSetting: (k: string, d: any) => structuredClone(store[k] ?? d), setSetting: (k: string, v: any) => { store[k] = v; }, store } as unknown as Database & { store: any };
};
const rel = (version: string, extra = {}) => ({ version, date: "2027-01-02", summary: `About ${version}`, changes: ["One"], ...extra });
const answer = (body: unknown, status = 200) => vi.stubGlobal("fetch", vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })));
const calls = () => (fetch as any).mock.calls.length;
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("versions", () => {
  it("sort by number, with a candidate before its release", () => {
    const order = ["0.1.0", "0.9.9", "0.10.0", "1.0.0-rc.1", "1.0.0-rc.2", "1.0.0-rc.10", "1.0.0", "1.0.1", "2.0.0"];
    expect([...order].reverse().sort(compareVersions)).toEqual(order);
    expect(versionKey(VERSION)).not.toBeNull();
  });
  it.each(["", "1.0", "v1.0.0", "1.0.0\n", "1.0.0-beta", "1.0.0/../x", "99999.0.0", null, 1, undefined])("refuse %j", (v) => expect(versionKey(v)).toBeNull());
});

it("keeps only well-formed entries, newest first, and shortens long text", () => {
  const out = parseReleases([rel("1.0.0"), rel("bad"), null, 7, rel("1.2.0", { date: "soon", important: "yes", summary: "x".repeat(900), changes: ["ok", 5, "y".repeat(900)] })]);
  expect(out.map((r) => r.version)).toEqual(["1.2.0", "1.0.0"]);
  expect(out[0]).toMatchObject({ date: "", important: false });
  expect([out[0].summary.length, out[0].changes.length, out[0].changes[1].length]).toEqual([300, 2, 400]);
  for (const bad of [[], {}, null, "x", [rel("nope")]]) expect(() => parseReleases(bad)).toThrow();
});

describe("checking", () => {
  it("reports only newer versions, and important when any of them is", async () => {
    answer([rel("1.2.0"), rel("1.1.0", { important: true }), rel("1.0.0"), rel("0.1.0", { important: true })]);
    const s = await new Updates(db(), "1.0.0").check();
    expect(s).toMatchObject({ current: "1.0.0", latest: "1.2.0", important: true, error: "" });
    expect(s.releases.map((r: any) => r.version)).toEqual(["1.2.0", "1.1.0"]);
    expect((fetch as any).mock.calls[0][0]).toBe(RELEASE_URL);
  });
  it("still calls it important when the important one is far behind", async () => {
    answer([...Array.from({ length: 40 }, (_, i) => rel(`1.${i + 2}.0`)), rel("1.1.0", { important: true })]);
    expect(await new Updates(db(), "1.0.0").check()).toMatchObject({ latest: "1.41.0", important: true });
  });
  it("stops offering a version once it is installed", async () => {
    answer([rel("1.2.0")]);
    const d = db();
    await new Updates(d, "1.0.0").check();
    expect(new Updates(d, "1.2.0").status()).toMatchObject({ latest: null, releases: [] });
  });
  it("asks at most once a day by itself, and again when pressed", async () => {
    answer([rel("1.0.0")]);
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date"] });
    const u = new Updates(db(), "1.0.0");
    await u.check(); await u.check();
    expect(calls()).toBe(1);
    await u.check(true); // pressed right after
    expect(calls()).toBe(1);
    vi.setSystemTime(1_800_000_040_000); await u.check(true);
    expect(calls()).toBe(2);
    vi.setSystemTime(1_800_000_040_000 + 86_390_000); await u.check();
    expect(calls()).toBe(2);
    vi.setSystemTime(1_800_000_040_000 + 86_401_000); await u.check();
    expect(calls()).toBe(3);
  });
  it("makes one request for simultaneous checks", async () => {
    answer([rel("1.1.0")]);
    const u = new Updates(db(), "1.0.0");
    const all = await Promise.all([u.check(), u.check(true), u.check()]);
    expect(calls()).toBe(1);
    expect(all.map((s) => s.latest)).toEqual(["1.1.0", "1.1.0", "1.1.0"]);
  });
  it("does nothing by itself when turned off, but the button still works", async () => {
    answer([rel("1.1.0")]);
    const u = new Updates(db(), "1.0.0");
    expect(u.setEnabled(false).enabled).toBe(false);
    await u.check();
    expect(calls()).toBe(0);
    expect(await u.check(true)).toMatchObject({ latest: "1.1.0", enabled: false });
  });
  it.each([["not json", 200], [[], 200], ["", 500], ["x".repeat(300 * 1024), 200]])("keeps the last good answer when GitHub's is unusable", async (body, status) => {
    answer(body, status as number);
    const u = new Updates(db({ releases: [rel("1.1.0")], checked_at: 5 }), "1.0.0");
    const s = await u.check();
    expect(s).toMatchObject({ latest: "1.1.0", checked_at: 5 });
    expect(s.error).toMatch(/Could not read/);
    await u.check(); // a failure does not make it ask more than once a day
    expect(calls()).toBe(1);
  });
  it("says when nothing is published yet, and survives no connection", async () => {
    answer("", 404);
    expect((await new Updates(db(), "1.0.0").check()).error).toMatch(/No published release/);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    expect((await new Updates(db(), "1.0.0").check()).error).toMatch(/Could not read/);
  });
});
