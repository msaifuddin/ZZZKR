// Update check: reads the notes attached to the latest published GitHub release.
// It only tells people about a new version; installing it is always their own step.
// The Docker version has the same logic in backend/app/updates.py.

import RELEASES from "../../frontend/src/releases.json";
import type { Database } from "./db";
import { Dict, now } from "./util";

export const VERSION: string = RELEASES[0].version;
// An asset of the latest published release (never a draft or pre-release), so no API key or rate limit is involved.
export const URL = "https://github.com/msaifuddin/ZZZKR/releases/latest/download/release.json";
const AUTO_S = 86400; // at most once a day, when someone opens the app
const MANUAL_S = 30; // "Check for updates" pressed repeatedly
const MAX_BYTES = 256 * 1024;

/** Sortable form of "1.2.3" or "1.2.3-rc.1" (a candidate sorts before its release). */
export function versionKey(v: unknown): number[] | null {
  const m = typeof v === "string" ? /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:-rc\.(\d{1,3}))?$/.exec(v) : null;
  return m ? [+m[1], +m[2], +m[3], m[4] ? +m[4] : 100000] : null;
}
export function compareVersions(a: string, b: string): number {
  const x = versionKey(a), y = versionKey(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** The valid entries, newest first. Throws when there are none. */
export function parseReleases(data: unknown): Dict[] {
  const out = new Map<string, Dict>();
  for (const r of Array.isArray(data) ? data : []) {
    if (!r || typeof r !== "object" || !versionKey(r.version)) continue;
    out.set(r.version, {
      version: r.version,
      date: typeof r.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.date) ? r.date : "",
      important: r.important === true,
      summary: typeof r.summary === "string" ? r.summary.slice(0, 300) : "",
      changes: Array.isArray(r.changes) ? r.changes.filter((c: unknown) => typeof c === "string").map((c: string) => c.slice(0, 400)).slice(0, 30) : [],
    });
  }
  if (!out.size) throw new Error("no releases in the file");
  return [...out.values()].sort((a, b) => compareVersions(b.version, a.version));
}

export class Updates {
  private running: Promise<void> | null = null;
  constructor(private db: Database, private current = VERSION) {}

  private saved(): Dict {
    const s = this.db.getSetting("updates", {});
    return s && typeof s === "object" && !Array.isArray(s) ? s : {};
  }
  private save(values: Dict) { this.db.setSetting("updates", { ...this.saved(), ...values }); }

  status(): Dict {
    const s = this.saved();
    const newer = (Array.isArray(s.releases) ? s.releases : []).filter((r: Dict) => compareVersions(r.version, this.current) > 0);
    return { current: this.current, auto: true, enabled: s.enabled ?? true, checked_at: s.checked_at ?? null, error: s.error ?? "",
      latest: newer[0]?.version ?? null, important: newer.some((r: Dict) => r.important), releases: newer };
  }
  setEnabled(on: boolean): Dict {
    this.save({ enabled: on });
    return this.status();
  }
  /** Ask GitHub if it is time to (or the person pressed the button). Never throws. */
  async check(manual = false): Promise<Dict> {
    if (!this.running) {
      const s = this.saved();
      const since = now() - (s.tried_at || 0);
      if ((since >= 0 && since < (manual ? MANUAL_S : AUTO_S)) || (!manual && s.enabled === false)) return this.status();
      this.running = this.download().finally(() => { this.running = null; });
    }
    await this.running;
    return this.status();
  }
  private async download() {
    const t = now();
    this.save({ tried_at: t });
    try {
      const r = await fetch(URL, { headers: { "User-Agent": "ZZZKR-update-check" }, signal: AbortSignal.timeout(8000) });
      if (r.status === 404) return this.save({ error: "No published release was found." });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      let text = "", size = 0;
      const decoder = new TextDecoder();
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) { // leaving the loop stops the download
        if ((size += chunk.byteLength) > MAX_BYTES) throw new Error("file too large");
        text += decoder.decode(chunk, { stream: true });
      }
      this.save({ releases: parseReleases(JSON.parse(text + decoder.decode())), checked_at: t, error: "" });
    } catch (e) {
      console.log(`update check failed: ${(e as Error).name}`);
      this.save({ error: "Could not read the latest release from GitHub. Try again later." });
    }
  }
}
