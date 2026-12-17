<script lang="ts">
  // Weekly pre-conditioning schedules (run by the server, see backend/app/precondition.py).
  import Icon from './Icon.svelte';
  import Toggle from './Toggle.svelte';
  import { app } from '../lib/store.svelte';
  import { get, put } from '../lib/api';
  import { fmtDateTime } from '../lib/format';
  import { zone } from '../lib/zone.svelte';

  type Sched = { id?: string; name: string; enabled: boolean; days: string[]; ready_at: string; temp: number; lead_min: number;
    duration_min: number; steering_heat: boolean; min_soc: number; skip_next: boolean; next_ready?: number | null;
    next_start?: number | null; last_run?: { status: string; at: number; message?: string; pending?: boolean; confirmed?: boolean; settled?: boolean } | null };
  const DAYS = [['mon', 'M'], ['tue', 'T'], ['wed', 'W'], ['thu', 'T'], ['fri', 'F'], ['sat', 'S'], ['sun', 'S']];
  const DAY_NAMES: Record<string, string> = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };

  let items = $state<Sched[]>([]);
  let editing = $state<Sched | null>(null);
  let editIndex = $state<number | null>(null);
  let saving = $state(false);

  // Nothing can be added or changed until the saved list has loaded: saving replaces the whole
  // list, so editing an empty placeholder would delete the schedules on the server.
  let loaded = $state(false);
  let loadError = $state('');
  let seq = 0; // a save or a newer read makes an older read out of date
  async function load() {
    const vid = app.vehicleId;
    if (vid == null) return;
    const mine = ++seq;
    try {
      const list = (await get(`/api/vehicles/${vid}/precondition`)).schedules;
      if (vid !== app.vehicleId || mine !== seq || saving) return;
      items = list;
      loaded = true;
      loadError = '';
    } catch (e) {
      if (vid === app.vehicleId && mine === seq) loadError = (e as Error).message;
    }
  }
  $effect(() => {
    void app.vehicleId; // the vehicle may arrive after this card mounts
    void zone.name; // a new time zone moves the next start
    load();
  });
  // Re-read the list so a new run and its result show without a reload (faster while one waits for the car).
  $effect(() => {
    if (editing || !loaded) return;
    const t = setInterval(load, items.some((s) => s.last_run?.pending) ? 20000 : 60000);
    return () => clearInterval(t);
  });

  function strip(s: Sched) {
    const { next_ready, next_start, last_run, ...rest } = s;
    return rest;
  }
  // Every change is applied to the server's latest list (matched by schedule id, not position), so a run that
  // used "Skip next" meanwhile or a change from another device is never undone. Saving replaces the whole list.
  async function saveAll(change: (latest: Sched[]) => Sched[], msg = 'Schedules saved.', fromEditor = false) {
    if (saving) return; // one change at a time, so one can never undo another
    const vid = app.vehicleId;
    saving = true;
    seq++; // any read still on its way has the old list
    try {
      const latest: Sched[] = (await get(`/api/vehicles/${vid}/precondition`)).schedules;
      items = (await put(`/api/vehicles/${vid}/precondition`, { schedules: change(latest).map(strip) })).schedules;
      app.toast(msg, 'good');
      if (fromEditor) { editing = null; editIndex = null; } // other saves never close an open editor
    } catch (e) {
      app.toast((e as Error).message, 'crit');
    }
    seq++; // a read that started during the save has the old list too
    saving = false;
  }
  const update = (id: string | undefined, f: (s: Sched) => Sched) => (latest: Sched[]) => latest.map((s) => (s.id === id ? f(s) : s));
  function add() {
    editing = { name: 'Weekday mornings', enabled: true, days: ['mon', 'tue', 'wed', 'thu', 'fri'], ready_at: '07:30', temp: 22,
      lead_min: 10, duration_min: 15, steering_heat: false, min_soc: 20, skip_next: false };
    editIndex = null;
  }
  function edit(i: number) {
    editing = JSON.parse(JSON.stringify(items[i]));
    editIndex = i;
  }
  function commit() {
    if (!editing) return;
    const ed = editing;
    if (editIndex == null) saveAll((latest) => [...latest, ed], 'Schedules saved.', true);
    // The editor's fields win; on/off and "Skip next" are not edited there, so the server's current values are kept
    // (another device may have switched it off, or a run may have used up the skip).
    else saveAll((latest) => {
      if (!latest.some((s) => s.id === ed.id)) throw new Error('This schedule was deleted on another device, so the change was not saved.');
      return update(ed.id, (cur) => ({ ...ed, enabled: cur.enabled, skip_next: cur.skip_next }))(latest);
    }, 'Schedules saved.', true);
  }
  async function remove(i: number) {
    const target = items[i];
    if (saving) return;
    if (!(await app.confirm(`Delete "${target.name}"?`, 'The schedule stops running. Past runs stay in Activity.', 'Delete', true))) return;
    saveAll((latest) => latest.filter((s) => s.id !== target.id), 'Schedule deleted.');
  }
  function toggleDay(d: string) {
    if (!editing) return;
    editing.days = editing.days.includes(d) ? editing.days.filter((x) => x !== d) : [...editing.days, d];
  }
  const daysText = (s: Sched) => s.days.length === 7 ? 'Every day' : s.days.join() === 'mon,tue,wed,thu,fri' ? 'Weekdays'
    : s.days.join() === 'sat,sun' ? 'Weekends' : s.days.map((d) => DAY_NAMES[d]).join(', ');
  const lastText: Record<string, string> = { started: 'Started', skipped: 'Skipped', missed: 'Missed', failed: 'Failed', done: 'Done' };
  // "Started" only once the car confirmed the air conditioning; until then it was only sent.
  const runText = (r: { status: string; pending?: boolean; settled?: boolean; confirmed?: boolean }) =>
    r.pending ? 'Sent, waiting for the car' : r.settled && !r.confirmed ? 'Not confirmed by the car' : lastText[r.status] ?? r.status;
