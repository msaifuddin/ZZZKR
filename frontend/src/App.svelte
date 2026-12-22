<script lang="ts">
  import Logo from './components/Logo.svelte';
  import { onMount } from 'svelte';
  import Icon from './components/Icon.svelte';
  import CommandDock from './components/CommandDock.svelte';
  import Overlays from './components/Overlays.svelte';
  import Fresh from './components/Fresh.svelte';
  import { app } from './lib/store.svelte';
  import { link, router } from './lib/router.svelte';
  import { zoneCity } from './lib/timezone';
  import { APP_VERSION, updates } from './lib/updates.svelte';
  import { zone } from './lib/zone.svelte';
  import Home from './pages/Home.svelte';
  import Controls from './pages/Controls.svelte';
  import Energy from './pages/Energy.svelte';
  import Trips from './pages/Trips.svelte';
  import MapPage from './pages/MapPage.svelte';
  import Health from './pages/Health.svelte';
  import Activity from './pages/Activity.svelte';
  import AutomationHistory from './pages/AutomationHistory.svelte';
  import Settings from './pages/Settings.svelte';
  import More from './pages/More.svelte';
  import Login from './pages/Login.svelte';
  import Setup from './pages/Setup.svelte';

  const allNav = [
    { path: '/', label: 'Home', icon: 'home' },
    { path: '/controls', label: 'Controls', icon: 'controls' },
    { path: '/energy', label: 'Energy', icon: 'energy' },
    { path: '/trips', label: 'Trips', icon: 'trips' },
    { path: '/map', label: 'Location', icon: 'map' },
    { path: '/health', label: 'Health', icon: 'health' },
    { path: '/activity', label: 'Activity', icon: 'activity' },
    { path: '/settings', label: 'Settings', icon: 'settings' },
  ];
  // Trips only appear when the account can get trips from Zeekr; otherwise Location takes its place on phones.
  // Trips shows only once the server says this account can read trips (no flash of the tab before that).
  const tripsOn = $derived(app.data?.trips_available === true);
  const nav = $derived(tripsOn ? allNav : allNav.filter((n) => n.path !== '/trips'));
  const mobileNav = $derived([allNav[0], allNav[1], allNav[2], tripsOn ? allNav[3] : allNav[4], { path: '/more', label: 'More', icon: 'grid' }]);
  const moreRoutes = $derived(tripsOn ? ['/more', '/map', '/health', '/activity', '/automation-history', '/settings'] : ['/more', '/health', '/activity', '/automation-history', '/settings']);

  const page = $derived(router.path);
  const authed = $derived(!!app.me);
  const conn = $derived(app.data?.connection);
  const cloudProblem = $derived(
    conn && !conn.synthetic && (conn.auth_paused_until || (conn.consecutive_failures ?? 0) >= 3 || !conn.configured),
  );

  onMount(() => app.init());
  // Trips is hidden for accounts Zeekr refuses the trip log to: a saved /trips link goes Home.
  $effect(() => {
    if (page === '/trips' && app.data && !tripsOn) router.go('/', true);
  });

  function isActive(p: string) {
    if (p === '/more') return moreRoutes.includes(page);
    if (p === '/settings') return page === p || page === '/automation-history'; // opened from Settings
    return page === p;
  }
</script>

