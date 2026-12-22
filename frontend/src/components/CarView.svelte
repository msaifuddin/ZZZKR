<script lang="ts">
  import { onMount } from 'svelte';
  import { CarViewer, FRAME, type Look } from '../lib/car3d';
  import type { View } from '../lib/orbit';
  import mesh from '../assets/7x/model/7x.bin?url';

  let { look, view, moving, onready, onfail }: { look: Look; view: View; moving: boolean; onready: () => void; onfail: (lost: boolean) => void } = $props();
  let canvas: HTMLCanvasElement;
  let viewer = $state.raw<CarViewer>();
  let size = $state(0);
  let light = $state(0.1);

  onMount(() => {
    let gone = false;
    const lost = () => { if (!gone) onfail(true); };
    canvas.addEventListener('webglcontextlost', lost);
    CarViewer.create(canvas, mesh, look).then(made => {
      if (gone) return made.dispose();
      viewer = made;
    }).catch(error => { console.warn(error); if (!gone) onfail(false); });
    const fit = new ResizeObserver(() => { size = Math.min(1800, Math.round(canvas.clientWidth * Math.min(devicePixelRatio, 3) / 2) * 2); });
    fit.observe(canvas);
    const themed = () => { light = document.documentElement.dataset.theme === 'light' ? 0.25 : 0.1; };
    const theme = new MutationObserver(themed);
    theme.observe(document.documentElement, { attributeFilter: ['data-theme'] });
    themed();
    return () => { gone = true; cancelAnimationFrame(queued); canvas.removeEventListener('webglcontextlost', lost); fit.disconnect(); theme.disconnect(); viewer?.dispose(); };
  });

  // On a phone that can not keep up, draw fewer pixels while the car turns and all of them once it stops.
  let detail = $state(1);
  $effect(() => {
    if (!moving) return;
    let last = 0, gap = 16;
    let frame = requestAnimationFrame(function tick(now) {
      if (last && now - last < 250) gap += (now - last - gap) * 0.15;
      last = now;
      if (gap > 24 && detail > 0.5) { detail = Math.max(0.5, detail * 0.8); gap = 16; }
      frame = requestAnimationFrame(tick);
    });
    return () => { cancelAnimationFrame(frame); detail = Math.min(1, detail * 1.1); };
  });
  // At most one picture per screen refresh, always of the latest view, and none while nothing moves.
  // Drawn straight away when this refresh has none yet; waiting for the next one would halve the pace.
  let queued = 0, shown = false;
  let drawn: unknown;
  let latest: (() => void) | undefined;
  $effect(() => {
    const made = viewer, at = view, full = size, glow = light, share = moving ? detail : 1;
    if (!made || !full) return;
    latest = () => {
      const width = Math.round(full * share / 2) * 2, height = Math.round(width * FRAME.h / FRAME.w);
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
      made.draw(at, glow);
      if (!shown) { shown = true; onready(); }
    };
    if (queued) return;
    const refresh = document.timeline.currentTime;
    if (drawn !== refresh) { drawn = refresh; latest(); return; }
    queued = requestAnimationFrame(() => { queued = 0; drawn = document.timeline.currentTime; latest?.(); });
  });
</script>

<canvas bind:this={canvas} aria-hidden="true"></canvas>

<style>canvas{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}</style>
