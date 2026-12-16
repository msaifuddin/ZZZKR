<script lang="ts">
  import Seven from '../components/Seven.svelte';
  import Icon from '../components/Icon.svelte';
  import Fresh from '../components/Fresh.svelte';
  import Toggle from '../components/Toggle.svelte';
  import StateToggle from '../components/StateToggle.svelte';
  import Schedules from '../components/Schedules.svelte';
  import { app } from '../lib/store.svelte';
  import { link } from '../lib/router.svelte';
  import { asOf, fmtDateTime, fmtAge, sydneyInput, sydneyToMs } from '../lib/format';
  import type { CommandSpec } from '../lib/types';

  const s = $derived(app.s);
  const busy = $derived(app.busy);
  const off = $derived(busy || !app.canControl);
  // The toggle whose command is still on its way shows "waiting" until the car confirms.
  const pendingFor = (ids: string[]) => busy && !!app.active && ids.includes(app.active.command);

  let temp = $state(Number(localStorage.getItem('climateTemp') ?? 22));
  let duration = $state(15);
  let limitDraft = $state<number | null>(null);
  const limit = $derived(limitDraft ?? s?.charging.limit ?? null);
  let planStart = $state('');
  let planEnd = $state('');
  // Drafts follow the car: when the limit or schedule changes (here or in the official app), they reset to it.
  let seenLimit: number | null | undefined;
  let seenPlan = '';
  $effect(() => {
    const lim = s?.charging.limit;
    if (lim !== seenLimit) { seenLimit = lim; limitDraft = null; }
    const st = s?.schedules.charge_plan.start ?? '', en = s?.schedules.charge_plan.end ?? '';
    if (`${st}|${en}` !== seenPlan) { seenPlan = `${st}|${en}`; planStart = st; planEnd = en; }
  });
  let departAt = $state('');
  let departAc = $state(true);
  let departWheel = $state(false);
  // The departure form starts from the car's current timer (time and options), and follows changes to it,
  // so "Save new time" never resubmits different options by accident.
  let seenTravel = '';
  $effect(() => {
    const tp = s?.schedules.travel_plan;
    const key = tp ? `${tp.active}|${tp.scheduled_at}|${tp.ac}|${tp.steering_heat}` : '';
    if (key === seenTravel) return;
    seenTravel = key;
    if (tp?.active && tp.scheduled_at) departAt = sydneyInput(tp.scheduled_at);
    if (tp?.ac != null) departAc = tp.ac;
    if (tp?.steering_heat != null) departWheel = tp.steering_heat;
  });

  function setTemp(d: number) {
    temp = Math.max(16, Math.min(30, temp + d));
    localStorage.setItem('climateTemp', String(temp));
  }
  function startClimate() {
    localStorage.setItem('climateTemp', String(temp));
    app.send('climate', { on: true, temp, duration }, `Air conditioning on at ${temp}°`);
  }
  function sendDepart() {
    if (!departAt) return app.toast('Pick a departure time first.', 'warn');
    const ms = sydneyToMs(departAt); // the picker shows Sydney time, whatever the browser's time zone
    if (Number.isNaN(ms)) return app.toast('That time does not exist in Sydney (the clocks go forward then). Pick another time.', 'warn');
    if (ms < Date.now() + 5 * 60000) return app.toast('Departure must be at least 5 minutes from now.', 'warn');
    app.send('depart_at', { enabled: true, depart_at_ms: ms, ac: departAc, steering_heat: departWheel }, 'Set departure air conditioning');
  }
  function setPlan(enabled: boolean) {
    if (enabled && (!planStart || !planEnd)) return app.toast('Pick a start and end time first.', 'warn');
    app.send('charge_schedule', { enabled, start: planStart, end: planEnd }, enabled ? `Charging schedule ${planStart}-${planEnd}` : 'Charging schedule off');
  }
  const chargeOn = $derived(s?.charging.state === 'charging' ? true : s?.charging.state == null || s.charging.state === 'unknown' ? null : false);

  const visible = (id: string) => app.spec(id)?.enabled;
  const groupsOf = (g: string) => app.catalog.filter((c) => c.group === g && c.enabled);

  function hist(c: CommandSpec | undefined) {
    if (!c?.history) return '';
    const h = c.history;
    if (h.verified_count) return `Confirmed ${h.verified_count}x on this car`;
    return `Last: ${h.last_status.replace('_', ' ')} ${fmtAge(app.now - h.last_at)}`;
  }
