import { ApiError, get, post, setCsrf, setUnauthorisedHandler } from './api';
import { router } from './router.svelte';
import type { Bootstrap, Command, CommandSpec, Me, StateResponse } from './types';

type Toast = { id: number; kind: 'info' | 'good' | 'warn' | 'crit'; text: string };
type ConfirmReq = { title: string; body: string; confirmLabel: string; danger?: boolean; resolve: (ok: boolean) => void };
type UiPrefs = { theme: 'system' | 'dark' | 'light'; home_cards: string[]; shortcuts: string[]; vehicle_id: number | null };

const TERMINAL = new Set(['verified', 'not_verified', 'rejected', 'error', 'done']);

class AppStore {
  boot = $state<Bootstrap | null>(null);
  me = $state<Me | null>(null);
  vehicles = $state<{ id: number; display_name: string; model: string; colour: string; vin_masked: string }[]>([]);
  vehicleId = $state<number | null>(null);
  data = $state<StateResponse | null>(null);
  loadError = $state<string>('');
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
  online = $state(navigator.onLine);
  clockOffset = 0; // server_time - client time
  private stateTimer: number | undefined;
  private cmdTimer: number | undefined;
  private toastId = 0;

  constructor() {
    setInterval(() => (this.now = Date.now() / 1000 + this.clockOffset), 1000);
    window.addEventListener('online', () => { this.online = true; this.refreshState(); });
    window.addEventListener('offline', () => (this.online = false));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.refreshState();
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
    try {
      const p = await get<UiPrefs>('/api/ui-prefs');
      this.prefs = { ...p, theme: (localStorage.getItem('theme') as UiPrefs['theme']) ?? p.theme };
      this.applyTheme();
    } catch { /* defaults */ }
    await this.loadVehicles();
    if (router.path === '/login' || router.path === '/setup') router.go('/', true);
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
      this.loadError = '';
      if (d.state) this.clockOffset = d.state.server_time - Date.now() / 1000;
      if (d.pending_command && !this.active) this.track(d.pending_command);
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
      if (document.visibilityState === 'visible') this.refreshState();
    }, 20000);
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
    if (this.active && !TERMINAL.has(this.active.status)) {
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
      this.toast((e as Error).message, 'crit');
      return null;
    }
  }

  private track(cmd: Command) {
    this.active = cmd;
    clearTimeout(this.cmdTimer);
    const tick = async () => {
      if (!this.active) return;
      try {
        const c = await get<Command>(`/api/commands/${this.active.id}`);
        this.active = c;
        if (TERMINAL.has(c.status)) {
          this.refreshState();
          this.loadRecent();
          this.loadCatalog();
          const kind = c.status === 'verified' || c.status === 'done' ? 'good' : c.status === 'not_verified' ? 'warn' : 'crit';
          if (kind !== 'good') this.toast(`${c.label}: ${c.message}`, kind);
          this.cmdTimer = window.setTimeout(() => {
            if (this.active?.id === c.id) this.active = null;
          }, 6000);
          return;
        }
      } catch { /* keep trying */ }
      this.cmdTimer = window.setTimeout(tick, 1500);
    };
    this.cmdTimer = window.setTimeout(tick, 900);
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
