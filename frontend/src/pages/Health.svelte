<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import Fresh from '../components/Fresh.svelte';
  import CarTop from '../components/CarTop.svelte';
  import LineChart from '../components/LineChart.svelte';
  import Segmented from '../components/Segmented.svelte';
  import { app } from '../lib/store.svelte';
  import { get } from '../lib/api';
  import { fluidText, POS_LABEL } from '../lib/labels';
  import { fmtAge, fmtDateTime, fmtNum, fmtPressure, PRESSURE_UNIT, toPressure } from '../lib/format';

  const s = $derived(app.s);
  let range = $state('30d');
  let tyreSeries = $state<Record<string, number[][]>>({});
  let odo = $state<number[][]>([]);

  let seq = 0;
  $effect(() => {
    const vid = app.vehicleId, rg = range;
    if (vid == null) return;
    const mine = ++seq;
    get(`/api/vehicles/${vid}/trends?fields=tyre_fl,tyre_fr,tyre_rl,tyre_rr,odometer&range=${rg}&points=200`).then((r) => {
      if (mine !== seq) return; // an older answer arriving late
      tyreSeries = r.series;
      odo = r.series.odometer;
    }).catch(() => {});
  });

  // Only modes the car actually reports.
  const modeList = $derived((s ? [
    ['Sentry', s.modes.sentry], ['Camp mode', s.modes.camping],
    ['Car wash mode', s.modes.car_wash], ['Overheat protection', s.modes.overheat_protection], ['Visitor mode', s.modes.visitor],
    ['Privacy mode', s.modes.privacy], ['GPS tracking', s.modes.gps],
  ] as [string, boolean | null][] : []).filter(([, v]) => v != null));
  const conn = $derived(app.data?.connection);
  const tyreColors: Record<string, string> = { fl: 'var(--series-1)', fr: 'var(--series-2)', rl: 'var(--series-3)', rr: 'var(--series-4)' };
  const unit = $derived(app.tyreUnit);
  const tyreChart = $derived(['fl', 'fr', 'rl', 'rr'].map((p) => ({
    name: POS_LABEL[p as 'fl'], color: tyreColors[p],
    points: (tyreSeries[`tyre_${p}`] ?? []).map(([t, v]) => [t, v == null ? v : toPressure(v, unit)]),
  })));
  const fluids = $derived((s ? ([['Brake fluid', s.health.brake_fluid], ['Coolant', s.health.coolant]] as [string, string | null][]) : [])
    .filter(([, v]) => v === 'ok' || v === 'low' || v === 'critical'));
</script>

