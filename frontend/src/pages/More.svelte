<script lang="ts">
  import Icon from '../components/Icon.svelte';
  import { link } from '../lib/router.svelte';
  import { app } from '../lib/store.svelte';
  // Location moves to the bottom bar when Trips is hidden, so it is not listed twice.
  const tripsOn = $derived(app.data?.trips_available !== false);
  const items = $derived([
    ...(tripsOn ? [{ path: '/map', label: 'Location', desc: 'Map, places and movement', icon: 'map' }] : []),
    { path: '/health', label: 'Vehicle health', desc: 'Tyres, fluids, modes', icon: 'health' },
    { path: '/activity', label: 'Activity', desc: 'Timeline, command audit, alerts', icon: 'activity' },
    { path: '/settings', label: 'Settings', desc: app.boot?.access ? 'Alerts, tariffs, privacy' : 'Alerts, tariffs, users, privacy', icon: 'settings' },
  ]);
</script>

<h1 class="h1" style="margin-bottom:16px">More</h1>
<div class="tiles">
  {#each items as it}
    <a class="card tile" href={it.path} use:link>
      <span class="ic"><Icon name={it.icon} size={22} /></span>
      <span class="t">{it.label}</span>
      <span class="d">{it.desc}</span>
    </a>
  {/each}
</div>
<div class="card foot">
  <div class="spread"><div class="wrap-any">{#if app.boot?.access}<b>Signed in with Cloudflare Access</b><div class="small faint">{app.me?.email}</div>{:else}<b>{app.me?.name}</b><div class="small faint">{app.me?.email} - {app.me?.role}</div>{/if}</div>
    <button class="btn sm" onclick={() => app.logout()}><Icon name="logout" size={16} />Sign out</button></div>
</div>

<style>
  .tiles { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .tile { display: flex; flex-direction: column; gap: 4px; color: var(--text); min-height: 132px; }
  .ic { width: 42px; height: 42px; border-radius: 13px; background: var(--accent-soft); color: var(--accent); display: grid; place-items: center; margin-bottom: 8px; }
  .t { font-weight: 620; }
  .d { font-size: 12.5px; color: var(--text-3); }
  .foot { margin-top: 14px; }
</style>
