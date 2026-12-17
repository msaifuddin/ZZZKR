<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import Segmented from '../components/Segmented.svelte';
  import BarChart from '../components/BarChart.svelte';
  import MapView from '../components/MapView.svelte';
  import { app } from '../lib/store.svelte';
  import { get, post } from '../lib/api';
  import { link } from '../lib/router.svelte';
  import { dayKey, fmtDay, fmtDuration, fmtNum, fmtTime, fmtDateTime } from '../lib/format';
  import type { Trip } from '../lib/types';

  let range = $state('30d');
  let trips = $state<Trip[]>([]);
  let summary = $state<any>(null);
  let cloudStatus = $state<any>(null);
  let loading = $state(true);
  let loadError = $state('');
  let q = $state('');
  let minKm = $state(0);
  let selected = $state<Trip | null>(null);
  let track = $state<number[][]>([]);
  let trackNote = $state('');
  let syncing = $state(false);
  const journeyLogUnavailable = $derived(cloudStatus?.ok === false && cloudStatus.code === '079001');

  async function load() {
    if (app.vehicleId == null) return;
    loading = true;
    loadError = '';
    try {
      const r = await get(`/api/vehicles/${app.vehicleId}/trips?range=${range}`);
      trips = r.trips;
      summary = r.summary;
      cloudStatus = r.cloud_status;
      if (!journeyLogUnavailable && !selected && trips.length && matchMedia('(min-width: 1100px)').matches) pick(trips[0]);
    } catch (e) {
      loadError = (e as Error).message;
    } finally {
      loading = false;
    }
  }
  $effect(() => {
    void range;
    load();
  });

  let pickSeq = 0;
  async function pick(t: Trip) {
    const seq = ++pickSeq;
    selected = t;
    track = [];
    trackNote = '';
    if (!app.me?.can_view_location) return;
    try {
      const r = await get(`/api/vehicles/${app.vehicleId}/trips/${t.id}/track`);
      if (seq !== pickSeq) return; // another pick (or the same trip again) started since
      track = r.points;
      if (t.source === 'sampled') trackNote = 'Start and end locations come from status polls.';
      else if (r.synthetic) trackNote = 'Demo route: synthetic path, not a real road.';
    } catch (e) {
      if (seq === pickSeq) trackNote = (e as Error).message;
    }
  }

  async function sync() {
    syncing = true;
    try {
      const r = await post(`/api/vehicles/${app.vehicleId}/trips/sync?days=30`);
      await load();
      if (r.ok) app.toast(`Trip log updated (${r.added} new).`, 'good');
      else if (!journeyLogUnavailable) app.toast(r.message, 'warn');
    } catch (e) {
      app.toast((e as Error).message, 'crit');
    }
    syncing = false;
  }

  const filtered = $derived(trips.filter((t) => (t.distance_km ?? 0) >= minKm &&
    (!q || `${t.start_place} ${t.end_place}`.toLowerCase().includes(q.toLowerCase()))));
  const grouped = $derived.by(() => {
    const g: { key: string; label: string; trips: Trip[]; km: number }[] = [];
    for (const t of filtered) {
      const k = dayKey(t.started_at);
      let e = g.find((x) => x.key === k);
      if (!e) g.push((e = { key: k, label: fmtDay(t.started_at), trips: [], km: 0 }));
      e.trips.push(t);
      e.km += t.distance_km ?? 0;
    }
    return g;
  });
  const daily = $derived.by(() => {
    const m = new Map<string, number>();
    for (const t of [...trips].reverse()) m.set(dayKey(t.started_at), (m.get(dayKey(t.started_at)) ?? 0) + (t.distance_km ?? 0));
    return [...m.entries()];
  });
  const markers = $derived.by(() => {
    if (!selected) return [];
    const out: any[] = [];
    const a = track[0] ?? (selected.start_lat != null ? [selected.start_lat, selected.start_lon] : null);
    const b = track[track.length - 1] ?? (selected.end_lat != null ? [selected.end_lat, selected.end_lon] : null);
    if (a) out.push({ lat: a[0], lon: a[1], kind: 'start', label: selected.start_place || 'Start' });
    if (b) out.push({ lat: b[0], lon: b[1], kind: 'end', label: selected.end_place || 'End' });
    return out;
  });
  const placeLabel = (t: Trip) => `${t.start_place || 'Unsaved place'} → ${t.end_place || 'Unsaved place'}`;
</script>