<header class="page-head">
  <div><h1 class="h1">Vehicle health</h1><p class="muted small">Tyres, fluids, vehicle modes and connection status.</p></div>
  {#if s}<Fresh reported={s.health.reported_at} fetched={s.health.fetched_at} label="Health data" />{/if}
</header>

{#if s}
<div class="layout">
  <section class="card tyres">
    <div class="card-head"><div class="card-title"><Icon name="tyre" size={18} />Tyres</div>
      <Segmented value={unit} onchange={(v) => app.setTyreUnit(v as 'kpa' | 'psi')} options={[{ value: 'kpa', label: 'kPa' }, { value: 'psi', label: 'psi' }]} label="Pressure unit" /></div>
    <div class="tyre-body">
      <div class="tv"><CarTop {s} mode="tyres" /></div>
      <ul class="tlist">
        {#each ['fl', 'fr', 'rl', 'rr'].filter((p) => { const t = s.health.tyres[p as 'fl']; return t.pressure_kpa != null || t.temp_c != null || !!t.warning || !!t.temp_warning; }) as p}
          {@const t = s.health.tyres[p as 'fl']}
          <li class:warn={t.warning || t.temp_warning}>
            <span>{POS_LABEL[p as 'fl']}</span>
            <b class="num">{t.pressure_kpa != null ? `${fmtPressure(t.pressure_kpa, unit)} ${PRESSURE_UNIT[unit]}` : ''}</b>
            <span class="faint small">{t.temp_c != null ? `${Math.round(t.temp_c)}°C` : ''}</span>
            {#if t.warning}<span class="pill crit">Pressure warning</span>{/if}
            {#if t.temp_warning}<span class="pill crit">Temperature warning</span>{/if}
          </li>
        {/each}
      </ul>
    </div>
  </section>

  <section class="card">
    <div class="card-head"><div class="card-title"><Icon name="health" size={18} />Fluids and odometer</div></div>
    <div class="list">
      {#each fluids as [k, v]}
        {@const f = fluidText(v)}
        <div class="list-item"><span style="flex:1">{k}</span><span class="pill {f.tone}">{f.text}</span></div>
      {/each}
      {#if s.health.odometer != null}<div class="list-item"><span style="flex:1">Odometer</span><b class="num">{fmtNum(s.health.odometer)} km</b></div>{/if}
    </div>
  </section>

  {#if modeList.length}
    <section class="card">
      <div class="card-head"><div class="card-title"><Icon name="sliders" size={18} />Vehicle modes</div><Fresh fetched={s.modes.fetched_at} compact label="Modes" /></div>
      <div class="modes">
        {#each modeList as [label, v]}
          <div class="mode" class:on={v === true}><span class="dot"></span><span>{label}</span><span class="faint small">{v ? 'on' : 'off'}</span></div>
        {/each}
      </div>
    </section>
  {/if}

  <section class="card">
    <div class="card-head"><div class="card-title"><Icon name="cloud" size={18} />Connection</div></div>
    <div class="list">
      <div class="list-item"><span style="flex:1">Data source</span><b>{conn?.synthetic ? 'Demo simulator' : 'Zeekr cloud'}</b></div>
      <div class="list-item"><span style="flex:1">Last successful poll</span><b>{conn?.last_poll_ok_at ? fmtAge(app.now - conn.last_poll_ok_at) : 'never'}</b></div>
      <div class="list-item"><span style="flex:1">Car last reported</span><b>{fmtDateTime(app.state?.reported_at)}</b></div>
      <div class="list-item"><span style="flex:1">Polling every</span><b>{app.data ? `${Math.round(app.data.poll_interval_s / 60) || 1} min` : '--'}</b></div>
      {#if conn?.last_poll_error}<div class="list-item"><span class="small" style="color:var(--warning)">{conn.last_poll_error}</span></div>{/if}
    </div>
  </section>

  <section class="card wide2">
    <div class="card-head"><div class="card-title">Tyre pressure history</div>
      <Segmented bind:value={range} options={[{ value: '7d', label: '7 days' }, { value: '30d', label: '30 days' }, { value: '90d', label: '90 days' }]} /></div>
    <LineChart area={false} unit={PRESSURE_UNIT[unit]} digits={unit === 'psi' ? 1 : 0} series={tyreChart} height={220} />
  </section>

  <section class="card odo">
    <div class="card-head"><div class="card-title">Odometer</div></div>
    <LineChart series={[{ name: 'Odometer', color: 'var(--series-3)', points: odo, unit: 'km' }]} height={220} />
  </section>
</div>
{:else}
  <section class="card empty"><Icon name="health" size={22} /><div><b>Waiting for the first reading</b><p class="muted small">Tyres and fluids appear here once the car has reported its status.</p></div></section>
{/if}

<style>
  .empty { display: flex; gap: 12px; align-items: flex-start; }
  .empty p { margin: 4px 0 0; }
  .page-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-bottom: 16px; }
  .page-head p { margin: 4px 0 0; }
  .layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; align-items: start; }
  .tyre-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
  .tv { height: 300px; }
  .tlist { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .tlist li { background: var(--surface-2); border-radius: 12px; padding: 10px 12px; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; font-size: 13px; min-width: 0; }
  .tlist li .pill { white-space: normal; max-width: 100%; height: auto; min-height: 22px; line-height: 1.25; padding-top: 3px; padding-bottom: 3px; }
  .tlist li b { font-size: 16px; }
  .tlist li.warn { outline: 1.5px solid var(--critical); }
  .list-item b.num { margin-left: 8px; }
  .modes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .mode { display: flex; align-items: center; gap: 8px; font-size: 13px; padding: 8px 10px; border-radius: 10px; background: var(--surface-2); color: var(--text-3); }
  .mode span:nth-child(2) { flex: 1; min-width: 0; color: var(--text-2); overflow-wrap: anywhere; }
  .mode.on { color: var(--accent); }
  .mode.on span:nth-child(2) { color: var(--text); }
  @media (min-width: 900px) {
    .layout { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .tyres, .wide2, .odo { grid-column: 1 / -1; }
    .tyre-body { grid-template-columns: 340px 1fr; align-items: center; }
  }
  @media (min-width: 1300px) {
    .layout { grid-template-columns: repeat(3, minmax(0, 1fr)); grid-auto-flow: row dense; }
    .tyres, .wide2 { grid-column: span 2; }
    .odo { grid-column: auto; }
    .layout > .card { height: 100%; }
  }
</style>
