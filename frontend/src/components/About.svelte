<script lang="ts">
  import Icon from './Icon.svelte';
  import Toggle from './Toggle.svelte';
  import { app } from '../lib/store.svelte';
  import { fmtDateTime } from '../lib/format';
  import { APP_VERSION, releases, updates } from '../lib/updates.svelte';
  import type { Release } from '../lib/types';

  const GITHUB = 'https://github.com/msaifuddin/ZZZKR';
  const admin = $derived(!!app.me?.is_admin);
  const st = $derived(updates.status);
  const day = (d: string) => (d ? d.split('-').reverse().join('/') : '');

  $effect(() => { if (updates.notice === 'new') updates.markSeen(); });

  async function check() {
    try { await updates.check(); } catch (e) { app.toast((e as Error).message, 'crit'); }
  }
  async function setEnabled(on: boolean) {
    try { await updates.setEnabled(on); } catch (e) { app.toast((e as Error).message, 'crit'); }
  }
</script>

{#snippet notes(r: Release)}
  <p class="small">{r.summary}</p>
  {#if r.changes.length}<ul class="small muted list">{#each r.changes as c}<li>{c}</li>{/each}</ul>{/if}
{/snippet}

<section class="card">
  <div class="spread">
    <div><h2 class="h3">ZZZKR {APP_VERSION}</h2><div class="small muted">Released {day(releases[0].date)}</div></div>
    {#if admin}<button class="btn sm" disabled={updates.checking} onclick={check}><Icon name="refresh" size={16} />{updates.checking ? 'Checking...' : 'Check for updates'}</button>{/if}
  </div>
  {#if st && st.current !== APP_VERSION}
    <p class="small">The server now runs {st.current}. Reload to use it.</p>
    <button class="btn primary sm" onclick={() => location.reload()}>Reload</button>
  {/if}
  {#if admin && st}
    <p class="small state" role="status">
      {#if st.latest}<span class="pill {st.important ? 'warn' : 'info'}">{st.latest} is available</span>
      {:else if st.error}{st.error}
      {:else if st.checked_at}<span class="pill good">Up to date</span>
      {:else}Not checked yet.{/if}
      {#if st.checked_at}<span class="faint">Checked {fmtDateTime(st.checked_at)}</span>{/if}
      {#if st.latest && st.error}<span class="faint">Last try: {st.error}</span>{/if}
    </p>
    {#if st.auto}<div class="line"><div><div>Check once a day</div>
        <div class="hint">The server downloads the latest release notes from GitHub when someone opens the app. Nothing about you or the car is sent; GitHub sees the server's address. Updates are never installed by themselves.</div></div>
      <Toggle checked={st.enabled} onchange={setEnabled} label="Check for updates once a day" /></div>{/if}
  {/if}
</section>

{#if admin && st?.latest}
  <section class="card">
    <h2 class="h3">Update to {st.latest}</h2>
    {#each st.releases as r}
      {#if st.releases.length > 1}<h3 class="ver">{r.version} <span class="faint">{day(r.date)}</span></h3>{/if}
      {@render notes(r)}
    {/each}
    <h3 class="ver">How to update</h3>
    {#if app.boot?.access}
      <p class="small">On the computer ZZZKR was installed from, in its <code>zzzkr</code> folder:</p>
      <pre class="cmd">cd cloudflare{'\n'}npm run update</pre>
      <p class="small">Or open that folder in an AI coding agent and say: <i>Update ZZZKR by following AGENTS.md.</i></p>
    {:else}
      <p class="small">Download a backup first (<b>Data and privacy</b>). Then, on the server, in the <code>zzzkr</code> folder:</p>
      <pre class="cmd">git pull{'\n'}docker compose up -d --build</pre>
      <p class="small">If you use the included Caddy for HTTPS, the second line is:</p>
      <pre class="cmd">docker compose --profile https up -d --build</pre>
    {/if}
    <p class="small muted">Your data, accounts and settings stay as they are. <a href="{GITHUB}/releases/tag/v{st.latest}" target="_blank" rel="noopener">Release on GitHub</a></p>
  </section>
{/if}

<section class="card">
  <h2 class="h3">What's new in {APP_VERSION}</h2>
  {@render notes(releases[0])}
  {#if releases.length > 1}
    <details><summary class="small">Earlier versions</summary>
      {#each releases.slice(1) as r}<h3 class="ver">{r.version} <span class="faint">{day(r.date)}</span></h3>{@render notes(r)}{/each}
    </details>
  {/if}
</section>

<style>
  .state { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 12px 0 0; }
  .line { display: flex; justify-content: space-between; align-items: center; gap: 14px; padding-top: 14px; margin-top: 14px; border-top: 1px solid var(--hairline); }
  .ver { font-size: 14px; font-weight: 620; margin: 16px 0 0; }
  .list { padding-left: 18px; line-height: 1.6; margin: 0; }
  .list li { margin: 4px 0; }
  .cmd { margin: 8px 0; padding: 10px 12px; border-radius: 10px; background: var(--surface-2); font-size: 13px; line-height: 1.6; user-select: all; white-space: pre-wrap; overflow-wrap: anywhere; }
  summary { cursor: pointer; margin-top: 10px; font-weight: 560; }
</style>
