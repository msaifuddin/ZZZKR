<script lang="ts">
  import { onMount } from 'svelte';
  import Icon from '../components/Icon.svelte';
  import Fresh from '../components/Fresh.svelte';
  import MapView from '../components/MapView.svelte';
  import Segmented from '../components/Segmented.svelte';
  import Toggle from '../components/Toggle.svelte';
  import { app } from '../lib/store.svelte';
  import { del, get, post, put } from '../lib/api';
  import { fmtDateTime } from '../lib/format';
  import type { Place } from '../lib/types';

  const s = $derived(app.s);
  let places = $state<Place[]>([]);
  let trail = $state<number[][]>([]);
  let trailRange = $state('off');
  let editing = $state<(Omit<Partial<Place>, "private"> & { private?: number | boolean }) | null>(null);

  async function loadPlaces() {
    places = await get<Place[]>('/api/places').catch(() => []);
  }
  onMount(loadPlaces);

  let seq = 0;
  $effect(() => {
    const vid = app.vehicleId, rg = trailRange;
    const mine = ++seq;
    if (rg === 'off' || vid == null) {
      trail = [];
      return;
    }
    get(`/api/vehicles/${vid}/location/history?range=${rg}`)
      .then((r) => { if (mine === seq) trail = r.points.map((p: number[]) => [p[1], p[2]]); }) // drop late answers
      .catch((e) => { if (mine === seq) app.toast(e.message, 'warn'); });
  });
  const tripsOn = $derived(app.data?.trips_available === true);

  const markers = $derived.by(() => {
    const m: any[] = places.filter((p) => p.lat != null && p.lon != null)
      .map((p) => ({ lat: p.lat!, lon: p.lon!, kind: 'place', label: p.name, radius: p.radius_m }));
    if (s?.location.lat != null && s.location.lon != null) m.push({ lat: s.location.lat, lon: s.location.lon, kind: 'car', label: app.data?.vehicle.name });
    return m;
  });

  function newPlace(kind = 'favourite') {
    editing = { name: kind === 'home' ? 'Home' : '', kind, lat: s?.location.lat ?? undefined, lon: s?.location.lon ?? undefined, radius_m: 150, private: true };
  }
  async function save() {
    if (!editing) return;
    const body = { name: editing.name, kind: editing.kind, lat: Number(editing.lat), lon: Number(editing.lon), radius_m: Number(editing.radius_m), private: !!editing.private };
    try {
      if (editing.id) await put(`/api/places/${editing.id}`, body);
      else await post('/api/places', body);
      editing = null;
      loadPlaces();
      app.toast('Place saved.', 'good');
    } catch (e) {
      app.toast((e as Error).message, 'crit');
    }
  }
  async function remove(p: Place) {
    if (!(await app.confirm(`Delete ${p.name}?`, `Alerts${tripsOn ? ', trip labels' : ''} and Auto Sentry that use this place will stop matching it.`, 'Delete', true))) return;
    await del(`/api/places/${p.id}`);
    loadPlaces();
  }
  const kindLabel: Record<string, string> = { home: 'Home', work: 'Work', favourite: 'Favourite', charger: 'Charger' };
</script>

