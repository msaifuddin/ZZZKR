<script lang="ts">
  // Column chart (one or two series side by side). Columns are capped at 24px,
  // 4px rounded data-end, square baseline, 2px surface gap between neighbours.
  import { compact } from '../lib/format';

  type S = { name: string; color: string; unit?: string };
  let { labels, series, values, height = 180, digits = 1, onselect = undefined }:
    { labels: string[]; series: S[]; values: number[][]; height?: number; digits?: number; onselect?: (i: number) => void } = $props();

  let width = $state(600);
  let hover = $state<number | null>(null);
  const pad = { l: 36, r: 8, t: 10, b: 22 };
  const max = $derived(Math.max(1e-6, ...values.flat()));
  const ticks = $derived.by(() => {
    const raw = max / 3;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
    const out = [];
    for (let v = 0; v <= max + step * 0.5; v += step) out.push(+v.toFixed(6));
    return out;
  });
  const top = $derived(ticks[ticks.length - 1] || max);
  const band = $derived((width - pad.l - pad.r) / Math.max(1, labels.length));
  const barW = $derived(Math.max(3, Math.min(24, (band - 4) / series.length - 2)));
  const sy = (v: number) => pad.t + (1 - v / top) * (height - pad.t - pad.b);
  const base = $derived(height - pad.b);

  function col(x: number, y: number, w: number) {
    const h = base - y;
    if (h <= 0.5) return '';
    const r = Math.min(4, h, w / 2);
    return `M${x},${base}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${base}Z`;
  }
  const every = $derived(Math.max(1, Math.ceil(labels.length / Math.max(2, Math.floor(width / 56)))));
</script>

<div class="chart" bind:clientWidth={width}>
  {#if series.length > 1}
    <div class="legend">{#each series as s}<span><i style="background:{s.color}"></i>{s.name}</span>{/each}</div>
  {/if}
  {#if !labels.length}
    <div class="empty" style="height:{height}px">No data for this period</div>
  {:else}
    <svg {width} {height} role="img" aria-label={series.map((s) => s.name).join(' and ')}>
      {#each ticks as t}
        <line x1={pad.l} x2={width - pad.r} y1={sy(t)} y2={sy(t)} class="grid" />
        <text x={pad.l - 8} y={sy(t) + 4} text-anchor="end" class="axis">{compact(t)}</text>
      {/each}
      {#each labels as l, i}
        {@const cx = pad.l + band * i + band / 2}
        {@const groupW = series.length * barW + (series.length - 1) * 2}
        <g role="presentation" onpointerenter={() => (hover = i)} onpointerleave={() => (hover = null)} onclick={() => onselect?.(i)}>
          <rect x={pad.l + band * i} y={pad.t} width={band} height={height - pad.t - pad.b} fill="transparent" />
          {#each series as s, j}
            <path d={col(cx - groupW / 2 + j * (barW + 2), sy(values[j][i] ?? 0), barW)} fill={s.color} opacity={hover == null || hover === i ? 1 : 0.55} />
          {/each}
        </g>
        {#if i % every === 0}
          <text x={cx} y={height - 6} text-anchor="middle" class="axis">{l}</text>
        {/if}
      {/each}
    </svg>
    {#if hover != null}
      {@const cx = pad.l + band * hover + band / 2}
      <div class="tip" style="left:{Math.min(Math.max(cx, 70), width - 70)}px">
        <div class="tip-t">{labels[hover]}</div>
        {#each series as s, j}
          <div class="tip-r"><i style="background:{s.color}"></i>{#if series.length > 1}<span>{s.name}</span>{/if}
            <b>{(values[j][hover] ?? 0).toLocaleString('en-AU', { maximumFractionDigits: digits })}{s.unit ? ' ' + s.unit : ''}</b></div>
        {/each}
      </div>
    {/if}
  {/if}
</div>

<style>
  .chart { position: relative; width: 100%; user-select: none; }
  svg { display: block; overflow: visible; }
  .grid { stroke: var(--grid); stroke-width: 1; }
  .axis { font-size: 11px; fill: var(--text-3); font-variant-numeric: tabular-nums; }
  .legend { display: flex; gap: 14px; font-size: 12.5px; color: var(--text-2); margin-bottom: 8px; }
  .legend span { display: inline-flex; align-items: center; gap: 6px; }
  .legend i, .tip-r i { width: 10px; height: 10px; border-radius: 3px; display: inline-block; }
  .tip { position: absolute; top: 0; transform: translateX(-50%); background: var(--surface-3); border: 1px solid var(--hairline-strong);
    border-radius: 10px; padding: 7px 10px; font-size: 12px; pointer-events: none; box-shadow: var(--shadow); z-index: 2; min-width: 110px; }
  .tip-t { color: var(--text-3); margin-bottom: 3px; white-space: nowrap; }
  .tip-r { display: flex; align-items: center; gap: 6px; white-space: nowrap; }
  .tip-r span { color: var(--text-2); }
  .tip-r b { margin-left: auto; font-variant-numeric: tabular-nums; }
  .empty { display: grid; place-items: center; color: var(--text-3); font-size: 13px; border: 1px dashed var(--hairline-strong); border-radius: 12px; }
</style>
