import { ApiError, get, post, put, setCsrf, setUnauthorisedHandler } from './api';
import { checkPush, enablePush, forgetPush, pushWanted, type PushState } from './push';
import { FINISHED, followCommand, isBusy, UNKNOWN, UNKNOWN_MESSAGE } from './commandPoll';
import { router } from './router.svelte';
import { deviceZone, sameClock, validZone, zoneCity } from './timezone';
import { updates } from './updates.svelte';
import { zone } from './zone.svelte';
import type { Bootstrap, Command, CommandSpec, Me, StateResponse } from './types';

type Toast = { id: number; kind: 'info' | 'good' | 'warn' | 'crit'; text: string };
type ConfirmReq = { title: string; body: string; confirmLabel: string; danger?: boolean; resolve: (ok: boolean) => void };
type UiPrefs = { theme: 'system' | 'dark' | 'light'; home_cards: string[]; shortcuts: string[]; vehicle_id: number | null };

class AppStore {
  boot = $state<Bootstrap | null>(null);
  me = $state<Me | null>(null);
  vehicles = $state<{ id: number; display_name: string; model: string; colour: string; vin_masked: string }[]>([]);
  vehicleId = $state<number | null>(null);
  data = $state<StateResponse | null>(null);
  loadError = $state<string>('');
  /** The Cloudflare Access sign-in ended before the app could load. */
  expired = $state(false);
  /** Alerts were on in this browser and no longer are. */
  pushLost = $state(false);
  catalog = $state<CommandSpec[]>([]);
  canControl = $state(false);
  active = $state<Command | null>(null);
  recent = $state<Command[]>([]);
  toasts = $state<Toast[]>([]);
  confirmReq = $state<ConfirmReq | null>(null);
  prefs = $state<UiPrefs>({ theme: 'system', home_cards: [], shortcuts: [], vehicle_id: null });
  now = $state(Date.now() / 1000);
  tyreUnit = $state<'kpa' | 'psi'>(localStorage.getItem('tyre_unit') === 'psi' ? 'psi' : 'kpa');
  setTyreUnit(u: 'kpa' | 'psi') {
    this.tyreUnit = u;
    localStorage.setItem('tyre_unit', u);
  }
  deviceZone = $state(deviceZone());
  /** This device's clock differs from the app's (false when the browser does not say which zone it is in). */
  zoneDiffers = $derived(!!this.deviceZone && !sameClock(this.deviceZone, zone.name));
  /** " (Perth time)" beside a time someone types, unless it is simply this device's own time. */
  zoneNote = $derived(this.deviceZone && !this.zoneDiffers ? '' : ` (${zoneCity(zone.name)} time)`);
  private zoneKept = $state(localStorage.getItem('zone_kept') ?? '');
  askZone = $derived(!!this.me?.is_admin && this.zoneDiffers && this.zoneKept !== `${this.deviceZone}|${zone.name}`);
  online = $state(navigator.onLine);
  clockOffset = 0; // server_time - client time
  private stateTimer: number | undefined;
  private cmdTimer: number | undefined;
  private stopFollowing: () => void = () => {};
  private unknownId: number | null = null; // checks for this command were given up; only the person restarts them
  private toastId = 0;

