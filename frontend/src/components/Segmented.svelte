<script lang="ts">
  let { options, value = $bindable(), onchange = undefined, label = 'Range' }:
    { options: { value: string; label: string }[]; value: string; onchange?: (v: string) => void; label?: string } = $props();
</script>

<div class="seg" role="radiogroup" aria-label={label}>
  {#each options as o}
    <button type="button" role="radio" aria-checked={value === o.value} class:on={value === o.value}
      onclick={() => { value = o.value; onchange?.(o.value); }}>{o.label}</button>
  {/each}
</div>

<style>
  .seg { display: inline-flex; background: var(--surface-2); border: 1px solid var(--hairline); border-radius: 12px; padding: 3px; gap: 2px; }
  button { border: 0; background: transparent; height: 30px; padding: 0 12px; border-radius: 9px; font-size: 13px; font-weight: 560; color: var(--text-2); }
  button.on { background: var(--surface); color: var(--text); box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2); }
</style>
