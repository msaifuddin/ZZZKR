<script lang="ts">
  // Time-series line/area chart: 2px lines, ~10% area wash, recessive hairline
  // grid, crosshair + tooltip on hover/touch, legend for 2+ series.
  import { compact, fmtDateTime, fmtDate, hhmm } from '../lib/format';

  type Series = { name: string; color: string; points: number[][]; unit?: string };
  let { series, height = 200, area = true, yMin = undefined, yMax = undefined, unit = '', digits = 0, emptyText = 'No history yet' }:
    { series: Series[]; height?: number; area?: boolean; yMin?: number; yMax?: number; unit?: string; digits?: number; emptyText?: string } = $props();

  let width = $state(600);
  let hover = $state<number | null>(null);
  const pad = { l: 40, r: 12, t: 10, b: 24 };

  const all = $derived(series.flatMap((s) => s.points));
  const empty = $derived(all.length === 0);
  const x0 = $derived(Math.min(...all.map((p) => p[0])));
  const x1 = $derived(Math.max(...all.map((p) => p[0])));
  const ext = $derived.by(() => {
    let lo = yMin ?? Math.min(...all.map((p) => p[1]));
    let hi = yMax ?? Math.max(...all.map((p) => p[1]));
    if (lo === hi) { lo -= 1; hi += 1; }
    const span = hi - lo;
    if (yMin === undefined) lo -= span * 0.08;
    if (yMax === undefined) hi += span * 0.08;
    return [lo, hi];
  });
  const ticks = $derived.by(() => niceTicks(ext[0], ext[1], 4));
  const tickDigits = $derived(ticks.length > 1 ? Math.max(0, Math.min(3, Math.ceil(-Math.log10(Math.abs(ticks[1] - ticks[0])) + 1e-9))) : 0);
  const fmtTick = (v: number) => (Math.abs(v) >= 10000 ? compact(v) : v.toLocaleString('en-AU', { minimumFractionDigits: tickDigits, maximumFractionDigits: tickDigits }));
  // A single reading sits in the middle rather than on the left edge.
  const sx = (x: number) => (x1 === x0 ? (pad.l + width - pad.r) / 2 : pad.l + ((x - x0) / (x1 - x0)) * (width - pad.l - pad.r));
  const sy = (y: number) => pad.t + (1 - (y - ext[0]) / (ext[1] - ext[0])) * (height - pad.t - pad.b);

  function niceTicks(lo: number, hi: number, n: number) {
    const raw = (hi - lo) / n;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
    const out: number[] = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(6));
    return out;
  }

  // A real gap is one much longer than the normal spacing. History is thinned to a
  // fixed number of points, so on 30/90-day views normal spacing is several hours.
  function gapFor(points: number[][]) {
    const d: number[] = [];
    for (let i = 1; i < points.length; i++) d.push(points[i][0] - points[i - 1][0]);
    d.sort((a, b) => a - b);
    const median = d.length ? d[Math.floor(d.length / 2)] : 0;
    return Math.max(3 * 3600, median * 3);
  }
  function path(points: number[][]) {
    // Break the line across real gaps: no data is not a straight line.
    const limit = gapFor(points);
    let d = '';
    let prev: number[] | null = null;
    for (const p of points) {
      const gap = prev && p[0] - prev[0] > limit;
      d += `${!prev || gap ? 'M' : 'L'}${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`;
      prev = p;
    }
    return d;
  }
  // Readings with no neighbour within 3 hours: a line needs two points, so draw a dot.
  function lonePoints(points: number[][]) {
    const gap = gapFor(points);
    return points.filter((p, i) => (i === 0 || p[0] - points[i - 1][0] > gap) && (i === points.length - 1 || points[i + 1][0] - p[0] > gap));
  }
  function areaPath(points: number[][]) {
    // One closed shape per unbroken stretch, so a data gap never becomes a filled wedge.
    if (points.length < 2) return '';
    const base = sy(Math.max(ext[0], Math.min(0, ext[1])) === ext[0] ? ext[0] : 0);
    const limit = gapFor(points);
    const segs: number[][][] = [];
    let cur: number[][] = [];
    for (const p of points) {
      if (cur.length && p[0] - cur[cur.length - 1][0] > limit) { segs.push(cur); cur = []; }
      cur.push(p);
    }
    if (cur.length) segs.push(cur);
    return segs.filter((s) => s.length > 1).map((s) =>
      `${path(s)}L${sx(s[s.length - 1][0]).toFixed(1)},${base}L${sx(s[0][0]).toFixed(1)},${base}Z`).join('');
  }

  const xTicks = $derived.by(() => {
    const span = x1 - x0;
    if (span <= 0) return [x0]; // one reading: one label
    const n = Math.max(2, Math.min(6, Math.floor(width / 110)));
    return Array.from({ length: n }, (_, i) => x0 + (span * i) / (n - 1));
  });
  const xLabel = (t: number) => (x1 - x0 <= 2 * 86400 ? hhmm(t) : fmtDate(t).slice(0, 5));

  function onMove(e: PointerEvent) {
    const rect = (e.currentTarget as SVGElement).getBoundingClientRect();
    const x = e.clientX - rect.left;
    const t = x0 + ((x - pad.l) / (width - pad.l - pad.r)) * (x1 - x0);
    hover = Math.max(x0, Math.min(x1, t));
  }
  const nearest = $derived.by(() => {
    if (hover == null) return [];
    return series.map((s) => {
      let best = s.points[0];
      for (const p of s.points) if (Math.abs(p[0] - hover!) < Math.abs(best[0] - hover!)) best = p;
      return { s, p: best };
    }).filter((x) => x.p);
  });
  const fmtV = (v: number, u: string) => `${v.toLocaleString('en-AU', { maximumFractionDigits: digits })}${u ? ' ' + u : ''}`;
