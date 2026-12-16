<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import Fresh from '../components/Fresh.svelte';
  import Logo from '../components/Logo.svelte';
  import CarHero from '../components/CarHero.svelte';
  import CarTop from '../components/CarTop.svelte';
  import MapView from '../components/MapView.svelte';
  import { app } from '../lib/store.svelte';
  import { link } from '../lib/router.svelte';
  import { get } from '../lib/api';
  import { chargeText, driveText, lockText, openings } from '../lib/labels';
  import { asOf, fmtAge, fmtDateTime, fmtNum, fmtMinutes } from '../lib/format';
  import type { EventRow, Place } from '../lib/types';

  const s = $derived(app.s);
  const lock = $derived(lockText(s));
  const charge = $derived(chargeText(s));
  const open = $derived(openings(s));
  let events = $state<EventRow[]>([]);
  let autoSentry = $state(false);
  let nextPre = $state<{ ready: number; temp: number; skip: boolean } | null>(null);
  let places = $state<Place[]>([]);

  // Loads when the vehicle is known (it may arrive after this page mounts); answers for another vehicle are dropped.
  $effect(() => {
    const vid = app.vehicleId;
    if (vid == null) return;
    const loadPre = () => get(`/api/vehicles/${vid}/precondition`).then((r) => {
      if (vid !== app.vehicleId) return;
      const n = r.schedules.filter((x: any) => x.enabled && x.next_ready).sort((a: any, b: any) => a.next_ready - b.next_ready)[0];
      nextPre = n ? { ready: n.next_ready, temp: n.temp, skip: n.skip_next } : null;
    }).catch(() => {});
    loadPre();
    const timer = setInterval(loadPre, 60000); // a run that happens while Home is open moves on to the next one
    get(`/api/vehicles/${vid}/automations`).then((r) => { if (vid === app.vehicleId) autoSentry = r.auto_sentry.config.enabled; }).catch(() => {});
    Promise.all([
      get<EventRow[]>(`/api/vehicles/${vid}/events?limit=6`).catch(() => []),
      get<Place[]>('/api/places').catch(() => []),
    ]).then(([e, p]) => { if (vid === app.vehicleId) { events = e; places = p; } });
    return () => clearInterval(timer);
  });

  function dist(a: number, b: number, c: number, d: number) {
    const R = 6371000, r = Math.PI / 180;
    const x = Math.sin(((c - a) * r) / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(((d - b) * r) / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }
  const place = $derived.by(() => {
    const l = s?.location;
    if (!l || l.lat == null || l.lon == null) return null;
    return places.find((p) => p.lat != null && p.lon != null && dist(l.lat!, l.lon!, p.lat, p.lon) <= p.radius_m) ?? null;
  });

  // Toggle shortcuts follow the car's state; a shortcut whose state is not reported is not shown.
  const charging = $derived(s?.charging.state === 'charging');
  const shortcutDefs = $derived<Record<string, { label: string; icon: string; cmd: string; run: () => void; active?: boolean; ready: boolean }>>({
    lock: { label: 'Lock', icon: 'lock', cmd: 'lock', run: () => app.send('lock'), active: s?.security.locked === true, ready: true },
    climate: {
      label: 'Air conditioner', icon: 'fan', cmd: 'climate', active: s?.climate.ac_on === true, ready: s?.climate.ac_on != null,
      run: () => app.send('climate', s?.climate.ac_on ? { on: false } : { on: true, temp: Number(localStorage.getItem('climateTemp') ?? 22), duration: 15 },
        s?.climate.ac_on ? 'Air conditioning off' : 'Air conditioning on'),
    },
    flash: { label: 'Flash', icon: 'flash', cmd: 'flash', run: () => app.send('flash'), ready: true },
    windows_close: { label: 'Close windows', icon: 'window', cmd: 'windows_close', run: () => app.send('windows_close'), ready: true },
    sunshade_close: { label: 'Close shade', icon: 'sun', cmd: 'sunshade_close', run: () => app.send('sunshade_close'), ready: true },
    steering_heat_on: {
      label: 'Wheel heat', icon: 'wheel', cmd: 'steering_heat_on', active: s?.climate.steering_heat === true, ready: s?.climate.steering_heat != null,
      run: () => app.send(s?.climate.steering_heat ? 'steering_heat_off' : 'steering_heat_on'),
    },
    charge: {
      label: charging ? 'Stop charge' : 'Charge', icon: 'bolt', cmd: charging ? 'charge_stop' : 'charge_start', active: charging,
      ready: s?.charging.plugged === true || charging, run: () => app.send(charging ? 'charge_stop' : 'charge_start'),
    },
  });
  // Older saved choices used separate start/stop charging shortcuts; both now mean the one charging shortcut.
  const shortcuts = $derived([...new Set((app.prefs.shortcuts.length ? app.prefs.shortcuts : ['lock', 'climate', 'flash', 'windows_close'])
    .map((k) => (k === 'charge_start' || k === 'charge_stop' ? 'charge' : k)))]
    .filter((k) => k !== 'none' && shortcutDefs[k]?.ready && app.spec(shortcutDefs[k].cmd)?.enabled));
  const busy = $derived(app.busy);

  const sevIcon: Record<string, string> = { security: 'lock', charging: 'bolt', driving: 'car', location: 'pin', command: 'controls', climate: 'fan', health: 'health', battery: 'battery', windows: 'window', system: 'cloud' };
  const tyreWarn = $derived(s ? Object.values(s.health.tyres).some((t) => t.warning || t.temp_warning) : false);
  // "Tyres OK" only when every tyre reports its warning flag.
  const tyreAllKnown = $derived(s ? Object.values(s.health.tyres).length === 4 && Object.values(s.health.tyres).every((t) => t.warning != null && t.temp_warning != null) : false);
  const tyreText = $derived(tyreWarn ? 'Check tyres' : tyreAllKnown ? 'Tyres OK' : null);
  const openText = $derived(open.list.length ? `${open.list.length} open` : open.complete ? 'All closed' : null);
</script>

{#if !app.vehicles.length}
  <div class="card pad-l onboard">
    <Logo size={60} />
    <h1 class="h2">No car connected yet</h1>
    {#if app.me?.is_admin}
      <p class="muted">Connect the Zeekr account your car is shared with. The steps are in docs/SETUP_LIVE.md.</p>
      <a class="btn primary" href="/settings?tab=cloud" use:link>Set up the cloud account</a>
    {:else}
      <p class="muted">An admin needs to connect the Zeekr cloud account first.</p>
    {/if}
  </div>
{:else if !s}
  <div class="stack-l">
    <div class="skel" style="height:260px;border-radius:24px"></div>
    <div class="grid-auto">{#each [1, 2, 3] as _}<div class="skel" style="height:160px;border-radius:16px"></div>{/each}</div>
    {#if app.data && !app.data.state}<p class="muted">Waiting for the first status from the car. This can take a minute after setup.</p>{/if}
  </div>
{:else}
  <header class="top">
    <div>
      <div class="eyebrow">{app.data?.vehicle.model || 'Vehicle'}</div>
      <h1 class="h1 wrap-any">{app.data?.vehicle.name}</h1>
      <div class="sub muted wrap-any">{driveText(s)}{place ? ` at ${place.name}` : ''} <span class="faint">-</span> <Fresh reported={app.state?.reported_at} fetched={app.state?.fetched_at} label="Vehicle data" /></div>
    </div>
    <button class="btn icon" aria-label="Refresh from the cloud" title="Ask the cloud for the latest status" onclick={() => app.manualRefresh()}>
      <Icon name="refresh" size={18} />
    </button>
  </header>

  <section class="hero card">
    <div class="hero-text">
      <div class="soc num">{s.battery.soc != null ? Math.round(s.battery.soc) : '--'}<span>%</span></div>
      <div class="range">
        {#if s.battery.range_km != null}<b class="num">{fmtNum(s.battery.range_km)} km</b> estimated range{/if}
      </div>
      <div class="bar" aria-hidden="true">
        <div class="fill" class:charging={s.charging.state === 'charging'} style="width:{s.battery.soc ?? 0}%"></div>
        {#if s.charging.limit != null}<div class="limit" style="left:{s.charging.limit}%" title="Charge limit {s.charging.limit}%"></div>{/if}
      </div>
      <div class="row wrap chips">
        {#if s.charging.state && s.charging.state !== 'unknown'}<span class="pill {charge.tone}"><Icon name={s.charging.state === 'charging' ? 'bolt' : 'plug'} size={14} />{charge.text}</span>{/if}
        {#if s.charging.limit != null}<span class="pill">Limit {s.charging.limit}%</span>{/if}
        {#if s.charging.state === 'charging'}<span class="pill">{s.battery.time_to_full_min != null ? `${fmtMinutes(s.battery.time_to_full_min)} until charged` : 'Calculating charging time...'}</span>{/if}
      </div>
    </div>
    <div class="hero-car">
      <a class="open-car" href="/controls#vehicle" use:link aria-label="Open interactive vehicle controls"><CarHero /><span>Controls ↗</span></a>
    </div>
    <div class="status-strip">
      {#if s.security.locked != null}
        <div class="st {lock.tone}"><Icon name={s.security.locked ? 'lock' : 'unlock'} size={18} /><div title={lock.text}><b>{lock.text}</b>{#if openText}<span>{openText}</span>{/if}</div></div>
      {/if}
      {#if s.climate.interior_temp != null}
        <div class="st"><Icon name="thermo" size={18} /><div><b>{s.climate.interior_temp.toFixed(1)}°</b><span>{s.climate.ac_on ? 'Air conditioning on' : 'Inside'}{s.climate.exterior_temp != null ? `, ${s.climate.exterior_temp.toFixed(0)}° out` : ''}{asOf(s.climate.reported_at, app.now) ? `, ${asOf(s.climate.reported_at, app.now)}` : ''}</span></div></div>
      {/if}
      {#if place || s.location.lat != null || s.location.hidden}
        <div class="st"><Icon name="pin" size={18} /><div title={place?.name ?? ''}><b>{place?.name ?? (s.location.lat != null ? 'Located' : 'Hidden')}</b><span>{fmtAge(app.now - (s.location.reported_at ?? s.location.fetched_at ?? app.now))}</span></div></div>
      {/if}
      {#if tyreText || s.health.odometer != null}
        <div class="st {tyreWarn ? 'crit' : ''}"><Icon name="tyre" size={18} /><div>{#if tyreText}<b>{tyreText}</b>{#if s.health.odometer != null}<span>{fmtNum(s.health.odometer)} km</span>{/if}{:else}<b>{fmtNum(s.health.odometer)} km</b><span>Odometer</span>{/if}</div></div>
      {/if}
    </div>
  </section>

  {#if shortcuts.length}
    <section class="quick" aria-label="Quick actions">
      {#each shortcuts as k}
        {@const d = shortcutDefs[k]}
        <button class="qa" class:on={d.active} disabled={!!busy || !app.canControl} onclick={d.run}>
          <span class="qi"><Icon name={d.icon} size={22} /></span>
          <span class="ql">{d.label}</span>
        </button>
      {/each}
    </section>
  {/if}

  <section class="cards">
    <article class="card security">
      <div class="card-head"><div class="card-title"><Icon name="shield" size={18} />Security</div><Fresh reported={s.security.reported_at} fetched={s.security.fetched_at} compact label="Security" /></div>
      <div class="sec-body">
        <div class="car-top"><CarTop {s} /></div>
        <div class="stack" style="gap:10px">
          {#if s.security.locked != null}<span class="pill {lock.tone}" style="align-self:flex-start"><span class="dot"></span>{lock.text}</span>{/if}
          {#if open.list.length}<ul class="openlist">{#each open.list as o}<li>{o}</li>{/each}</ul>
          {:else if open.complete}<div class="muted small">Doors, boot, frunk and windows closed.</div>{/if}
          {#if s.modes.sentry != null}<div class="small muted"><Icon name="sentry" size={14} class="inline" /> Sentry {s.modes.sentry ? 'on' : 'off'}{autoSentry ? ' - Auto Sentry on' : ''}</div>{/if}
          <a class="small" href="/controls#security" use:link>Security controls</a>
        </div>
      </div>
    </article>

    <article class="card">
      <div class="card-head"><div class="card-title"><Icon name="fan" size={18} />Air Conditioner</div><Fresh reported={s.climate.reported_at} fetched={s.climate.fetched_at} compact label="Air conditioning" /></div>
      {#if s.climate.interior_temp != null || s.climate.exterior_temp != null}
        <div class="grid-2">
          {#if s.climate.interior_temp != null}<div class="kv"><span class="k">Inside{#if asOf(s.climate.reported_at, app.now)} <span class="faint">({asOf(s.climate.reported_at, app.now)})</span>{/if}</span><span class="v">{s.climate.interior_temp.toFixed(1)}<small>°C</small></span></div>{/if}
          {#if s.climate.exterior_temp != null}<div class="kv"><span class="k">Outside</span><span class="v">{s.climate.exterior_temp.toFixed(1)}<small>°C</small></span></div>{/if}
        </div>
        <div class="divider"></div>
      {/if}
      <div class="row wrap">
        {#if s.climate.ac_on != null}<span class="pill {s.climate.ac_on ? 'accent' : ''}">{s.climate.ac_on ? 'Running' : 'Off'}</span>{/if}
        {#if s.climate.steering_heat}<span class="pill accent">Wheel heat on</span>{/if}
        {#if s.schedules.travel_plan.active}<span class="pill info">Departure set {fmtDateTime(s.schedules.travel_plan.scheduled_at)}</span>{/if}
        {#if nextPre}<a class="pill info" href="/controls#schedules" use:link><Icon name="calendar" size={13} />{nextPre.skip ? 'Next schedule skipped' : `${nextPre.temp}° ready ${fmtDateTime(nextPre.ready)}`}</a>{/if}
      </div>
    </article>

    <article class="card">
      <div class="card-head"><div class="card-title"><Icon name="bolt" size={18} />Charging</div><Fresh reported={s.charging.reported_at} fetched={s.charging.fetched_at} compact label="Charging" /></div>
      <div class="grid-2">
        {#if s.charging.state === 'charging' && s.charging.power_kw != null}<div class="kv"><span class="k">Power</span><span class="v">{s.charging.power_kw.toFixed(1)}<small>kW</small></span></div>{/if}
        {#if s.charging.limit != null}<div class="kv"><span class="k">Limit</span><span class="v">{s.charging.limit}<small>%</small></span></div>{/if}
        {#if s.schedules.charge_plan.active != null}<div class="kv"><span class="k">Schedule</span><span class="v small-v">{s.schedules.charge_plan.active ? `${s.schedules.charge_plan.start}-${s.schedules.charge_plan.end}` : 'Off'}</span></div>{/if}
        {#if s.charging.lid != null}<div class="kv"><span class="k">Charge port</span><span class="v small-v">{s.charging.lid === 'open' ? 'Open' : 'Closed'}</span></div>{/if}
      </div>
      <a class="small more" href="/energy" use:link>Sessions and costs <Icon name="chevron" size={14} /></a>
    </article>

    <article class="card loc">
      <div class="card-head"><div class="card-title"><Icon name="pin" size={18} />Location</div><Fresh reported={s.location.reported_at} fetched={s.location.fetched_at} compact label="Location" /></div>
      {#if s.location.lat != null && s.location.lon != null}
        <MapView height={170} interactive={false} zoom={15} markers={[{ lat: s.location.lat, lon: s.location.lon, kind: 'car' }]} />
        <div class="spread small" style="margin-top:10px"><span class="muted">{place ? `At ${place.name}` : 'Last reported position'}{s.location.trusted === false ? ' (low accuracy)' : ''}</span><a href="/map" use:link>Open map</a></div>
      {:else}
        <div class="empty">{s.location.hidden ? 'Location is hidden for your account.' : 'The car has not reported a position.'}</div>
      {/if}
    </article>

    <article class="card">
      <div class="card-head"><div class="card-title"><Icon name="health" size={18} />Health</div><Fresh reported={s.health.reported_at} fetched={s.health.fetched_at} compact label="Health" /></div>
      <div class="grid-2">
        {#if s.health.odometer != null}<div class="kv"><span class="k">Odometer</span><span class="v">{fmtNum(s.health.odometer)}<small>km</small></span></div>{/if}
        {#if tyreText}<div class="kv"><span class="k">Tyres</span><span class="v small-v">{tyreWarn ? 'Warning' : 'No warnings'}</span></div>{/if}
      </div>
      <a class="small more" href="/health" use:link>Vehicle health <Icon name="chevron" size={14} /></a>
    </article>

    <article class="card">
      <div class="card-head"><div class="card-title"><Icon name="activity" size={18} />Recent activity</div><a class="small" href="/activity" use:link>All</a></div>
      {#if events.length}
        <ul class="feed">
          {#each events as e}
            <li><span class="fi {e.severity}"><Icon name={sevIcon[e.category] ?? 'info'} size={15} /></span><span class="ft" title={e.title}>{e.title}</span><span class="fd faint">{fmtDateTime(e.ts)}</span></li>
          {/each}
        </ul>
      {:else}<div class="faint small">No activity recorded yet.</div>{/if}
    </article>
  </section>
{/if}

<style>
  .onboard { max-width: 520px; margin: 8vh auto; text-align: center; display: flex; flex-direction: column; align-items: center; gap: 10px; }
  .onboard p { margin: 0 0 8px; }
  .top { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 14px; }
  .top > div { min-width: 0; }
  .sub { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 14px; margin-top: 2px; }
  .hero { position: relative; overflow: hidden; padding: 20px; border-radius: var(--radius-l);
    background: radial-gradient(120% 90% at 85% 10%, color-mix(in srgb, var(--accent) 16%, transparent), transparent 60%), var(--surface); }
  .soc { font-size: 64px; font-weight: 700; letter-spacing: -0.05em; line-height: 0.95; }
  .soc span { font-size: 28px; color: var(--text-2); font-weight: 600; margin-left: 2px; }
  .range { margin-top: 6px; color: var(--text-2); font-size: 15px; }
  .range b { color: var(--text); font-weight: 620; }
  .bar { position: relative; height: 8px; border-radius: 4px; background: color-mix(in srgb, var(--accent) 14%, var(--surface-2)); margin: 14px 0 12px; max-width: 360px; }
  .fill { height: 100%; border-radius: 4px; background: var(--accent); transition: width 0.8s var(--ease); }
  .fill.charging { background: linear-gradient(90deg, var(--accent), #7af0d6, var(--accent)); background-size: 200% 100%; animation: flow 2.2s linear infinite; }
  @keyframes flow { to { background-position: -200% 0; } }
  .limit { position: absolute; top: -4px; width: 2px; height: 16px; background: var(--text); opacity: 0.7; border-radius: 1px; }
  .chips { gap: 8px; }
  .open-car { display:block; position:relative; }
  .open-car span {position:absolute;right:10px;bottom:4px;font-size:12px;padding:7px 12px;border-radius:20px;background:var(--surface);color:var(--accent);border:1px solid var(--hairline-strong)}
  .hero-car { margin: 6px -8px 0; }
  .status-strip { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 8px; }
  .st { display: flex; gap: 10px; align-items: center; background: var(--surface-2); border: 1px solid var(--hairline); border-radius: 14px; padding: 10px 12px; min-width: 0; }
  .st :global(.ico) { color: var(--text-3); }
  .st div { display: flex; flex-direction: column; min-width: 0; }
  .st b { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .st span { font-size: 12px; color: var(--text-3); display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
  .st.good :global(.ico) { color: var(--good-text); }
  .st.warn :global(.ico) { color: var(--warning); }
  .st.crit :global(.ico) { color: var(--critical-text); }

  .quick { display: flex; gap: 10px; margin: 16px 0; overflow-x: auto; padding-bottom: 2px; scrollbar-width: none; }
  .qa { flex: 1 1 0; min-width: 64px; display: flex; flex-direction: column; align-items: center; gap: 7px; background: none; border: 0; padding: 0; color: var(--text-2); font-size: 12px; font-weight: 540; }
  .qi { width: 58px; height: 58px; border-radius: 20px; display: grid; place-items: center; background: var(--surface); border: 1px solid var(--hairline); box-shadow: var(--shadow); color: var(--text); transition: transform 0.1s, background 0.2s; }
  .qa:active .qi { transform: scale(0.95); }
  .qa.on .qi { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
  .qa:disabled { opacity: 0.5; }
  .ql { text-align: center; line-height: 1.25; }

  .cards { display: grid; grid-template-columns: 1fr; gap: 14px; }
  .sec-body { display: grid; grid-template-columns: 112px 1fr; gap: 16px; align-items: center; }
  .car-top { height: 210px; }
  .openlist { margin: 0; padding-left: 18px; font-size: 13.5px; color: var(--warning); }
  :global(:root[data-theme='light']) .openlist { color: #8a5a00; }
  .small-v { font-size: 15px; text-transform: capitalize; }
  .more { display: inline-flex; align-items: center; gap: 2px; margin-top: 12px; }
  .empty { padding: 30px 10px; text-align: center; color: var(--text-3); font-size: 13px; border: 1px dashed var(--hairline-strong); border-radius: 12px; }
  .feed { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
  .feed li { display: grid; grid-template-columns: 28px 1fr auto; gap: 10px; align-items: center; font-size: 13.5px; }
  .fi { width: 28px; height: 28px; border-radius: 9px; display: grid; place-items: center; background: var(--surface-2); color: var(--text-2); }
  .fi.warning, .fi.notice { color: var(--warning); }
  .fi.critical { color: var(--critical-text); background: var(--critical-soft); }
  .ft { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .fd { font-size: 12px; white-space: nowrap; }
  :global(.ico.inline) { display: inline; vertical-align: -2px; }

  @media (min-width: 700px) {
    .qa { flex: 0 0 96px; }
    .hero { display: grid; grid-template-columns: minmax(260px, 1fr) 1.3fr; align-items: center; gap: 10px 24px; padding: 26px 28px; }
    .hero-car { margin: 0; }
    .status-strip { grid-column: 1 / -1; grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .soc { font-size: 76px; }
  }
  @media (min-width: 1200px) {
    .cards { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .cards .security { grid-row: span 2; }
    .security .sec-body { grid-template-columns: 1fr; }
    .security .car-top { height: 300px; }
  }
</style>
