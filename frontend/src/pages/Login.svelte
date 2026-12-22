<script lang="ts">
  import Logo from '../components/Logo.svelte';
  import CarHero from '../components/CarHero.svelte';
  import { app } from '../lib/store.svelte';
  import { get, post, setCsrf } from '../lib/api';
  import type { Me } from '../lib/types';

  let email = $state('');
  let password = $state('');
  let error = $state('');
  let busy = $state(false);
  // Second step (two-step sign-in)
  let challenge = $state('');
  let code = $state('');
  let useRecovery = $state(false);

  async function finish() {
    const me = await get<Me>('/api/auth/me');
    setCsrf(me.csrf);
    await app.afterLogin(me);
  }
  async function submit(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    error = '';
    try {
      const r = await post<{ two_factor?: boolean; challenge?: string }>('/api/auth/login', { email, password });
      if (r.two_factor && r.challenge) {
        challenge = r.challenge;
        password = '';
        code = '';
        useRecovery = false;
      } else {
        await finish();
      }
    } catch (err) {
      error = (err as Error).message;
    }
    busy = false;
  }
  async function submitCode(e: SubmitEvent) {
    e.preventDefault();
    busy = true;
    error = '';
    try {
      const r = await post<{ used_recovery_code: boolean; recovery_codes_left: number }>('/api/auth/login/2fa', { challenge, code });
      await finish();
      if (r.used_recovery_code)
        app.toast(`Recovery code used. ${r.recovery_codes_left} left. Make new ones in Settings > Account if you are running low.`, r.recovery_codes_left <= 2 ? 'warn' : 'info');
    } catch (err) {
      error = (err as Error).message;
      code = '';
      // An expired or exhausted challenge needs the password again.
      if (/password again|Start again/.test(error)) challenge = '';
    }
    busy = false;
  }
  function backToPassword() {
    challenge = '';
    code = '';
    error = '';
  }
  async function demo() {
    busy = true;
    try {
      await post('/api/auth/demo-login');
      await finish();
    } catch (err) {
      error = (err as Error).message;
    }
    busy = false;
  }
</script>

<div class="wrap">
  <div class="panel">
    <div class="brand"><Logo size={38} /><span class="wordmark">ZZZKR</span></div>
    <div class="art"><CarHero /></div>
    {#if app.expired || app.boot?.access}
      <!-- Behind Cloudflare Access there is no ZZZKR login; this page only shows if the Access check failed. -->
      <h1 class="h1">Sign in</h1>
      <p class="muted">ZZZKR is signed in through Cloudflare Access. Your Cloudflare sign-in has expired or did not reach the app.</p>
      <button class="btn primary big" onclick={() => (location.href = '/')}>Sign in again</button>
    {:else if !app.boot && app.loadError}
      <h1 class="h1">Can not reach the server</h1>
      <p class="muted">{app.loadError}</p>
      <button class="btn primary big" onclick={() => location.reload()}>Try again</button>
    {:else if !app.boot}
      <!-- Until the server says how sign-in works, show no form (behind Access there is no password). -->
      <div class="skel" style="height:140px;border-radius:14px"></div>
    {:else if app.boot.demo_login}
      <h1 class="h1">Demo</h1>
      <p class="muted">This server runs in demo mode with a simulated car. Nothing here is real vehicle data, and commands only move the simulator.</p>
      <button class="btn primary big" disabled={busy} onclick={demo}>Open the demo</button>
    {:else if challenge}
      <h1 class="h1">Two-step sign-in</h1>
      <p class="muted">{useRecovery ? 'Enter one of your recovery codes. Each code works once.' : 'Enter the 6-digit code from your authenticator app.'}</p>
      <form onsubmit={submitCode} class="stack">
        {#if useRecovery}
          <div class="field"><label for="rc">Recovery code</label><input id="rc" class="input code" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="xxxxx-xxxxx" bind:value={code} required /></div>
        {:else}
          <!-- svelte-ignore a11y_autofocus -->
          <div class="field"><label for="tc">Code</label><input id="tc" class="input code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" maxlength="7" placeholder="123456" autofocus bind:value={code} required /></div>
        {/if}
        {#if error}<div class="err" role="alert">{error}</div>{/if}
        <button class="btn primary big" disabled={busy || !code.trim()}>{busy ? 'Checking...' : 'Verify'}</button>
      </form>
      <div class="alt">
        <button class="link" type="button" onclick={() => { useRecovery = !useRecovery; code = ''; error = ''; }}>{useRecovery ? 'Use the authenticator app instead' : 'Lost your phone? Use a recovery code'}</button>
        <button class="link" type="button" onclick={backToPassword}>Back</button>
      </div>
    {:else}
      <h1 class="h1">Sign in</h1>
      <form onsubmit={submit} class="stack">
        <div class="field"><label for="em">Email</label><input id="em" class="input" type="email" autocomplete="username" bind:value={email} required /></div>
        <div class="field"><label for="pw">Password</label><input id="pw" class="input" type="password" autocomplete="current-password" bind:value={password} required /></div>
        {#if error}<div class="err" role="alert">{error}</div>{/if}
        <button class="btn primary big" disabled={busy}>{busy ? 'Signing in...' : 'Sign in'}</button>
      </form>
    {/if}
    {#if error && app.boot?.demo_login}<div class="err">{error}</div>{/if}
    <p class="tiny faint foot">Independent self-hosted software. Not affiliated with Zeekr or Geely.</p>
  </div>
</div>

<style>
  .wrap { min-height: 100dvh; display: grid; place-items: center; padding: 20px; }
  .panel { width: min(420px, 100%); display: flex; flex-direction: column; gap: 14px; }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 650; }
  .wordmark { font-weight: 600; font-size: 13.5px; letter-spacing: 0.18em; text-transform: uppercase; }
  .art { margin: 4px -12px; }
  .big { height: 50px; font-size: 15px; width: 100%; }
  .err { color: var(--critical-text); font-size: 13.5px; }
  .foot { text-align: center; margin-top: 10px; }
  p { margin: 0; }
  .code { font-variant-numeric: tabular-nums; letter-spacing: 0.18em; font-size: 18px; }
  .alt { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .link { background: none; border: 0; padding: 0; color: var(--accent); font-size: 13.5px; font-weight: 560; cursor: pointer; }
</style>
