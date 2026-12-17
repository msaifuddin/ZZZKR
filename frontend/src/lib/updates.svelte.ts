import RELEASES from '../releases.json';
import { get, post, put } from './api';
import type { Release, UpdateStatus } from './types';

/** The version of the page itself. The server can be newer when the page was left open during an update. */
export const releases: Release[] = RELEASES;
export const APP_VERSION = releases[0].version;

const SEEN = 'version_seen';
const LATER = 'update_later';

class Updates {
  status = $state<UpdateStatus | null>(null);
  checking = $state(false);
  private admin = $state(false);
  private later = $state(localStorage.getItem(LATER) ?? '');
  private seen = $state(localStorage.getItem(SEEN) ?? '');
  private readAt = 0;

  /** One notice at a time, the most useful first. */
  notice = $derived.by(() => {
    const s = this.status;
    if (!s) return null;
    if (s.current !== APP_VERSION) return 'reload';
    if (this.admin && s.latest && s.latest !== this.later) return 'available';
    return this.seen !== APP_VERSION ? 'new' : null;
  });

  /** While the app is open, so a page left open notices an update. This asks our own server; that asks GitHub at most once a day. */
  async load(admin: boolean, existing = true) {
    this.admin = admin;
    if (!this.seen && !existing) this.markSeen(); // a new install has nothing to catch up on
    if (Date.now() - this.readAt < 300_000) return;
    this.readAt = Date.now();
    try { this.status = await get<UpdateStatus>('/api/updates'); } catch { this.readAt = 0; }
  }
  /** "Check for updates". Throws when the server itself can not be reached. */
  async check() {
    this.checking = true;
    try {
      this.status = await post<UpdateStatus>('/api/updates/check');
      this.readAt = Date.now();
    } finally { this.checking = false; }
  }
  async setEnabled(enabled: boolean) {
    this.status = await put<UpdateStatus>('/api/updates', { enabled });
  }
  hide() {
    this.later = this.status?.latest ?? '';
    localStorage.setItem(LATER, this.later);
  }
  markSeen() {
    this.seen = APP_VERSION;
    localStorage.setItem(SEEN, APP_VERSION);
  }
}
export const updates = new Updates();
