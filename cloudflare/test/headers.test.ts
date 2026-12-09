import { describe, expect, it } from "vitest";
import { DEFAULT_HEADERS } from "../src/zeekr";

// Zeekr refuses sign-in (checkUserV2, code 1001) for the emulator fingerprint since December 2026.
describe("login headers", () => {
  it("do not carry the refused emulator values", () => {
    const all = JSON.stringify(DEFAULT_HEADERS);
    expect(all).not.toContain("sdk_gphone64_x86_64");
    expect(all).not.toContain("com.zeekr.global");
    expect(DEFAULT_HEADERS["device-name"]).toBe("SM-A525F");
  });
});
