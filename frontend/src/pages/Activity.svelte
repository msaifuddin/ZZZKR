<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import Segmented from '../components/Segmented.svelte';
  import { app } from '../lib/store.svelte';
  import { get } from '../lib/api';
  import { dayKey, fmtDay, fmtTime, fmtDateTime } from '../lib/format';
  import type { Command, EventRow } from '../lib/types';

  let tab = $state('events');
  let q = $state('');
  let cats = $state<string[]>([]);
  let events = $state<EventRow[]>([]);
  let commands = $state<Command[]>([]);
  let notes = $state<any[]>([]);
  let loading = $state(true);
  let more = $state(true);

  const CATS = [
    { id: 'security', label: 'Security', icon: 'lock' }, { id: 'charging', label: 'Charging', icon: 'bolt' },
    { id: 'driving', label: 'Driving', icon: 'car' }, { id: 'location', label: 'Places', icon: 'pin' },
    { id: 'command', label: 'Commands', icon: 'controls' }, { id: 'climate', label: 'Air conditioning', icon: 'fan' },
    { id: 'windows', label: 'Windows', icon: 'window' }, { id: 'health', label: 'Health', icon: 'health' },
    { id: 'battery', label: 'Battery', icon: 'battery' }, { id: 'system', label: 'System', icon: 'cloud' },
  ];
  const iconFor = (c: string) => CATS.find((x) => x.id === c)?.icon ?? 'info';

  let timer: number | undefined;
  let loadError = $state('');
  let seq = 0;
  let failedAppend = false;
  async function loadEvents(append = false) {
    if (app.vehicleId == null) return;
    const mine = ++seq; // only the latest request may update the list
    loading = true;
    const before = append && events.length ? events[events.length - 1].ts : '';
    const params = new URLSearchParams({ q, category: cats.join(','), limit: '80' });
    if (before) params.set('before', String(before));
    try {
      const rows = await get<EventRow[]>(`/api/vehicles/${app.vehicleId}/events?${params}`);
      if (mine !== seq) return;
      events = append ? [...events, ...rows] : rows;
      more = rows.length === 80;
      loadError = '';
    } catch (e) {
      if (mine !== seq) return;
      loadError = (e as Error).message;
      failedAppend = append;
      if (!append) { events = []; more = false; } // old rows belong to a different search: never page on from them
    }
    loading = false;
  }
  $effect(() => {
    void q;
    void cats;
    void app.vehicleId;
    seq++; // a filter change makes any answer still on its way out of date
    clearTimeout(timer);
    timer = window.setTimeout(() => loadEvents(), 250);
  });
  $effect(() => {
    if (tab === 'commands' && app.vehicleId != null) get<Command[]>(`/api/vehicles/${app.vehicleId}/commands/history?limit=200`).then((r) => (commands = r));
    if (tab === 'notifications') get('/api/notifications/log?limit=200').then((r) => (notes = r));
  });

  function toggle(c: string) {
    cats = cats.includes(c) ? cats.filter((x) => x !== c) : [...cats, c];
  }
  const grouped = $derived.by(() => {
    const g: { key: string; label: string; rows: EventRow[] }[] = [];
    for (const e of events) {
      const k = dayKey(e.ts);
      let x = g.find((y) => y.key === k);
      if (!x) g.push((x = { key: k, label: fmtDay(e.ts), rows: [] }));
      x.rows.push(e);
    }
    return g;
  });
  const statusTone: Record<string, string> = { verified: 'good', done: 'good', not_verified: 'warn', rejected: 'crit', error: 'crit', sending: 'info', accepted: 'info', verifying: 'info' };
  const statusText: Record<string, string> = { verified: 'Confirmed by car', done: 'Sent (no state to confirm)', not_verified: 'Not confirmed', rejected: 'Rejected', error: 'Failed', sending: 'Sending', accepted: 'Accepted', verifying: 'Verifying' };
  function detailText(e: EventRow) {
    const d = e.detail || {};
    const bits = [];
    if (d.soc != null) bits.push(`battery ${Math.round(d.soc)}%`);
    if (d.by) bits.push(`by ${d.by}`);
    if (d.message && e.kind !== 'command_ok') bits.push(d.message);
    if (d.distance_m) bits.push(`${(d.distance_m / 1000).toFixed(1)} km`);
    if (d.pressure_kpa) bits.push(`${Math.round(d.pressure_kpa)} kPa`);
    return bits.join(' - ');
  }
</script>

<header class="page-head">
  <div><h1 class="h1">Activity</h1><p class="muted small">Everything this server has seen: car events, places, charging, commands and alerts.</p></div>
  <Segmented bind:value={tab} options={[{ value: 'events', label: 'Timeline' }, { value: 'commands', label: 'Command audit' }, { value: 'notifications', label: 'Alerts sent' }]} label="View" />
</header>