</script>

<section class="card" id="schedules">
  <div class="card-head"><div class="card-title"><Icon name="calendar" size={18} />Air conditioning prestart</div>
    {#if app.canControl && !editing && loaded}<button class="btn sm" disabled={saving} onclick={add}><Icon name="plus" size={15} />Add</button>{/if}</div>
  <p class="small muted" style="margin-top:0">Turns the air conditioning on before you leave, on the days you pick. This server sends the command at the start time, so it needs the server and the Zeekr cloud to be online then. It never starts while driving, below the battery minimum, or late.</p>

  {#if loadError && !loaded}
    <div class="small load-err" role="alert"><span>Could not load schedules: {loadError}</span><button class="btn sm" onclick={load}>Try again</button></div>
  {:else if !loaded}
    <div class="skel" style="height:64px"></div>
  {:else if !editing}
    {#each items as s, i}
      <div class="sched" class:off={!s.enabled}>
        <div class="top">
          <div class="when"><span class="num">{s.ready_at}</span><small>{daysText(s)}</small></div>
          <Toggle checked={s.enabled} disabled={!app.canControl || saving} label="Enable {s.name}"
            onchange={(v) => saveAll(update(s.id, (x) => ({ ...x, enabled: v })), v ? 'Schedule on.' : 'Schedule off.')} />
        </div>
        <div class="meta small muted">{s.name} - {s.temp}°C, starts {s.lead_min} min before{s.steering_heat ? ', heated steering wheel' : ''}</div>
        {#if s.enabled && s.next_ready}
          <div class="small">{s.skip_next ? 'Next run will be skipped' : `Next: ready ${fmtDateTime(s.next_ready)}`}</div>
        {/if}
        {#if s.last_run}<div class="tiny faint">Last: {runText(s.last_run)} {fmtDateTime(s.last_run.at)}{s.last_run.message && s.last_run.status !== 'started' ? ` - ${s.last_run.message}` : ''}</div>{/if}
        {#if app.canControl}
          <div class="row acts">
            <button class="btn sm ghost" disabled={saving} onclick={() => edit(i)}><Icon name="edit" size={15} />Edit</button>
            {#if s.enabled}<button class="btn sm ghost" disabled={saving} onclick={() => saveAll(update(s.id, (x) => ({ ...x, skip_next: !s.skip_next })), s.skip_next ? 'Next run will go ahead.' : 'Next run will be skipped.')}>{s.skip_next ? 'Undo skip' : 'Skip next'}</button>{/if}
            <button class="btn sm ghost" aria-label="Delete {s.name}" disabled={saving} onclick={() => remove(i)}><Icon name="trash" size={15} /></button>
          </div>
        {/if}
      </div>
    {:else}
      <div class="faint small empty">No schedules yet.</div>
    {/each}
  {:else}
    <fieldset class="edit-lock" disabled={saving}>
    <div class="editor stack">
      <div class="field"><label for="sn">Name</label><input id="sn" class="input" maxlength="40" bind:value={editing.name} /></div>
      <div class="field"><span class="label">Days</span>
        <div class="days">{#each DAYS as [d, l]}<button type="button" class="day" class:on={editing.days.includes(d)} aria-pressed={editing.days.includes(d)} aria-label={DAY_NAMES[d]} onclick={() => toggleDay(d)}>{l}</button>{/each}</div></div>
      <div class="grid-2">
        <div class="field"><label for="sr">Ready at{app.zoneNote}</label><input id="sr" class="input" type="time" bind:value={editing.ready_at} /></div>
        <div class="field"><label for="st">Temperature (°C)</label><input id="st" class="input" type="number" min="16" max="30" bind:value={editing.temp} /></div>
        <div class="field"><label for="sl">Start this many minutes before</label>
          <select id="sl" class="input" bind:value={editing.lead_min}>{#each [5, 10, 15, 20, 30] as m}<option value={m}>{m} min</option>{/each}</select></div>
        <div class="field"><label for="sd">Run for</label>
          <select id="sd" class="input" bind:value={editing.duration_min}>{#each [5, 10, 15] as m}<option value={m}>{m} min</option>{/each}</select>
          <span class="hint">15 minutes is the longest the car accepts.</span></div>
        <div class="field"><label for="sm">Skip below battery (%)</label><input id="sm" class="input" type="number" min="0" max="80" bind:value={editing.min_soc} /></div>
      </div>
      <div class="spread"><span class="small">Also heat the steering wheel</span><Toggle bind:checked={editing.steering_heat} label="Steering wheel heat" /></div>
      <div class="row" style="justify-content:flex-end"><button class="btn" onclick={() => { editing = null; editIndex = null; }}>Cancel</button>
        <button class="btn primary" disabled={saving || !editing.days.length} onclick={commit}>Save</button></div>
    </div>
    </fieldset>
  {/if}
</section>

<style>
  .load-err { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; overflow-wrap: anywhere; }
  .sched { border: 1px solid var(--hairline); border-radius: 14px; padding: 12px 14px; margin-top: 10px; display: flex; flex-direction: column; gap: 4px; background: var(--surface-2); }
  .sched.off { opacity: 0.6; }
  .top { display: flex; justify-content: space-between; align-items: center; }
  .when { display: flex; align-items: baseline; gap: 10px; }
  .when span { font-size: 26px; font-weight: 650; letter-spacing: -0.02em; }
  .when small { color: var(--text-2); font-size: 13px; }
  .acts { gap: 4px; margin-top: 4px; }
  .empty { padding: 14px 0; }
  .days { display: flex; gap: 6px; }
  .day { width: 40px; height: 40px; border-radius: 50%; border: 1px solid var(--hairline-strong); background: var(--surface-2); font-weight: 600; }
  .day.on { background: var(--accent); color: var(--accent-ink); border-color: transparent; }
  .editor { margin-top: 8px; }
  .edit-lock { border: 0; padding: 0; margin: 0; min-width: 0; }
</style>
