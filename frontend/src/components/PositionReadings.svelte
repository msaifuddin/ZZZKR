<script lang="ts">
  // Reported state of each door or window. Display only: the cloud command moves all four windows
  // together and no remote command opens a door, so nothing here is a control.
  import { POS_LABEL } from '../lib/labels';
  import { corners, positionText } from '../lib/vehicleSummary';
  import type { Pos } from '../lib/types';

  let { label, readings }:
    { label: string; readings?: Partial<Record<Pos, { open: boolean | null; position?: number | null }>> } = $props();
</script>

<!-- Two columns in fl, fr, rl, rr order, so the left side of the car is always on the left. -->
<dl aria-label={label}>
  {#each corners as pos}
    <div>
      <dt>{POS_LABEL[pos]}</dt>
      <dd class:open={readings?.[pos]?.open} class:unknown={readings?.[pos]?.open == null}>{positionText(readings?.[pos])}</dd>
    </div>
  {/each}
</dl>

<style>
  dl { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin: 8px 0; }
  dl > div { min-width: 0; padding: 8px 10px; border: 1px solid var(--hairline); border-radius: var(--radius-s); background: var(--surface-2); }
  dt { font-size: 12px; color: var(--text-2); }
  dd { margin: 0; font-size: 13.5px; font-weight: 600; overflow-wrap: anywhere; }
  dd.open { color: var(--warning); }
  dd.unknown { color: var(--text-2); font-weight: 500; }
  :global(:root[data-theme='light']) dd.open { color: #875100; }
</style>