<header class="page-head">
  <div><h1 class="h1">Location</h1><p class="muted small">Last position reported by the car. Positions are only as fresh as the car's last report.</p></div>
  {#if s}<Fresh reported={s.location.reported_at} fetched={s.location.fetched_at} label="Location" />{/if}
</header>

<div class="layout">
  <section class="mapcard card">
    {#if s?.location.hidden}
      <div class="empty">Location is hidden for your account.</div>
    {:else if !markers.length && trail.length < 2}
      <div class="empty">No position reported yet. The map appears once the car reports where it is.</div>
    {:else}
      <MapView height="100%" {markers} lines={trail.length > 1 ? [{ points: trail, color: '#338ced' }] : []} zoom={15} />
    {/if}
  </section>

  <aside class="stack">
    <section class="card">
      <div class="card-head"><div class="card-title"><Icon name="pin" size={18} />Car position</div></div>
      {#if s?.location.lat != null}
        <div class="stack" style="gap:8px">
          <div class="small">Reported {fmtDateTime(s.location.reported_at ?? s.location.fetched_at)}</div>
          {#if s.location.trusted === false}<span class="pill warn" style="align-self:flex-start">Low accuracy fix</span>{/if}
          <div class="small faint num">{s.location.lat.toFixed(5)}, {s.location.lon?.toFixed(5)}{s.location.altitude != null ? ` - ${Math.round(s.location.altitude)} m` : ''}</div>
          <a class="btn sm" href="https://www.google.com/maps/dir/?api=1&destination={s.location.lat},{s.location.lon}" target="_blank" rel="noopener noreferrer">
            <Icon name="route" size={16} />Directions in Google Maps</a>
        </div>
      {:else}<div class="faint small">{s?.location.hidden ? 'Hidden for your account.' : 'No position reported.'}</div>{/if}
    </section>

    {#if app.me?.can_view_location}
      <section class="card">
        <div class="card-head"><div class="card-title"><Icon name="route" size={18} />Movement trail</div></div>
        <Segmented bind:value={trailRange} options={[{ value: 'off', label: 'Off' }, { value: '24h', label: '24 h' }, { value: '7d', label: '7 days' }]} label="Trail range" />
        <p class="hint">Built from stored status polls, so it shows where the car was seen, not the exact roads.</p>
      </section>
    {/if}

    <section class="card">
      <div class="card-head"><div class="card-title"><Icon name="star" size={18} />Places</div>
        {#if app.me?.is_admin}<button class="btn sm" onclick={() => newPlace(places.some((p) => p.kind === 'home') ? 'favourite' : 'home')}><Icon name="plus" size={16} />Add</button>{/if}</div>
      <p class="hint" style="margin-top:0">Places drive arrival alerts, Auto Sentry safe places{tripsOn ? ', trip labels' : ''} and home charging costs. Private places are only visible to admins.</p>
      <div class="list">
        {#each places as p}
          <div class="list-item">
            <div class="pi"><Icon name={p.kind === 'home' ? 'home' : p.kind === 'charger' ? 'plug' : p.kind === 'work' ? 'calendar' : 'star'} size={16} /></div>
            <div style="flex:1;min-width:0" class="wrap-any"><div class="small" style="font-weight:580">{p.name}</div><div class="tiny faint">{kindLabel[p.kind]} - {p.radius_m} m{p.private ? ' - private' : ''}</div></div>
            {#if app.me?.is_admin}
              <button class="btn ghost icon sm" aria-label="Edit {p.name}" onclick={() => (editing = { ...p })}><Icon name="edit" size={16} /></button>
              <button class="btn ghost icon sm" aria-label="Delete {p.name}" onclick={() => remove(p)}><Icon name="trash" size={16} /></button>
            {/if}
          </div>
        {:else}<div class="faint small">No places yet.</div>{/each}
      </div>
    </section>
  </aside>
</div>

{#if editing}
  <div class="scrim" role="presentation" onclick={() => (editing = null)}></div>
  <div class="dialog card" role="dialog" aria-modal="true" aria-label="Edit place">
    <h2 class="h2">{editing.id ? 'Edit place' : 'New place'}</h2>
    <div class="stack" style="margin-top:12px">
      <div class="field"><label for="pn">Name</label><input id="pn" class="input" bind:value={editing.name} maxlength="60" /></div>
      <div class="field"><label for="pk">Type</label>
        <select id="pk" class="input" bind:value={editing.kind}><option value="home">Home</option><option value="work">Work</option><option value="favourite">Favourite</option><option value="charger">Charger</option></select></div>
      <div class="grid-2">
        <div class="field"><label for="plat">Latitude</label><input id="plat" class="input" type="number" step="0.00001" bind:value={editing.lat} /></div>
        <div class="field"><label for="plon">Longitude</label><input id="plon" class="input" type="number" step="0.00001" bind:value={editing.lon} /></div>
      </div>
      {#if s?.location.lat != null}<button class="btn sm" onclick={() => { editing!.lat = s!.location.lat!; editing!.lon = s!.location.lon!; }}>Use the car's current position</button>{/if}
      <div class="field"><label for="pr">Radius: {editing.radius_m} m</label><input id="pr" type="range" min="50" max="1000" step="10" bind:value={editing.radius_m} style="accent-color:var(--accent)" /></div>
      <div class="spread"><span class="small">Private (admins only)</span><Toggle checked={!!editing.private} onchange={(v) => (editing!.private = v)} label="Private" /></div>
    </div>
    <div class="row" style="margin-top:16px;justify-content:flex-end"><button class="btn" onclick={() => (editing = null)}>Cancel</button><button class="btn primary" onclick={save}>Save</button></div>
  </div>
{/if}

<style>
  .page-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-bottom: 16px; }
  .page-head p { margin: 4px 0 0; }
  .layout { display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr); }
  .mapcard { padding: 0; height: 56dvh; min-height: 320px; overflow: hidden; }
  .empty { display: grid; place-items: center; height: 100%; color: var(--text-3); }
  .pi { width: 32px; height: 32px; border-radius: 10px; background: var(--accent-soft); color: var(--accent); display: grid; place-items: center; flex: none; }
  .scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.5); z-index: 50; }
  .dialog { position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(460px, calc(100vw - 24px)); z-index: 51; max-height: 90dvh; overflow-y: auto; }
  @media (min-width: 1100px) {
    .layout { grid-template-columns: 1fr 360px; }
    .mapcard { height: calc(100dvh - 140px); position: sticky; top: 20px; }
  }
</style>
