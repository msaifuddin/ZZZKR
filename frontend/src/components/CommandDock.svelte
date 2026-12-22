<script lang="ts">
  // Shows the three stages of a remote command separately:
  // sent -> accepted by cloud -> confirmed by the car's reported state.
  import Icon from './Icon.svelte';
  import { app } from '../lib/store.svelte';

  const c = $derived(app.active);
  // Tell the page how tall the open dock is, so content can scroll clear of it.
  let dockH = $state(0);
  $effect(() => {
    document.documentElement.style.setProperty('--dock-h', c && dockH ? `${dockH + 14}px` : '0px');
    return () => document.documentElement.style.removeProperty('--dock-h');
  });
  type Stage = 'todo' | 'busy' | 'ok' | 'fail' | 'skip';
  const stages = $derived.by((): { label: string; st: Stage }[] => {
    if (!c) return [];
    const s = c.status;
    if (s === 'unknown') return [];
    const sent: Stage = s === 'sending' ? 'busy' : s === 'error' ? 'fail' : 'ok';
    const accepted: Stage = s === 'sending' ? 'todo' : s === 'rejected' || s === 'error' ? 'fail' : 'ok';
    let confirmed: Stage = 'todo';
    if (!c.verifiable) confirmed = s === 'done' ? 'skip' : accepted === 'fail' ? 'todo' : 'todo';
    else if (s === 'verifying' || s === 'accepted') confirmed = 'busy';
    else if (s === 'verified') confirmed = 'ok';
    else if (s === 'not_verified') confirmed = 'fail';
    else if (s === 'done') confirmed = 'skip'; // a released latch that nobody opened
    return [
      { label: 'Sent', st: sent },
      { label: 'Accepted', st: accepted },
      { label: c.verifiable ? 'Confirmed by car' : 'No state to confirm', st: confirmed },
    ];
  });
  const headline = $derived.by(() => {
    if (!c) return '';
    return {
      sending: 'Sending to the cloud...',
      accepted: 'Accepted by the cloud',
      verifying: 'Waiting for the car to report...',
      verified: 'Done - the car confirms it',
      not_verified: 'Accepted, but the car has not confirmed it',
      rejected: 'Rejected by the cloud',
      error: 'Could not send',
      done: c.verifiable ? 'Sent to the car' : 'Sent - the car does not report this action',
      unknown: 'Result unknown',
    }[c.status] ?? c.status;
  });
  const tone = $derived(!c ? '' : c.status === 'verified' || c.status === 'done' ? 'good' : c.status === 'not_verified' || c.status === 'unknown' ? 'warn' : c.status === 'rejected' || c.status === 'error' ? 'crit' : 'busy');
</script>

{#if c}
  <div class="dock {tone}" role="status" aria-live="polite" bind:clientHeight={dockH}>
    <div class="spread">
      <div class="row" style="gap:10px">
        <span class="badge">
          {#if tone === 'busy'}<span class="spin"></span>{:else if tone === 'good'}<Icon name="check" size={16} stroke={2.4} />{:else}<Icon name="alert" size={16} />{/if}
        </span>
        <div>
          <div class="t">{c.label}</div>
          <div class="h">{headline}</div>
        </div>
      </div>
      <button class="btn ghost icon sm" aria-label="Hide" onclick={() => (app.active = null)}><Icon name="x" size={16} /></button>
    </div>
    <ol class="stages">
      {#each stages as st}
        <li class={st.st}><span class="pip"></span>{st.label}</li>
      {/each}
    </ol>
    {#if c.message && (tone === 'warn' || tone === 'crit' || (c.status === 'done' && c.verifiable))}<div class="msg">{c.message}</div>{/if}
    {#if c.status === 'unknown'}<button class="btn sm" style="margin-top:10px" onclick={() => app.checkAgain()}><Icon name="refresh" size={16} />Check result</button>{/if}
  </div>
{/if}

<style>
  .dock { position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(var(--nav-h) + 14px + env(safe-area-inset-bottom));
    width: min(440px, calc(100vw - 24px)); background: var(--surface-3); border: 1px solid var(--hairline-strong); border-radius: 18px;
    padding: 12px 14px; box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45); z-index: 40; animation: up 0.3s var(--ease); }
  @media (min-width: 1024px) { .dock { bottom: 24px; left: auto; right: 24px; transform: none; } }
  @keyframes up { from { opacity: 0; transform: translate(-50%, 10px); } }
  .badge { width: 30px; height: 30px; border-radius: 50%; display: grid; place-items: center; background: var(--surface-2); flex: none; }
  .good .badge { background: rgba(10, 172, 35, 0.18); color: var(--good-text); }
  .warn .badge { background: var(--warning-soft); color: var(--warning); }
  .crit .badge { background: var(--critical-soft); color: var(--critical-text); }
  .t { font-weight: 620; font-size: 14px; }
  .h { font-size: 12.5px; color: var(--text-2); }
  .stages { display: flex; gap: 6px; list-style: none; padding: 0; margin: 10px 0 0; }
  .stages li { flex: 1; font-size: 11.5px; color: var(--text-3); display: flex; flex-direction: column; gap: 5px; }
  .stages .pip { height: 4px; border-radius: 2px; background: var(--surface); }
  .stages .ok { color: var(--text-2); } .stages .ok .pip { background: var(--good); }
  .stages .busy .pip { background: linear-gradient(90deg, var(--accent), transparent); background-size: 200% 100%; animation: load 1s linear infinite; }
  .stages .fail { color: var(--critical-text); } .stages .fail .pip { background: var(--critical); }
  .warn .stages .fail { color: var(--warning); } .warn .stages .fail .pip { background: var(--warning); }
  .stages .skip .pip { background: var(--hairline-strong); }
  @keyframes load { to { background-position: -200% 0; } }
  .msg { margin-top: 8px; font-size: 12.5px; color: var(--text-2); overflow-wrap: anywhere; }
  .spin { width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--accent); border-right-color: transparent; animation: spin 0.8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
