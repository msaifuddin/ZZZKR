<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import { app } from '../lib/store.svelte';
  import { link } from '../lib/router.svelte';
  import { get } from '../lib/api';
  import { DECISION_KIND, describeDecision, type Fact } from '../lib/automationHistory';
  import { dayKey, fmtDay, fmtTime } from '../lib/format';
  import type { EventRow } from '../lib/types';

  const PAGE = 40;
  let events = $state<EventRow[]>([]);
  let loading = $state(true);
  let more = $state(false);
  let error = $state('');
  let seq = 0;
  async function load(vid: number, before?: number) {
    const mine = ++seq; // only the latest request may update the list
    loading = true;
    error = '';
    const params = new URLSearchParams({ q: DECISION_KIND, category: 'security', limit: String(PAGE) });
    if (before != null) params.set('before', String(before));
    try {
      const rows = await get<EventRow[]>(`/api/vehicles/${vid}/events?${params}`);
      if (mine !== seq) return;
      const found = rows.filter((r) => r.kind === DECISION_KIND);
      events = before != null ? [...events, ...found] : found;
      more = rows.length === PAGE;
    } catch (e) {
      if (mine !== seq) return;
      error = (e as Error).message;
    }
    loading = false;
  }
  const vid = $derived(app.vehicleId);
  $effect(() => {
    events = [];
    more = false;
    if (vid != null) load(vid);
    else loading = false;
    return () => void seq++;
  });
  const older = () => { if (vid != null) load(vid, events.at(-1)?.ts); };

  const showPlaces = $derived(!!app.me?.can_view_location);
  const days = $derived.by(() => {
    const out: { key: string; label: string; rows: EventRow[] }[] = [];
    for (const e of events) {
      const key = dayKey(e.ts);
      if (out.at(-1)?.key !== key) out.push({ key, label: fmtDay(e.ts), rows: [] });
      out.at(-1)!.rows.push(e);
    }
    return out;
  });
</script>

{#snippet facts(list: Fact[])}
  <dl class="facts">
    {#each list as f}
      <div><dt>{f.label}</dt><dd><span class={f.tone ?? ''}>{f.text}</span>{#if f.note}<small>{f.note}</small>{/if}</dd></div>
    {/each}
  </dl>
{/snippet}

<header class="head">
  <a class="btn ghost sm" href="/settings?tab=automations" use:link><Icon name="back" size={16} />Automations</a>
  <h1 class="h1">Automation history</h1>
  <p class="muted small">Each time Auto Sentry changed its mind, why, and what the car was reporting at that moment.</p>
</header>

{#each days as day (day.key)}
  <h2 class="day">{day.label}</h2>
  <ol class="items">
    {#each day.rows as e (e.id)}
      {@const d = describeDecision(e, showPlaces)}
      <li class="card">
        <div class="top"><h3>{d.reason}</h3><time class="faint num" datetime={new Date(e.ts * 1000).toISOString()}>{fmtTime(e.ts)}</time></div>
        {@render facts(d.main)}
        <details><summary><Icon name="chevron" size={14} />More evidence</summary>{@render facts(d.more)}</details>
      </li>
    {/each}
  </ol>
{/each}

{#if error}
  <div class="card err" role="alert"><span>Could not load the history: {error}</span><button class="btn sm" onclick={older}>Try again</button></div>
{:else if loading && !events.length}
  <div class="skel" style="height:220px" aria-label="Loading"></div>
{:else if more}
  <button class="btn older" disabled={loading} onclick={older}>{loading ? 'Loading...' : 'Load older'}</button>
{:else if !events.length}
  <div class="card muted small">No decisions recorded yet. They appear here once Auto Sentry is on and the car parks.</div>
{/if}

<style>
  .head { margin-bottom: 14px; }
  .head .btn { margin: 0 0 8px -12px; }
  .head p { margin: 4px 0 0; }
  .day { font-size: 12.5px; font-weight: 620; color: var(--text-2); margin: 18px 0 8px; }
  .items { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; max-width: 860px; }
  .top { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
  .top h3 { margin: 0; font-size: 14.5px; font-weight: 600; line-height: 1.4; min-width: 0; overflow-wrap: anywhere; }
  .top time { font-size: 12px; white-space: nowrap; flex: none; }
  .facts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin: 12px 0 0; }
  .facts dt { font-size: 12px; color: var(--text-3); }
  .facts dd { margin: 2px 0 0; font-size: 13.5px; overflow-wrap: anywhere; }
  .facts small { display: block; margin-top: 2px; font-size: 12px; line-height: 1.4; color: var(--text-3); }
  .good { color: var(--good-text); }
  .warn { color: var(--warning); }
  :global(:root[data-theme='light']) .warn { color: #8a5a00; }
  details { margin-top: 8px; }
  summary { cursor: pointer; font-size: 13px; color: var(--text-2); min-height: 44px; display: flex; align-items: center; gap: 6px; list-style: none; }
  summary::-webkit-details-marker { display: none; }
  summary :global(.ico) { transition: transform 0.15s; }
  details[open] summary :global(.ico) { transform: rotate(90deg); }
  details .facts { margin-top: 0; }
  .older { width: 100%; max-width: 860px; margin-top: 12px; }
  .err { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-top: 12px; overflow-wrap: anywhere; }
  @media (min-width: 720px) { .facts { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
</style>
