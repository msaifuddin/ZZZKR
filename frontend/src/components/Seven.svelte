<script lang="ts">
  import { Tween, prefersReducedMotion } from 'svelte/motion';
  import { cubicOut } from 'svelte/easing';
  import { angles, markers, dragPosition, angleWeight } from '../lib/angles';
  import TyreReadings from './TyreReadings.svelte';
  import PositionReadings from './PositionReadings.svelte';
  import { attention, openParts, positionsSummary, reportAge, sentryLabel } from '../lib/vehicleSummary';
  import { fmtMinutes, fmtNum } from '../lib/format';
  import { chargeText } from '../lib/labels';
  import Icon from './Icon.svelte';
  import StateToggle from './StateToggle.svelte';
  import { vehicleFinish, commands, parts, reported, stateLabel, type Part, type Sections } from '../lib/seven';

  let { s, unit, now, colour, saved, available, send, blocked = '', autoSentry = null }:
    { s: Sections; unit:"kpa"|"psi"; now:number; colour: string; saved?: string; available: (id:string)=>boolean;
      send:(id:string)=>void; blocked?:string; autoSentry?:boolean|null } = $props();
  const finish = $derived(vehicleFinish(saved, colour));
  const open = $derived(openParts(s));
  const sentry = $derived(s?.modes.sentry);
  const lock = $derived(s?.security.locked);
  const sentryAge = $derived(reportAge(s?.modes,now));
  const lockAge = $derived(reportAge(s?.security,now));
  const stale = $derived(s ? [
    ['Battery',s.battery],['Charging',s.charging],['Driving',s.driving],['Windows',s.windows]
  ].filter(([,section])=>typeof section==='object' && reportAge(section,now).level==='stale').map(([label])=>label) : []);
  const charge=$derived(chargeText(s));
  let expanded=$state(false);
  let showParts=$state(false);
  const fixed: Record<Part,[number,number]> = {
    doors:[62,53], windows:[70,32], frunk:[30,43], boot:[82,27],
    port:[83,43], shade:[54,20], lights:[24,52], sentry:[53,38]
  };
  let angle = $state(1);
  const turn = new Tween(1, { easing:cubicOut });
  // Compensate for the extra space on opposite sides of the two quarter views.
  const alignment=$derived(4*Math.max(0,1-Math.abs(turn.current-1)) - 3*Math.max(0,1-Math.abs(turn.current-3)));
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
    expanded=true;
    if(finish.views && !points[id]) turnTo(id==='boot'?3:1);
  }
  let part = $state<Part>('doors');
  const ids = Object.keys(parts) as Part[];
  const icons = {doors:'lock', windows:'window', boot:'boot', frunk:'frunk', shade:'sun', lights:'flash', port:'plug', sentry:'sentry'};
  // Single actions are buttons. Pairs are one toggle that follows the car's report, as on Controls.
  const labels: Record<string,string> = {boot_open:'Release latch',frunk_open:'Release latch',flash:'Flash lights'};
  const toggleLabel: Partial<Record<Part,string>> = {doors:'Central locking',port:'Charge port open',shade:'Sunshade open',sentry:'Sentry mode'};
  const value=$derived(reported(s,part));
  const options=$derived(commands[part].filter(available));
  const paired=$derived(commands[part].length===2);
  // commands lists the "on" side first (lock, open, on).
  const nextCommand=$derived(value==null ? undefined : commands[part][value ? 1 : 0]);
  // Doors and windows are headed by what is open; the lock state has its own row.
  const headline=$derived(part==='doors' ? positionsSummary(s?.security.doors)
    : part==='windows' ? positionsSummary(s?.windows.windows,s?.windows.any_open) : stateLabel(part,value));
</script>

