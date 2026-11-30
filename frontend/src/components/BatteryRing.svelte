<script lang="ts">
  // State-of-charge meter. Fill colour carries severity; the track is a lighter
  // step of the same hue. The charge limit is marked as a tick on the ring.
  let { soc, limit = null, charging = false, size = 168 }: { soc: number | null; limit?: number | null; charging?: boolean; size?: number } = $props();
  const r = 70;
  const C = 2 * Math.PI * r;
  const arc = 0.78; // portion of the circle used
  const pct = $derived(soc == null ? 0 : Math.max(0, Math.min(100, soc)) / 100);
  const color = $derived(soc == null ? 'var(--text-3)' : soc < 15 ? 'var(--critical)' : soc < 25 ? 'var(--warning)' : 'var(--accent)');
  // The arc starts at the bottom-left and runs clockwise; angles are from the +x axis.
  const start = 90 + (360 * (1 - arc)) / 2;
  const limitAngle = $derived(limit == null ? null : start + (arc * 360 * Math.max(0, Math.min(100, limit))) / 100);
</script>

<div class="ring" style="width:{size}px;height:{size}px">
  <svg viewBox="0 0 180 180" width={size} height={size} aria-hidden="true">
    <g transform="rotate({start} 90 90)">
      <circle cx="90" cy="90" r={r} fill="none" stroke={color} stroke-opacity="0.16" stroke-width="12"
        stroke-dasharray="{C * arc} {C}" stroke-linecap="round" />
      <circle cx="90" cy="90" r={r} fill="none" stroke={color} stroke-width="12" class="fill" class:charging
        stroke-dasharray="{C * arc * pct} {C}" stroke-linecap="round" />
    </g>
    {#if limitAngle != null}
      <g transform="rotate({limitAngle} 90 90)">
        <line x1={90 + r - 9} y1="90" x2={90 + r + 9} y2="90" stroke="var(--text)" stroke-width="2.5" stroke-linecap="round" opacity="0.8" />
      </g>
    {/if}
  </svg>
  <div class="center">
    {#if soc == null}
      <div class="pct unavailable">--</div>
    {:else}
      <div class="pct num">{Math.round(soc)}<span>%</span></div>
      <div class="lbl">{charging ? 'Charging' : limit != null ? `Limit ${limit}%` : 'Battery'}</div>
    {/if}
  </div>
</div>

<style>
  .ring { position: relative; flex: none; }
  .center { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; padding-top: 4px; }
  .pct { font-size: 44px; font-weight: 680; letter-spacing: -0.04em; line-height: 1; }
  .pct span { font-size: 20px; font-weight: 600; color: var(--text-2); margin-left: 1px; }
  .lbl { font-size: 12px; color: var(--text-3); margin-top: 6px; }
  .fill { transition: stroke-dasharray 0.8s var(--ease); }
  .fill.charging { animation: glow 2s ease-in-out infinite; }
  @keyframes glow { 50% { opacity: 0.7; } }
</style>
