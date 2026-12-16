<script lang="ts">
  import { Tween, prefersReducedMotion } from 'svelte/motion';
  import { cubicOut } from 'svelte/easing';
  import { angles, markers, dragPosition, angleWeight } from '../lib/angles';
  import TyreReadings from './TyreReadings.svelte';
  import { attention, openParts, reportAge, sentryLabel } from '../lib/vehicleSummary';
  import { chargeText, driveText } from '../lib/labels';
  import Icon from './Icon.svelte';
  import { vehicleFinish, commands, parts, reported, stateLabel, type Part, type Sections } from '../lib/seven';
  import type { Pos } from '../lib/types';

  let { s, unit, now, colour, saved, available, send, blocked = '', demo = false }:
    { s: Sections | null; unit:"kpa"|"psi"; now:number; colour: string; saved?: string; available: (id:string)=>boolean;
      send:(id:string)=>void; blocked?:string; demo?:boolean } = $props();
  const finish = $derived(vehicleFinish(saved, colour));
  const open = $derived(openParts(s));
  const sentry = $derived(s?.modes.sentry);
  const lock = $derived(s?.security.locked);
  const sentryAge = $derived(reportAge(s?.modes,now));
  const lockAge = $derived(reportAge(s?.security,now));
  const stale = $derived(s ? [
    ['Battery',s.battery],['Charging',s.charging],['Driving',s.driving],['Windows',s.windows]
  ].filter(([,section])=>typeof section==='object' && reportAge(section,now).level==='stale').map(([label])=>label) : []);
  let pins = $state(true);
  let zoom = $state(false);
  const fixed: Record<Part,[number,number]> = {
    doors:[62,53], windows:[70,32], frunk:[30,43], boot:[82,27],
    port:[83,43], shade:[54,20], lights:[24,52], sentry:[53,38]
  };
  let angle = $state(1);
  const turn = new Tween(1, { easing:cubicOut });
  let moving = $state(false);
  let drag: { id:number; origin:number; x:number; width:number } | undefined;
  const points = $derived(finish.views ? markers[angle] : fixed);
  const turning = $derived(moving || Math.abs(turn.current-angle)>0.001);
  function turnTo(index:number) {
    const distance=Math.abs(turn.current-index);
    angle=index;
    turn.set(index,{duration:prefersReducedMotion.current || distance<0.001 ? 0 : Math.min(440,100+distance*105)});
  }
  function startDrag(event:PointerEvent & {currentTarget:HTMLElement}) {
    if (!finish.views || !event.isPrimary || event.button!==0) return;
    const stage=event.currentTarget;
    if(!(event.target as Element).closest('button'))stage.setPointerCapture(event.pointerId);
    drag={id:event.pointerId, origin:angle, x:event.clientX, width:stage.clientWidth};
  }
  function rotate(event:PointerEvent & {currentTarget:HTMLElement}) {
    if(drag?.id!==event.pointerId || !event.buttons)return;
    const distance=event.clientX-drag.x;
    if(!moving && Math.abs(distance)<6)return;
    if(!moving){
      event.currentTarget.setPointerCapture(event.pointerId);
      moving=true;
    }
    const position=dragPosition(drag.origin,distance,drag.width);
    const nearest=Math.round(position);
    // A small perspective change follows the finger between stops. Pausing
    // always resolves to a single sharp photo, even midway through a drag.
    const target=nearest+(position-nearest)*0.45;
    const duration=prefersReducedMotion.current ? 0 : nearest===angle ? 95 : 150;
    angle=nearest;
    turn.set(prefersReducedMotion.current ? nearest : target,{duration});
  }
  function release(event:PointerEvent) {
    if(drag?.id!==event.pointerId)return;
    if(moving)turnTo(event.type==='pointercancel' ? drag.origin : angle);
    moving=false;
    drag=undefined;
  }
  function select(id:Part) {
    part=id;
    if(finish.views && !points[id]) turnTo(id==='boot'?3:1);
  }
  let part = $state<Part>('doors');
  const ids = Object.keys(parts) as Part[];
  const icons = {doors:'lock', windows:'window', boot:'boot', frunk:'frunk', shade:'sun', lights:'flash', port:'plug', sentry:'shield'};
  const labels: Record<string,string> = {lock:'Lock all',unlock:'Unlock all',windows_open:'Open all',windows_close:'Close all',
    boot_open:'Release latch',frunk_open:'Release latch',charge_lid_open:'Open port',charge_lid_close:'Close port',
    sunshade_open:'Open shade',sunshade_close:'Close shade',flash:'Flash lights',sentry_on:'Turn on',sentry_off:'Turn off'};
  const value=$derived(reported(s,part));
  const options=$derived(commands[part].filter(available));
  const positions:Record<Pos,string> = {fl:'Front left',fr:'Front right',rl:'Rear left',rr:'Rear right'};
  const keys=Object.keys(positions) as Pos[];

