<script lang="ts">
  import Icon from './Icon.svelte';
  import { link } from '../lib/router.svelte';
  import { fmtPressure, fmtNum, PRESSURE_UNIT } from '../lib/format';
  import { POS_LABEL } from '../lib/labels';
  import { corners, reportAge, tyreWarning } from '../lib/vehicleSummary';
  import type { Sections } from '../lib/seven';
  let {health,unit,now}:{health?:Sections['health'];unit:'kpa'|'psi';now:number}=$props();
  const age=$derived(reportAge(health,now));
</script>

<section aria-label="Tyre readings">
  <header>
    <strong><Icon name="tyre" size={15}/> Tyres · {PRESSURE_UNIT[unit]}</strong>
    <span class:old={age.level==='stale'}>{age.text}</span>
  </header>
  <div class="wheels">
    {#each corners as pos}
      {@const t=health?.tyres[pos]}
      {@const warning=tyreWarning(t)}
      <div class="wheel" class:warn={!!warning}>
        <span>{POS_LABEL[pos]}</span>
        <strong>{#if warning}<Icon name="alert" size={15}/>{/if}{fmtPressure(t?.pressure_kpa,unit)}</strong>
        {#if t?.temp_c!=null}<span>{Math.round(t.temp_c)} °C</span>{/if}
      </div>
    {/each}
  </div>
  {#if health?.odometer!=null}<footer><span>{fmtNum(health.odometer)} km</span><a href="/health" use:link>Vehicle health ›</a></footer>{/if}
  <div aria-live="polite">
    {#each corners as pos}
      {@const warning=tyreWarning(health?.tyres[pos])}
      {#if warning}<div class="issue">{POS_LABEL[pos]} · {warning} warning</div>{/if}
    {/each}
  </div>
</section>

<style>
  section{padding:12px 16px;color:var(--text-2)}
  footer{display:flex;justify-content:space-between;align-items:center;font-size:12px;margin-top:8px}
  strong{color:var(--text)}
  header,strong{display:flex;align-items:center;gap:5px}
  header{justify-content:space-between;font-size:12px;margin-bottom:8px}
  .wheels{display:grid;grid-template-columns:repeat(4,1fr);gap:4px}
  .wheel{display:grid;justify-items:center;font-size:11px;padding:6px 0;gap:2px;border-radius:10px;font-variant-numeric:tabular-nums}
  .wheel strong{font-size:18px;font-weight:600}
  .wheel span{text-align:center}
  .old{color:var(--critical-text)}
  .warn,.issue{background:var(--critical-soft);color:var(--critical-text)}
  .warn strong{color:inherit}
  .issue{padding:6px 10px;margin-top:4px;font-size:12px;border-radius:8px;font-weight:600}
  @media(max-width:430px){section{padding:10px 8px}header,footer{margin-inline:6px}.wheel strong{font-size:16px}}
</style>
