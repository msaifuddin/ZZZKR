<script lang="ts">
  // Confirmation sheet for sensitive commands, plus toasts.
  import Icon from './Icon.svelte';
  import { app } from '../lib/store.svelte';

  function close(ok: boolean) {
    const r = app.confirmReq;
    app.confirmReq = null;
    r?.resolve(ok);
  }
  function onKey(e: KeyboardEvent) {
    if (app.confirmReq && e.key === 'Escape') close(false);
  }
</script>

<svelte:window onkeydown={onKey} />

{#if app.confirmReq}
  <div class="scrim" role="presentation" onclick={() => close(false)}></div>
  <div class="sheet" role="alertdialog" aria-modal="true" aria-labelledby="cf-title">
    <div class="grab"></div>
    <div class="ic" class:danger={app.confirmReq.danger}><Icon name={app.confirmReq.danger ? 'shield' : 'info'} size={22} /></div>
    <h2 id="cf-title" class="h2">{app.confirmReq.title}</h2>
    <p class="muted">{app.confirmReq.body}</p>
    <div class="actions">
      <button class="btn" onclick={() => close(false)}>Cancel</button>
      <button class="btn {app.confirmReq.danger ? 'danger' : 'primary'}" onclick={() => close(true)}>{app.confirmReq.confirmLabel}</button>
    </div>
  </div>
{/if}

<div class="toasts" aria-live="polite">
  {#each app.toasts as t (t.id)}
    <div class="toast {t.kind}">
      <Icon name={t.kind === 'good' ? 'check' : t.kind === 'info' ? 'info' : 'alert'} size={18} />
      <span>{t.text}</span>
    </div>
  {/each}
</div>

<style>
  .scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.55); backdrop-filter: blur(3px); z-index: 60; animation: fade 0.2s; }
  .sheet { position: fixed; left: 50%; bottom: 0; transform: translateX(-50%); width: min(480px, 100vw); background: var(--surface);
    border: 1px solid var(--hairline-strong); border-radius: 24px 24px 0 0; padding: 14px 22px calc(22px + env(safe-area-inset-bottom)); z-index: 61;
    max-height: calc(100dvh - 16px - env(safe-area-inset-top)); overflow-y: auto; overflow-wrap: anywhere;
    animation: rise 0.28s var(--ease); }
  @media (min-width: 700px) { .sheet { bottom: auto; top: 50%; transform: translate(-50%, -50%); border-radius: 24px; animation: pop 0.2s var(--ease); } .grab { display: none; } }
  .grab { width: 40px; height: 4px; border-radius: 2px; background: var(--hairline-strong); margin: 0 auto 14px; }
  .ic { width: 44px; height: 44px; border-radius: 14px; display: grid; place-items: center; background: var(--accent-soft); color: var(--accent); margin-bottom: 12px; }
  .ic.danger { background: var(--critical-soft); color: var(--critical-text); }
  .sheet p { margin: 8px 0 18px; font-size: 14px; }
  .actions { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .actions .btn { height: 48px; }
  @keyframes fade { from { opacity: 0; } }
  @keyframes rise { from { transform: translate(-50%, 100%); } }
  @keyframes pop { from { opacity: 0; transform: translate(-50%, -46%); } }
  .toasts { position: fixed; top: calc(12px + env(safe-area-inset-top)); left: 50%; transform: translateX(-50%); z-index: 70; display: flex;
    flex-direction: column; gap: 8px; width: min(440px, calc(100vw - 24px)); pointer-events: none; }
  .toast { display: flex; gap: 10px; align-items: flex-start; padding: 11px 14px; border-radius: 14px; background: var(--surface-3);
    border: 1px solid var(--hairline-strong); box-shadow: 0 12px 30px rgba(0, 0, 0, 0.35); font-size: 13.5px; animation: drop 0.25s var(--ease); }
  .toast span { min-width: 0; overflow-wrap: anywhere; }
  .toast.good :global(.ico) { color: var(--good-text); }
  .toast.warn :global(.ico) { color: var(--warning); }
  .toast.crit :global(.ico) { color: var(--critical-text); }
  .toast.info :global(.ico) { color: var(--info); }
  @keyframes drop { from { opacity: 0; transform: translateY(-8px); } }
</style>
