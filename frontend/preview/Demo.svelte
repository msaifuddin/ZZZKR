<script>
 import VehiclePaint from '../src/components/VehiclePaint.svelte';
 let settings=$state(false);
 let saved=$state(localStorage.getItem('demo:colour')||'');
 let draft=$state('');
 function save(){
   saved=draft;
   localStorage.setItem('demo:colour',saved);
   settings=false;
 }
 import Seven from '../src/components/Seven.svelte';
 import '../src/app.css';
 const four=()=>Object.fromEntries(['fl','fr','rl','rr'].map(id=>[id,{open:false}]));
 let s=$state({security:{locked:true,doors:four(),boot:{open:false},frunk:{open:false}},windows:{any_open:false,windows:four(),sunshade:{open:false}},charging:{lid:'closed',plugged:false},modes:{sentry:false}});
 const now=Date.now()/1000;
 const tyres=Object.fromEntries(['fl','fr','rl','rr'].map((id,i)=>[id,{pressure_kpa:[256,254,258,257][i],temp_c:24+i,warning:false,temp_warning:false}]));
 Object.assign(s,{battery:{soc:76,range_km:398},driving:{state:'parked'},health:{tyres,reported_at:now-120}});
 s.modes.reported_at=now;s.security.reported_at=now;s.charging.state='unplugged';s.charging.limit=90;
 let message=$state('Preview only. All controls are simulated.');
 function send(id){
   let open=id.endsWith('_open');
   if(id==='lock'||id==='unlock')s.security.locked=id==='lock';
   if(id.startsWith('sunshade'))s.windows.sunshade.open=open;
   if(id.startsWith('charge'))s.charging.lid=open?'open':'closed';
   if(id.startsWith('sentry'))s.modes.sentry=id==='sentry_on';
   if(id==='boot_open'||id==='frunk_open')s.security[id.split('_')[0]].open=true;
   message='Simulated · '+id.replaceAll('_',' ')+'. No command sent.';
 }
</script>
<main style="max-width:1140px;width:95%;margin:4vh auto">
  {#if settings}
    <h1>Settings → Vehicle</h1>
    <VehiclePaint bind:selected={draft}/>
    <div class="row">
      <button class="btn" onclick={()=>settings=false}>Cancel</button>
      <button class="btn primary" onclick={save}>Save vehicle</button>
    </div>
  {:else}
    <div class="row">
      <h1>Demo 7X</h1>
      <button class="btn sm" onclick={()=>{draft=saved;settings=true}}>Settings → Vehicle</button>
    </div>
    <Seven {s} unit="kpa" {now} colour={saved} available={()=>true} {send}/>
    <div class="row">
      <p aria-live="polite">{message}</p>
      <button class="btn sm" onclick={()=>{
        const wheel=s.health.tyres.fl;
        wheel.warning=!wheel.warning;wheel.pressure_kpa=wheel.warning?195:256;
      }}>{s.health.tyres.fl.warning?'Clear warning':'Simulate warning'}</button>
      <button class="btn sm" onclick={()=>{
        const open=!s.windows.windows.rl.open;
        s.windows.windows.rl={open,position:open?40:0};s.windows.any_open=open;
      }}>{s.windows.windows.rl.open?'Clear open window':'Simulate open window'}</button>
      <button class="btn sm" onclick={()=>location.reload()}>Reset demo</button>
    </div>
  {/if}
</main>
<style>
  h1{font-size:clamp(16px,4vw,22px);font-weight:550}
  .row{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;margin:18px 0;gap:10px}
  p{font-size:13px;color:var(--text-2)}
</style>