<header class="page-head">
  <h1 class="h1">Trips</h1>
  {#if summary && !journeyLogUnavailable && !loadError}
    <div class="row wrap">
      <Segmented bind:value={range} options={[{ value: '7d', label: '7 days' }, { value: '30d', label: '30 days' }, { value: '90d', label: '90 days' }]} />
      <button class="btn sm" onclick={sync} disabled={syncing || !app.canControl}><Icon name="refresh" size={16} />{syncing ? 'Updating...' : 'Update'}</button>
    </div>
  {/if}
</header>

{#if journeyLogUnavailable}
  <div class="card warnbox" role="status"><Icon name="alert" size={18} /><div>
    <b>Trips are unavailable for this Zeekr account.</b>
    <div class="muted small">To view Journey Log, connect the vehicle owner’s Zeekr account. The app no longer asks Zeekr for it automatically.</div>
    <div class="row-links">
      {#if app.canControl}<button class="btn sm ghost" onclick={sync} disabled={syncing}>{syncing ? 'Checking...' : 'Check again'}</button>{/if}
      {#if app.me?.is_admin}<a class="small" href="/settings?tab=cloud" use:link>Cloud account settings</a>{/if}
    </div>
  </div></div>
{:else if loadError}
  <div class="card warnbox" role="alert"><Icon name="alert" size={18} /><div>
    <b>Could not load trips.</b> <span class="muted">{loadError}</span>
    <button class="btn sm" onclick={load}>Try again</button>
  </div></div>
{:else if app.vehicleId == null}
  <div class="card muted">Select a vehicle to view trips.</div>
{:else if !summary}
  <div class="card muted" role="status">Loading trips…</div>
{:else}
{#if cloudStatus && !cloudStatus.ok}
  <div class="card warnbox"><Icon name="alert" size={18} /><div>
    <b>Could not update the cloud trip log.</b> <span class="muted">{cloudStatus.message}</span>
    <div class="small faint">ZZZKR keeps recording sampled trips from vehicle status.</div>
  </div></div>
{/if}

<section class="tiles">
  <div class="card tile"><span class="k">Distance</span><span class="v num">{summary ? fmtNum(summary.distance_km) : '--'}<small>km</small></span></div>
  <div class="card tile"><span class="k">Trips</span><span class="v num">{summary?.count ?? '--'}</span></div>
  <div class="card tile"><span class="k">Energy used</span><span class="v num">{summary ? fmtNum(summary.energy_kwh) : '--'}<small>kWh</small></span></div>
  <div class="card tile"><span class="k">Efficiency</span><span class="v num">{summary?.efficiency_kwh_100km != null ? summary.efficiency_kwh_100km.toFixed(1) : '--'}<small>kWh/100 km</small></span></div>
  <div class="card tile"><span class="k">Time driving</span><span class="v num sm">{summary ? fmtDuration(summary.duration_s) : '--'}</span></div>
</section>

<section class="card" style="margin-top:14px">
  <div class="card-head"><div class="card-title">Distance per day</div><span class="faint small">km</span></div>
  <BarChart labels={daily.map(([k]) => k.slice(8, 10) + '/' + k.slice(5, 7))} series={[{ name: 'Distance', color: 'var(--series-1)', unit: 'km' }]} values={[daily.map(([, v]) => v)]} height={150} />
</section>

<div class="split">
  <section class="card list">
    <div class="filters">
      <div class="search"><Icon name="search" size={16} /><input class="input" placeholder="Filter by place" bind:value={q} aria-label="Filter by place" /></div>
      <select class="input" bind:value={minKm} aria-label="Minimum distance">
        <option value={0}>Any distance</option><option value={5}>5 km+</option><option value={20}>20 km+</option><option value={50}>50 km+</option>
      </select>
      <a class="btn sm" href="/api/vehicles/{app.vehicleId}/export/trips.csv?range={range}"><Icon name="download" size={16} />CSV</a>
    </div>
    {#if loading}<div class="skel" style="height:240px"></div>
    {:else if !filtered.length}<div class="faint small" style="padding:20px 0">No trips match.</div>
    {:else}
      {#each grouped as g}
        <div class="day"><span>{g.label}</span><span class="faint">{fmtNum(g.km, 1)} km</span></div>
        {#each g.trips as t}
          <button class="trip" class:sel={selected?.id === t.id} onclick={() => pick(t)}>
            <div class="t-time num">{fmtTime(t.started_at)}<span class="faint">{fmtDuration(t.duration_s)}</span></div>
            <div class="t-main"><div class="t-route" title={placeLabel(t)}>{placeLabel(t)}</div>
              <div class="t-sub faint">{t.avg_speed != null ? `${Math.round(t.avg_speed)} km/h avg` : ''}{t.source === 'sampled' ? ' - sampled' : ''}</div></div>
            <div class="t-km num"><div><b>{fmtNum(t.distance_km, 1)}</b> km</div><span class="faint">{t.consumption_kwh_100km != null ? `${t.consumption_kwh_100km.toFixed(1)} kWh/100 km` : ''}</span></div>
          </button>
        {/each}
      {/each}
    {/if}
  </section>

  <section class="card detail" class:open={!!selected}>
    {#if selected}
      <div class="spread"><div><div class="eyebrow">{fmtDateTime(selected.started_at)}</div><div class="h3" style="margin-top:2px">{placeLabel(selected)}</div></div>
        <button class="btn icon sm close" aria-label="Close" onclick={() => (selected = null)}><Icon name="x" size={16} /></button></div>
      {#if app.me?.can_view_location}
        <div style="margin:12px 0"><MapView height={300} lines={selected.source === 'cloud' && track.length > 1 ? [{ points: track, color: '#338ced' }] : []} {markers} /></div>
        {#if trackNote}<div class="hint">{trackNote}</div>{/if}
      {:else}<div class="faint small" style="margin:12px 0">Location is hidden for your account.</div>{/if}
      <div class="grid-3 dkv">
        <div class="kv"><span class="k">Distance</span><span class="v">{fmtNum(selected.distance_km, 1)}<small>km</small></span></div>
        <div class="kv"><span class="k">Duration</span><span class="v">{fmtDuration(selected.duration_s)}</span></div>
        <div class="kv"><span class="k">Average speed</span><span class="v">{fmtNum(selected.avg_speed)}<small>km/h</small></span></div>
        <div class="kv"><span class="k">Energy</span><span class="v">{selected.energy_kwh != null ? selected.energy_kwh.toFixed(1) : '--'}<small>kWh{selected.source === 'sampled' ? ' est.' : ''}</small></span></div>
        <div class="kv"><span class="k">Consumption</span><span class="v">{selected.consumption_kwh_100km?.toFixed(1) ?? '--'}<small>kWh/100 km</small></span></div>
        <div class="kv"><span class="k">Regenerated</span><span class="v">{selected.regen_kwh?.toFixed(1) ?? '--'}<small>kWh</small></span></div>
        <div class="kv"><span class="k">Odometer</span><span class="v">{fmtNum(selected.end_odometer)}<small>km</small></span></div>
        <div class="kv"><span class="k">Source</span><span class="v sm">{selected.source === 'cloud' ? 'Cloud trip log' : 'Sampled'}</span></div>
      </div>
    {:else}
      <div class="faint small empty">Select a trip to see its route and details.</div>
    {/if}
  </section>
</div>
{/if}

<style>
  .row-links { display: flex; gap: 12px; align-items: center; margin-top: 8px; flex-wrap: wrap; }
  .page-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; margin-bottom: 16px; flex-wrap: wrap; }
  .warnbox { display: flex; gap: 10px; margin-bottom: 14px; color: var(--warning); }
  .warnbox b { color: var(--text); }
  .tiles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .tile { display: flex; flex-direction: column; gap: 3px; padding: 14px; }
  .tile .k { font-size: 12.5px; color: var(--text-3); }
  .tile .v { font-size: 24px; font-weight: 650; letter-spacing: -0.02em; }
  .tile .v.sm { font-size: 19px; }
  .tile .v small { font-size: 12.5px; color: var(--text-2); font-weight: 500; margin-left: 3px; }
  .split { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; margin-top: 14px; }
  .filters { display: flex; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
  .search { position: relative; flex: 1; min-width: 160px; }
  .search :global(.ico) { position: absolute; left: 12px; top: 14px; color: var(--text-3); }
  .search .input { padding-left: 36px; }
  .filters select { width: auto; }
  .day { display: flex; justify-content: space-between; font-size: 12.5px; font-weight: 600; color: var(--text-2); padding: 14px 4px 6px; border-bottom: 1px solid var(--hairline); }
  .trip { display: grid; grid-template-columns: 64px 1fr auto; gap: 12px; align-items: center; width: 100%; text-align: left; background: none; border: 0;
    border-bottom: 1px solid var(--hairline); padding: 11px 4px; border-radius: 0; }
  .trip:hover { background: var(--surface-2); }
  .trip.sel { background: var(--accent-soft); }
  .t-time { font-size: 13.5px; font-weight: 580; display: flex; flex-direction: column; }
  .t-time span { font-size: 11.5px; font-weight: 500; }
  .t-route { font-size: 14px; font-weight: 560; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .t-main { min-width: 0; }
  .t-sub { font-size: 12px; }
  .t-km { text-align: right; font-size: 13px; color: var(--text-2); display: flex; flex-direction: column; white-space: nowrap; }
  .t-km b { color: var(--text); font-size: 15px; }
  .t-km span { font-size: 11.5px; }
  .detail { display: none; }
  .detail.open { display: block; position: fixed; inset: auto 0 0 0; max-height: 88dvh; overflow-y: auto; z-index: 45; border-radius: 24px 24px 0 0;
    padding-bottom: calc(20px + env(safe-area-inset-bottom)); animation: rise 0.25s var(--ease); }
  @keyframes rise { from { transform: translateY(40px); opacity: 0; } }
  .dkv { gap: 14px; margin-top: 8px; }
  .v.sm { font-size: 14px; }
  .empty { display: grid; place-items: center; height: 300px; }
  @media (min-width: 700px) { .tiles { grid-template-columns: repeat(5, minmax(0, 1fr)); } }
  @media (min-width: 1100px) {
    .split { grid-template-columns: minmax(380px, 1fr) 1.15fr; align-items: start; }
    .detail, .detail.open { display: block; position: sticky; inset: auto; top: 20px; max-height: none; border-radius: var(--radius); animation: none; z-index: auto; }
    .close { display: none; }
  }
</style>