{#snippet toggle()}
  <StateToggle on={value} label={toggleLabel[part] ?? parts[part]}
    disabled={!!blocked || !nextCommand || !options.includes(nextCommand) || (nextCommand==='charge_lid_close' && s?.charging.plugged===true)}
    onturn={()=>{ if(nextCommand) send(nextCommand); }}/>
{/snippet}

<section class="studio card" id="vehicle" aria-label="Vehicle overview">
  <div class="display">
    {#if stale.length}<div class="openings">Stale readings · {stale.join(', ')}</div>{/if}
    {#if open.length}<div class="openings" aria-live="polite"><Icon name="alert" size={15}/> Open · {open.join(', ')}</div>{/if}
    <div class="stage" style:--align={alignment+'%'} role="group" aria-label="Vehicle artwork" class:rotate={!!finish.views}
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
      {#if !turning}
        {#each ids as id}
          {@const point=points[id]}
          {#if point}
          <button class="pin" class:notice={attention(s,id)} title={parts[id]} aria-label={'Select '+parts[id]} aria-pressed={expanded && part===id}
            style:left={point[0]+'%'} style:top={(point[1]+(finish.offsetY ?? 0))+'%'}
            onclick={()=>select(id)}>
            <span><Icon name={icons[id]} size={14}/></span>
          </button>
          {/if}
        {/each}
      {/if}
    </div>
    <div class="angles">
      {#if finish.views}
        <span aria-live="polite">{angles[angle]}</span>
        {#each angles as label, i}
          <button aria-label={'View '+label} title={label} aria-pressed={angle===i} onclick={()=>turnTo(i)}><i></i></button>
        {/each}
      {:else}<span>{finish.name}</span>{/if}
      <button class="picker" aria-expanded={showParts} onclick={()=>showParts=!showParts}><Icon name="sliders" size={15}/> Parts</button>
    </div>
  </div>
  <div class="summary">
    <div class="hero-text">
      <div class="soc num">{s.battery.soc != null ? Math.round(s.battery.soc) : '--'}<span>%</span></div>
      <div class="range">
        {#if s.battery.range_km != null}<b class="num">{fmtNum(s.battery.range_km)} km</b> estimated range{/if}
      </div>
      <div class="bar" aria-hidden="true">
        <div class="fill" class:charging={s.charging.state === 'charging'} style="width:{s.battery.soc ?? 0}%"></div>
        {#if s.charging.limit != null}<div class="limit" style="left:{s.charging.limit}%" title="Charge limit {s.charging.limit}%"></div>{/if}
      </div>
      <div class="row wrap chips">
        {#if s.charging.state && s.charging.state !== 'unknown'}<span class="pill {charge.tone}"><Icon name={s.charging.state === 'charging' ? 'bolt' : 'plug'} size={14} />{charge.text}</span>{/if}
        {#if s.charging.limit != null}<span class="pill">Limit {s.charging.limit}%</span>{/if}
        {#if s.charging.state === 'charging'}<span class="pill">{s.battery.time_to_full_min != null ? `${fmtMinutes(s.battery.time_to_full_min)} until charged` : 'Calculating charging time...'}</span>{/if}
      </div>
    </div>
    <div class="overview">
      <button class:attention={lock===false} onclick={()=>select('doors')}>
        <strong><Icon name={lock===false?'unlock':'lock'} size={15}/>{lock==null?'Unknown':lock?'Locked':'Unlocked'}</strong>
        <small class:old={lockAge.level==='stale'}>{lockAge.text}</small>
      </button>
      <button class:armed={sentry===true && sentryAge.level==='fresh'} onclick={()=>select('sentry')}>
        <strong><Icon name="sentry" size={15}/>Sentry {sentryLabel(sentry)}</strong>
        <small class:old={sentryAge.level==='stale'}>{sentryAge.text}</small>
      </button>
    </div>
  </div>
  {#if expanded || showParts}
  <div class="panel">
    {#if showParts}
    <div class="parts" role="group" aria-label="Vehicle parts">
      {#each ids as id}
        <button class="part" class:notice={attention(s,id)} aria-pressed={expanded && part===id} onclick={()=>select(id)}>
          <Icon name={icons[id]} size={16}/>{parts[id]}
        </button>
      {/each}
    </div>
    {/if}
    {#if expanded}
    <div class="current" aria-live="polite">
      <div class="heading"><strong>{parts[part]}</strong><span>{headline}</span>
        {#if paired && part!=='doors'}{@render toggle()}{/if}
        <button class="btn icon sm ghost" aria-label="Close part controls" onclick={()=>{expanded=false;showParts=false}}><Icon name="x" size={17}/></button>
      </div>
      {#if part==='windows'}
        <PositionReadings label="Windows" readings={s?.windows.windows}/>
        <p>Status only. Use the switches in the car to move a window.</p>
      {:else if part==='doors'}
        <PositionReadings label="Doors" readings={s?.security.doors}/>
        <div class="heading locking"><strong>Central locking</strong><span>{stateLabel(part,value)}</span>{@render toggle()}</div>
        <p>Locks or unlocks the whole car. It does not open or close a door.</p>
      {:else if part==='boot'||part==='frunk'}
        <p>Releases the latch only. Lift and close by hand.</p>
      {:else if part==='port'}
        <p>{s?.charging.plugged?'Unplug the cable before closing the port.':'Check the flap after using the control.'}</p>
      {:else if part==='sentry'}
        {#if autoSentry!=null}<p>Auto Sentry is {autoSentry?'enabled':'disabled'}.</p>{/if}
        <p>Changing Sentry pauses Auto Sentry for this stop.</p>
      {:else if part==='shade'}
        <p>Controls the interior shade under the glass roof.</p>
      {:else}<p>Flash the lights to locate your car.</p>{/if}
    </div>
    {#if commands[part].length && (blocked||!options.length)}<p>{blocked||'No remote command available.'}</p>{/if}
    {#if !paired && options.length}
    <div class="actions">
      {#each options as id}
        <button class="btn primary" disabled={!!blocked || value===true} onclick={()=>send(id)}>{labels[id]}</button>
      {/each}
    </div>
    {/if}
    {/if}
  </div>
  {/if}
  <div class="tyres">
    <TyreReadings health={s.health} {unit} {now}/>
  </div>
</section>

<style>
  .studio{display:grid;grid-template-columns:minmax(0,1fr);padding:0;overflow:hidden;border-radius:var(--radius-l);
    background:radial-gradient(100% 80% at 52% 14%,var(--accent-soft),transparent 72%),var(--surface)}
  .display{min-width:0;align-self:center}
  .stage{position:relative;aspect-ratio:16/9;transform:translateY(-4%) scale(1.18);isolation:isolate}
  .rotate{touch-action:pan-y pinch-zoom;cursor:grab;user-select:none;transform:translate(var(--align),-7%) scale(1.31)}
  .rotate:active{cursor:grabbing}
  .artwork{position:absolute;inset:0;isolation:isolate;perspective:1100px;pointer-events:none}
  img{position:absolute;inset:0;width:100%;height:100%;mix-blend-mode:plus-lighter;transform-origin:50% 55%}
  .pin,.angles button,.overview button,.part{border:none;background:none;color:inherit;padding:0}
  .pin{position:absolute;transform:translate(-50%,-50%);height:30px;width:30px;display:grid;place-items:center}
  .pin span{display:grid;place-items:center;width:22px;height:22px;border-radius:50%;background:color-mix(in srgb,var(--surface) 92%,transparent);border:1px solid var(--hairline-strong);box-shadow:0 1px 5px #0004}
  .pin[aria-pressed=true] span,.pin:hover span{background:var(--accent);color:var(--accent-ink)}
  .pin.notice span{background:var(--warning);color:var(--bg)}
  .angles{display:flex;align-items:center;justify-content:center;position:relative;margin:-15px 14px 0;font-size:12px;color:var(--text-2)}
  .angles span{flex:1}
  .angles button{width:clamp(24px,7vw,36px);height:36px;display:grid;place-items:center}
  .angles i{width:6px;height:6px;background:var(--hairline-strong);border-radius:9px}
  .angles button[aria-pressed=true] i{background:var(--accent);width:18px}
  .angles .picker{flex:1;display:flex;gap:5px;justify-content:flex-end;color:var(--accent);font-weight:600}
  @media(prefers-reduced-motion:no-preference){.angles i{transition:width .2s,background .2s}.pin{animation:appear .14s ease-out}}
  @keyframes appear{from{opacity:0}to{opacity:1}}
  .summary{padding:6px 16px 12px;min-width:0}
  .soc{font-size:48px;font-weight:700;letter-spacing:-.05em;line-height:1}
  .soc span{font-size:24px;color:var(--text-2);margin-left:2px}
  .range{color:var(--text-2);font-size:13px}
  .range b{color:var(--text);font-size:16px}
  .hero-text{display:grid;grid-template-columns:auto 1fr;gap:10px 16px;align-items:center}
  .bar,.chips{grid-column:1/-1}
  .chips{gap:6px}
  .bar { position: relative; height: 8px; border-radius: 4px; background: color-mix(in srgb, var(--accent) 14%, var(--surface-2)); margin: 0; }
  .fill { height: 100%; border-radius: 4px; background: var(--accent); transition: width 0.8s var(--ease); }
  .fill.charging { background: linear-gradient(90deg, var(--accent), #7af0d6, var(--accent)); background-size: 200% 100%; animation: flow 2.2s linear infinite; }
  @keyframes flow { to { background-position: -200% 0; } }
  .limit { position: absolute; top: -4px; width: 2px; height: 16px; background: var(--text); opacity: 0.7; border-radius: 1px; }

  .overview{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:12px}
  .overview button,.part{border:1px solid var(--hairline);background:var(--surface-2);border-radius:var(--radius-s);padding:8px 4px}
  .overview strong,.openings,.part{display:flex;gap:5px;justify-content:center;align-items:center;font-size:13px;font-weight:600}
  .overview small{font-size:11px;color:var(--text-2)}
  .overview .armed strong{color:var(--accent)}
  .openings{position:relative;z-index:1;margin:10px 14px 0;padding:8px;border-radius:var(--radius-s)}
  .overview .attention,.openings,.overview .old,.part.notice{background:var(--warning-soft);color:var(--warning)}
  :global(:root[data-theme='light']) :is(.attention,.openings,.old,.part.notice){color:#875100}
  .panel{padding:0 16px 14px;min-width:0}
  /* Wraps to as many columns as fit, with no sideways scrolling. */
  .parts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,8.5em),1fr));gap:8px;padding:4px 0 10px;font-size:13px}
  .part{min-width:0;min-height:44px;padding-inline:8px;font-weight:500;overflow-wrap:anywhere}
  .part :global(.ico){flex:none}
  .part[aria-pressed=true]{border-color:var(--accent);color:var(--accent);background:var(--accent-soft)}
  .current{border-top:1px solid var(--hairline);padding-top:8px}
  .heading{display:flex;align-items:center;justify-content:space-between;gap:8px}
  .heading span{margin-left:auto;color:var(--text-2);font-size:13px}
  .locking{border-top:1px solid var(--hairline);margin-top:10px;padding-top:10px;font-size:14px}
  p{font-size:13px;color:var(--text-2);margin:6px 0}
  .actions{display:flex;gap:8px;margin-top:10px}
  .actions button{flex:1}
  .tyres{grid-column:1/-1;border-top:1px solid var(--hairline)}
  @media(max-width:360px){
    .angles{font-size:11px;margin-inline:8px}
    .angles button{width:21px}
    .chips :global(.pill){font-size:11px;padding-inline:6px}
    .overview strong{font-size:12px}
    .soc{font-size:40px}
    .range{font-size:12px}
  }
  @media(min-width:900px){
    .studio{grid-template-columns:minmax(0,1.45fr) minmax(310px,1fr);align-items:center}
    .display{grid-row:1/4;align-self:start;padding-block:12px;overflow:hidden;mask-image:linear-gradient(to right,transparent,black 6% 94%,transparent)}
    .rotate{transform:translate(var(--align),-5%) scale(1.22)}
    .tyres{grid-column:2;margin:0 8px;align-self:start}
    .angles,.openings{margin-inline:7%}
    .summary{padding:22px 22px 18px;align-self:end}
    .soc{font-size:60px}
    .panel{grid-column:2;padding:0 22px 18px;align-self:start}
    .pin{width:34px;height:34px}
  }
</style>
