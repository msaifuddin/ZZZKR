<script lang="ts">
  // Shows how old a cloud-derived value is. Every section of the UI carries one.
  import { app } from '../lib/store.svelte';
  import { ageOf, fmtAge, fmtDateTime, freshnessLevel } from '../lib/format';

  let { reported = null, fetched = null, compact = false, label = '' }:
    { reported?: number | null; fetched?: number | null; compact?: boolean; label?: string } = $props();

  const ref = $derived(reported ?? fetched);
  const age = $derived(ageOf(ref, app.now));
  const level = $derived(freshnessLevel(age));
  const text = $derived(level === 'unavailable' ? 'No data' : fmtAge(age));
  const title = $derived(
    level === 'unavailable'
      ? 'Not reported by the car yet'
      : `${reported ? 'Reported by the car' : 'Received by the server'} ${fmtDateTime(ref)}` +
        (fetched && reported ? ` - last checked ${fmtDateTime(fetched)}` : '') +
        (level === 'stale' ? ' - this may be out of date' : ''),
  );
</script>

<span class="fresh {level}" class:compact title={title} aria-label="{label ? label + ': ' : ''}{title}">
  <span class="pip"></span>
  {#if !compact}<span>{level === 'stale' ? 'Stale - ' : ''}{text}</span>{/if}
</span>

<style>
  .fresh { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-3); white-space: nowrap; font-variant-numeric: tabular-nums; }
  .pip { width: 7px; height: 7px; border-radius: 50%; background: var(--text-3); flex: none; }
  .fresh.fresh .pip { background: var(--good); box-shadow: 0 0 0 3px rgba(10, 172, 35, 0.18); }
  .fresh.aging .pip { background: var(--text-3); }
  .fresh.stale { color: var(--warning); }
  :global(:root[data-theme='light']) .fresh.stale { color: #8a5a00; }
  .fresh.stale .pip { background: var(--warning); }
  .fresh.unavailable .pip { background: transparent; border: 1.5px solid var(--text-3); }
</style>
