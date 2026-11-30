<script lang="ts">
  // Top-down schematic (front at the top). Shows doors, windows, boot, frunk,
  // sunshade and tyres. Unknown values are drawn neutral, never as "closed".
  import { app as appStore } from '../lib/store.svelte';
  import { fmtPressure, PRESSURE_UNIT } from '../lib/format';
  import type { Pos, VehicleState } from '../lib/types';

  let { s, mode = 'security' }: { s: VehicleState['sections'] | null; mode?: 'security' | 'tyres' } = $props();

  const doors = $derived(s?.security.doors);
  const wins = $derived(s?.windows.windows);
  const tyres = $derived(s?.health.tyres);

  const doorGeom: Record<Pos, { x: number; y: number; side: 'l' | 'r' }> = {
    fl: { x: 46, y: 150, side: 'l' }, rl: { x: 46, y: 222, side: 'l' },
    fr: { x: 154, y: 150, side: 'r' }, rr: { x: 154, y: 222, side: 'r' },
  };
  const tyreGeom: Record<Pos, { x: number; y: number }> = { fl: { x: 21, y: 104 }, fr: { x: 179, y: 104 }, rl: { x: 21, y: 290 }, rr: { x: 179, y: 290 } };

  function doorClass(p: Pos) {
    const d = doors?.[p];
    if (!d || d.open == null) return 'unk';
    return d.open ? 'open' : 'ok';
  }
  function winClass(p: Pos) {
    const w = wins?.[p];
    if (!w || w.open == null) return 'unk';
    return w.open ? 'open' : 'ok';
  }
  function tyreClass(p: Pos) {
    const t = tyres?.[p];
    if (!t || t.pressure_kpa == null) return 'unk';
    if (t.warning || t.temp_warning) return 'warn';
    return 'ok';
  }
  const boot = $derived(s?.security.boot.open == null ? 'unk' : s?.security.boot.open ? 'open' : 'ok');
  const frunk = $derived(s?.security.frunk.open == null ? 'unk' : s?.security.frunk.open ? 'open' : 'ok');
  const shade = $derived(s?.windows.sunshade.open == null ? 'unk' : s?.windows.sunshade.open ? 'open' : 'ok');
</script>

<svg viewBox={mode === 'tyres' ? '-86 0 372 390' : '6 0 188 390'} class="top" role="img" aria-label="Top view of the car showing openings{mode === 'tyres' ? ' and tyre pressures' : ''}">
  <!-- body -->
  <path class="body" d="M100 18 C134 18 160 28 166 52 L172 110 L172 300 C172 340 160 368 100 372 C40 368 28 340 28 300 L28 110 L34 52 C40 28 66 18 100 18 Z" />
  <!-- tyres -->
  {#each Object.entries(tyreGeom) as [p, g]}
    <rect x={g.x - 8} y={g.y - 24} width="16" height="48" rx="6" class="tyre {mode === 'tyres' ? tyreClass(p as Pos) : ''}" />
  {/each}

  <!-- frunk -->
  <path class="panel {frunk}" d="M100 26 C128 26 150 34 156 54 L160 92 L40 92 L44 54 C50 34 72 26 100 26 Z" />
  <!-- windscreen -->
  <path class="glass" d="M46 112 C60 100 140 100 154 112 L150 140 L50 140 Z" />
  <!-- roof / sunshade -->
  <rect x="54" y="146" width="92" height="118" rx="14" class="roof {shade}" />
  <!-- rear glass -->
  <path class="glass" d="M52 272 L148 272 L150 296 C130 304 70 304 50 296 Z" />
  <!-- boot -->
  <path class="panel {boot}" d="M38 306 L162 306 L160 330 C156 352 140 362 100 364 C60 362 44 352 40 330 Z" />

  <!-- doors and windows -->
  {#each Object.entries(doorGeom) as [p, g]}
    {@const cls = doorClass(p as Pos)}
    <g class="door {cls}" transform={cls === 'open' ? `rotate(${g.side === 'l' ? -24 : 24} ${g.x} ${g.y - 34})` : ''}>
      <rect x={g.side === 'l' ? g.x - 18 : g.x + 10} y={g.y - 34} width="8" height="68" rx="3" />
    </g>
    <rect class="win {winClass(p as Pos)}" x={g.side === 'l' ? g.x - 4 : g.x - 2} y={g.y - 28} width="6" height="56" rx="3" />
  {/each}

  {#if mode === 'tyres'}
    {#each Object.entries(tyreGeom) as [p, g]}
      {@const t = tyres?.[p as Pos]}
      <text x={g.x < 100 ? g.x - 16 : g.x + 16} y={g.y - 2} text-anchor={g.x < 100 ? 'end' : 'start'} class="tlabel {tyreClass(p as Pos)}">
        {fmtPressure(t?.pressure_kpa, appStore.tyreUnit)}
      </text>
      <text x={g.x < 100 ? g.x - 16 : g.x + 16} y={g.y + 13} text-anchor={g.x < 100 ? 'end' : 'start'} class="tunit">
        {PRESSURE_UNIT[appStore.tyreUnit]}{t?.temp_c != null ? ` - ${Math.round(t.temp_c)}°` : ''}
      </text>
    {/each}
  {/if}
</svg>

<style>
  .top { width: 100%; height: 100%; max-height: 360px; display: block; overflow: visible; }
  .body { fill: var(--surface-3); stroke: var(--hairline-strong); stroke-width: 1.5; }
  .panel { fill: var(--surface-2); stroke: var(--hairline-strong); stroke-width: 1; transition: fill 0.3s; }
  .panel.open { fill: var(--warning-soft); stroke: var(--warning); }
  .panel.unk { fill: var(--surface-2); stroke-dasharray: 3 3; }
  .glass { fill: color-mix(in srgb, var(--info) 22%, var(--surface-2)); stroke: var(--hairline-strong); }
  .roof { fill: color-mix(in srgb, var(--info) 12%, var(--surface-2)); stroke: var(--hairline-strong); }
  .roof.open { fill: color-mix(in srgb, var(--warning) 22%, var(--surface-2)); stroke: var(--warning); }
  .door rect { fill: var(--surface); stroke: var(--hairline-strong); transition: transform 0.4s var(--ease); }
  .door { transition: transform 0.4s var(--ease); }
  .door.open rect { fill: var(--warning); stroke: var(--warning); }
  .door.unk rect { stroke-dasharray: 3 3; }
  .win { fill: var(--surface-3); }
  .win.ok { fill: color-mix(in srgb, var(--info) 35%, var(--surface-3)); }
  .win.open { fill: var(--warning); }
  .tyre { fill: #262c33; stroke: var(--hairline-strong); stroke-width: 1.5; }
  .tyre.ok { stroke: var(--good); }
  .tyre.warn { stroke: var(--critical); stroke-width: 2; }
  .tlabel { font-size: 17px; font-weight: 650; fill: var(--text); font-variant-numeric: tabular-nums; }
  .tlabel.warn { fill: var(--critical-text); }
  .tlabel.unk { fill: var(--text-3); }
  .tunit { font-size: 10.5px; fill: var(--text-3); }
</style>
