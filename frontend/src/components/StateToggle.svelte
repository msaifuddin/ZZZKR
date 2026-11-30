<script lang="ts">
  // A switch that only ever shows what the car reports. Tapping it asks for the
  // opposite (onturn); it does not flip itself, so a cancelled confirmation or a
  // rejected command can never leave it showing a state the car is not in.
  // on: true / false from the car, null when the car does not report it.
  let { on, label, disabled = false, pending = false, onturn }:
    { on: boolean | null | undefined; label: string; disabled?: boolean; pending?: boolean; onturn: (next: boolean) => void } = $props();
  const known = $derived(on === true || on === false);
</script>

<button type="button" role="switch" aria-checked={on === true ? 'true' : on === false ? 'false' : 'mixed'} aria-label={label}
  aria-busy={pending} class="sw" class:on={on === true} class:unknown={!known} class:pending disabled={disabled || !known}
  title={pending ? 'Waiting for the car to confirm' : !known ? 'The car has not reported this' : undefined}
  onclick={() => known && onturn(!on)}>
  <span></span>
</button>

<style>
  .sw { width: 46px; height: 28px; border-radius: 999px; border: 0; background: var(--surface-3); position: relative; flex: none; transition: background 0.2s; padding: 0; }
  .sw span { position: absolute; top: 3px; left: 3px; width: 22px; height: 22px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.3); transition: transform 0.2s var(--ease); }
  .sw.on { background: var(--accent); }
  .sw.on span { transform: translateX(18px); }
  /* Not reported: knob in the middle, so it reads as neither on nor off. */
  .sw.unknown span { transform: translateX(9px); opacity: 0.7; }
  .sw.pending span { animation: wait 1s ease-in-out infinite alternate; }
  @keyframes wait { from { opacity: 1; } to { opacity: 0.35; } }
  .sw:disabled { opacity: 0.4; cursor: not-allowed; }
  .sw.pending:disabled { opacity: 1; }
</style>
