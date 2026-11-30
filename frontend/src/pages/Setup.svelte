<script lang="ts">
  import Logo from '../components/Logo.svelte';
  import { app } from '../lib/store.svelte';
  import { get, post, setCsrf } from '../lib/api';
  import type { Me } from '../lib/types';

  let token = $state('');
  let name = $state('');
  let email = $state('');
  let password = $state('');
  let error = $state('');
  let busy = $state(false);

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    error = '';
    try {
      await post('/api/setup', app.boot?.access ? { setup_token: token, name } : { setup_token: token, email, name, password });
      const me = await get<Me>('/api/auth/me');
      setCsrf(me.csrf);
      app.boot = await get('/api/bootstrap');
      await app.afterLogin(me);
      location.href = '/settings?tab=cloud';
    } catch (err) {
      error = (err as Error).message;
    }
    busy = false;
  }
</script>

<div class="wrap">
  <form class="panel card pad-l" onsubmit={submit}>
    <div class="brand"><Logo size={38} /><span>First-time setup</span></div>
    <p class="muted small">Create the admin account for this server. The setup token is printed in the server log when it starts
      (<code>docker compose logs zzzkr</code>).</p>
    <div class="field"><label for="tk">Setup token</label><input id="tk" class="input" bind:value={token} autocomplete="off" required /></div>
    <div class="field"><label for="nm">Your name</label><input id="nm" class="input" bind:value={name} /></div>
    {#if !app.boot && app.loadError}
    <p class="err" role="alert">Can not reach the server: {app.loadError} <button class="btn sm" type="button" onclick={() => location.reload()}>Try again</button></p>
    {:else if !app.boot}
    <div class="skel" style="height:90px;border-radius:12px"></div>
    {:else if !app.boot.access}
    <div class="field"><label for="em">Email</label><input id="em" class="input" type="email" autocomplete="username" bind:value={email} required /></div>
    <div class="field"><label for="pw">Password (10+ characters)</label><input id="pw" class="input" type="password" autocomplete="new-password" bind:value={password} required minlength="10" /></div>
    {:else}
    <p class="small muted">Your admin account uses the email you signed in to Cloudflare Access with.</p>
    {/if}
    {#if error}<div class="err" role="alert">{error}</div>{/if}
    <button class="btn primary" style="height:48px" disabled={busy || !app.boot}>{busy ? 'Creating...' : 'Create admin account'}</button>
    <p class="tiny faint">Next you will connect the Zeekr cloud account. Your Zeekr password is never needed in chat or anywhere else but this server.</p>
  </form>
</div>

<style>
  .wrap { min-height: 100dvh; display: grid; place-items: center; padding: 20px; }
  .panel { width: min(440px, 100%); display: flex; flex-direction: column; gap: 14px; }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 650; font-size: 17px; }

  .err { color: var(--critical-text); font-size: 13.5px; }
  p { margin: 0; }
</style>