{#if page === '/login'}
  <Login />
{:else if page === '/setup'}
  <Setup />
{:else if !authed}
  <div class="boot">
    {#if app.loadError}
      <div class="card" style="max-width:420px">
        <div class="h2">Can not reach the server</div>
        <p class="muted">{app.loadError}</p>
        <button class="btn primary" onclick={() => location.reload()}>Try again</button>
      </div>
    {:else}
      <div class="logo-pulse"><Logo size={64} /></div>
    {/if}
  </div>
{:else}
  <div class="shell">
    <aside class="side">
      <div class="brand">
        <Logo size={38} />
        <div class="wrap-any">
          <div class="bn">ZZZKR</div>
          <div class="tiny faint">{app.data?.vehicle.name ?? ''}</div>
        </div>
      </div>
      <nav aria-label="Main">
        {#each nav as n}
          <a href={n.path} use:link class:active={isActive(n.path)} aria-current={isActive(n.path) ? 'page' : undefined}>
            <Icon name={n.icon} size={19} /><span>{n.label}</span>
          </a>
        {/each}
      </nav>
      <div class="side-foot">
        {#if app.state}<Fresh reported={app.state.reported_at} fetched={app.state.fetched_at} label="Vehicle data" />{/if}
        <div class="tiny faint wrap-any">{app.boot?.access ? app.me?.email : `${app.me?.name} - ${app.me?.role}`}</div>
      </div>
    </aside>

    <div class="main">
      {#if app.synthetic}
        <div class="banner demo" role="note"><Icon name="info" size={16} />Demo mode - every reading, trip and charge on this page is synthetic.</div>
      {/if}
      {#if cloudProblem}
        <div class="banner warn" role="alert">
          <Icon name="alert" size={16} />
          {#if !conn?.configured}Cloud account not set up yet. <a href="/settings?tab=cloud" use:link>Set it up</a>
          {:else if conn?.auth_paused_until}Cloud sign-in failed; polling is paused. <a href="/settings?tab=cloud" use:link>Check the account</a>
          {:else}Can not reach the Zeekr cloud right now. Values below may be out of date.{/if}
        </div>
      {/if}
      {#if !app.online}
        <div class="banner warn"><Icon name="cloud" size={16} />You are offline. Showing the last data this device received.</div>
      {/if}
      {#if app.pushLost}
        <div class="banner warn zone" role="region" aria-label="Alerts">
          <Icon name="alert" size={16} /><span class="txt">Alerts have stopped on this device.</span>
          <span class="acts"><button class="btn sm" onclick={() => app.turnOnPush()}>Turn on again</button>
            <button class="btn sm ghost" onclick={() => app.keepPushOff()}>Keep off</button></span>
        </div>
      {/if}
      {#if app.askZone}
        <div class="banner info zone" role="region" aria-label="Time zone">
          <Icon name="info" size={16} /><span class="txt">This device is on {zoneCity(app.deviceZone)} time, but ZZZKR uses {zoneCity(zone.name)} time.</span>
          <span class="acts"><button class="btn sm" onclick={() => app.setZone(app.deviceZone)}>Switch to {zoneCity(app.deviceZone)}</button>
            <button class="btn sm ghost" onclick={() => app.keepZone()}>Keep {zoneCity(zone.name)}</button></span>
        </div>
      {/if}
      {#if updates.notice === 'reload'}
        <div class="banner info zone" role="region" aria-label="Update">
          <Icon name="info" size={16} /><span class="txt">ZZZKR was updated to {updates.status?.current}.</span>
          <span class="acts"><button class="btn sm" onclick={() => location.reload()}>Reload</button></span>
        </div>
      {:else if updates.notice === 'available' && !(page === '/settings' && router.query.get('tab') === 'about')}
        <div class="banner {updates.status?.important ? 'warn' : 'info'} zone" role="region" aria-label="Update">
          <Icon name={updates.status?.important ? 'alert' : 'info'} size={16} /><span class="txt">{updates.status?.important ? 'Important update' : 'Update available'}: ZZZKR {updates.status?.latest}.</span>
          <span class="acts"><button class="btn sm" onclick={() => router.go('/settings?tab=about')}>See what's new</button>
            <button class="btn sm ghost" onclick={() => updates.hide()}>Later</button></span>
        </div>
      {:else if updates.notice === 'new'}
        <div class="banner info zone" role="region" aria-label="What's new">
          <Icon name="info" size={16} /><span class="txt">You now have ZZZKR {APP_VERSION}.</span>
          <span class="acts"><button class="btn sm" onclick={() => router.go('/settings?tab=about')}>See what's new</button>
            <button class="btn sm ghost" onclick={() => updates.markSeen()}>Close</button></span>
        </div>
      {/if}
      <main class="content">
        {#key page}
          <div class="enter">
            {#if page === '/'}<Home />
            {:else if page === '/controls'}<Controls />
            {:else if page === '/energy'}<Energy />
            {:else if page === '/trips' && tripsOn}<Trips />
            {:else if page === '/map'}<MapPage />
            {:else if page === '/health'}<Health />
            {:else if page === '/activity'}<Activity />
            {:else if page === '/automation-history'}<AutomationHistory />
            {:else if page === '/settings'}<Settings />
            {:else if page === '/more'}<More />
            {:else}<Home />{/if}
          </div>
        {/key}
      </main>
    </div>

    <nav class="bottom" aria-label="Main">
      {#each mobileNav as n}
        <a href={n.path} use:link class:active={isActive(n.path)} aria-current={isActive(n.path) ? 'page' : undefined}>
          <Icon name={n.icon} size={22} /><span>{n.label}</span>
        </a>
      {/each}
    </nav>
  </div>
  <CommandDock />
{/if}
<Overlays />

<style>
  .boot { min-height: 100dvh; display: grid; place-items: center; padding: 20px; }
  .logo-pulse { animation: lp 1.4s ease-in-out infinite; }
  @keyframes lp { 50% { transform: scale(0.94); opacity: 0.6; } }
  .shell { min-height: 100dvh; }
  .side { display: none; }
  /* The top safe area sits on .main so status banners also stay below the phone's status bar. */
  .main { min-width: 0; padding-top: env(safe-area-inset-top); }
  /* --dock-h: height of the open command dock (set by CommandDock), so it never covers the last controls. */
  .content { padding: 14px 16px calc(var(--nav-h) + 28px + var(--dock-h, 0px) + env(safe-area-inset-bottom)); max-width: 1320px; margin: 0 auto; }
  .banner { display: flex; align-items: center; gap: 8px; padding: 9px 16px; font-size: 13px; font-weight: 520; }
  .banner.zone { flex-wrap: wrap; }
  .banner.zone .txt { flex: 1 1 240px; min-width: 0; }
  .banner.zone .acts { display: flex; gap: 8px; flex-wrap: wrap; margin-left: auto; }
  .banner.demo, .banner.info { background: var(--info-soft); color: var(--info); }
  .banner.warn { background: var(--warning-soft); color: var(--warning); }
  :global(:root[data-theme='light']) .banner.warn { color: #7a5000; }
  .banner a { color: inherit; text-decoration: underline; }
  .bottom { position: fixed; left: 0; right: 0; bottom: 0; height: calc(var(--nav-h) + env(safe-area-inset-bottom)); padding-bottom: env(safe-area-inset-bottom);
    display: grid; grid-template-columns: repeat(5, 1fr); background: color-mix(in srgb, var(--surface) 88%, transparent); backdrop-filter: blur(18px) saturate(1.4);
    border-top: 1px solid var(--hairline); z-index: 30; }
  .bottom a { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; color: var(--text-3); font-size: 11px; font-weight: 560; position: relative; }
  .bottom a.active { color: var(--text); }
  .bottom a.active::before { content: ''; position: absolute; top: 7px; width: 52px; height: 30px; border-radius: 15px; background: var(--accent-soft); z-index: -1; }
  .bottom a.active :global(.ico) { color: var(--accent); }

  @media (min-width: 1024px) {
    .shell { display: grid; grid-template-columns: 248px 1fr; }
    .side { display: flex; flex-direction: column; position: sticky; top: 0; height: 100dvh; padding: 22px 14px; border-right: 1px solid var(--hairline);
      background: color-mix(in srgb, var(--surface) 55%, transparent); }
    .bottom { display: none; }
    .content { padding: 26px 32px calc(48px + var(--dock-h, 0px)); }
    .brand { display: flex; gap: 12px; align-items: center; padding: 0 8px 22px; }

    .bn { font-weight: 600; font-size: 13px; letter-spacing: 0.16em; text-transform: uppercase; }
    nav { display: flex; flex-direction: column; gap: 2px; }
    .side nav a { display: flex; align-items: center; gap: 12px; height: 42px; padding: 0 12px; border-radius: 12px; color: var(--text-2); font-weight: 540; font-size: 14.5px; }
    .side nav a:hover { background: var(--surface-2); color: var(--text); }
    .side nav a.active { background: var(--accent-soft); color: var(--text); }
    .side nav a.active :global(.ico) { color: var(--accent); }
    .side-foot { margin-top: auto; display: flex; flex-direction: column; gap: 6px; padding: 0 10px; }
  }
</style>