  constructor() {
    setInterval(() => (this.now = Date.now() / 1000 + this.clockOffset), 1000);
    window.addEventListener('online', () => { this.online = true; this.refreshState(); });
    window.addEventListener('offline', () => (this.online = false));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      this.deviceZone = deviceZone(); // it changes when travelling
      this.refreshState();
      if (this.me) updates.load(this.me.is_admin);
    });
    setUnauthorisedHandler(() => {
      if (this.me) {
        this.me = null;
        this.toast('Your session ended. Please sign in again.', 'warn');
      }
      if (router.path !== '/login' && router.path !== '/setup') router.go('/login', true);
    });
    matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => this.applyTheme());
  }

  get state() {
    return this.data?.state ?? null;
  }
  get s() {
    return this.data?.state?.sections ?? null;
  }
  /** A command is still on its way. False once its result is known, or the app stopped checking. */
  get busy() {
    return isBusy(this.active);
  }
  get synthetic() {
    return this.boot?.synthetic ?? false;
  }

  applyTheme() {
    const t = this.prefs.theme === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : this.prefs.theme;
    document.documentElement.dataset.theme = t;
    localStorage.setItem('theme', this.prefs.theme);
  }

  async init() {
    const saved = localStorage.getItem('theme') as UiPrefs['theme'] | null;
    if (saved) this.prefs.theme = saved;
    this.applyTheme();
    try {
      this.boot = await get<Bootstrap>('/api/bootstrap');
    } catch (e) {
      this.expired = e instanceof ApiError && e.status === 401;
      this.loadError = (e as Error).message;
      return;
    }
    if (this.boot.needs_setup) {
      router.go('/setup', true);
      return;
    }
    try {
      const me = await get<Me>('/api/auth/me');
      await this.afterLogin(me);
    } catch {
      if (router.path !== '/login') router.go('/login', true);
    }
  }

  async afterLogin(me: Me) {
    this.me = me;
    setCsrf(me.csrf);
    checkPush().then((state) => { this.pushLost = pushWanted() && (state === 'off' || state === 'denied'); }).catch(() => {});
    this.useZone(me.timezone);
    // A new install takes this device's zone; an existing one only changes when the person says so.
    if (me.timezone_new && me.is_admin && this.deviceZone) await this.saveZone(this.deviceZone).catch(() => {});
    try {
      const p = await get<UiPrefs>('/api/ui-prefs');
      this.prefs = { ...p, theme: (localStorage.getItem('theme') as UiPrefs['theme']) ?? p.theme };
      this.applyTheme();
    } catch { /* defaults */ }
    await this.loadVehicles();
    updates.load(me.is_admin, this.vehicles.length > 0);
    if (router.path === '/login' || router.path === '/setup') router.go('/', true);
  }

  private useZone(name: string | undefined) {
    if (name && validZone(name)) zone.name = name; // an old browser may not know a new zone
  }
  private async saveZone(name: string) {
    this.stateSeq++; // an answer already on its way has the old zone
    const r = await put<{ timezone: string }>('/api/settings/timezone', { timezone: name });
    this.stateSeq++;
    this.useZone(r.timezone);
  }
  async setZone(name: string): Promise<boolean> {
    try {
      await this.saveZone(name);
      this.toast(`ZZZKR now uses ${zoneCity(zone.name)} time.`, 'good');
      return true;
    } catch (e) {
      this.toast((e as Error).message, 'crit');
      return false;
    }
  }
  /** "Keep": do not ask again for this pair of zones on this device. */
  keepZone() {
    this.zoneKept = `${this.deviceZone}|${zone.name}`;
    localStorage.setItem('zone_kept', this.zoneKept);
  }

  async loadVehicles() {
    this.vehicles = await get('/api/vehicles');
    const pref = this.prefs.vehicle_id;
    this.vehicleId = this.vehicles.find((v) => v.id === pref)?.id ?? this.vehicles[0]?.id ?? null;
    if (this.vehicleId != null) {
      await Promise.all([this.refreshState(), this.loadCatalog(), this.loadRecent()]);
    }
    this.scheduleState();
  }

  async loadCatalog() {
    if (this.vehicleId == null) return;
    const r = await get<{ commands: CommandSpec[]; can_control: boolean }>(`/api/vehicles/${this.vehicleId}/commands`);
    this.catalog = r.commands;
    this.canControl = r.can_control;
  }

  async loadRecent() {
    if (this.vehicleId == null) return;
    this.recent = await get<Command[]>(`/api/vehicles/${this.vehicleId}/commands/history?limit=8`);
  }

  private stateSeq = 0;
  async refreshState() {
    if (this.vehicleId == null || !this.me) return;
    const mine = ++this.stateSeq; // a slower, older answer must not replace a newer one
    try {
      const d = await get<StateResponse>(`/api/vehicles/${this.vehicleId}/state`);
      if (mine !== this.stateSeq) return;
      this.data = d;
      this.useZone(d.timezone);
      this.loadError = '';
      if (d.state) this.clockOffset = d.state.server_time - Date.now() / 1000;
      if (d.pending_command && !this.active && d.pending_command.id !== this.unknownId) this.track(d.pending_command);
    } catch (e) {
      if (mine !== this.stateSeq) return;
      if (e instanceof ApiError && e.status === 401) return;
      this.loadError = (e as Error).message;
    }
  }

  scheduleState() {
    clearInterval(this.stateTimer);
    // The browser re-reads the server's cached state; it never polls the car directly.
    this.stateTimer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      this.refreshState();
      if (this.me) updates.load(this.me.is_admin);
    }, 20000);
  }

  async turnOnPush(): Promise<PushState> {
    try {
      const state = await enablePush();
      if (state === 'on') { this.pushLost = false; this.toast('Notifications enabled on this device.', 'good'); }
      else this.toast('Notifications are blocked for this site in your browser settings.', 'warn');
      return state;
    } catch (e) {
      this.toast(`Could not enable notifications: ${(e as Error).message}`, 'crit');
      return 'off';
    }
  }
  keepPushOff() {
    forgetPush();
    this.pushLost = false;
  }

  async manualRefresh() {
    if (this.vehicleId == null) return;
    try {
      await post(`/api/vehicles/${this.vehicleId}/refresh`);
      this.toast('Asking the cloud for the latest status...', 'info');
      setTimeout(() => this.refreshState(), 4000);
      setTimeout(() => this.refreshState(), 12000);
    } catch (e) {
      this.toast((e as Error).message, 'warn');
    }
  }

  spec(id: string) {
    return this.catalog.find((c) => c.id === id);
  }

  confirm(title: string, body: string, confirmLabel = 'Confirm', danger = false): Promise<boolean> {
    return new Promise((resolve) => {
      this.confirmReq = { title, body, confirmLabel, danger, resolve };
    });
  }

  async send(id: string, params: Record<string, unknown> = {}, label?: string): Promise<Command | null> {
    const spec = this.spec(id);
    if (!spec || !spec.enabled) {
      this.toast(spec?.note || 'This command is not available.', 'warn');
      return null;
    }
    if (!this.canControl) {
      this.toast('Your account can view the car but not control it.', 'warn');
      return null;
    }
    if (this.busy) {
      this.toast('Wait for the current command to finish.', 'warn');
      return null;
    }
    let confirm = false;
    if (spec.sensitive) {
      confirm = await this.confirm(
        `${label ?? spec.label}?`,
        spec.note || 'This is a security-sensitive action. It is sent to the car over the cloud and recorded in the audit log.',
        label ?? spec.label,
        true,
      );
      if (!confirm) return null;
    }
    try {
      const cmd = await post<Command>(`/api/vehicles/${this.vehicleId}/commands`, { command: id, params, confirm });
      this.track(cmd);
      return cmd;
    } catch (e) {
      if (e instanceof ApiError && e.status === 0) {
        // The connection dropped: the server may still have received it. Never send it again by itself.
        this.toast(`${label ?? spec.label}: no answer from the server, so it is not known whether it was sent. Check the car before trying again.`, 'crit');
        this.refreshState(); // picks the command up if the server did receive it
        return null;
      }
      this.toast((e as Error).message, 'crit');
      return null;
    }
  }

  private track(cmd: Command) {
    this.stopFollowing();
    clearTimeout(this.cmdTimer);
    this.active = cmd;
    this.unknownId = null;
    this.stopFollowing = followCommand(cmd.id, {
      read: (id) => get<Command>(`/api/commands/${id}`, AbortSignal.timeout(15000)),
      update: (c) => {
        if (this.active?.id !== c.id) return this.stopFollowing(); // hidden by the person
        this.active = c;
        if (FINISHED.has(c.status)) this.finished(c);
      },
      giveUp: () => {
        this.unknownId = cmd.id;
        if (this.active?.id === cmd.id) this.active = { ...this.active, status: UNKNOWN, message: UNKNOWN_MESSAGE };
      },
    });
  }

  private finished(c: Command) {
    this.refreshState();
    this.loadRecent().catch(() => {});
    this.loadCatalog().catch(() => {});
    const kind = c.status === 'verified' || c.status === 'done' ? 'good' : c.status === 'not_verified' ? 'warn' : 'crit';
    if (kind !== 'good') this.toast(`${c.label}: ${c.message}`, kind);
    this.cmdTimer = window.setTimeout(() => {
      if (this.active?.id === c.id) this.active = null;
    }, 6000);
  }

  /** Look up the result of a command whose result is unknown. Reads only; the command is not sent again. */
  checkAgain() {
    if (this.active?.status === UNKNOWN) this.track({ ...this.active, status: 'verifying', message: '' });
  }

  toast(text: string, kind: Toast['kind'] = 'info') {
    const id = ++this.toastId;
    this.toasts = [...this.toasts, { id, kind, text }];
    setTimeout(() => (this.toasts = this.toasts.filter((t) => t.id !== id)), kind === 'crit' ? 8000 : 4500);
  }

  async logout() {
    let accessLogout = '';
    try {
      const r = await post<{ access_logout?: string }>('/api/auth/logout');
      accessLogout = r?.access_logout ?? '';
    } catch {
      // Even if the app could not be reached, end the Cloudflare Access session.
      if (this.boot?.access) accessLogout = '/cdn-cgi/access/logout';
    }
    this.me = null;
    this.data = null;
    // Behind Cloudflare Access, also end the Access session so the next visit asks again.
    if (accessLogout) location.href = accessLogout;
    else router.go('/login', true);
  }
}

export const app = new AppStore();
