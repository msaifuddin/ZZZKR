<script lang="ts">
  let { checked = $bindable(false), label = '', disabled = false, onchange = undefined }:
    { checked?: boolean; label?: string; disabled?: boolean; onchange?: (v: boolean) => void } = $props();
</script>

<button type="button" role="switch" aria-checked={checked} aria-label={label} class="sw" class:on={checked} {disabled}
  onclick={() => { checked = !checked; onchange?.(checked); }}>
  <span></span>
</button>

<style>
  .sw { width: 46px; height: 28px; border-radius: 999px; border: 0; background: var(--surface-3); position: relative; flex: none; transition: background 0.2s; padding: 0; }
  .sw span { position: absolute; top: 3px; left: 3px; width: 22px; height: 22px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.3); transition: transform 0.2s var(--ease); }
  .sw.on { background: var(--accent); }
  .sw.on span { transform: translateX(18px); }
  .sw:disabled { opacity: 0.4; cursor: not-allowed; }
</style>