</script>

<div class="chart" bind:clientWidth={width}>
  {#if series.length > 1}
    <div class="legend">
      {#each series as s}<span><i style="background:{s.color}"></i>{s.name}</span>{/each}
    </div>
  {/if}
  {#if empty}
    <div class="empty" style="height:{height}px">{emptyText}</div>
  {:else}
    <svg {width} {height} role="img" aria-label="{series.map((s) => s.name).join(', ')} over time"
      onpointermove={onMove} onpointerdown={onMove} onpointerleave={() => (hover = null)}>
      {#each ticks as t}
        <line x1={pad.l} x2={width - pad.r} y1={sy(t)} y2={sy(t)} class="grid" />
        <text x={pad.l - 8} y={sy(t) + 4} text-anchor="end" class="axis">{fmtTick(t)}</text>
      {/each}
      {#each xTicks as t, i}
        <text x={sx(t)} y={height - 6} text-anchor={i === 0 ? 'start' : i === xTicks.length - 1 ? 'end' : 'middle'} class="axis">{xLabel(t)}</text>
      {/each}
      {#each series as s}
        {#if area}<path d={areaPath(s.points)} fill={s.color} opacity="0.1" />{/if}
        <path d={path(s.points)} fill="none" stroke={s.color} stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
        {#each lonePoints(s.points) as p}<circle cx={sx(p[0])} cy={sy(p[1])} r="3" fill={s.color} />{/each}
      {/each}
      {#if hover != null && nearest.length}
        <line x1={sx(nearest[0].p[0])} x2={sx(nearest[0].p[0])} y1={pad.t} y2={height - pad.b} class="cross" />
        {#each nearest as n}
          <circle cx={sx(n.p[0])} cy={sy(n.p[1])} r="4.5" fill={n.s.color} stroke="var(--chart-surface)" stroke-width="2" />
        {/each}
      {/if}
    </svg>
    {#if hover != null && nearest.length}
      {@const left = sx(nearest[0].p[0])}
      <div class="tip" style="left:{Math.min(Math.max(left, 70), width - 70)}px">
        <div class="tip-t">{fmtDateTime(nearest[0].p[0])}</div>
        {#each nearest as n}
          <div class="tip-r"><i style="background:{n.s.color}"></i>{#if series.length > 1}<span>{n.s.name}</span>{/if}<b>{fmtV(n.p[1], n.s.unit ?? unit)}</b></div>
        {/each}
      </div>
    {/if}
  {/if}
</div>

<style>
  .chart :global(svg) { display: block; max-width: 100%; }
  .chart { position: relative; width: 100%; user-select: none; touch-action: pan-y; min-width: 0; }
  svg { display: block; overflow: visible; }
  .grid { stroke: var(--grid); stroke-width: 1; }
  .axis { font-size: 11px; fill: var(--text-3); font-variant-numeric: tabular-nums; }
  .cross { stroke: var(--text-3); stroke-width: 1; }
  .legend { display: flex; gap: 14px; font-size: 12.5px; color: var(--text-2); margin-bottom: 8px; flex-wrap: wrap; }
  .legend span { display: inline-flex; align-items: center; gap: 6px; }
  .legend i, .tip-r i { width: 10px; height: 3px; border-radius: 2px; display: inline-block; }
  .tip { position: absolute; top: 0; transform: translateX(-50%); background: var(--surface-3); border: 1px solid var(--hairline-strong);
    border-radius: 10px; padding: 7px 10px; font-size: 12px; pointer-events: none; box-shadow: var(--shadow); min-width: 120px; z-index: 2; }
  .tip-t { color: var(--text-3); margin-bottom: 3px; white-space: nowrap; }
  .tip-r { display: flex; align-items: center; gap: 6px; white-space: nowrap; }
  .tip-r span { color: var(--text-2); }
  .tip-r b { margin-left: auto; font-variant-numeric: tabular-nums; font-weight: 600; }
  .empty { display: grid; place-items: center; color: var(--text-3); font-size: 13px; border: 1px dashed var(--hairline-strong); border-radius: 12px; }
</style>
