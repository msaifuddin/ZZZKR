<script lang="ts">
  // Leaflet map using tiles proxied (and cached) by the backend, so the browser
  // only ever talks to this server.
  import L from 'leaflet';
  import 'leaflet/dist/leaflet.css';
  import { onDestroy, onMount } from 'svelte';

  type Marker = { lat: number; lon: number; kind: 'car' | 'start' | 'end' | 'place'; label?: string; radius?: number };
  let { markers = [], lines = [], height = 320, zoom = 14, interactive = true }:
    { markers?: Marker[]; lines?: { points: number[][]; color?: string }[]; height?: number | string; zoom?: number; interactive?: boolean } = $props();

  let el: HTMLDivElement;
  let map: L.Map | null = null;
  let layer: L.LayerGroup | null = null;
  // While the view is the automatic fit (nobody has panned or zoomed), a resize or phone
  // rotation fits the route again instead of keeping a zoom that may cut it off.
  let autoFit = true;
  let fitting = false;
  let lastBounds: L.LatLngExpression[] = [];
  let drawnKey = '';
  function fit() {
    if (!map || !lastBounds.length) return;
    fitting = true;
    if (lastBounds.length > 1) map.fitBounds(L.latLngBounds(lastBounds), { padding: [36, 36], maxZoom: 16, animate: false });
    else map.setView(lastBounds[0], zoom, { animate: false });
    fitting = false;
  }

  function icon(kind: Marker['kind']) {
    const html = kind === 'car'
      ? '<div class="m-car"><span></span></div>'
      : `<div class="m-dot ${kind}"></div>`;
    return L.divIcon({ html, className: '', iconSize: kind === 'car' ? [34, 34] : [14, 14], iconAnchor: kind === 'car' ? [17, 17] : [7, 7] });
  }

  function draw() {
    if (!map || !layer) return;
    layer.clearLayers();
    const bounds: L.LatLngExpression[] = [];
    for (const ln of lines) {
      if (ln.points.length < 2) continue;
      L.polyline(ln.points as L.LatLngExpression[], { color: ln.color ?? '#338ced', weight: 4, opacity: 0.9, lineCap: 'round' }).addTo(layer);
      bounds.push(...(ln.points as L.LatLngExpression[]));
    }
    for (const m of markers) {
      if (m.kind === 'place' && m.radius) {
        L.circle([m.lat, m.lon], { radius: m.radius, color: '#45d4b5', weight: 1.5, fillOpacity: 0.08 }).addTo(layer);
      }
      const mk = L.marker([m.lat, m.lon], { icon: icon(m.kind), keyboard: false });
      if (m.label) mk.bindTooltip(m.label, { direction: 'top', offset: [0, -14] });
      mk.addTo(layer);
      bounds.push([m.lat, m.lon]);
    }
    lastBounds = bounds;
    // A new route or set of places fits again; a refreshed car position keeps the user's view.
    const key = JSON.stringify([lines.map((l) => [l.points.length, l.points[0], l.points[l.points.length - 1]]),
      markers.filter((m) => m.kind !== 'car').map((m) => [m.kind, m.lat, m.lon])]);
    if (key !== drawnKey) { drawnKey = key; autoFit = true; }
    if (autoFit) fit();
  }

  onMount(() => {
    map = L.map(el, { zoomControl: interactive, attributionControl: true, dragging: interactive, scrollWheelZoom: false,
      touchZoom: interactive, doubleClickZoom: interactive, keyboard: interactive });
    L.tileLayer('/tiles/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
    layer = L.layerGroup().addTo(map);
    map.setView([-33.87, 151.2], 11);
    draw();
    map.on('dragstart zoomstart', () => { if (!fitting) autoFit = false; });
    const ro = new ResizeObserver(() => {
      map?.invalidateSize();
      if (autoFit) fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  });
  onDestroy(() => map?.remove());

  $effect(() => {
    void markers;
    void lines;
    draw();
  });
</script>

<div class="map" bind:this={el} style="height:{typeof height === 'number' ? height + 'px' : height}"></div>

<style>
  .map { width: 100%; border-radius: var(--radius); overflow: hidden; z-index: 0; }
  :global(.m-car) { width: 34px; height: 34px; border-radius: 50%; background: rgba(69, 212, 181, 0.22); display: grid; place-items: center; animation: halo 2.4s ease-out infinite; }
  :global(.m-car span) { width: 16px; height: 16px; border-radius: 50%; background: #45d4b5; border: 3px solid #fff; box-shadow: 0 2px 6px rgba(0,0,0,.4); }
  :global(.m-dot) { width: 14px; height: 14px; border-radius: 50%; border: 3px solid #fff; box-shadow: 0 1px 4px rgba(0,0,0,.4); }
  :global(.m-dot.start) { background: #0aac23; }
  :global(.m-dot.end) { background: #dc3c3d; }
  :global(.m-dot.place) { background: #45d4b5; }
  @keyframes -global-halo { 0% { box-shadow: 0 0 0 0 rgba(69,212,181,.5); } 100% { box-shadow: 0 0 0 16px rgba(69,212,181,0); } }
</style>
