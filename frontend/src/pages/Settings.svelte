<script lang="ts">
  import { onMount } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import About from '../components/About.svelte';
  import VehiclePaint from '../components/VehiclePaint.svelte';
  import Icon from '../components/Icon.svelte';
  import Toggle from '../components/Toggle.svelte';
  import Segmented from '../components/Segmented.svelte';
  import { app } from '../lib/store.svelte';
  import { link, router } from '../lib/router.svelte';
  import { del, get, patch, post, put } from '../lib/api';
  import { fmtDateTime, fmtAge } from '../lib/format';
  import { zoneChoices, zoneCity } from '../lib/timezone';
  import { zone } from '../lib/zone.svelte';

  const isAdmin = $derived(!!app.me?.is_admin);
  // Behind Cloudflare Access there are no ZZZKR accounts: Access is the sign-in.
  const access = $derived(!!app.boot?.access);
  const tripsOn = $derived(app.data?.trips_available === true);
  const tabs = $derived([
    { id: 'general', label: 'General', icon: 'sliders' },
    { id: 'notifications', label: 'Alerts', icon: 'bell' },
    { id: 'automations', label: 'Automations', icon: 'sentry' },
    ...(isAdmin ? [{ id: 'vehicle', label: 'Vehicle', icon: 'car' }, { id: 'tariffs', label: 'Tariffs', icon: 'bolt' },
      { id: 'cloud', label: 'Cloud account', icon: 'cloud' }, ...(access ? [] : [{ id: 'users', label: 'Users', icon: 'users' }]),
      { id: 'data', label: 'Data and privacy', icon: 'database' }] : []),
    { id: 'account', label: 'My account', icon: 'user' },
    { id: 'about', label: 'About', icon: 'info' },
  ]);
  // From 700 px the section list sits beside the open section. On a phone it is its own page first.
  const wide = new MediaQuery('min-width: 700px');
  // A link to a section this account can not see (e.g. Users behind Cloudflare Access) opens no section.
  const section = $derived(tabs.find((t) => t.id === router.query.get('tab')));
  const tab = $derived(section?.id ?? 'general');
  function go(t: string) {
    router.go(`/settings?tab=${t}`, wide.current);
    if (!wide.current) history.replaceState({ fromList: true }, ''); // so Back below returns to the list
  }
  function backToList() {
    if (history.state?.fromList) history.back();
    else router.go('/settings', true);
  }

  let st = $state<any>(null);
  let loadError = $state('');
  async function load() {
    try {
      const r = await get('/api/settings');
      r.quiet_hours.morning_summary = r.quiet_hours.morning_summary === true; // off unless the server says it is on
      st = r;
      loadError = '';
    } catch (e) {
      loadError = (e as Error).message;
    }
  }
  onMount(load);

  async function save(path: string, body: unknown, msg = 'Saved.') {
    try {
      await put(path, body);
      app.toast(msg, 'good');
      await load();
      return true;
    } catch (e) {
      app.toast((e as Error).message, 'crit');
      return false;
    }
  }

  async function setMorningSummary(v: boolean) {
    const before = { ...st.quiet_hours };
    st.quiet_hours.morning_summary = v; // keep the switch and the data in step, so a failed save moves it back
    try {
      await put('/api/notifications/quiet', st.quiet_hours);
    } catch (e) {
      st.quiet_hours = before;
      app.toast((e as Error).message, 'crit');
      return;
    }
    await load();
    if (loadError) return;
    // A server without this setting accepts the request but drops the field.
    if (st.quiet_hours.morning_summary === v) app.toast('Saved.', 'good');
    else app.toast('Not saved: this server does not support the morning summary yet. Update the server first.', 'warn');
  }

  // General -----------------------------------------------------------------
  // [shortcut key, label, command it needs]. Only commands available for this car are offered.
  const SHORTCUTS = [['lock', 'Lock', 'lock'], ['climate', 'Air conditioner', 'climate'], ['flash', 'Flash', 'flash'],
    ['sunshade_close', 'Sunshade (open or close)', 'sunshade_close'], ['steering_heat_on', 'Heated steering wheel', 'steering_heat_on'], ['charge', 'Charging (start or stop)', 'charge_start']];
  const shortcutChoices = $derived(SHORTCUTS.filter(([, , cmd]) => app.spec(cmd)?.enabled));
  // Older saved choices used separate start/stop charging shortcuts; both now mean "charge".
  // An empty list means "never chosen" (defaults); ["none"] means every quick action was removed on purpose.
  const savedShortcuts = $derived([...new Set((app.prefs.shortcuts.length ? app.prefs.shortcuts : ['lock', 'climate', 'flash'])
    .map((k) => (k === 'charge_start' || k === 'charge_stop' ? 'charge' : k)))].filter((k) => k !== 'none'));
  async function setTheme(t: string) {
    app.prefs.theme = t as any;
    app.applyTheme();
    await put('/api/ui-prefs', app.prefs).catch(() => {});
  }
  const zones = $derived(zoneChoices([zone.name, app.deviceZone]));
  async function pickZone(e: Event & { currentTarget: HTMLSelectElement }) {
    const box = e.currentTarget;
    if (await app.setZone(box.value)) app.keepZone(); // chosen on purpose: do not ask about it on this device
    else box.value = zone.name;
  }
  async function toggleShortcut(k: string) {
    const cur = savedShortcuts.filter((x) => SHORTCUTS.some(([key]) => key === x));
    const next = cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k].slice(0, 6);
    app.prefs.shortcuts = next.length ? next : ['none'];
    app.prefs = await put('/api/ui-prefs', app.prefs);
  }

  // Notifications -------------------------------------------------------------
  let pushState = $state<'unsupported' | 'denied' | 'off' | 'on' | 'insecure'>('off');
  onMount(async () => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) pushState = window.isSecureContext ? 'unsupported' : 'insecure';
    else if (Notification.permission === 'denied') pushState = 'denied';
    else {
      const reg = await navigator.serviceWorker.getRegistration();
      let sub = await reg?.pushManager.getSubscription();
      if (sub) {
        // Show alerts as on only if the server still sends to this browser with its current key. If not
        // (turned off from another device, or after a restore or move), show them as off so the person
        // can turn them on again; never re-register silently.
        try {
          const { public_key } = await get('/api/push/vapid');
          const want = b64ToBytes(public_key), have = new Uint8Array(sub.options.applicationServerKey || new ArrayBuffer(0));
          const keyOk = have.length === want.length && have.every((b, i) => b === want[i]);
          const known = keyOk && (await post('/api/push/known', { endpoint: sub.endpoint })).known;
          if (!known) { await sub.unsubscribe(); sub = null; }
        } catch { /* offline, not signed in, or a server without this check: show the browser's own state */ }
      }
      pushState = sub ? 'on' : 'off';
    }
  });
  function b64ToBytes(b64: string) {
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }
  async function enablePush() {
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { pushState = 'denied'; return; }
      const reg = (await navigator.serviceWorker.getRegistration()) ?? (await navigator.serviceWorker.register('/sw.js'));
      await navigator.serviceWorker.ready;
      const { public_key } = await get('/api/push/vapid');
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(public_key) });
      await post('/api/push/subscribe', sub.toJSON());
      pushState = 'on';
      app.toast('Notifications enabled on this device.', 'good');
    } catch (e) {
      app.toast(`Could not enable notifications: ${(e as Error).message}`, 'crit');
    }
  }
  async function disablePush() {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    if (sub) {
      await post('/api/push/unsubscribe', sub.toJSON()).catch(() => {});
      await sub.unsubscribe();
    }
    pushState = 'off';
  }
  async function disableOtherPush() {
    if (!confirm('Stop alerts on every other phone and computer? Each one can turn alerts on again in its own Settings.')) return;
    const reg = await navigator.serviceWorker?.getRegistration();
    const sub = await reg?.pushManager?.getSubscription();
    const r = await post('/api/push/unsubscribe-others', { endpoint: sub?.endpoint || '' });
    app.toast(`Alerts turned off on ${r.removed} other device(s).`, 'good');
  }
  async function testNotify() {
    try {
      const r = await post('/api/notifications/test');
      const res = Object.entries(r.results);
      app.toast(res.length ? res.map(([k, v]) => `${k}: ${v}`).join(', ') : 'No channels are set up yet.', res.some(([, v]) => v === 'ok') ? 'good' : 'warn');
    } catch (e) {
      app.toast((e as Error).message, 'crit');
    }
  }
  async function setRule(kind: string, body: any) {
    await put(`/api/notifications/rules/${kind}`, body).catch((e) => app.toast(e.message, 'crit'));
    load();
  }
  const groups = $derived(st ? [...new Set(st.rules.map((r: any) => r.group))] as string[] : []);

  // Automations -----------------------------------------------------------------
  let auto = $state<any>(null);
  let autoCfg = $state<any>(null);
  // While the tab is open, re-read the status (every 15 s while a command waits for the car, else every 30 s),
  // so a new decision or result shows without leaving the tab.
  $effect(() => {
    if (tab !== 'automations') return;
    const t = setInterval(() => loadAuto(true), auto?.last_result === 'pending' ? 15000 : 30000);
    return () => clearInterval(t);
  });
  async function loadAuto(statusOnly = false) {
    if (app.vehicleId == null) return;
    const r = await get(`/api/vehicles/${app.vehicleId}/automations`);
    auto = r.auto_sentry;
    if (!statusOnly) autoCfg = { ...r.auto_sentry.config }; // a background re-read never resets the settings boxes
  }
  $effect(() => {
    if (tab === 'automations') loadAuto();
  });
  async function saveAuto(patchBody: any) {
    try {
      autoCfg = await put('/api/automations/auto-sentry', patchBody);
      app.toast('Auto Sentry saved.', 'good');
    } catch (e) {
      app.toast((e as Error).message, 'crit');
    }
    loadAuto();
  }
  async function enableAuto(v: boolean) {
    if (v && !auto?.command_confirmed_on_this_car) {
      const ok = await app.confirm('Turn on Auto Sentry?',
        'Auto Sentry sends the sentry command by itself when the car is parked and locked away from your safe places. ' +
        'That command has not been confirmed on an Australian 7X yet, so the first attempts are a test: every result is checked against the car and you get an alert if it does not take.',
        'Turn on', false);
      if (!ok) { loadAuto(); return; }
    }
    saveAuto({ enabled: v });
  }
  function toggleKind(k: string) {
    const cur: string[] = autoCfg.safe_kinds ?? [];
    saveAuto({ safe_kinds: cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k] });
  }
  const zoneText: Record<string, string> = { inside: 'At a safe place', grey: 'Near a safe place (inside the margin)', outside: 'Away from safe places', unknown: 'Position unknown', hidden: 'Hidden for your account' };

  // Tariffs ---------------------------------------------------------------------
  let tariffs = $state<any>(null);
  $effect(() => {
    if (st && !tariffs) tariffs = JSON.parse(JSON.stringify(st.tariffs));
  });

  // Cloud ---------------------------------------------------------------------
  let cloud = $state<any>(null);
  let cEmail = $state('');
  let cPass = $state('');
  let cCountry = $state('AU');
  let cSecrets = $state('');
  let testing = $state(false);
  $effect(() => {
    if (tab === 'cloud' && isAdmin) get('/api/cloud').then((r) => (cloud = r));
  });
  async function saveCreds() {
    if (await save('/api/cloud/credentials', { email: cEmail, password: cPass, country_code: cCountry }, 'Account saved (encrypted).')) {
      cPass = '';
      cloud = await get('/api/cloud');
    }
  }
  async function saveSecrets() {
    if (await save('/api/cloud/app-secrets', { secrets_json: cSecrets }, 'App keys saved (encrypted).')) {
      cSecrets = '';
      cloud = await get('/api/cloud');
    }
  }
  async function testCloud() {
    testing = true;
    try {
      const r = await post('/api/cloud/test');
      app.toast(`Connected. ${r.vehicles} vehicle(s) found.`, 'good');
      await app.loadVehicles();
    } catch (e) {
      app.toast((e as Error).message, 'crit');
    }
    testing = false;
    cloud = await get('/api/cloud');
  }
  async function forgetCloud() {
    if (!(await app.confirm('Forget the cloud account?', 'Credentials, app keys and the saved session are deleted from this server. History is kept.', 'Forget', true))) return;
    await del('/api/cloud');
    cloud = await get('/api/cloud');
  }

  // Users -----------------------------------------------------------------------
  let users = $state<any[]>([]);
  let nu = $state({ email: '', name: '', password: '', role: 'viewer', can_view_location: true });
  $effect(() => {
    if (tab === 'users' && isAdmin && !access) get('/api/users').then((r) => (users = r));
  });
  async function addUser() {
    try {
      await post('/api/users', nu);
      nu = { email: '', name: '', password: '', role: 'viewer', can_view_location: true };
      users = await get('/api/users');
      app.toast('User added.', 'good');
    } catch (e) {
      app.toast((e as Error).message, 'crit');
    }
  }
  async function patchUser(id: number, body: any) {
    try {
      await patch(`/api/users/${id}`, body);
      users = await get('/api/users');
    } catch (e) {
      app.toast((e as Error).message, 'crit');
    }
  }
  async function removeUser(u: any) {
    if (!(await app.confirm(`Remove ${u.email}?`, 'They will be signed out everywhere.', 'Remove', true))) return;
    try {
      await del(`/api/users/${u.id}`);
      users = await get('/api/users');
    } catch (e) {
      app.toast((e as Error).message, 'crit');
    }
  }

  // Vehicle -----------------------------------------------------------------------
  let vColour = $state('');
  let editingId = $state<number | null>(null);
  let vName = $state('');
  let vBattery = $state(100);
  $effect(() => {
    if (app.data && app.vehicleId === app.data.vehicle.id && editingId !== app.vehicleId) {
      editingId = app.vehicleId;
      vColour = app.data.vehicle.artwork_colour || '';
      vName = app.data.vehicle.name;
      vBattery = app.data.vehicle.battery_kwh;
    }
  });
  async function saveVehicle() {
    try {
      if (editingId == null || editingId !== app.vehicleId) return;
      await patch(`/api/vehicles/${editingId}`, { display_name: vName, battery_kwh: Number(vBattery), artwork_colour: vColour });
      await app.refreshState();
      app.toast('Vehicle saved.', 'good');
    } catch (e) {
      app.toast((e as Error).message, 'crit');
    }
  }
  async function setPref(k: string, v: unknown) {
    await save('/api/settings/prefs', { [k]: v });
    app.loadCatalog();
  }

  // Account -----------------------------------------------------------------------
  let pwCur = $state('');
  let pwNew = $state('');
  let sessions = $state<any[]>([]);
  $effect(() => {
    if (tab === 'account' && !access) get('/api/auth/sessions').then((r) => (sessions = r));
  });
  async function changePw() {
    try {
      await post('/api/auth/password', { current: pwCur, new: pwNew });
      pwCur = pwNew = '';
      app.toast('Password changed. Other sessions were signed out.', 'good');
    } catch (e) {
      app.toast((e as Error).message, 'crit');
    }
  }

  // Two-step sign-in -------------------------------------------------------------
  let tfa = $state<{ enabled: boolean; enabled_at: number | null; recovery_codes_left: number } | null>(null);
  let tfaStage = $state<'idle' | 'password' | 'scan' | 'codes' | 'manage'>('idle');
  let tfaAction = $state<'disable' | 'codes'>('disable');
  let tfaPw = $state('');
  let tfaCode = $state('');
  let tfaSetup = $state<{ secret: string; uri: string; qr_svg: string } | null>(null);
  let tfaCodes = $state<string[]>([]);
  let tfaBusy = $state(false);
  async function loadTfa() {
    tfa = await get('/api/auth/2fa');
  }
  $effect(() => {
    if (tab === 'account' && !access) loadTfa();
  });
  function tfaReset() {
    tfaStage = 'idle';
    tfaPw = tfaCode = '';
    tfaSetup = null;
  }
  async function tfaRun(fn: () => Promise<void>) {
    tfaBusy = true;
    try {
      await fn();
    } catch (e) {
      app.toast((e as Error).message, 'crit');
      tfaCode = '';
    }
    tfaBusy = false;
  }
  const tfaStart = () => tfaRun(async () => {
    tfaSetup = await post('/api/auth/2fa/setup', { password: tfaPw });
    tfaPw = tfaCode = '';
    tfaStage = 'scan';
  });
  const tfaEnable = () => tfaRun(async () => {
    const r = await post<{ recovery_codes: string[] }>('/api/auth/2fa/enable', { code: tfaCode });
    tfaCodes = r.recovery_codes;
    tfaSetup = null;
    tfaCode = '';
    tfaStage = 'codes';
    await loadTfa();
    if (app.me) app.me.two_factor = true;
    app.toast('Two-step sign-in is on. Other devices were signed out.', 'good');
  });
  const tfaManage = () => tfaRun(async () => {
    if (tfaAction === 'disable') {
      await post('/api/auth/2fa/disable', { password: tfaPw, code: tfaCode });
      if (app.me) app.me.two_factor = false;
      tfaReset();
      await loadTfa();
      app.toast('Two-step sign-in is off.', 'good');
    } else {
      const r = await post<{ recovery_codes: string[] }>('/api/auth/2fa/recovery-codes', { password: tfaPw, code: tfaCode });
      tfaCodes = r.recovery_codes;
      tfaPw = tfaCode = '';
      tfaStage = 'codes';
      await loadTfa();
    }
  });
  async function copyCodes() {
    try {
      await navigator.clipboard.writeText(tfaCodes.join('\n'));
      app.toast('Recovery codes copied.', 'good');
    } catch {
      app.toast('Copy failed. Select the codes and copy them by hand.', 'warn');
    }
  }
  function downloadCodes() {
    const text = `ZZZKR recovery codes for ${app.me?.email}\nEach code works once. Keep them somewhere safe and offline.\n\n${tfaCodes.join('\n')}\n`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = 'zzzkr-recovery-codes.txt';
    a.click();
    URL.revokeObjectURL(a.href);
  }
  function groupKey(k: string) {
    return k.replace(/(.{4})/g, '$1 ').trim();
  }
  async function resetUserTfa(u: any) {
    if (!(await app.confirm(`Reset two-step sign-in for ${u.email}?`, 'Their authenticator and recovery codes stop working and they are signed out everywhere. They can then sign in with just their password and set it up again.', 'Reset', true))) return;
    await patchUser(u.id, { reset_two_factor: true });
    app.toast('Two-step sign-in reset.', 'good');
  }

  let diag = $state<any>(null);
  let backingUp = $state(false);
  async function backupNow() {
    backingUp = true;
    try {
      const r = await post<any>('/api/admin/backup-now', {});
      if (diag) diag.last_backup = r.last_backup;
      app.toast(r.written ? `Backed up to R2 (${r.written}).` : 'Backup started; it finishes in the next few minutes.', 'good');
    } catch (e) {
      app.toast((e as Error).message, 'crit');
    } finally {
      backingUp = false;
    }
  }
  $effect(() => {
    if (tab === 'data' && isAdmin) get('/api/admin/diagnostics').then((r) => (diag = r));
  });
  const SUPPORTED = ['hmac_access_key', 'hmac_secret_key', 'password_public_key', 'prod_secret', 'vin_key', 'vin_iv'];