</script>

{#snippet badge(id: string)}
  {@const c = app.spec(id)}
  {#if c?.history}<span class="hist">{hist(c)}</span>{/if}
{/snippet}

<header class="page-head">
  <div>
    <h1 class="h1">Controls</h1>
    <p class="muted small">Commands go through the Zeekr cloud. Each one shows when it was sent, accepted and confirmed by the car.</p>
  </div>
  {#if s}<Fresh reported={app.state?.reported_at} fetched={app.state?.fetched_at} label="Vehicle data" />{/if}
</header>

{#if !app.canControl}
  <div class="card note"><Icon name="info" size={18} />Your account can view the car but not send commands. Ask an admin for operator access.</div>
{/if}

{#key app.vehicleId}
  <Seven {s} unit={app.tyreUnit} now={app.now} saved={app.data?.vehicle.artwork_colour} colour={app.data?.vehicle.colour || ''}
    available={(id)=>!!visible(id)}
    blocked={!app.canControl?'View only':busy?'Waiting for the car…':!s||app.data?.vehicle.id!==app.vehicleId?'Waiting for vehicle data':s.driving.state!=='parked'||(s.driving.speed??0)!==0?'Available when parked':''}
    send={async id=>{
      const spec=app.spec(id), vehicle=app.vehicleId;
      if(!spec || !spec.enabled || app.busy || !app.canControl)return;
      if(!spec.sensitive && !await app.confirm(spec.label+'?',spec.note||'Send this command to your car?',spec.label))return;
      if(vehicle===app.vehicleId && s?.driving.state==='parked')await app.send(id);
    }}/>
{/key}

<div class="groups">
  <section class="card" id="security">
    <div class="card-head"><div class="card-title"><Icon name="shield" size={18} />Security</div>
      {#if s?.security.locked != null}<span class="pill {s.security.locked ? 'good' : 'warn'}"><span class="dot"></span>{s.security.locked ? 'Locked' : 'Unlocked'}</span>{/if}
    </div>
    {#if s?.security.locked != null}
      <div class="line first">
        <div><div class="lt">Central locking {@render badge('lock')}</div><div class="ls">{s.security.locked ? 'Locked' : 'Unlocked'}. Unlocking asks for confirmation.</div></div>
        <StateToggle on={s.security.locked} label="Central locking" pending={pendingFor(['lock', 'unlock'])}
          disabled={off || !visible(s.security.locked ? 'unlock' : 'lock')} onturn={(v) => app.send(v ? 'lock' : 'unlock')} />
      </div>
    {/if}
    <div class="btn-row">
      {#if visible('flash')}<button class="btn" disabled={off} onclick={() => app.send('flash')}><Icon name="flash" size={18} />Flash lights</button>{/if}
      {#if visible('honk')}<button class="btn" disabled={off} onclick={() => app.send('honk')}><Icon name="horn" size={18} />Horn + lights</button>{/if}
    </div>
    {#if s?.modes.sentry != null && visible('sentry_on')}
      <div class="line">
        <div><div class="lt">Sentry mode {@render badge('sentry_on')}</div>
          <div class="ls">{s.modes.sentry ? 'On' : 'Off'}. <a href="/settings?tab=automations" use:link>Auto Sentry</a> can switch it for you.</div></div>
        <StateToggle on={s.modes.sentry} label="Sentry mode" pending={pendingFor(['sentry_on', 'sentry_off'])} disabled={off}
          onturn={(v) => app.send(v ? 'sentry_on' : 'sentry_off')} />
      </div>
    {/if}
  </section>

  <section class="card" id="climate">
    <div class="card-head"><div class="card-title"><Icon name="fan" size={18} />Air Conditioner</div>
      {#if s?.climate.ac_on != null}<span class="pill {s.climate.ac_on ? 'accent' : ''}">{s.climate.ac_on ? 'Running' : 'Off'}</span>{/if}
    </div>
    <div class="climate">
      <div class="temp-ctl">
        <button class="btn icon" aria-label="Cooler" onclick={() => setTemp(-1)}>-</button>
        <div class="temp num">{temp}<span>°C</span></div>
        <button class="btn icon" aria-label="Warmer" onclick={() => setTemp(1)}>+</button>
      </div>
      {#if s?.climate.interior_temp != null}<div class="inside small muted">Inside{asOf(s.climate.reported_at, app.now) ? '' : ' now'}: <b>{s.climate.interior_temp.toFixed(1)}°C</b>{#if asOf(s.climate.reported_at, app.now)} ({asOf(s.climate.reported_at, app.now)}, the car is asleep){/if}</div>{/if}
      <div class="row dur">
        <span class="small muted">Run for</span>
        {#each [5, 10, 15] as d}<button class="chip" class:on={duration === d} onclick={() => (duration = d)}>{d} min</button>{/each}
      </div>
    </div>
    {#if s?.climate.ac_on != null}
      <div class="line">
        <div><div class="lt">Air conditioning {@render badge('climate')}</div><div class="ls">{s.climate.ac_on ? 'Running' : `Turns on at ${temp}°C for ${duration} min`}</div></div>
        <StateToggle on={s.climate.ac_on} label="Air conditioning" pending={pendingFor(['climate'])} disabled={off || !visible('climate')}
          onturn={(v) => (v ? startClimate() : app.send('climate', { on: false }, 'Air conditioning off'))} />
      </div>
    {/if}
    {#if s?.climate.steering_heat != null}
      <div class="line">
        <div><div class="lt">Heated steering wheel {@render badge('steering_heat_on')}</div><div class="ls">{s.climate.steering_heat ? 'On' : 'Off'}</div></div>
        <StateToggle on={s.climate.steering_heat} label="Heated steering wheel" pending={pendingFor(['steering_heat_on', 'steering_heat_off'])}
          disabled={off || !visible(s.climate.steering_heat ? 'steering_heat_off' : 'steering_heat_on')} onturn={(v) => app.send(v ? 'steering_heat_on' : 'steering_heat_off')} />
      </div>
    {/if}
  </section>

  <Schedules />

  <section class="card" id="depart">
    <div class="card-head"><div class="card-title"><Icon name="clock" size={18} />Departure air conditioning (car timer)</div>
      {#if s?.schedules.travel_plan.active != null}<span class="pill {s.schedules.travel_plan.active ? 'info' : ''}">{s.schedules.travel_plan.active ? `Set for ${fmtDateTime(s.schedules.travel_plan.scheduled_at)}` : 'Not set'}</span>{/if}
    </div>
    <p class="small muted" style="margin-top:0">The car's own departure timer gets the cabin ready by this time.</p>
    <div class="field"><label for="dep">Ready at (Sydney time)</label><input id="dep" class="input" type="datetime-local" bind:value={departAt} /></div>
    <div class="line"><div class="lt">Include air conditioning</div><Toggle bind:checked={departAc} label="Include air conditioning" /></div>
    <div class="line"><div class="lt">Include steering wheel heat</div><Toggle bind:checked={departWheel} label="Include steering wheel heat" /></div>
    {#if s?.schedules.travel_plan.active != null}
      <div class="line">
        <div><div class="lt">Departure timer {@render badge('depart_at')}</div><div class="ls">{s.schedules.travel_plan.active ? 'On. Change the time above and save to move it.' : 'Uses the time and options above.'}</div></div>
        <StateToggle on={s.schedules.travel_plan.active} label="Departure timer" pending={pendingFor(['depart_at'])} disabled={off || !visible('depart_at')}
          onturn={(v) => (v ? sendDepart() : app.send('depart_at', { enabled: false }, 'Departure timer off'))} />
      </div>
    {/if}
    {#if s?.schedules.travel_plan.active}<button class="btn sm save" disabled={off || !departAt} onclick={sendDepart}>Save new time</button>{/if}
  </section>

  <section class="card" id="windows">
    <div class="card-head"><div class="card-title"><Icon name="window" size={18} />Windows and sunshade</div>
      <Fresh reported={s?.windows.reported_at} fetched={s?.windows.fetched_at} compact label="Windows" />
    </div>
    {#if s?.windows.any_open != null}
      <div class="line">
        <div><div class="lt">Windows open</div><div class="ls">{s.windows.any_open ? 'At least one open' : 'All closed'}</div></div>
        <StateToggle on={s.windows.any_open} label="Windows open" pending={pendingFor(['windows_open', 'windows_close'])}
          disabled={off || (s.windows.any_open ? !visible('windows_close') : !visible('windows_open'))} onturn={(v) => app.send(v ? 'windows_open' : 'windows_close')} />
      </div>
    {/if}
    {#if s?.windows.sunshade.open != null}
      <div class="line">
        <div><div class="lt">Sunshade open</div><div class="ls">{s.windows.sunshade.open ? `Open${s.windows.sunshade.position != null ? ` ${s.windows.sunshade.position}%` : ''}` : 'Closed'}</div></div>
        <StateToggle on={s.windows.sunshade.open} label="Sunshade open" pending={pendingFor(['sunshade_open', 'sunshade_close'])}
          disabled={off || (s.windows.sunshade.open ? !visible('sunshade_close') : !visible('sunshade_open'))} onturn={(v) => app.send(v ? 'sunshade_open' : 'sunshade_close')} />
      </div>
    {/if}
  </section>

  <section class="card" id="openings">
    <div class="card-head"><div class="card-title"><Icon name="boot" size={18} />Boot, frunk and charge port</div></div>
    {#each groupsOf('openings').filter((c) => !c.id.startsWith('charge_lid')) as c}
      <div class="line">
        <div><div class="lt">{c.label} {@render badge(c.id)}</div>{#if c.note}<div class="ls">{c.note}</div>{/if}</div>
        <button class="btn sm" disabled={off} onclick={() => app.send(c.id)}>Release</button>
      </div>
    {/each}
    {#if s?.charging.lid != null && (visible('charge_lid_open') || visible('charge_lid_close'))}
      {@const lidOpen = s.charging.lid === 'open'}
      <div class="line">
        <div><div class="lt">Charge port open {@render badge('charge_lid_open')}</div>
          <div class="ls">{lidOpen ? 'Open' : 'Closed'}</div></div>
        <StateToggle on={lidOpen} label="Charge port open" pending={pendingFor(['charge_lid_open', 'charge_lid_close'])}
          disabled={off || (lidOpen ? !visible('charge_lid_close') : !visible('charge_lid_open'))} onturn={(v) => app.send(v ? 'charge_lid_open' : 'charge_lid_close')} />
      </div>
    {/if}
  </section>

  <section class="card" id="charging">
    <div class="card-head"><div class="card-title"><Icon name="bolt" size={18} />Charging</div>
      {#if s?.charging.state && s.charging.state !== 'unknown'}<span class="pill {s.charging.state === 'charging' ? 'info' : ''}">{s.charging.state}</span>{/if}
    </div>
    {#if chargeOn != null}
      <div class="line first">
        <div><div class="lt">Charging {@render badge('charge_start')}</div><div class="ls">{s?.charging.plugged === false ? 'Plug in the cable to start charging.' : chargeOn ? 'Charging now' : 'Not charging'}</div></div>
        <StateToggle on={chargeOn} label="Charging" pending={pendingFor(['charge_start', 'charge_stop'])}
          disabled={off || (chargeOn ? !visible('charge_stop') : !visible('charge_start') || s?.charging.plugged === false)} onturn={(v) => app.send(v ? 'charge_start' : 'charge_stop')} />
      </div>
    {/if}
    {#if s?.battery.calibration_needed}<div class="hint warnhint">The car has asked for a full charge to 100% to calibrate the battery. Charge it fully when you can.</div>{/if}
    {#if s?.charging.limit != null}
      <div class="sub-h">Charge limit <span class="faint small">currently {s.charging.limit}%</span></div>
      <div class="limit">
        <input type="range" min="50" max="100" step="5" value={limit ?? 80} oninput={(e) => (limitDraft = +(e.target as HTMLInputElement).value)} aria-label="Charge limit" />
        <b class="num">{limit}%</b>
        <button class="btn sm" disabled={off || limit === s.charging.limit} onclick={() => app.send('charge_limit', { limit }, `Set limit to ${limit}%`)}>Set</button>
      </div>
    {/if}
    {#if s?.schedules.charge_plan.active != null}
      <div class="line">
        <div><div class="lt">Scheduled charging {@render badge('charge_schedule')}</div><div class="ls">{s.schedules.charge_plan.active ? `On, ${s.schedules.charge_plan.start}-${s.schedules.charge_plan.end}` : 'Off'}</div></div>
        <StateToggle on={s.schedules.charge_plan.active} label="Scheduled charging" pending={pendingFor(['charge_schedule'])} disabled={off || !visible('charge_schedule')}
          onturn={setPlan} />
      </div>
    {/if}
    <div class="sched">
      <div class="field"><label for="ps">Start</label><input id="ps" class="input" type="time" bind:value={planStart} /></div>
      <div class="field"><label for="pe">End</label><input id="pe" class="input" type="time" bind:value={planEnd} /></div>
    </div>
    {#if s?.schedules.charge_plan.active && (planStart !== s.schedules.charge_plan.start || planEnd !== s.schedules.charge_plan.end)}
      <button class="btn sm save" disabled={off || !planStart || !planEnd} onclick={() => setPlan(true)}>Save new times</button>
    {/if}
    <a class="small" href="/energy" use:link>Charging history and costs</a>
  </section>
</div>


<style>
  .warnhint { color: var(--warning); }
  .page-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-bottom: 16px; }
  .page-head p { margin: 4px 0 0; max-width: 620px; }
  .note { display: flex; gap: 10px; align-items: center; margin-bottom: 14px; color: var(--text-2); }
  .groups { display: grid; grid-template-columns: 1fr; gap: 14px; }
  @media (min-width: 900px) { .groups { grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; } }
  @media (min-width: 1400px) { .groups { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
  .btn-row { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 12px; }
  .btn-row .btn { flex: 1; }
  .hist { font-size: 11.5px; color: var(--text-3); font-weight: 500; }
  .line { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px 0; border-top: 1px solid var(--hairline); margin-top: 12px; }
  .line + .line { margin-top: 0; }
  .line.first { border-top: 0; margin-top: 0; padding-top: 4px; }
  .line > div:first-child { min-width: 0; }
  .save { margin-top: 10px; }
  .lt { font-weight: 560; font-size: 14px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .ls { font-size: 12.5px; color: var(--text-3); margin-top: 2px; }
  .climate { display: flex; flex-direction: column; align-items: center; }
  .temp-ctl { display: flex; align-items: center; gap: 22px; margin: 4px 0; }
  .temp-ctl .btn { width: 48px; height: 48px; border-radius: 50%; font-size: 22px; }
  .temp { font-size: 52px; font-weight: 680; letter-spacing: -0.04em; min-width: 120px; text-align: center; }
  .temp span { font-size: 20px; color: var(--text-2); font-weight: 560; }
  .inside { margin-bottom: 10px; }
  .dur { gap: 6px; }
  .chip { height: 32px; padding: 0 12px; border-radius: 10px; border: 1px solid var(--hairline-strong); background: var(--surface-2); font-size: 13px; font-weight: 560; }
  .chip.on { background: var(--accent); color: var(--accent-ink); border-color: transparent; }
  .chip:disabled { opacity: 0.5; }
  .sub-h { font-size: 13px; font-weight: 600; margin: 16px 0 8px; display: flex; gap: 8px; align-items: center; }
  .limit { display: flex; align-items: center; gap: 12px; }
  .limit input { flex: 1; accent-color: var(--accent); height: 28px; }
  .limit b { min-width: 46px; text-align: right; font-size: 17px; }
  .sched { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  #charging > a { display: inline-block; margin-top: 12px; }
</style>
