<script lang="ts">
  import { finishes, finishFor, vehicleFinish } from '../lib/seven';
  let { colour = '', selected = $bindable('') }: {colour?: string; selected: string} = $props();
  const finish = $derived(vehicleFinish(selected,colour));
</script>

<fieldset>
  <legend>Exterior colour</legend>
  <div class="paint-preview">
    <img src={finish.src} alt={'Zeekr 7X in '+finish.name}/>
    <div>
      <strong>{finish.name}</strong>
      <div class="swatches">
        {#each finishes as f}
          <button type="button" class="paint" title={f.name} aria-label={f.name} aria-pressed={finishFor(selected)===f}
            onclick={()=>selected=f.name}>
            <i style:background={'linear-gradient(145deg,'+(f.roof??f.paint)+' 34%,'+f.paint+' 36%)'}></i>
          </button>
        {/each}
      </div>
      <button type="button" class="chip" class:on={!selected} aria-pressed={!selected} onclick={()=>selected=''}>
        Automatic
      </button>
      <p class="hint">Automatic uses the reported colour when recognised, otherwise Forest Green. This changes the picture on Home.</p>
    </div>
  </div>
</fieldset>

<style>
  fieldset{border:none;margin:20px 0 0;padding:0;min-width:0}
  legend{font-weight:550;font-size:14px}
  .paint-preview{display:flex;align-items:center;gap:15px;background:var(--surface-2);padding:14px;border-radius:18px;margin-top:10px}
  img{width:44%;max-width:400px}
  .swatches{display:flex;flex-wrap:wrap;margin:6px -3px 12px}
  .paint{padding:5px;border:none;background:none}
  .paint i{display:block;width:clamp(24px,6vw,32px);aspect-ratio:1;border-radius:50%;box-shadow:inset 1px 3px 6px #ffffff42,inset 0 -4px 7px #0004;border:1px solid var(--hairline-strong)}
  .paint[aria-pressed=true] i{outline:2px solid var(--accent);outline-offset:2px}
  p{max-width:400px;font-size:12px;color:var(--text-2)}
  @media(max-width:700px){.paint-preview{flex-direction:column;gap:0} img{width:100%}}
</style>