</script>

<header class="page-head">
  {#if section && !wide.current}
    <button class="btn ghost sm back" onclick={backToList}><Icon name="back" size={16} />Settings</button>
    <h1 class="h1">{section.label}</h1>
  {:else}<h1 class="h1">Settings</h1>{/if}
</header>

<div class="layout">
  {#if wide.current || !section}
  <nav class="tabs" class:card={!wide.current} aria-label="Settings sections">
    {#each tabs as t}
      <button class:on={wide.current && tab === t.id} aria-current={wide.current && tab === t.id ? 'true' : undefined} onclick={() => go(t.id)}>
        <Icon name={t.icon} size={wide.current ? 17 : 20} /><span>{t.label}</span>{#if !wide.current}<Icon name="chevron" size={16} />{/if}</button>
    {/each}
  </nav>
  {/if}

  {#if wide.current || section}
  <div class="panel">
    {#if !st && loadError}<div class="card load-err" role="alert"><span>Could not load settings: {loadError}</span><button class="btn sm" onclick={load}>Try again</button></div>
    {:else if !st}<div class="skel" style="height:300px"></div>
    {:else if tab === 'general'}
      <section class="card">
        <h2 class="h3">Appearance</h2>
        <div class="line"><span>Theme</span>
          <Segmented value={app.prefs.theme} onchange={setTheme} options={[{ value: 'system', label: 'System' }, { value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }]} label="Theme" /></div>
      </section>
      <section class="card">
        <h2 class="h3">Time zone</h2>
        <p class="hint">Used everywhere in ZZZKR: schedules, quiet hours, tariff periods, charts and alerts. Daylight saving is included.</p>
        <div class="field">
          <select id="tz" class="input" aria-label="Time zone" value={zone.name} disabled={!isAdmin} onchange={pickZone}>
            <optgroup label="Australia">{#each zones.australia as z (z)}<option value={z}>{zoneCity(z)}</option>{/each}</optgroup>
            <optgroup label="Other">{#each zones.other as z (z)}<option value={z}>{z.replace(/_/g, ' ')}</option>{/each}</optgroup>
          </select></div>
        {#if app.zoneDiffers && isAdmin}<button class="btn sm" style="margin-top:10px" onclick={() => app.setZone(app.deviceZone)}>Use this device's time zone ({zoneCity(app.deviceZone)})</button>{/if}
      </section>
      <section class="card">
        <h2 class="h3">Home quick actions</h2>
        <p class="hint">Up to six low-risk commands. Unlocking and releasing the boot or frunk are never shortcuts; they stay on the Controls page with confirmation. Windows are status only.</p>
        <div class="chips">
          {#each shortcutChoices as [k, label]}
            {@const on = savedShortcuts.includes(k)}
            <button class="chip" class:on onclick={() => toggleShortcut(k)}>{#if on}<Icon name="check" size={14} />{/if}{label}</button>
          {/each}
        </div>
      </section>
      <section class="card">
        <h2 class="h3">Install on your phone</h2>
        <p class="small muted">In Chrome on Android, open the menu and choose <b>Install app</b> (or <b>Add to Home screen</b>). It then opens full screen like a native app. Installing needs HTTPS; see the deployment guide.</p>
      </section>

    {:else if tab === 'notifications'}
      <section class="card">
        <h2 class="h3">This device</h2>
        <div class="line">
          <div><div>Push notifications</div><div class="hint">{pushState === 'insecure' ? 'Needs HTTPS. Open the app over your HTTPS address.' : pushState === 'unsupported' ? 'This browser does not support web push.' : pushState === 'denied' ? 'Blocked in browser settings.' : pushState === 'on' ? 'On for this browser.' : 'Get alerts on this phone or computer.'}</div></div>
          {#if pushState === 'on'}<button class="btn sm" onclick={disablePush}>Turn off</button>
          {:else if pushState === 'off'}<button class="btn sm primary" onclick={enablePush}>Turn on</button>{/if}
        </div>
        {#if isAdmin && access}
          <div class="line">
            <div><div>Other devices</div><div class="hint">Stops alerts to every other phone and computer, for example after removing someone's access.</div></div>
            <button class="btn sm" onclick={disableOtherPush}>Turn off on others</button>
          </div>
        {/if}
      </section>
      {#if isAdmin}
        <section class="card">
          <div class="spread"><h2 class="h3">Channels</h2><button class="btn sm" onclick={testNotify}>Send test</button></div>
          <div class="sub">Webhook (Home Assistant, Node-RED, etc.)</div>
          <div class="line"><span>Send to webhook</span><Toggle checked={st.channels.webhook.enabled} onchange={(v) => save('/api/notifications/channels', { webhook: { enabled: v } })} label="Webhook" /></div>
          <div class="grid-2">
            <div class="field"><label for="wu">URL</label><input id="wu" class="input" bind:value={st.channels.webhook.url} placeholder="https://homeassistant.local/api/webhook/..." /></div>
            <div class="field"><label for="wsec">Shared secret header (optional)</label><input id="wsec" class="input" type="password" bind:value={st.channels.webhook.secret} autocomplete="off" /></div>
          </div>
          <button class="btn sm" style="margin-top:10px" onclick={() => save('/api/notifications/channels', { webhook: st.channels.webhook })}>Save webhook</button>
          <div class="sub">Web push</div>
          <div class="line"><span>Send to subscribed browsers</span><Toggle checked={st.channels.webpush.enabled} onchange={(v) => save('/api/notifications/channels', { webpush: { enabled: v } })} label="Web push" /></div>
        </section>
        <section class="card">
          <h2 class="h3">Quiet hours</h2>
          <p class="hint">Alerts are suppressed during quiet hours (logged, not sent one by one later) unless a rule is set to break through.</p>
          <div class="line"><span>Enabled</span><Toggle checked={st.quiet_hours.enabled} onchange={(v) => save('/api/notifications/quiet', { ...st.quiet_hours, enabled: v })} label="Quiet hours" /></div>
          <div class="grid-2">
            <div class="field"><label for="qs">From{app.zoneNote}</label><input id="qs" class="input" type="time" bind:value={st.quiet_hours.start} /></div>
            <div class="field"><label for="qe">Until{app.zoneNote}</label><input id="qe" class="input" type="time" bind:value={st.quiet_hours.end} /></div>
          </div>
          <button class="btn sm" style="margin-top:10px" onclick={() => save('/api/notifications/quiet', st.quiet_hours)}>Save</button>
          <div class="line last"><span>Morning summary<span class="hint block">When quiet hours end, send one message listing the alerts they held back. Nothing is sent if there were none.</span></span>
            <Toggle checked={st.quiet_hours.morning_summary} disabled={!st.quiet_hours.enabled} onchange={setMorningSummary} label="Morning summary" /></div>
        </section>
        <section class="card">
          <h2 class="h3">Alert rules</h2>
          {#each groups as g}
            <div class="sub">{g}</div>
            {#each st.rules.filter((r: any) => r.group === g) as r}
              <div class="rule">
                <div class="rule-main">
                  <div>{r.label}</div>
                  <div class="hint">Repeat at most every {r.cooldown_min >= 60 ? `${Math.round(r.cooldown_min / 60)} h` : `${r.cooldown_min} min`}{r.bypass_quiet ? ' - breaks through quiet hours' : ''}</div>
                  {#if r.params.threshold_pct != null}<label class="param">Below <input class="input mini" type="number" min="5" max="80" value={r.params.threshold_pct} onchange={(e) => setRule(r.kind, { params: { threshold_pct: +(e.target as HTMLInputElement).value } })} /> %</label>{/if}
                  {#if r.params.minutes != null}<label class="param">After <input class="input mini" type="number" min="1" max="240" value={r.params.minutes} onchange={(e) => setRule(r.kind, { params: { minutes: +(e.target as HTMLInputElement).value } })} /> min</label>{/if}
                  {#if r.params.hours != null}<label class="param">After <input class="input mini" type="number" min="1" max="72" value={r.params.hours} onchange={(e) => setRule(r.kind, { params: { hours: +(e.target as HTMLInputElement).value } })} /> h without data</label>{/if}
                  {#if r.params.grace_min != null}<label class="param">Grace <input class="input mini" type="number" min="5" max="120" value={r.params.grace_min} onchange={(e) => setRule(r.kind, { params: { grace_min: +(e.target as HTMLInputElement).value } })} /> min after start</label>{/if}
                  {#if r.params.kinds}<label class="param">Places
                    <select class="input mini wide" value={r.params.kinds.length ? r.params.kinds[0] : ''} onchange={(e) => { const v = (e.target as HTMLSelectElement).value; setRule(r.kind, { params: { kinds: v ? [v] : [] } }); }}>
                      <option value="home">Home only</option><option value="work">Work only</option><option value="">Any saved place</option></select></label>{/if}
                </div>
                <Toggle checked={r.enabled} onchange={(v) => setRule(r.kind, { enabled: v })} label={r.label} />
              </div>
            {/each}
          {/each}
        </section>
      {:else}
        <section class="card"><p class="small muted">Alert rules and channels are managed by an admin.</p></section>
      {/if}

    {:else if tab === 'automations'}
      {#if auto && autoCfg}
        <section class="card">
          <div class="spread"><h2 class="h3">Auto Sentry</h2>
            <Toggle checked={autoCfg.enabled} disabled={!isAdmin} onchange={enableAuto} label="Auto Sentry" /></div>
          <p class="small muted">Turns sentry on when the car is parked and locked away from your safe places, and off again when you park at one.
            If anyone changes sentry by hand, it waits before acting again.</p>
          {#if auto.command_confirmed_on_this_car}<p class="hint">Sentry command confirmed {auto.command_history.verified_count}x on this car.</p>{/if}
          <div class="list">
            <div class="list-item"><span style="flex:1">Right now</span><b class="small">{zoneText[auto.zone]}{auto.nearest_safe_place ? ` (${auto.nearest_safe_place})` : ''}</b></div>
            {#if auto.sentry != null}<div class="list-item"><span style="flex:1">Sentry</span><span class="pill {auto.sentry ? 'accent' : ''}">{auto.sentry ? 'On' : 'Off'}</span></div>{/if}
            {#if auto.last_decision}<div class="list-item"><span style="flex:1">Last check</span><span class="small muted" style="text-align:right">{auto.last_decision}<br />{fmtDateTime(auto.last_decision_at)}</span></div>{/if}
            {#if auto.last_action}<div class="list-item"><span style="flex:1">Last action</span><span class="small">{auto.last_result === 'failed' ? (auto.last_action === 'on' ? 'Tried to arm, not confirmed' : 'Tried to turn off, not confirmed') : auto.last_result === 'pending' ? (auto.last_action === 'on' ? 'Arming, waiting for the car' : 'Turning off, waiting for the car') : auto.last_result === 'confirmed' ? (auto.last_action === 'on' ? 'Armed' : 'Turned off') : (auto.last_action === 'on' ? 'Arm requested' : 'Turn-off requested')} {fmtDateTime(auto.last_action_at)}</span></div>{/if}
            {#if auto.override_until || auto.retry_after}
              <div class="list-item"><span style="flex:1" class="small">{auto.override_until ? `Paused after a manual change until ${fmtDateTime(auto.override_until)}` : `Waiting to retry until ${fmtDateTime(auto.retry_after)}`}</span>
                {#if app.canControl}<button class="btn sm" onclick={async () => { await post(`/api/vehicles/${app.vehicleId}/automations/auto-sentry/resume`); loadAuto(); }}>Resume now</button>{/if}</div>
            {/if}
            <a class="list-item histlink" href="/automation-history" use:link><Icon name="clock" size={18} /><span style="flex:1">Automation history<span class="hint block">Why Auto Sentry acted or waited, and the evidence</span></span><Icon name="chevron" size={16} /></a>
          </div>
        </section>
        {#if isAdmin}
          <section class="card">
            <h2 class="h3">Safe places</h2>
            <p class="hint">Auto Sentry avoids arming at these places. An uncertain arrival keeps the current mode. Manage places on the Location page.</p>
            <div class="chips">
              {#each [['home', 'Home'], ['work', 'Work'], ['favourite', 'Favourites'], ['charger', 'Chargers']] as [k, label]}
                <button class="chip" class:on={autoCfg.safe_kinds.includes(k)} onclick={() => toggleKind(k)}>{#if autoCfg.safe_kinds.includes(k)}<Icon name="check" size={14} />{/if}{label}</button>
              {/each}
            </div>
            <!-- One row per setting: name and explanation on the left, the same-size number box on the right. -->
            <div class="setrows">
              <div class="setrow"><label for="am"><span>Margin outside a place</span><span class="hint">No change inside this band, so parking near the edge does not flip it.</span></label>
                <div class="unit-in"><input id="am" class="input" type="number" inputmode="numeric" min="20" max="500" value={autoCfg.margin_m} onchange={(e) => saveAuto({ margin_m: +(e.target as HTMLInputElement).value })} /><span>m</span></div></div>
              <div class="setrow"><label for="asoc"><span>Do not arm below battery</span><span class="hint">Sentry keeps the cameras running and uses battery while parked.</span></label>
                <div class="unit-in"><input id="asoc" class="input" type="number" inputmode="numeric" min="0" max="80" value={autoCfg.min_soc} onchange={(e) => saveAuto({ min_soc: +(e.target as HTMLInputElement).value })} /><span>%</span></div></div>
              <div class="setrow"><label for="ap"><span>Wait after parking</span><span class="hint">Even at zero, arming needs a lock change while parked or two parked reports at least a minute apart. A longer wait helps at traffic lights.</span></label>
                <div class="unit-in"><input id="ap" class="input" type="number" inputmode="numeric" min="0" max="60" value={autoCfg.min_parked_min} onchange={(e) => saveAuto({ min_parked_min: +(e.target as HTMLInputElement).value })} /><span>min</span></div></div>
              <div class="setrow"><label for="ao"><span>Stand back after a manual change</span><span class="hint">If sentry is changed by hand, Auto Sentry waits this long.</span></label>
                <div class="unit-in"><input id="ao" class="input" type="number" inputmode="numeric" min="0" max="168" value={autoCfg.override_hours} onchange={(e) => saveAuto({ override_hours: +(e.target as HTMLInputElement).value })} /><span>h</span></div></div>
            </div>
            <div class="line"><span>Turn sentry off when parking at a safe place</span><Toggle checked={autoCfg.disarm_in_safe_place} onchange={(v) => saveAuto({ disarm_in_safe_place: v })} label="Disarm at safe places" /></div>
          </section>
        {/if}
      {:else}<div class="skel" style="height:200px"></div>{/if}

    {:else if tab === 'vehicle'}
      <section class="card">
        <h2 class="h3">Vehicle</h2>
        <div class="grid-2" style="margin-top:12px">
          <div class="field"><label for="vn">Name</label><input id="vn" class="input" bind:value={vName} maxlength="60" /></div>
          <div class="field"><label for="vb">Usable battery (kWh)</label><input id="vb" class="input" type="number" min="20" max="200" step="0.5" bind:value={vBattery} />
            <span class="hint">Used to estimate charge-session energy. 7X Performance: about 100 kWh.</span></div>
        </div>
        <VehiclePaint bind:selected={vColour} colour={app.data?.vehicle.colour}/>
        <button class="btn sm primary" style="margin-top:12px" disabled={editingId==null || editingId!==app.vehicleId} onclick={saveVehicle}>Save vehicle</button>
      </section>
      <section class="card">
        <h2 class="h3">Polling</h2>
        <p class="hint">How often this server asks the cloud for status. Shorter intervals give fresher data but more requests; the defaults are conservative.</p>
        <div class="grid-2">
          {#each [['parked_s', 'Parked'], ['charging_s', 'Charging'], ['active_s', 'Air conditioning on or just parked'], ['driving_s', 'Driving'], ['slow_s', 'Limits and schedules']] as [k, label]}
            <div class="field"><label for={k}>{label} (minutes)</label>
              <input id={k} class="input" type="number" min="1" value={Math.round(st.polling[k] / 60)} onchange={(e) => save('/api/settings/polling', { [k]: Math.round(+(e.target as HTMLInputElement).value * 60) })} /></div>
          {/each}
        </div>
      </section>

    {:else if tab === 'tariffs' && tariffs}
      <section class="card">
        <h2 class="h3">Home electricity</h2>
        <p class="hint">Used to estimate the cost of charging at the place marked Home. Rates in AUD per kWh including GST. Periods are in {zoneCity(zone.name)} time.</p>
        <div class="line"><span>Tariff type</span><Segmented bind:value={tariffs.home.mode} options={[{ value: 'tou', label: 'Time of use' }, { value: 'flat', label: 'Flat rate' }]} label="Tariff type" /></div>
        {#if tariffs.home.mode === 'flat'}
          <div class="field"><label for="fr">Rate ($/kWh)</label><input id="fr" class="input" type="number" step="0.01" min="0" bind:value={tariffs.home.flat_rate} /></div>
        {:else}
          <!-- One row per period on desktop; two lines (name, then from/to/price) on phones. -->
          <div class="periods" role="table" aria-label="Time-of-use periods">
            <div class="period head" role="row"><span role="columnheader">Period</span><span role="columnheader">$/kWh</span><span role="columnheader">From</span><span role="columnheader">To</span><span></span></div>
            {#each tariffs.home.periods as p, i}
              <div class="period" role="row">
                <label class="pc p-name"><span class="plabel">Period</span><input class="input mini" bind:value={p.name} aria-label="Period name" /></label>
                <label class="pc p-rate"><span class="plabel">$/kWh</span><input class="input mini" type="number" step="0.01" inputmode="decimal" bind:value={p.rate} aria-label="Price per kWh" /></label>
                <label class="pc p-from"><span class="plabel">From</span><input class="input mini" type="time" bind:value={p.start} aria-label="From" /></label>
                <label class="pc p-to"><span class="plabel">To</span><input class="input mini" type="time" bind:value={p.end} aria-label="To" /></label>
                <button class="btn ghost icon sm p-del" aria-label="Remove period" onclick={() => tariffs.home.periods.splice(i, 1)}><Icon name="trash" size={15} /></button>
              </div>
            {/each}
          </div>
          <button class="btn sm" style="margin-top:8px" onclick={() => tariffs.home.periods.push({ name: 'Period', start: '00:00', end: '06:00', rate: 0.2 })}><Icon name="plus" size={15} />Add period</button>
          <div class="field" style="margin-top:12px"><label for="frt">Rate outside listed periods ($/kWh)</label><input id="frt" class="input" type="number" step="0.01" bind:value={tariffs.home.flat_rate} /></div>
        {/if}
        <div class="field" style="margin-top:12px"><label for="eff">Charging efficiency: {Math.round(tariffs.home.efficiency * 100)}%</label>
          <input id="eff" type="range" min="0.75" max="1" step="0.01" bind:value={tariffs.home.efficiency} style="accent-color:var(--accent)" />
          <span class="hint">Energy drawn from the wall is more than what reaches the battery. 88-92% is typical for AC charging.</span></div>
      </section>
      <section class="card">
        <h2 class="h3">Public charging</h2>
        <div class="grid-2">
          <div class="field"><label for="pac">AC ($/kWh)</label><input id="pac" class="input" type="number" step="0.01" bind:value={tariffs.public_ac_rate} /></div>
          <div class="field"><label for="pdc">DC fast ($/kWh)</label><input id="pdc" class="input" type="number" step="0.01" bind:value={tariffs.public_dc_rate} /></div>
        </div>
        <p class="hint">You can enter the actual amount on any session in Energy.</p>
      </section>
      <button class="btn primary" onclick={() => save('/api/settings/tariffs', tariffs, 'Tariffs saved. New sessions use them.')}>Save tariffs</button>

    {:else if tab === 'cloud'}
      {#if st.mode === 'demo'}
        <section class="card"><h2 class="h3">Demo mode</h2><p class="small muted">This server runs with synthetic data. To connect your car, set <code>APP_MODE=live</code> and restart. Live data is stored in a separate database.</p></section>
      {:else}
        <section class="card">
          <h2 class="h3">Status</h2>
          {#if cloud}
            <div class="list">
              <div class="list-item"><span style="flex:1">Account</span><b>{cloud.account || 'not set'}</b></div>
              <div class="list-item"><span style="flex:1">Signed in</span><span class="pill {cloud.logged_in ? 'good' : ''}">{cloud.logged_in ? 'Yes' : 'No'}</span></div>
              <div class="list-item"><span style="flex:1">Region / country</span><b>{cloud.region ?? '-'} / {cloud.country_code}</b></div>
              <div class="list-item"><span style="flex:1">Vehicles</span><b>{cloud.vehicles}</b></div>
              <div class="list-item"><span style="flex:1">Last successful call</span><b>{cloud.last_poll_ok_at ? fmtAge(app.now - cloud.last_poll_ok_at) : 'never'}</b></div>
              {#if cloud.last_error || cloud.last_poll_error}<div class="list-item"><span class="small" style="color:var(--warning)">{cloud.last_error || cloud.last_poll_error}</span></div>{/if}
              {#if cloud.auth_paused_until}<div class="list-item"><span class="small" style="color:var(--warning)">Polling paused after a sign-in failure until {fmtDateTime(cloud.auth_paused_until)}. Saving credentials resumes it.</span></div>{/if}
            </div>
            <div class="row" style="margin-top:12px"><button class="btn primary sm" disabled={testing} onclick={testCloud}>{testing ? 'Connecting...' : 'Test connection'}</button><button class="btn sm danger" onclick={forgetCloud}>Forget account</button></div>
          {/if}
        </section>
        <section class="card">
          <h2 class="h3">Zeekr account</h2>
          <p class="hint">Use a secondary Zeekr account that the owner has shared the car with (Vehicle &gt; Share Vehicle in the Zeekr app). If Zeekr denies Journey Log to the shared account, ZZZKR samples trips from vehicle status. Using the owner account can sign the phone app out when this server signs in. Credentials are stored encrypted on this server.</p>
          <div class="grid-2">
            <div class="field"><label for="ce">Email</label><input id="ce" class="input" type="email" autocomplete="off" bind:value={cEmail} /></div>
            <div class="field"><label for="cp">Password</label><input id="cp" class="input" type="password" autocomplete="new-password" bind:value={cPass} /></div>
            <div class="field"><label for="cc">Country code</label><input id="cc" class="input" maxlength="2" bind:value={cCountry} /></div>
          </div>
          <button class="btn sm primary" style="margin-top:12px" disabled={!cEmail || !cPass} onclick={saveCreds}>Save account</button>
        </section>
        <section class="card">
          <h2 class="h3">App keys</h2>
          <p class="hint">The Zeekr cloud requires six keys from the official Android app. Extract them from your own copy (see docs/SETUP_LIVE.md) and paste the JSON here. They are stored encrypted and never shown again.</p>
          {#if cloud}<div class="chips">{#each SUPPORTED as k}<span class="pill {cloud.app_secrets?.[k] ? 'good' : ''}">{cloud.app_secrets?.[k] ? 'Set' : 'Missing'}: {k}</span>{/each}</div>{/if}
          <textarea class="input" style="margin-top:10px" placeholder={'{"hmac_access_key": "...", ...}'} bind:value={cSecrets} spellcheck="false"></textarea>
          <button class="btn sm primary" style="margin-top:10px" disabled={!cSecrets.trim()} onclick={saveSecrets}>Save keys</button>
        </section>
      {/if}

    {:else if tab === 'users'}
      <section class="card">
        <h2 class="h3">Users</h2>
        <p class="hint"><b>Viewer</b>: read only. <b>Operator</b>: can send commands. <b>Admin</b>: also manages settings, users and the cloud account.</p>
        <div class="table-wrap"><table class="table narrow-rows users">
          <thead><tr><th>User</th><th>Role</th><th>Location</th><th>Two-step</th><th>Last sign-in</th><th></th></tr></thead>
          <tbody>
            {#each users as u}
              <tr class:dim={u.disabled}>
                <td><b>{u.name}</b><div class="small faint">{u.email}</div></td>
                <td><select class="input mini wide" value={u.role} onchange={(e) => patchUser(u.id, { role: (e.target as HTMLSelectElement).value })}><option value="viewer">Viewer</option><option value="operator">Operator</option><option value="admin">Admin</option></select></td>
                <td data-label="Location"><Toggle checked={!!u.can_view_location} onchange={(v) => patchUser(u.id, { can_view_location: v })} label="Can see location" /></td>
                <td class="end" data-label="Two-step">{#if u.two_factor}<span class="pill good">On</span>{:else}<span class="small faint">Off</span>{/if}</td>
                <td class="small full" data-label="Last sign-in">{u.last_login_at ? fmtDateTime(u.last_login_at) : 'never'}</td>
                <td class="nowrap full acts">{#if u.id !== app.me?.id}{#if u.two_factor}<button class="btn ghost sm" onclick={() => resetUserTfa(u)}>Reset two-step</button>{/if}<button class="btn ghost sm" onclick={() => patchUser(u.id, { disabled: !u.disabled })}>{u.disabled ? 'Enable' : 'Disable'}</button>
                  <button class="btn ghost icon sm" aria-label="Remove" onclick={() => removeUser(u)}><Icon name="trash" size={15} /></button>{/if}</td>
              </tr>
            {/each}
          </tbody>
        </table></div>
      </section>
      <section class="card">
        <h2 class="h3">Add user</h2>
        <div class="grid-2" style="margin-top:10px">
          <div class="field"><label for="ue">Email</label><input id="ue" class="input" type="email" bind:value={nu.email} /></div>
          <div class="field"><label for="un">Name</label><input id="un" class="input" bind:value={nu.name} /></div>
          <div class="field"><label for="upw">Password (10+ characters)</label><input id="upw" class="input" type="password" autocomplete="new-password" bind:value={nu.password} /></div>
          <div class="field"><label for="ur">Role</label><select id="ur" class="input" bind:value={nu.role}><option value="viewer">Viewer</option><option value="operator">Operator</option><option value="admin">Admin</option></select></div>
        </div>
        <div class="line"><span>Can see the car's location</span><Toggle bind:checked={nu.can_view_location} label="Can see location" /></div>
        <button class="btn sm primary" disabled={!nu.email || !nu.password} onclick={addUser}>Add user</button>
      </section>

    {:else if tab === 'data'}
      <section class="card">
        <h2 class="h3">Privacy</h2>
        <div class="line"><div><div>Store location history</div><div class="hint">When off, only the latest position is kept (needed for the map and place alerts). Charging and trip records keep the place name but no coordinates.</div></div>
          <Toggle checked={st.prefs.store_location_history} onchange={(v) => setPref('store_location_history', v)} label="Store location history" /></div>
        <div class="grid-2">
          <div class="field"><label for="rt">Keep telemetry (days, 0 = forever)</label><input id="rt" class="input" type="number" min="0" value={st.prefs.telemetry_retention_days} onchange={(e) => setPref('telemetry_retention_days', +(e.target as HTMLInputElement).value)} /></div>
          <div class="field"><label for="rl">Keep exact locations (days, 0 = forever)</label><input id="rl" class="input" type="number" min="0" value={st.prefs.location_retention_days} onchange={(e) => setPref('location_retention_days', +(e.target as HTMLInputElement).value)} /></div>
          <div class="field"><label for="re">Keep activity (days, 0 = forever)</label><input id="re" class="input" type="number" min="0" value={st.prefs.events_retention_days} onchange={(e) => setPref('events_retention_days', +(e.target as HTMLInputElement).value)} /></div>
        </div>
        {#if st.secret_key_from_file}<p class="hint warnhint">Secrets are encrypted with a key file stored next to the database. For stronger protection set APP_SECRET_KEY in the environment (see README).</p>{/if}
      </section>
      <section class="card">
        <h2 class="h3">Export</h2>
        <p class="hint">CSV or JSON. Exact coordinates are left out; to include them, add <code>?include_location=true</code> to the end of the export link.</p>
        <div class="chips">
          {#each ['telemetry', ...(tripsOn ? ['trips'] : []), 'charging', 'events', 'commands'] as k}
            <a class="btn sm" href="/api/vehicles/{app.vehicleId}/export/{k}.csv"><Icon name="download" size={15} />{k}.csv</a>
            <a class="btn sm ghost" href="/api/vehicles/{app.vehicleId}/export/{k}.json">json</a>
          {/each}
        </div>
      </section>
      <section class="card">
        <h2 class="h3">Backup</h2>
        {#if access}
          <p class="hint">A JSON copy of all data (history, settings, encrypted secrets). Secrets can only be decrypted with this Worker's DATA_KEY. If R2 backups were set up (the default; not with <code>--no-backups</code>), an encrypted backup is also written to R2 once a day. Restore either kind with <code>cloudflare/tools/restore_backup.py</code> (see docs/BACKUP_RESTORE.md).</p>
        {:else}
          <p class="hint">A consistent copy of the whole database (history, settings, users, encrypted secrets). Secrets can only be decrypted with the same APP_SECRET_KEY. Restore by stopping the app and replacing the database file (see docs/DEPLOYMENT.md).</p>
        {/if}
        <div class="chips">
          <a class="btn sm primary" href="/api/admin/backup"><Icon name="download" size={15} />Download backup</a>
          {#if access && diag?.r2_backups}
            <button class="btn sm" disabled={backingUp} onclick={backupNow}><Icon name="cloud" size={15} />{backingUp ? 'Backing up...' : 'Back up to R2 now'}</button>
          {/if}
        </div>
        {#if access && diag?.r2_backups}<div class="small muted" style="margin-top:8px">Last R2 backup: {diag.last_backup ? fmtDateTime(diag.last_backup) : 'none yet'}</div>{/if}
        {#if diag}<div class="small faint" style="margin-top:12px">Schema v{diag.schema_version} - {Math.round((diag.db_size_bytes ?? 0) / 1024)} KB - {diag.counts.telemetry} telemetry rows, {diag.counts.trips} trips, {diag.counts.charge_sessions} charge sessions, {diag.counts.events} events.</div>{/if}
      </section>

    {:else if tab === 'account' && access}
      <section class="card">
        <h2 class="h3">Signed in with Cloudflare Access</h2>
        <div class="small muted wrap-any">{app.me?.email}</div>
        <p class="small muted" style="margin-top:10px">ZZZKR has no separate login here. Who may get in, how they sign in and how long a sign-in lasts are set in Cloudflare Zero Trust (Access, Applications).</p>
      </section>
      <button class="btn danger" onclick={() => app.logout()}><Icon name="logout" size={17} />Sign out</button>

    {:else if tab === 'account'}
      <section class="card">
        <h2 class="h3">{app.me?.name}</h2>
        <div class="small muted">{app.me?.email} - {app.me?.role}</div>
        {#if app.synthetic}<p class="hint">Demo sign-in: password changes are disabled for the demo user.</p>{/if}
        <div class="grid-2" style="margin-top:14px">
          <div class="field"><label for="pc">Current password</label><input id="pc" class="input" type="password" autocomplete="current-password" bind:value={pwCur} /></div>
          <div class="field"><label for="pn">New password</label><input id="pn" class="input" type="password" autocomplete="new-password" bind:value={pwNew} /></div>
        </div>
        <button class="btn sm" style="margin-top:12px" disabled={!pwCur || !pwNew} onclick={changePw}>Change password</button>
      </section>
      <section class="card">
        <div class="spread"><h2 class="h3">Two-step sign-in</h2>{#if tfa?.enabled}<span class="pill good"><Icon name="shield" size={13} />On</span>{:else if tfa}<span class="pill">Off</span>{/if}</div>
        {#if app.synthetic}
          <p class="hint">Not available for the shared demo user.</p>
        {:else if tfaStage === 'codes'}
          <p class="small">Save these recovery codes now. <b>They will not be shown again.</b> Each one signs you in once if you lose your phone.</p>
          <ol class="codes">{#each tfaCodes as c}<li>{c}</li>{/each}</ol>
          <div class="row-btns">
            <button class="btn sm" onclick={copyCodes}><Icon name="check" size={15} />Copy</button>
            <button class="btn sm" onclick={downloadCodes}><Icon name="download" size={15} />Download .txt</button>
            <button class="btn sm primary" onclick={() => { tfaCodes = []; tfaReset(); }}>I have saved them</button>
          </div>
        {:else if tfa && !tfa.enabled}
          {#if tfaStage === 'idle'}
            <p class="small muted">After your password, sign-in also asks for a 6-digit code from an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, Aegis, 1Password and similar).</p>
            <button class="btn sm primary" style="margin-top:12px" onclick={() => (tfaStage = 'password')}><Icon name="shield" size={15} />Set up</button>
          {:else if tfaStage === 'password'}
            <form class="stack" onsubmit={(e) => { e.preventDefault(); tfaStart(); }}>
              <div class="field"><label for="tp">Confirm your password</label><input id="tp" class="input" type="password" autocomplete="current-password" bind:value={tfaPw} required /></div>
              <div class="row-btns"><button class="btn sm primary" disabled={tfaBusy || !tfaPw}>Continue</button><button type="button" class="btn sm ghost" onclick={tfaReset}>Cancel</button></div>
            </form>
          {:else if tfaStage === 'scan' && tfaSetup}
            <div class="scan">
              <div class="qr" aria-label="QR code for your authenticator app">{@html tfaSetup.qr_svg}</div>
              <div class="stack">
                <p class="small">1. In your authenticator app, add an account and scan this code.</p>
                <p class="small muted">Can't scan? Enter this key by hand (time-based):</p>
                <code class="key">{groupKey(tfaSetup.secret)}</code>
                <p class="small">2. Enter the 6-digit code the app shows.</p>
                <form class="stack" onsubmit={(e) => { e.preventDefault(); tfaEnable(); }}>
                  <input class="input codein" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="123456" aria-label="Code from the app" bind:value={tfaCode} required />
                  <div class="row-btns"><button class="btn sm primary" disabled={tfaBusy || !tfaCode.trim()}>Turn on</button><button type="button" class="btn sm ghost" onclick={tfaReset}>Cancel</button></div>
                </form>
              </div>
            </div>
          {/if}
        {:else if tfa?.enabled}
          <p class="small muted">On since {tfa.enabled_at ? fmtDateTime(tfa.enabled_at) : 'unknown'}. {tfa.recovery_codes_left} recovery code{tfa.recovery_codes_left === 1 ? '' : 's'} left.</p>
          {#if tfa.recovery_codes_left <= 2}<p class="hint warnhint">You are running low on recovery codes. Make new ones.</p>{/if}
          {#if tfaStage === 'manage'}
            <form class="stack" style="margin-top:12px" onsubmit={(e) => { e.preventDefault(); tfaManage(); }}>
              <p class="small">{tfaAction === 'disable' ? 'To turn off two-step sign-in' : 'To make new recovery codes (the old ones stop working)'}, confirm your password and a current code.</p>
              <div class="grid-2">
                <div class="field"><label for="mp">Password</label><input id="mp" class="input" type="password" autocomplete="current-password" bind:value={tfaPw} required /></div>
                <div class="field"><label for="mc">Code or recovery code</label><input id="mc" class="input" autocomplete="one-time-code" bind:value={tfaCode} required /></div>
              </div>
              <div class="row-btns"><button class="btn sm {tfaAction === 'disable' ? 'danger' : 'primary'}" disabled={tfaBusy || !tfaPw || !tfaCode}>{tfaAction === 'disable' ? 'Turn off' : 'Make new codes'}</button><button type="button" class="btn sm ghost" onclick={tfaReset}>Cancel</button></div>
            </form>
          {:else}
            <div class="row-btns" style="margin-top:12px">
              <button class="btn sm" onclick={() => { tfaAction = 'codes'; tfaStage = 'manage'; }}>New recovery codes</button>
              <button class="btn sm ghost" onclick={() => { tfaAction = 'disable'; tfaStage = 'manage'; }}>Turn off</button>
            </div>
          {/if}
        {/if}
      </section>
      <section class="card">
        <div class="spread"><h2 class="h3">Signed-in devices</h2><button class="btn sm" onclick={async () => { await del('/api/auth/sessions'); sessions = await get('/api/auth/sessions'); }}>Sign out others</button></div>
        <div class="list">
          {#each sessions as se}
            <div class="list-item"><div style="flex:1;min-width:0"><div class="small" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title={se.user_agent || ''}>{se.user_agent || 'Unknown device'}</div><div class="tiny faint">Last active {fmtDateTime(se.last_seen_at)}</div></div>{#if se.current}<span class="pill accent">This device</span>{/if}</div>
          {/each}
        </div>
      </section>
      <button class="btn danger" onclick={() => app.logout()}><Icon name="logout" size={17} />Sign out</button>

    {:else if tab === 'about'}
      <About />
      <section class="card">
        <h2 class="h3">About</h2>
        <p class="small muted">A self-hosted app for a Zeekr 7X. Independent project; not made, endorsed or supported by Zeekr or Geely. It talks to the same cloud API the official app uses, through the open-source zeekr_ev_api library.</p>
        <p class="small muted">Mode: <b>{app.boot?.mode}</b>. Times are shown in {zoneCity(zone.name)} time.</p>
      </section>
      <section class="card">
        <h2 class="h3">Open-source credits</h2>
        <ul class="small muted credits">
          <li><b>zeekr_ev_api</b> (MIT, Fryyyyy) - cloud API client.</li>
          <li><b>zeekr-dash</b> (BSD-2-Clause, Bill Segall) - command payloads and AU 7X test notes.</li>
          <li><b>zeekr_homeassistant</b> (MIT, Fryyyyy) - field meanings.</li>
          <li><b>Leaflet</b> (BSD-2-Clause) and <b>OpenStreetMap</b> map data (ODbL) - maps.</li>
          <li><b>Inter</b> typeface (SIL OFL 1.1), <b>Svelte</b> (MIT), <b>FastAPI</b> (MIT).</li>
        </ul>
        <p class="hint">Full notices: THIRD_PARTY_NOTICES.md in the source.</p>
      </section>
    {/if}
  </div>
  {/if}
</div>

<style>
  .load-err { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; overflow-wrap: anywhere; }
  .page-head { margin-bottom: 14px; }
  .back { margin: 0 0 4px -10px; }
  .layout { display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr); }
  .tabs { display: flex; flex-direction: column; }
  .tabs button { display: flex; align-items: center; gap: 14px; min-height: 54px; padding: 0; border: 0; background: transparent;
    font-size: 15px; font-weight: 560; color: var(--text); text-align: left; }
  .tabs button span { flex: 1; min-width: 0; }
  .tabs button :global(.ico) { color: var(--text-3); flex: none; }
  .tabs.card { padding-block: 4px; }
  .tabs.card button + button { border-top: 1px solid var(--hairline); }
  .tabs.card button :global(.ico:first-child) { color: var(--accent); }
  .panel { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
  .line { display: flex; justify-content: space-between; align-items: center; gap: 14px; padding: 12px 0; border-bottom: 1px solid var(--hairline); }
  .line.last { border-bottom: 0; padding-bottom: 0; }
  .block { display: block; margin-top: 2px; }
  .histlink { color: var(--text); }
  .sub { font-size: 12px; font-weight: 650; letter-spacing: 0.06em; text-transform: uppercase; color: var(--text-3); margin: 18px 0 4px; }
  .chips { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
  .rule { display: flex; justify-content: space-between; align-items: center; gap: 14px; padding: 10px 0; border-bottom: 1px solid var(--hairline); }
  .rule-main { display: flex; flex-direction: column; gap: 3px; font-size: 14px; }
  .param { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--text-2); }
  .input.mini { height: 32px; width: 74px; padding: 0 8px; border-radius: 8px; }
  .input.mini.wide { width: 130px; }
  .setrows { margin-top: 10px; }
  .setrow { display: grid; grid-template-columns: minmax(0, 1fr) 116px; gap: 14px; align-items: center; padding: 12px 0; border-bottom: 1px solid var(--hairline); }
  .setrow label { display: flex; flex-direction: column; gap: 3px; font-size: 14px; min-width: 0; }
  .setrow label .hint { margin: 0; }
  .unit-in { display: flex; align-items: center; gap: 8px; }
  .unit-in .input { width: 100%; min-width: 0; text-align: right; }
  .unit-in span { width: 28px; flex: none; font-size: 13px; color: var(--text-3); }
  .periods { display: flex; flex-direction: column; margin-top: 4px; container-type: inline-size; }
  .period { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 0.8fr) minmax(0, 1fr) minmax(0, 1fr) 34px;
    grid-template-areas: "name rate from to del"; gap: 8px; align-items: center; padding: 8px 0; border-bottom: 1px solid var(--hairline); }
  .period.head { font-size: 12px; font-weight: 600; color: var(--text-3); padding: 4px 0; }
  .period .input.mini { width: 100%; min-width: 0; }
  .pc { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .plabel { display: none; font-size: 11.5px; color: var(--text-3); }
  .p-name { grid-area: name; } .p-from { grid-area: from; } .p-to { grid-area: to; } .p-rate { grid-area: rate; } .p-del { grid-area: del; }
  /* Two lines per period where four fields side by side would cut the times off. */
  @container (max-width: 620px) {
    .period { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 34px; grid-template-areas: "name rate del" "from to ."; align-items: end; }
    .period.head { display: none; }
    .plabel { display: block; }
    .p-name .plabel { display: none; }
    .p-del { justify-self: end; }
  }
  .warnhint { color: var(--warning); }
  .nowrap { white-space: nowrap; }
  .dim td { opacity: 0.5; }
  .credits { padding-left: 18px; line-height: 1.7; }
  .row-btns { display: flex; gap: 8px; flex-wrap: wrap; }
  .scan { display: grid; gap: 16px; margin-top: 12px; align-items: start; }
  .qr { background: #fff; border-radius: 12px; padding: 8px; width: max-content; line-height: 0; }
  .qr :global(svg) { display: block; }
  .key { font-size: 14px; letter-spacing: 0.04em; word-break: break-all; padding: 8px 10px; border-radius: 8px; background: var(--surface-2); user-select: all; }
  .codein { max-width: 180px; font-variant-numeric: tabular-nums; letter-spacing: 0.18em; font-size: 17px; }
  .codes { columns: 2; column-gap: 24px; margin: 12px 0; padding-left: 22px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14.5px; line-height: 1.9; user-select: all; }
  @media (min-width: 640px) { .scan { grid-template-columns: auto 1fr; } }
  h2.h3 { margin-bottom: 4px; }
  @media (min-width: 700px) {
    .layout { grid-template-columns: 180px minmax(0, 1fr); align-items: start; }
    .tabs { position: sticky; top: 20px; gap: 6px; }
    .tabs button { gap: 8px; min-height: 40px; padding: 0 12px; border-radius: 11px; font-size: 13.5px; color: var(--text-2); }
    .tabs button.on { background: var(--accent-soft); color: var(--text); }
    .tabs button.on :global(.ico) { color: var(--accent); }
  }
  @media (min-width: 1024px) {
    .layout { grid-template-columns: 220px minmax(0, 1fr); }
    .panel { max-width: 860px; }
  }
  /* Stacked rows where the table does not fit (.table.narrow-rows in app.css). */
  @container (max-width: 680px) {
    .users .input.mini.wide { width: 116px; }
    .users .acts { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 4px; }
  }
</style>
