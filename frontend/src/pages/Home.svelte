<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import Fresh from '../components/Fresh.svelte';
  import Logo from '../components/Logo.svelte';
  import Seven from '../components/Seven.svelte';
  import MapView from '../components/MapView.svelte';
  import { app } from '../lib/store.svelte';
  import { link } from '../lib/router.svelte';
  import { get } from '../lib/api';
  import { driveText } from '../lib/labels';
  import { asOf, fmtDateTime, fmtNum } from '../lib/format';
  import { zone } from '../lib/zone.svelte';
  import type { EventRow, Place } from '../lib/types';

  const s = $derived(app.s);
  let events = $state<EventRow[]>([]);
  let autoSentry = $state<boolean | null>(null);
  let nextPre = $state<{ ready: number; temp: number; skip: boolean } | null>(null);
  let places = $state<Place[]>([]);

  // Loads when the vehicle is known (it may arrive after this page mounts); answers for another vehicle are dropped.
  $effect(() => {
    const vid = app.vehicleId;
    if (vid == null) return;
    void zone.name; // a new time zone moves the next start
    autoSentry=null;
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

  // Toggle shortcuts follow the car's state. A chosen shortcut always shows; `why` dims it and says why it can not run now.
  const charging = $derived(s?.charging.state === 'charging');
  const shade = $derived(s?.windows.sunshade.open ?? null);
  const shortcutDefs = $derived<Record<string, { label: string; icon: string; cmd: string; run: () => void; active?: boolean; why?: string }>>({
    lock: { label: 'Lock', icon: 'lock', cmd: 'lock', run: () => app.send('lock'), active: s?.security.locked === true },
    climate: {
      label: 'Air conditioner', icon: 'fan', cmd: 'climate', active: s?.climate.ac_on === true,
      why: s?.climate.ac_on == null ? 'The car has not reported whether the air conditioner is on.' : undefined,
      run: () => app.send('climate', s?.climate.ac_on ? { on: false } : { on: true, temp: Number(localStorage.getItem('climateTemp') ?? 22), duration: 15 },
        s?.climate.ac_on ? 'Air conditioning off' : 'Air conditioning on'),
    },
    flash: { label: 'Flash', icon: 'flash', cmd: 'flash', run: () => app.send('flash') },
    sunshade_close: { // the saved key is from when this only closed it
      label: shade == null ? 'Sunshade' : shade ? 'Close sunshade' : 'Open sunshade', icon: 'sun', cmd: shade === false ? 'sunshade_open' : 'sunshade_close', active: shade === true,
      why: shade == null ? 'The car has not reported whether the sunshade is open.' : undefined,
      run: () => app.send(shade ? 'sunshade_close' : 'sunshade_open'),
    },
    steering_heat_on: {
      label: 'Steering heat', icon: 'wheel', cmd: 'steering_heat_on', active: s?.climate.steering_heat === true,
      why: s?.climate.steering_heat == null ? 'The car has not reported whether the steering wheel heat is on.' : undefined,
      run: () => app.send(s?.climate.steering_heat ? 'steering_heat_off' : 'steering_heat_on'),
    },
    charge: {
      label: charging ? 'Stop charge' : 'Charge', icon: 'bolt', cmd: charging ? 'charge_stop' : 'charge_start', active: charging,
      why: charging || s?.charging.plugged === true ? undefined : s?.charging.plugged === false ? 'Plug the car in first.' : 'The car has not reported whether it is plugged in.',
      run: () => app.send(charging ? 'charge_stop' : 'charge_start'),
    },
  });
  // Saved keys with no definition above (such as the removed windows_close) are dropped.
  // Older saved choices used separate start/stop charging shortcuts; both now mean the one charging shortcut.
  const shortcuts = $derived([...new Set((app.prefs.shortcuts.length ? app.prefs.shortcuts : ['lock', 'climate', 'flash'])
    .map((k) => (k === 'charge_start' || k === 'charge_stop' ? 'charge' : k)))]
    .filter((k) => k !== 'none' && shortcutDefs[k] && app.spec(shortcutDefs[k].cmd)?.enabled));
  const busy = $derived(app.busy);

  const sevIcon: Record<string, string> = { security: 'lock', charging: 'bolt', driving: 'car', location: 'pin', command: 'controls', climate: 'fan', health: 'health', battery: 'battery', windows: 'window', system: 'cloud' };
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

  {#key app.vehicleId}
    <Seven {s} {autoSentry} unit={app.tyreUnit} now={app.now} saved={app.data?.vehicle.artwork_colour} colour={app.data?.vehicle.colour || ''}
      available={(id)=>!!app.spec(id)?.enabled}
      blocked={!app.canControl?'View only':busy?'Waiting for the car…':!s||app.data?.vehicle.id!==app.vehicleId?'Waiting for vehicle data':s.driving.state!=='parked'||(s.driving.speed??0)!==0?'Available when parked':''}
      send={async id=>{
        const spec=app.spec(id), vehicle=app.vehicleId;
        if(!spec || !spec.enabled || app.busy || !app.canControl)return;
        if(!spec.sensitive && !await app.confirm(spec.label+'?',spec.note||'Send this command to your car?',spec.label))return;
        if(vehicle===app.vehicleId && app.data?.vehicle.id===vehicle && s?.driving.state==='parked' && (s.driving.speed??0)===0)await app.send(id);
      }}/>
  {/key}

  {#if shortcuts.length}
    <section class="quick" class:two={shortcuts.length > 5} aria-label="Quick actions">
      {#each shortcuts as k}
        {@const d = shortcutDefs[k]}
        <button class="qa" class:on={d.active} class:dim={!!d.why} title={d.why} disabled={!!busy || !app.canControl} onclick={() => (d.why ? app.toast(d.why, 'info') : d.run())}>
          <span class="qi"><Icon name={d.icon} size={22} /></span>
          <span class="ql">{d.label}</span>
        </button>
      {/each}
    </section>
  {/if}

  <section class="cards">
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
        {#if s.climate.steering_heat}<span class="pill accent">Heated steering wheel on</span>{/if}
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
  .quick { display: flex; gap: 10px; margin: 16px 0; overflow-x: auto; padding-bottom: 2px; scrollbar-width: none; }
  .qa { flex: 1 1 0; min-width: 64px; display: flex; flex-direction: column; align-items: center; gap: 7px; background: none; border: 0; padding: 0; color: var(--text-2); font-size: 12px; font-weight: 540; }
  .qi { width: 58px; height: 58px; border-radius: 20px; display: grid; place-items: center; background: var(--surface); border: 1px solid var(--hairline); box-shadow: var(--shadow); color: var(--text); transition: transform 0.1s, background 0.2s; }
  .qa:active .qi { transform: scale(0.95); }
  .qa.on .qi { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
  .qa:disabled, .qa.dim { opacity: 0.5; }
  .ql { text-align: center; line-height: 1.25; }

  .cards { margin-top: 14px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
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

  /* Six tiles do not fit across a phone: two rows of three, so none is hidden past the edge. */
  @media (max-width: 699px) {
    .quick.two { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px 10px; }
  }
  @media (min-width: 700px) {
    .quick { justify-content: safe center; }
    .qa { flex: 0 0 96px; }
    .cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
</style>
