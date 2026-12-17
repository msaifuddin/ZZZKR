<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import Fresh from '../components/Fresh.svelte';
  import Segmented from '../components/Segmented.svelte';
  import LineChart from '../components/LineChart.svelte';
  import BarChart from '../components/BarChart.svelte';
  import BatteryRing from '../components/BatteryRing.svelte';
  import { app } from '../lib/store.svelte';
  import { get, patch } from '../lib/api';
  import { fmtAUD, fmtDate, fmtDateTime, fmtDuration, fmtNum, fmtTime } from '../lib/format';
  import { zone } from '../lib/zone.svelte';
  import type { ChargeSession } from '../lib/types';

  let range = $state('30d');
  let soc = $state<number[][]>([]);
  let rangeKm = $state<number[][]>([]);
  let days = $state<{ date: string; distance_km: number; drive_kwh: number; charge_kwh: number; cost: number }[]>([]);
  let sessions = $state<ChargeSession[]>([]);
  let summary = $state<any>(null);
  let trips = $state<any>(null);
  // Distance from the car's own odometer: exact, and available on every account.
  let odo = $state<{ km: number; from_ts: number; to_ts: number } | null>(null);
  // Trip-based figures only for accounts Zeekr gives the trip log to; otherwise they would be estimates.
  const tripsOn = $derived(app.data?.trips_available === true);
  let loading = $state(true);
  let editing = $state<ChargeSession | null>(null);
  // A number box gives a number, or null/'' when empty.
  let editCost = $state<string | number | null>('');
  let editCostOriginal = '';
  let editNotes = $state('');

  const s = $derived(app.s);

  let loadError = $state('');
  let loadSeq = 0;
  async function load() {
    if (app.vehicleId == null) return;
    const seq = ++loadSeq; // only the latest request may update the page
    loading = true;
    loadError = '';
    const v = app.vehicleId;
    try {
      const [t, d, cs, tr] = await Promise.all([
        get(`/api/vehicles/${v}/trends?fields=soc,range_km&range=${range}&points=300`),
        get(`/api/vehicles/${v}/energy/daily?range=${range}`),
        get(`/api/vehicles/${v}/charging/sessions?range=${range}`),
        tripsOn ? get(`/api/vehicles/${v}/trips?range=${range}`) : Promise.resolve({ summary: null }),
      ]);
      if (seq !== loadSeq) return;
      soc = t.series.soc;
      rangeKm = t.series.range_km;
      days = d.days;
      odo = d.odometer ?? null;
      sessions = cs.sessions;
      summary = cs.summary;
      trips = tr.summary;
    } catch (e) {
      if (seq !== loadSeq) return;
      loadError = (e as Error).message;
    }
    loading = false;
  }
  $effect(() => {
    void range;
    void app.vehicleId;
    void tripsOn;
    void zone.name; // daily totals are grouped by local date
    load();
  });

  // A phone can not fit 90 or 365 daily bar pairs: group by calendar week (Monday start),
  // then by month, when columns would be narrower than ~10 px. The title says which.
  let chartW = $state(600);
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const weekStart = (date: string) => {
    const d = new Date(date + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return d.toISOString().slice(0, 10);
  };
  function groupBy(kind: 'day' | 'week' | 'month') {
    const out: { key: string; label: string; drive: number; charge: number }[] = [];
    const years = new Set(days.map((d) => d.date.slice(0, 4)));
    for (const d of days) {
      const key = kind === 'day' ? d.date : kind === 'week' ? weekStart(d.date) : d.date.slice(0, 7);
      if (out[out.length - 1]?.key !== key) {
        const label = kind === 'month'
          ? MONTHS[+key.slice(5, 7) - 1] + (years.size > 1 ? ` ${key.slice(2, 4)}` : '')
          : key.slice(8, 10) + '/' + key.slice(5, 7);
        out.push({ key, label, drive: 0, charge: 0 });
      }
      out[out.length - 1].drive += d.drive_kwh;
      out[out.length - 1].charge += d.charge_kwh;
    }
    return out;
  }
  const bucket = $derived.by((): 'day' | 'week' | 'month' => {
    const room = Math.max(1, chartW - 44); // minus the chart's own axis padding
    if (!days.length || room / days.length >= 10) return 'day';
    return room / groupBy('week').length >= 10 ? 'week' : 'month';
  });
  const grouped = $derived(groupBy(bucket));
  const labels = $derived(grouped.map((g) => g.label));
  const costPerKm = $derived(summary && odo?.km ? summary.cost / odo.km : null);

  function openEdit(cs: ChargeSession) {
    editing = cs;
    editCost = cs.cost != null ? String(cs.cost) : '';
    editCostOriginal = editCost;
    editNotes = cs.notes;
  }
  async function saveEdit() {
    if (!editing) return;
    try {
      const body: any = { notes: editNotes };
      // Only send the cost if it was changed; resending the estimate would mark it
      // as entered by hand and stop it being recalculated later. Clearing a hand-entered
      // cost goes back to the tariff estimate.
      const typed = editCost == null ? '' : String(editCost).trim();
      if (typed !== '' && Number(typed) !== Number(editCostOriginal || NaN)) body.cost = Number(typed);
      else if (typed === '' && editing.cost_source === 'manual') body.reset_cost = true;
      await patch(`/api/charging/sessions/${editing.id}`, body);
      editing = null;
      app.toast('Session updated.', 'good');
      load();
    } catch (e) {
      app.toast((e as Error).message, 'crit');
    }
  }
</script>

<header class="page-head">
  <div><h1 class="h1">Energy</h1><p class="muted small">Battery, charging sessions and costs. Figures marked "est." are estimates.</p></div>
  <Segmented bind:value={range} options={[{ value: '7d', label: '7 days' }, { value: '30d', label: '30 days' }, { value: '90d', label: '90 days' }, { value: '1y', label: '1 year' }]} />
</header>

{#if loadError}
  <section class="card load-err" role="alert"><span>Could not load energy history: {loadError}</span><button class="btn sm" onclick={load}>Try again</button></section>
{/if}
<div class="layout">
  <section class="card now">
    <div class="card-head"><div class="card-title"><Icon name="battery" size={18} />Right now</div>
      {#if s}<Fresh reported={s.charging.reported_at} fetched={s.charging.fetched_at} compact label="Charging" />{/if}</div>
    {#if s}
      <div class="now-body">
        <BatteryRing soc={s.battery.soc} limit={s.charging.limit} charging={s.charging.state === 'charging'} />
        <div class="grid-2 now-kv">
          {#if s.battery.range_km != null}<div class="kv"><span class="k">Range</span><span class="v">{fmtNum(s.battery.range_km)}<small>km</small></span></div>{/if}
          {#if s.charging.state === 'charging' && s.charging.power_kw != null}<div class="kv"><span class="k">Power</span><span class="v">{s.charging.power_kw.toFixed(1)}<small>kW</small></span></div>{/if}
          {#if s.charging.state === 'charging' && s.charging.voltage && s.charging.current && s.charging.fetched_at != null && app.now - s.charging.fetched_at < 900}<div class="kv"><span class="k">Voltage / current</span><span class="v">{Math.round(s.charging.voltage)}<small>V</small> {s.charging.current.toFixed(0)}<small>A</small></span></div>{/if}
          {#if s.battery.avg_consumption != null}<div class="kv"><span class="k">Average use</span><span class="v">{s.battery.avg_consumption.toFixed(1)}<small>kWh/100 km</small></span></div>{/if}
          {#if s.schedules.charge_plan.active != null}<div class="kv"><span class="k">Schedule</span><span class="v sm">{s.schedules.charge_plan.active ? `${s.schedules.charge_plan.start} - ${s.schedules.charge_plan.end}` : 'Off'}</span></div>{/if}
        </div>
      </div>
      {#if s.battery.calibration_needed}<p class="hint" style="color:var(--warning);text-align:center">The car has asked for a full charge to 100% to calibrate the battery.</p>{/if}
    {/if}
  </section>

  <section class="tiles" class:three={!tripsOn}>
    {#if summary?.count && summary.grid_count === summary.count}
      <div class="card tile"><span class="k">Energy from supply</span><span class="v num">{fmtNum(summary.grid_kwh, 0)}<small>kWh</small></span><span class="d">measured, {summary.count} sessions{summary.dc_count ? `, ${summary.dc_count} DC` : ''}</span></div>
    {:else}
      <div class="card tile"><span class="k">Energy added <span class="est">est.</span></span><span class="v num">{summary ? fmtNum(summary.energy_kwh, 0) : '--'}<small>kWh</small></span><span class="d">{summary?.count ?? 0} sessions{summary?.dc_count ? `, ${summary.dc_count} DC` : ''}, from battery % change</span></div>
    {/if}
    <div class="card tile"><span class="k">Charging cost <span class="est">est.</span></span><span class="v num">{summary ? fmtAUD(summary.cost) : '--'}</span><span class="d">{summary?.cost_missing ? `${summary.cost_missing} session${summary.cost_missing > 1 ? 's' : ''} without a cost` : costPerKm != null ? `about ${fmtAUD(costPerKm * 100)} per 100 km` : 'from your tariffs'}</span></div>
    {#if tripsOn}
      <div class="card tile"><span class="k">Driving efficiency</span><span class="v num">{trips?.efficiency_kwh_100km != null ? trips.efficiency_kwh_100km.toFixed(1) : '--'}<small>kWh/100 km</small></span><span class="d">{odo ? `${fmtNum(odo.km)} km driven` : ''}</span></div>
      <div class="card tile"><span class="k">Regenerated</span><span class="v num">{trips ? fmtNum(trips.regen_kwh, 0) : '--'}<small>kWh</small></span><span class="d">from the trip log</span></div>
    {:else}
      <div class="card tile"><span class="k">Distance driven</span><span class="v num">{odo ? fmtNum(odo.km) : '--'}<small>km</small></span><span class="d">from the car's odometer</span></div>
    {/if}
  </section>

  <section class="card">
    <div class="card-head"><div class="card-title">Battery level</div><span class="faint small">State of charge, %</span></div>
    <LineChart series={[{ name: 'Battery', color: 'var(--series-1)', points: soc, unit: '%' }]} yMin={0} yMax={100} height={220} />
  </section>

  <section class="card wide">
    <div class="card-head"><div class="card-title">{bucket === 'day' ? 'Daily' : bucket === 'week' ? 'Weekly' : 'Monthly'} {tripsOn ? 'energy' : 'charging'}</div><span class="faint small">kWh per {bucket}, est.</span></div>
    <div bind:clientWidth={chartW}>
      {#if tripsOn}
        <BarChart {labels} height={200}
          series={[{ name: 'Used driving', color: 'var(--series-1)', unit: 'kWh' }, { name: 'Added charging', color: 'var(--series-3)', unit: 'kWh' }]}
          values={[grouped.map((g) => g.drive), grouped.map((g) => g.charge)]} />
      {:else}
        <BarChart {labels} height={200} series={[{ name: 'Added charging', color: 'var(--series-3)', unit: 'kWh' }]} values={[grouped.map((g) => g.charge)]} />
      {/if}
    </div>
  </section>

  <section class="card wide">
    <div class="card-head"><div class="card-title">Estimated range</div><span class="faint small">km, as reported by the car</span></div>
    <LineChart series={[{ name: 'Range', color: 'var(--series-3)', points: rangeKm, unit: 'km' }]} height={180} />
  </section>

  <section class="card wide">
    <div class="card-head"><div class="card-title"><Icon name="plug" size={18} />Charging sessions</div><a class="small" href="/api/vehicles/{app.vehicleId}/export/charging.csv?range={range}">Export CSV</a></div>
    {#if loading}<div class="skel" style="height:120px"></div>
    {:else if !sessions.length}<div class="faint small">No charging sessions in this period.</div>
    {:else}
      <div class="sessions">
        {#each sessions as cs}
          <button class="sess" onclick={() => openEdit(cs)}>
            <div class="s-ic {cs.charge_type === 'DC' ? 'dc' : ''}"><Icon name={cs.charge_type === 'DC' ? 'bolt' : 'plug'} size={18} /></div>
            <div class="s-main">
              <div class="s-t">{cs.place_name || 'Unknown location'} <span class="pill tiny">{cs.charge_type}</span>
                {#if cs.status === 'interrupted'}<span class="pill warn tiny">Stopped early</span>{:else if cs.status === 'schedule_end'}<span class="pill tiny">Schedule ended</span>{/if}
                {#if cs.status === 'active'}<span class="pill info tiny">In progress</span>{/if}</div>
              <div class="s-d faint">{fmtDate(cs.started_at)} {fmtTime(cs.started_at)}{cs.ended_at && cs.status !== 'active' ? ` - ${fmtDuration(cs.ended_at - cs.started_at)}` : ''}</div>
            </div>
            <div class="s-soc num">{cs.start_soc != null ? Math.round(cs.start_soc) : '--'}% <Icon name="chevron" size={12} /> {cs.end_soc != null ? Math.round(cs.end_soc) : '--'}%</div>
            <div class="s-e num"><b>{cs.energy_kwh != null ? cs.energy_kwh.toFixed(1) : '--'}</b> kWh<span class="faint" title="Into the battery: estimated from the change in battery % and the battery size in Settings > Vehicle">{cs.energy_source === 'manual' ? 'entered' : 'est.'}</span>
              {#if cs.grid_kwh}<span class="faint sup" title="Drawn from the supply: the charging power the car reports at its charging inlet, and the efficiency into the battery">{cs.grid_kwh.toFixed(1)} from supply{cs.energy_kwh && cs.energy_source !== 'manual' ? ` · ${Math.round((cs.energy_kwh / cs.grid_kwh) * 100)}%` : ''}</span>{/if}</div>
            <div class="s-c num"><b>{fmtAUD(cs.cost)}</b><span class="faint">{cs.cost_source === 'manual' ? 'entered' : cs.cost_source === 'tariff_estimate' ? 'est.' : ''}</span></div>
          </button>
        {/each}
      </div>
    {/if}
  </section>
</div>

{#if editing}
  <div class="scrim" role="presentation" onclick={() => (editing = null)}></div>
  <div class="dialog card" role="dialog" aria-modal="true" aria-label="Edit session">
    <h2 class="h2">Charging session</h2>
    <p class="small muted">{editing.place_name || 'Unknown location'} - {fmtDateTime(editing.started_at)}<br />
      Estimated from battery level change ({editing.start_soc}% to {editing.end_soc}%) and battery capacity. Peak {editing.max_power_kw?.toFixed(1) ?? '--'} kW.</p>
    <div class="field"><label for="ec">Actual cost (AUD)</label><input id="ec" class="input" type="number" min="0" step="0.01" bind:value={editCost} placeholder="Leave as estimate" />
      {#if editing.cost_source === 'manual'}<span class="hint">Clear the box to go back to the tariff estimate.</span>{/if}</div>
    <div class="field" style="margin-top:10px"><label for="en">Notes</label><input id="en" class="input" bind:value={editNotes} maxlength="500" placeholder="Network, receipt, etc." /></div>
    <div class="row" style="margin-top:16px;justify-content:flex-end"><button class="btn" onclick={() => (editing = null)}>Cancel</button><button class="btn primary" disabled={!app.canControl} onclick={saveEdit}>Save</button></div>
  </div>
{/if}

<style>
  .load-err { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; overflow-wrap: anywhere; }
  .page-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; margin-bottom: 16px; flex-wrap: wrap; }
  .page-head p { margin: 4px 0 0; }
  .layout { display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr); }
  .now-body { display: flex; gap: 18px; align-items: center; flex-wrap: wrap; justify-content: center; }
  .now-kv { flex: 1; min-width: 240px; gap: 14px; }
  .v.sm { font-size: 15px; }
  .tiles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .tiles.three > .tile:last-child { grid-column: 1 / -1; }
  .tile { display: flex; flex-direction: column; gap: 3px; padding: 14px; }
  .tile .k { font-size: 12.5px; color: var(--text-3); }
  .tile .v { font-size: 24px; font-weight: 650; letter-spacing: -0.02em; }
  .tile .v small { font-size: 12.5px; color: var(--text-2); font-weight: 500; margin-left: 3px; }
  .tile .d { font-size: 12px; color: var(--text-3); }
  .tile .est { font-size: 10.5px; color: var(--text-3); font-weight: 500; }
  .sessions { display: flex; flex-direction: column; }
  .sess { display: grid; grid-template-columns: 38px 1fr auto; grid-template-areas: 'ic main cost' 'ic soc e'; gap: 2px 12px; align-items: center; text-align: left;
    background: none; border: 0; border-bottom: 1px solid var(--hairline); padding: 12px 4px; border-radius: 0; }
  .sess:hover { background: var(--surface-2); }
  .s-ic { grid-area: ic; width: 38px; height: 38px; border-radius: 12px; display: grid; place-items: center; background: var(--surface-2); color: var(--series-3); }
  .s-ic.dc { color: var(--series-2); }
  .s-main { grid-area: main; min-width: 0; }
  .s-t { font-weight: 580; font-size: 14px; display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .s-d { font-size: 12.5px; }
  .s-soc { grid-area: soc; font-size: 12.5px; color: var(--text-2); display: flex; align-items: center; gap: 2px; }
  .s-e { grid-area: e; font-size: 12.5px; color: var(--text-2); text-align: right; }
  .s-c { grid-area: cost; text-align: right; }
  .s-e span, .s-c span { margin-left: 4px; font-size: 11px; }
  .s-e .sup { display: block; margin-left: 0; }
  .pill.tiny { height: 19px; font-size: 10.5px; padding: 0 6px; }
  .scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.5); z-index: 50; }
  .dialog { position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(440px, calc(100vw - 24px)); z-index: 51;
    max-height: calc(100dvh - 24px); overflow-y: auto; overflow-wrap: anywhere; }
  .dialog p { margin: 6px 0 14px; }
  @media (min-width: 700px) {
    .tiles { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .tiles.three { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .tiles.three > .tile:last-child { grid-column: auto; }
    .sess { grid-template-columns: 38px 1fr 120px 130px 100px; grid-template-areas: 'ic main soc e cost'; }
  }
  @media (min-width: 1200px) {
    .layout { grid-template-columns: 420px 1fr; }
    .now { grid-row: span 2; }
    .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .wide { grid-column: 1 / -1; }
  }
</style>