</script>

<section class="studio" id="vehicle" aria-label="Zeekr 7X controls">
  <div class="display">
    <div class="title"><strong>ZEEKR <b>7X</b></strong><small>{demo?'Offline demo · ':''}{finish.name}</small></div>
    <div class="overview">
      <div>
        <strong><Icon name="battery" size={16}/>{s?.battery.soc!=null?s.battery.soc+'%':'—'}</strong>
        <small>{s?.battery.range_km!=null?Math.round(s.battery.range_km)+' km':'Range unknown'}</small>
      </div>
      <button class:attention={lock===false} onclick={()=>select('doors')}>
        <strong><Icon name={lock===false?'unlock':'lock'} size={15}/>{lock==null?'Unknown':lock?'Locked':'Unlocked'}</strong>
        <small class:old={lockAge.level==='stale'}>{lockAge.text}</small>
      </button>
      <button class:armed={sentry===true && sentryAge.level==='fresh'} onclick={()=>select('sentry')}>
        <strong><Icon name="sentry" size={15}/>Sentry {sentryLabel(sentry)}</strong>
        <small class:old={sentryAge.level==='stale'}>{sentryAge.text}</small>
      </button>
    </div>
    <div class="tripline">{driveText(s)} · {chargeText(s).text}</div>
    {#if stale.length}<div class="openings">Stale readings · {stale.join(', ')}</div>{/if}
    {#if open.length}<div class="openings" aria-live="polite"><Icon name="alert" size={15}/> Open · {open.join(', ')}</div>{/if}
    <div class="stage" role="group" aria-label="Vehicle artwork" class:zoom class:rotate={!!finish.views}
      onpointerdown={startDrag} onpointermove={rotate} onpointerup={release} onpointercancel={release}>
      <div class="artwork">
        {#each finish.views ?? [finish.src] as src,i}
          {@const offset=finish.views ? turn.current-i : 0}
          <img {src} alt={'Zeekr 7X in '+finish.name+(finish.views?' · '+angles[i]:'')}
            aria-hidden={!!finish.views && i!==angle}
            style:opacity={angleWeight(offset,0)}
            style:transform={'rotateY('+(-offset*24)+'deg)'}/>
        {/each}
      </div>
      {#if pins && !turning}
        {#each ids as id}
          {@const point=points[id]}
          {#if point}
          <button class="pin" class:notice={attention(s,id)} title={parts[id]} aria-label={'Select '+parts[id]} aria-pressed={part===id}
            style:left={point[0]+'%'} style:top={(point[1]+(finish.offsetY ?? 0))+'%'}
            onclick={()=>select(id)}>
            <span><Icon name={icons[id]} size={14}/></span>
          </button>
          {/if}
        {/each}
      {/if}
    </div>
    {#if finish.views}
      <div class="angles">
        <span>Drag to rotate</span>
        {#each angles as label, i}
          <button aria-label={'View '+label} title={label} aria-pressed={angle===i} onclick={()=>turnTo(i)}><i></i></button>
        {/each}
        <span aria-live="polite">{angles[angle]}</span>
      </div>
    {/if}
    <div class="tools">
      <button onclick={()=>pins=!pins}>{pins?'Hide':'Show'} markers</button>
      {#if finish.views}<small>AU Performance AWD</small>{/if}
      <button onclick={()=>zoom=!zoom}>{zoom?'Zoom out':'Zoom in'}</button>
    </div>
    <TyreReadings health={s?.health} {unit} {now}/>
  </div>
  <div class="panel">
    <div class="parts">
      {#each ids as id}
        <button class="part" class:notice={attention(s,id)} aria-pressed={part===id} onclick={()=>select(id)}>
          <Icon name={icons[id]} size={21}/>{parts[id]}
        </button>
      {/each}
    </div>
    <div class="current" aria-live="polite">
      <div class="heading"><strong>{parts[part]}</strong><span>{stateLabel(part,value)}</span></div>
      {#if part==='windows'||part==='doors'}
        <div class="readings">
        {#each keys as pos}
          {@const open=part==='doors'?s?.security.doors[pos]?.open:s?.windows.windows[pos]?.open}
          <div>{positions[pos]} <b class:warn={open}>{open==null?'—':open?'Open':'Closed'}</b></div>
        {/each}
        </div>
        <p>{part==='doors'?'Central locking only. Open each door by hand.':'All four windows move together.'}</p>
      {:else if part==='boot'||part==='frunk'}
        <p>Releases the latch only. Lift and close by hand.</p>
      {:else if part==='port'}
        <p>{s?.charging.plugged?'Unplug the cable before closing the port.':'Check the flap after using the control.'}</p>
      {:else if part==='sentry'}
        <p>Changing Sentry pauses Auto Sentry for this stop.</p>
      {:else if part==='shade'}
        <p>Controls the interior shade under the glass roof.</p>
      {:else}<p>Flash the lights to locate your car.</p>{/if}
    </div>
    {#if blocked||!options.length}<p>{blocked||'No remote command available.'}</p>{/if}
    <div class="actions">
      {#each options as id}
        {@const same = value!=null && part!=='windows' && (value === (id==='lock'||id.endsWith('_open')||id==='sentry_on'))}
        <button class="btn" class:primary={!same} disabled={!!blocked || same || (id==='charge_lid_close' && s?.charging.plugged===true)}
          onclick={()=>send(id)}>{labels[id]}</button>
      {/each}
    </div>
  </div>
</section>
<style>
  .studio{display:grid;grid-template-columns:minmax(0,1.65fr) minmax(325px,1fr);border:1px solid var(--hairline-strong);border-radius:24px;overflow:hidden;background:var(--surface);margin-bottom:22px;scroll-margin:80px}

  .display{display:flex;flex-direction:column;justify-content:space-between;color:#18333b;background:radial-gradient(ellipse at 50% 66%,#fcfefc,#dce6e7 56%,#c2d2d5);min-width:0;overflow:hidden}
  .title,.tools,.heading,.readings div{display:flex;align-items:center;justify-content:space-between}
  .title{padding:22px 22px 0;font-size:17px;letter-spacing:.2em;gap:12px;z-index:1}
  .title b{letter-spacing:.04em;font-weight:400}
  .title small{font-size:13px;letter-spacing:0;text-align:right}
  .stage{position:relative;aspect-ratio:16/9;width:100%;transform:scale(1.04)}
  .tools small{font-size:11px;text-align:center}
  .rotate{touch-action:pan-y pinch-zoom;cursor:grab;user-select:none;transform:translateY(-5%) scale(1.12)}
  .artwork{position:absolute;inset:0;isolation:isolate;perspective:1100px;pointer-events:none}
  .artwork img{mix-blend-mode:plus-lighter;transform-origin:50% 55%}
  .rotate:active{cursor:grabbing}
  .angles{display:flex;align-items:center;justify-content:center;z-index:1;font-size:12px;margin:-18px 0 4px}
  .angles span{width:92px;text-align:center}
  .angles button{width:clamp(25px,7vw,38px);height:36px;display:grid;place-items:center}
  @media(prefers-reduced-motion:no-preference){.angles i{transition:width .2s,background .2s}.pin{animation:appear .14s ease-out}}
  @keyframes appear{from{opacity:0}to{opacity:1}}
  .angles i{width:8px;height:8px;background:#829698;border-radius:9px}
  .angles button[aria-pressed=true] i{background:#145c50;width:21px}
  .stage.zoom{transform:scale(1.21)}
  .rotate.zoom{transform:translateY(-5%) scale(1.32)}
  img{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
  button{background:none;padding:0;border:0}
  .pin{position:absolute;transform:translate(-50%,-50%);height:38px;width:38px;color:white}
  .pin span{margin:auto;display:grid;place-items:center;width:27px;height:27px;border-radius:50%;background:#091419d9;border:1px solid #eaffff99;box-shadow:0 1px 6px #05141866}
  .pin[aria-pressed=true] span,.pin:hover span{color:#092822;background:#69f5ce;box-shadow:0 0 0 5px #4ffcd633}

  .tools{padding:0 18px 16px;z-index:1}
  .tools button{color:inherit;padding:10px 16px;border-radius:22px;background:#ffffff88;font-size:13px}
  .overview{display:grid;grid-template-columns:1fr 1fr 1.28fr;gap:5px;margin:14px 14px 0;z-index:1}
  .overview>*{border-radius:12px;background:#ffffff96;display:grid;justify-items:center;align-content:center;color:inherit;gap:4px;padding:9px 2px;text-align:center}
  .overview strong,.openings{display:flex;gap:4px;align-items:center;font-size:13px;font-weight:600}
  .overview small{font-size:11px;line-height:1.3}
  .overview .armed{background:#095c50;color:#fff}
  .tripline{text-align:center;margin:10px 10px -6px;z-index:1;font-size:12px}
  .openings{margin:12px 14px 0;padding:7px 10px;z-index:1;border-radius:10px}
  .overview .attention,.openings,.overview .old{background:#ffead0;color:#873700}
  .pin.notice span,.part.notice{color:#702c00;background:#ffce86}
  .pin.notice[aria-pressed=true] span{box-shadow:0 0 0 3px white}
  .part.notice[aria-pressed=true]{box-shadow:inset 0 0 0 2px #b75500}
  @media(max-width:440px){.overview{margin:10px 8px 0}.overview strong{font-size:11px}.overview small{font-size:10px}}
  .panel{padding:22px;display:flex;flex-direction:column;gap:18px}
  .parts{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
  .part{display:flex;align-items:center;justify-content:center;flex-direction:column;gap:9px;min-height:72px;border-radius:13px;font-size:11px;color:var(--text-2);background:var(--surface-2)}
  .part[aria-pressed=true]{color:var(--accent);background:var(--accent-soft);box-shadow:inset 0 0 0 1px var(--accent)}
  .current{flex:1;border-top:1px solid var(--hairline-strong);padding-top:18px}
  .heading{font-size:18px}
  .heading span{font-size:13px;color:var(--text-2)}
  .readings{margin:16px 0;display:grid;gap:12px 18px;grid-template-columns:1fr 1fr;color:var(--text-2);font-size:12px}
  .readings b{color:var(--text);font-weight:500}
  .readings b.warn{color:var(--warning)}
  p{font-size:13px;color:var(--text-2);margin:10px 0 0;line-height:1.5}
  .actions{display:flex;gap:10px}
  .actions button{flex:1}

  @media(max-width:900px){
    .studio{grid-template-columns:1fr}
    .panel{padding:16px;gap:14px}
    .part{min-height:60px}
    .title{padding:15px 14px 0;font-size:14px;white-space:nowrap}
    .title small{font-size:11px;white-space:normal}
    .tools{padding:0 12px 12px}
    .pin span{width:23px;height:23px}
    .pin{width:32px;height:32px}
  }
</style>