{#if tab === 'events'}
  <section class="card">
    <div class="filters">
      <div class="search"><Icon name="search" size={16} /><input class="input" placeholder="Search activity" bind:value={q} aria-label="Search activity" /></div>
      <a class="btn sm" href="/api/vehicles/{app.vehicleId}/export/events.csv"><Icon name="download" size={16} />Export</a>
    </div>
    <div class="chips">
      {#each CATS as c}
        <button class="chip" class:on={cats.includes(c.id)} onclick={() => toggle(c.id)}><Icon name={c.icon} size={14} />{c.label}</button>
      {/each}
    </div>
    {#if loadError}<div class="card load-err" role="alert" style="margin-top:12px"><span>Could not load activity: {loadError}</span><button class="btn sm" onclick={() => loadEvents(failedAppend)}>Try again</button></div>{/if}
    {#if loading && !events.length && !loadError}<div class="skel" style="height:300px;margin-top:12px"></div>
    {:else if !events.length && !loadError}<div class="faint small" style="padding:24px 0">Nothing matches.</div>
    {:else if events.length}
      {#each grouped as g}
        <div class="day">{g.label}</div>
        <ol class="tl">
          {#each g.rows as e}
            <li class={e.severity}>
              <span class="ti"><Icon name={iconFor(e.category)} size={15} /></span>
              <div class="tb wrap-any"><div class="tt">{e.title}</div>{#if detailText(e)}<div class="td faint">{detailText(e)}</div>{/if}</div>
              <span class="tm faint num">{fmtTime(e.ts)}</span>
            </li>
          {/each}
        </ol>
      {/each}
      {#if more}<button class="btn" style="width:100%;margin-top:12px" disabled={loading} onclick={() => loadEvents(true)}>Load older</button>{/if}
    {/if}
  </section>
{:else if tab === 'commands'}
  <section class="card">
    <div class="spread" style="margin-bottom:8px"><span class="small muted">Who sent what, and whether the car confirmed it.</span>
      <a class="btn sm" href="/api/vehicles/{app.vehicleId}/export/commands.csv"><Icon name="download" size={16} />Export</a></div>
    <div class="table-wrap">
      <table class="table narrow-rows audit">
        <thead><tr><th>When</th><th>Command</th><th>By</th><th>Result</th><th>Detail</th></tr></thead>
        <tbody>
          {#each commands as c}
            <tr>
              <td class="nowrap meta when">{fmtDateTime(c.requested_at)}</td>
              <td class="what">{c.label}{#if c.params && Object.keys(c.params).length}{' '}<span class="faint small">{Object.entries(c.params).map(([k, v]) => `${k}=${v}`).join(', ')}</span>{/if}</td>
              <td class="meta end by">{c.user_label || '-'}</td>
              <td class="end result"><span class="pill {statusTone[c.status] ?? ''}">{c.status === 'done' && c.verifiable ? 'Sent' : statusText[c.status] ?? c.status}</span></td>
              <td class="small muted full detail">{c.message}</td>
            </tr>
          {:else}<tr><td colspan="5" class="faint">No commands yet.</td></tr>{/each}
        </tbody>
      </table>
    </div>
  </section>
{:else}
  <section class="card">
    <div class="table-wrap">
      <table class="table narrow-rows alerts">
        <thead><tr><th>When</th><th>Alert</th><th>Status</th><th>Channels</th></tr></thead>
        <tbody>
          {#each notes as n}
            <tr><td class="nowrap meta when">{fmtDateTime(n.ts)}</td><td class="full what"><b>{n.title}</b><div class="small faint">{n.body}</div></td>
              <td class="end result"><span class="pill {n.status === 'sent' ? 'good' : n.status === 'quiet' ? '' : n.status === 'failed' ? 'crit' : ''}">{n.status === 'quiet' ? 'Suppressed (quiet hours)' : n.status === 'no_channel' ? 'No channel set up' : n.status}</span></td>
              <td class="small muted full detail">{Object.entries(n.channels || {}).map(([k, v]) => `${k}: ${v}`).join(', ')}</td></tr>
          {:else}<tr><td colspan="4" class="faint">No alerts sent yet.</td></tr>{/each}
        </tbody>
      </table>
    </div>
  </section>
{/if}

<style>
  .load-err { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; overflow-wrap: anywhere; }
  .page-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; margin-bottom: 16px; flex-wrap: wrap; }
  .page-head p { margin: 4px 0 0; }
  .filters { display: flex; gap: 8px; }
  .search { position: relative; flex: 1; }
  .search :global(.ico) { position: absolute; left: 12px; top: 14px; color: var(--text-3); }
  .search .input { padding-left: 36px; }
  .chips { display: flex; gap: 6px; flex-wrap: wrap; margin: 10px 0 4px; }
  .day { font-size: 12.5px; font-weight: 620; color: var(--text-2); margin: 18px 0 6px; }
  .tl { list-style: none; margin: 0; padding: 0; position: relative; }
  .tl::before { content: ''; position: absolute; left: 15px; top: 6px; bottom: 6px; width: 1px; background: var(--hairline-strong); }
  .tl li { display: grid; grid-template-columns: 32px minmax(0, 1fr) auto; gap: 12px; align-items: start; padding: 7px 0; position: relative; }
  .ti { width: 32px; height: 32px; border-radius: 10px; display: grid; place-items: center; background: var(--surface-2); color: var(--text-2); border: 1px solid var(--hairline); z-index: 1; }
  .tl li.warning .ti, .tl li.notice .ti { color: var(--warning); }
  .tl li.critical .ti { color: var(--critical-text); background: var(--critical-soft); }
  .tt { font-size: 14px; font-weight: 540; padding-top: 6px; }
  .td { font-size: 12.5px; }
  .tm { font-size: 12px; padding-top: 7px; }
  .nowrap { white-space: nowrap; }
  /* Stacked rows on narrow screens (.table.narrow-rows in app.css): what and result first, then when and who. */
  @container (max-width: 680px) {
    .audit .what, .alerts .what { order: 1; font-weight: 560; }
    .audit .result { order: 2; }
    .when { order: 3; }
    .by, .alerts .result { order: 4; }
    .detail { order: 5; }
  }
</style>
