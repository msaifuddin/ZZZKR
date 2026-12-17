// Port of app/automations.py (Auto Sentry) and app/precondition.py (weekly
// pre-conditioning). Same rules, same safety limits; see the Python files.

import type { SessionUser, VehicleService } from "./service";
import { addDays, Dict, fmt0, fromLocal, haversineM, isoDate, local, LocalParts, now, pyRound } from "./util";

export const DEFAULT_AUTO_SENTRY: Dict = { enabled: false, safe_kinds: ["home", "work", "favourite"], margin_m: 50, min_parked_min: 2,
  override_hours: 24, min_soc: 20, disarm_in_safe_place: true };
const AUTOMATION_USER: SessionUser = { id: 0, email: "automation", name: "Automation: Auto Sentry", role: "admin", can_view_location: true, csrf: "", token_hash: "" };
const FAIL_BACKOFF_S = [60, 5 * 60, 4 * 3600];
// The car sent no new report for this long: asleep, or no mobile signal. A sleeping car still takes
// commands (the Zeekr app turns Sentry on in an underground car park where the car has stopped reporting).
const QUIET_S = 5 * 60;
// With the car quiet, its last reports must show it parked for at least this long before Auto Sentry acts,
// so a single "parked" report at a red light followed by a signal loss can not arm Sentry mid-drive.
const QUIET_MIN_PARKED_S = 2 * 60;
// GPS drift tolerated for a car that has not driven since it was seen inside a safe place.
const SAFE_DRIFT_M = 500;
// Decisions not worth logging (they repeat for every read while driving or with Auto Sentry off).
const QUIET_REASONS = new Set(["Car is not parked.", "Auto Sentry is off."]);
// A sleeping car can take a long time to confirm our own change; a short window would look like a manual override.
const SELF_CHANGE_WINDOW_S = 2 * 3600;

export class Automations {
  pre: Preconditioner;
  constructor(private svc: VehicleService) { this.pre = new Preconditioner(svc); }
  private get db() { return this.svc.db; }

  config(): Dict { return { ...DEFAULT_AUTO_SENTRY, ...(this.db.getSetting("auto_sentry", {}) || {}) }; }
  private mem(vid: number): Dict {
    return this.db.getSetting(`auto_sentry_state:${vid}`, null) || { last_action: null, last_action_at: 0, manual_at: 0, failures: 0,
      retry_after: 0, parked_since: null, last_decision: "", last_decision_at: 0 };
  }
  private save(vid: number, mem: Dict) { this.db.setSetting(`auto_sentry_state:${vid}`, mem); }

  zone(lat: number | null, lon: number | null, cfg: Dict): [string, Dict | null] {
    if (lat === null || lat === undefined || lon === null || lon === undefined) return ["unknown", null];
    const kinds = new Set(cfg.safe_kinds || []);
    const margin = Number(cfg.margin_m ?? 50);
    let best: Dict | null = null, bestExcess = Infinity;
    for (const p of this.svc.places().filter((p) => kinds.has(p.kind))) {
      const excess = haversineM(lat, lon, p.lat, p.lon) - p.radius_m;
      if (excess < bestExcess) { best = p; bestExcess = excess; }
    }
    if (!best) return ["outside", null];
    if (bestExcess <= 0) return ["inside", best];
    if (bestExcess <= margin) return ["grey", best];
    return ["outside", best];
  }

  /**
   * Keeps, in the stored state (so a restart does not lose them):
   * - fix: the last trusted GPS position with its odometer. Underground the car keeps reporting but marks its
   *   position untrusted; with the odometer unchanged the car is still within about a kilometre of the fix.
   * - safe: the safe place the car was last seen parked inside, with its odometer. GPS in a garage can drift
   *   100+ m; while the car has not driven since (odometer unchanged, no driving report) it is still there.
   */
  observePosition(vid: number, st: Dict) {
    const { location: loc, health, driving } = st.sections;
    const cfg = this.config();
    const mem = this.mem(vid);
    const before = JSON.stringify([mem.fix ?? null, mem.safe ?? null]);
    if (!cfg.enabled) { mem.fix = null; mem.safe = null; }
    else {
      const odo = Number.isFinite(health.odometer) ? health.odometer : null;
      const plugged = st.sections.charging?.plugged === true;
      if (driving.state === "driving" || Math.abs(driving.speed ?? 0) > 0 ||
          (mem.safe && odo !== null && (odo < mem.safe.odo || odo - mem.safe.odo >= 0.5))) mem.safe = null;
      if (mem.safe && !plugged) delete mem.safe.plugged;
      const valid = Number.isFinite(loc.lat) && Number.isFinite(loc.lon) &&
        Math.abs(loc.lat) <= 90 && Math.abs(loc.lon) <= 180 && (loc.lat !== 0 || loc.lon !== 0);
      const current = valid && Number.isFinite(loc.reported_at) && Number.isFinite(st.reported_at)
        && Math.abs(st.reported_at - loc.reported_at) <= 10;
      const [zone, place] = valid ? this.zone(loc.lat, loc.lon, cfg) : ["unknown", null];
      if (current && loc.trusted === true && mem.fix && !plugged && driving.state === "parked"
          && loc.reported_at > mem.fix.at && haversineM(loc.lat, loc.lon, mem.fix.lat, mem.fix.lon) > SAFE_DRIFT_M) {
        // A short drive can fit between polls without changing a whole-kilometre odometer.
        // Discard the previous stop's evidence, but keep any manual pause.
        mem.parked_since = null;
        mem.parked_report_since = null;
        mem.unlocked_report = null;
      }
      if (loc.trusted === true && valid) {
        mem.fix = current && odo !== null ? { lat: loc.lat, lon: loc.lon, at: loc.reported_at, odo } : null;
      } else if (valid && zone !== "outside") {
        mem.fix = null; // A position near Home contradicts the previous away fix.
      }

      // An uncertain arrival can veto arming, never justify disarming or become a trusted GPS fix.
      // Keep that distinction across restarts and when a later garage reading drifts outside.
      if (current && odo !== null && driving.state === "parked" && (driving.speed ?? 0) === 0
          && zone === "inside" && place) {
        const confirmed = loc.trusted === true || (mem.safe && mem.safe.place_id === place.id && !mem.safe.uncertain);
        mem.safe = { place_id: place.id ?? null, odo, uncertain: !confirmed };
      }
      if (mem.safe && current && loc.trusted === true && !mem.safe.plugged) {
        // A short trip may not change the whole-kilometre odometer.
        const home = this.svc.places().find((p: Dict) => p.id === mem.safe.place_id);
        if (!home || haversineM(loc.lat, loc.lon, home.lat, home.lon) - home.radius_m > SAFE_DRIFT_M) mem.safe = null;
      }
      if (mem.safe && plugged) mem.safe.plugged = true;
    }
    if (JSON.stringify([mem.fix ?? null, mem.safe ?? null]) !== before) this.save(vid, mem);
  }

  private clearlyAway(vid: number, st: Dict, cfg: Dict): boolean {
    const fix = this.mem(vid).fix;
    const odo = st.sections.health.odometer;
    // No age limit on the fix: the odometer bounds how far the car can have gone since it.
    if (!fix || !Number.isFinite(odo) || odo < fix.odo || odo - fix.odo > 1 || !Number.isFinite(st.reported_at)
        || st.reported_at < fix.at) return false;
    // Whole-kilometre odometer readings can hide almost a kilometre of travel.
    // Recheck against today's places, including any added since the fix.
    const uncertainty = (odo - fix.odo) * 1000 + 1100;
    return this.zone(fix.lat, fix.lon, { ...cfg, margin_m: Number(cfg.margin_m) + uncertainty })[0] === "outside";
  }

  /** The safe place the car was seen parked inside, if it has not driven since (GPS drift is ignored). */
  private stillAtSafePlace(mem: Dict, s: Dict, cfg: Dict): Dict | null {
    const safe = mem.safe, odo = s.health.odometer ?? null;
    if (!safe || s.driving.state !== "parked" || (odo !== null && (odo < safe.odo || odo - safe.odo >= 0.5))) return null;
    return this.svc.places().find((p: Dict) => p.id === safe.place_id && (cfg.safe_kinds || []).includes(p.kind)) ?? null;
  }

  rememberedPlace(vid: number, s: Dict): Dict | null {
    const cfg = this.config();
    return cfg.enabled ? this.stillAtSafePlace(this.mem(vid), s, cfg) : null;
  }

  onStateChange(vid: number, prev: Dict, next: Dict) {
    const a = prev.sections.modes.sentry ?? null, b = next.sections.modes.sentry ?? null;
    if (a === null || b === null || a === b) return;
    // A parked mode dropping out while driving must not pause the next stop.
    if (b === false && next.sections.driving.state === "driving") return;
    const mem = this.mem(vid);
    // Ours only if Auto Sentry's own attempt could have caused it (a failed attempt did not change anything).
    const ours = mem.last_action === (b ? "on" : "off") && now() - (mem.last_action_at || 0) < SELF_CHANGE_WINDOW_S && mem.last_result !== "failed";
    if (!ours) { mem.manual_at = now(); mem.manual_odometer = next.sections.health.odometer ?? null; this.save(vid, mem); } // a later drive ends the pause
  }

  noteUserCommand(vid: number, commandId: string) {
    if (commandId === "sentry_on" || commandId === "sentry_off") {
      const mem = this.mem(vid);
      mem.manual_at = now();
      mem.manual_odometer = this.svc.state.get(vid)?.sections.health.odometer ?? null;
      this.save(vid, mem);
    }
  }

  decide(vid: number, t = now()): [string | null, string] {
    const cfg = this.config();
    if (!cfg.enabled) return [null, "Auto Sentry is off."];
    const st = this.svc.state.get(vid);
    if (!st) return [null, "No vehicle state yet."];
    if (t - (st.fetched_at || 0) > 20 * 60) return [null, "Status is out of date; waiting for a fresh read before acting."];
    const s = st.sections;
    const mem = this.mem(vid);
    const sentry = s.modes.sentry ?? null;
    if (s.driving.state !== "parked" || Math.abs(s.driving.speed ?? 0) > 0) return [null, "Car is not parked."];
    // A manual change holds Auto Sentry back for this stop only: the car having driven since (odometer
    // moved, even if no "driving" report was seen between two status reads) ends the pause.
    const odo = s.health.odometer ?? null, odoThen = mem.manual_odometer ?? null;
    const droveSince = odo !== null && odoThen !== null && odo - odoThen >= 0.5;
    if (mem.manual_at && !droveSince && t - mem.manual_at < Number(cfg.override_hours) * 3600) return [null, "Sentry was changed by hand recently; waiting before acting again."];
    if (t < (mem.retry_after || 0)) return [null, "Last attempt was not confirmed; waiting before retrying."];
    if (this.svc.inFlight(vid)) return [null, "Another command is in progress."];
    if (!Number.isFinite(st.reported_at) || st.reported_at > t + 10) return [null, "Waiting for a current vehicle report."];
    // The car went quiet (asleep or no signal): it still takes commands, so act on its last report if that
    // report shows a settled stop, not a single "parked" report in traffic.
    const quiet = t - st.reported_at > QUIET_S;
    if (quiet) {
      if (t - st.reported_at > 6 * 3600) return [null, "The last vehicle report is too old to act on."];
      const since = mem.parked_report_since ?? null;
      const need = Math.max(Number(cfg.min_parked_min) * 60, QUIET_MIN_PARKED_S);
      if (since === null || st.reported_at - since < need)
        return [null, "The car went quiet too soon after parking to be sure it has stopped."];
    }
    const loc = s.location;
    if (!this.svc.places().some((p: Dict) => (cfg.safe_kinds || []).includes(p.kind)))
      return [null, "No safe places are saved, so Auto Sentry is paused (it would arm everywhere)."];
    let [zone, place] = this.zone(loc.lat ?? null, loc.lon ?? null, cfg);
    const stayed = this.stillAtSafePlace(mem, s, cfg);
    if (stayed && (mem.safe.uncertain || odo === null)) return [null, `Possibly at ${stayed.name}; keeping Sentry unchanged.`];
    if (stayed) { zone = "inside"; place = stayed; }
    if (!stayed && loc.trusted === true && zone !== "unknown" &&
        (!Number.isFinite(loc.reported_at) || loc.reported_at > st.reported_at + 10))
      return [null, "Waiting for a current GPS report."];
    const fallback = !stayed && (loc.trusted !== true || zone === "unknown" ||
      (loc.reported_at != null && st.reported_at != null && st.reported_at - loc.reported_at > 30));
    if (fallback && (zone === "inside" || zone === "grey" || !this.clearlyAway(vid, st, cfg)))
      return [null, "No reliable position confirming the car is away. Waiting for GPS."];
    const where = fallback ? "outside" : zone;
    if (sentry === null) return [null, "Sentry state not reported, so it can not be checked."];
    const pname = place ? place.name : "a safe place";
    if (where === "outside") {
      if (sentry) return [null, "Away from safe places; sentry already on."];
      if (s.security.locked !== true) return [null, "Away from safe places but the car is not reported locked."];
      const first = mem.parked_report_since;
      const lockObserved = Number.isFinite(mem.unlocked_report) && mem.unlocked_report >= first
        && st.reported_at > mem.unlocked_report;
      // Count distinct reports from the car. Alarm ticks and repeated reads do not prove a stop.
      if (!Number.isFinite(first) || (!lockObserved && st.reported_at - first < 60))
        return [null, "Waiting for a lock transition or another parked report from the car."];
      const parkedSince = mem.parked_since || t;
      if (Math.min(t - parkedSince, st.reported_at - first) < Number(cfg.min_parked_min) * 60) return [null, "Waiting for the car to settle after parking."];
      const soc = s.battery.soc ?? null;
      if (soc === null && Number(cfg.min_soc) > 0) return [null, "Battery level not reported, so the minimum can not be checked; waiting."];
      if (soc !== null && soc < Number(cfg.min_soc)) return [null, `Battery ${fmt0(soc)}% is below the ${cfg.min_soc}% minimum for sentry.`];
      const how = fallback ? "Parked and locked. The last trusted GPS and the odometer confirm the car is away."
        : "Parked and locked away from safe places.";
      return ["on", quiet ? `${how} The car has gone quiet (asleep or no signal); sending anyway.` : how];
    }
    if (where === "inside") {
      if (sentry && cfg.disarm_in_safe_place) return ["off", `Parked at ${pname}.`];
      return [null, `At ${pname}.`];
    }
    return [null, `Near ${pname} (inside the margin); keeping the current state.`];
  }

  async evaluate(vid: number, t = now()): Promise<string | null> {
    const cfg = this.config();
    let mem = this.mem(vid);
    const st = this.svc.state.get(vid);
    if (st) {
      if (Number.isFinite(st.reported_at) && st.reported_at <= t + 10 && st.reported_at < mem.last_stop_report)
        return null;
      if (Number.isFinite(st.reported_at) && st.reported_at <= t + 10) mem.last_stop_report = st.reported_at;
      const parked = st.sections.driving.state === "parked" && (st.sections.driving.speed ?? 0) === 0;
      const odo = st.sections.health.odometer ?? null;
      // A new stop: first parked report, or the odometer moved since (a drive between two status reads).
      const moved = odo !== null && mem.parked_odometer != null && Math.abs(odo - mem.parked_odometer) >= 0.5;
      if (parked && (!mem.parked_since || moved || !Number.isFinite(mem.parked_report_since)
          || st.reported_at < mem.parked_report_since)) {
        mem.unlocked_report = null;
        mem.parked_since = t; mem.parked_odometer = odo;
        mem.parked_report_since = Number.isFinite(st.reported_at) ? st.reported_at : null;
        if (moved) {
          // Like after a seen drive: a failed attempt at the old stop does not delay this one, and a
          // manual change holds Auto Sentry back for its own stop only (one made here is kept).
          mem.retry_after = 0; mem.failures = 0;
          const mOdo = mem.manual_odometer ?? null;
          if (mem.manual_at && (mOdo === null || odo === null || odo - mOdo >= 0.5)) mem.manual_at = 0;
        }
      } else if (parked && mem.parked_odometer == null) mem.parked_odometer = odo;
      if (parked && st.sections.security.locked === false && Number.isFinite(st.reported_at))
        mem.unlocked_report = st.reported_at;
      if (!parked) { mem.unlocked_report = null; mem.parked_since = null; mem.parked_odometer = null; mem.parked_report_since = null; }
    }
    if (!cfg.enabled) { this.save(vid, mem); return null; }
    const parkedSince = mem.parked_since;
    this.save(vid, mem);
    let [action, reason] = this.decide(vid, t);
    if (action && st && (st.sections.modes.fetched_at ?? 0) < Math.max(t - 120, mem.parked_since - 10)) {
      // A stale mode may predate a manual change or an entire short trip.
      const due = this.svc.dueFor(vid);
      if (!due["fail:modes"]) due.modes = 0;
      action = null;
      reason = "Refreshing Sentry state before sending a command.";
    }
    const prevReason = this.mem(vid).last_decision;
    mem = { ...this.mem(vid), parked_since: parkedSince, last_decision: reason, last_decision_at: t };
    if (reason !== prevReason && !QUIET_REASONS.has(reason)) this.logDecision(vid, reason, t);
    if (!action) { this.save(vid, mem); return null; }
    mem.last_action = action;
    mem.last_action_at = t;
    mem.last_result = "pending"; // becomes "confirmed" or "failed" when the car answers
    this.save(vid, mem);
    let cmd: Dict | null = null;
    try {
      cmd = await this.svc.submitCommand(vid, AUTOMATION_USER, action === "on" ? "sentry_on" : "sentry_off", {}, true, true);
    } catch (e) {
      this.failed(vid, (e as Error).message);
      return null;
    }
    this.svc.recordEvent(vid, { kind: "auto_sentry", category: "security", title: `Auto Sentry: ${action === "on" ? "arming" : "disarming"}`,
      detail: { message: reason, command_id: cmd?.id ?? null } }, "automation");
    return action;
  }

  /** One event per change of decision, with what it was based on (no coordinates), so a missed arm can be explained. */
  private logDecision(vid: number, reason: string, t: number) {
    const st = this.svc.state.get(vid);
    const s = st?.sections, mem = this.mem(vid), cfg = this.config();
    const loc = s?.location ?? {};
    const age = (x: unknown) => (Number.isFinite(x) ? Math.round(t - (x as number)) : null);
    const [zone, place] = this.zone(loc.lat ?? null, loc.lon ?? null, cfg);
    const stayed = s ? this.stillAtSafePlace(mem, s, cfg) : null;
    this.svc.recordEvent(vid, { kind: "auto_sentry_decision", category: "security", title: `Auto Sentry: ${reason}`,
      detail: { report_age_s: age(st?.reported_at), fetch_age_s: age(st?.fetched_at), drive_state: s?.driving.state ?? null,
        locked: s?.security.locked ?? null, sentry: s?.modes.sentry ?? null, odometer: s?.health.odometer ?? null,
        gps_trusted: loc.trusted ?? null, zone, place: place?.name ?? null, still_at: stayed?.name ?? null,
        uncertain_arrival: mem.safe?.uncertain ?? false, plugged: s?.charging?.plugged ?? null,
        fix_age_s: age(mem.fix?.at), fix_odometer: mem.fix?.odo ?? null, parked_for_s: age(mem.parked_since) } }, "automation");
  }

  onCommandFinished(vid: number, command: Dict) {
    this.pre.onCommandFinished(vid, command);
    if (["sentry_on", "sentry_off"].includes(command.command) && command.user_id !== null && command.user_id !== undefined) {
      if (command.status === "verified") {
        // A change made by hand in ZZZKR: hold back at the stop where the car really is now (the check
        // re-read the status), so a drive the server had not seen yet can not undo it.
        const mem = this.mem(vid);
        const st = this.svc.state.get(vid);
        mem.manual_at = now();
        mem.manual_odometer = st?.sections.health.odometer ?? null;
        if (st && st.sections.driving.state === "parked" && mem.parked_odometer != null && mem.manual_odometer !== null
            && mem.manual_odometer - mem.parked_odometer >= 0.5) {
          mem.parked_since = now(); mem.parked_report_since = st.reported_at; mem.unlocked_report = null; mem.parked_odometer = mem.manual_odometer; // a new stop:
          mem.retry_after = 0; mem.failures = 0; // the old stop's failed attempts do not carry over
        }
        this.save(vid, mem);
      }
      return;
    }
    if (!["sentry_on", "sentry_off"].includes(command.command) || command.user_id !== null) return;
    if (command.status === "verified") {
      const mem = this.mem(vid);
      mem.failures = 0; mem.retry_after = 0;
      mem.last_result = "confirmed";
      this.save(vid, mem);
      const name = this.svc.vehicle(vid)?.display_name || "";
      const on = command.command === "sentry_on";
      this.svc.notifier.notify("auto_sentry", `${name}: Sentry ${on ? "armed" : "turned off"}`,
        "Auto Sentry " + (on ? "armed sentry: parked and locked away from your safe places." : "turned sentry off at a safe place."), vid, `auto_sentry:${command.command}`);
    } else if (["not_verified", "rejected", "error"].includes(command.status)) this.failed(vid, command.message || "");
  }

  private failed(vid: number, message: string) {
    const mem = this.mem(vid);
    mem.last_result = "failed";
    mem.failures = Math.trunc(mem.failures || 0) + 1;
    mem.retry_after = now() + FAIL_BACKOFF_S[Math.min(mem.failures, FAIL_BACKOFF_S.length) - 1];
    if (mem.failures >= FAIL_BACKOFF_S.length) mem.retry_after = now() + 7 * 86400; // give up for this stop; resets on the next drive
    this.save(vid, mem);
    this.svc.recordEvent(vid, { kind: "auto_sentry_failed", category: "security", severity: "warning", title: "Auto Sentry could not change sentry",
      detail: { message, failures: mem.failures } }, "automation");
  }

  /** A manual override only applies to the stop where it happened. */
  resetAfterDrive(vid: number) {
    const mem = this.mem(vid);
    let changed = false;
    if (mem.failures) { mem.failures = 0; mem.retry_after = 0; changed = true; }
    if (mem.manual_at) { mem.manual_at = 0; changed = true; }
    if (changed) this.save(vid, mem);
  }

  /**
   * The car went quiet away from safe places with Sentry not on: no mobile signal (for example an
   * underground car park), so no command can reach it. Tell the owner once for that stop. Uses only the
   * reads already made, no extra cloud requests.
   */
  checkQuiet(vid: number, t = now()): string | null {
    const cfg = this.config();
    if (!cfg.enabled) return null;
    const st = this.svc.state.get(vid);
    if (!st || !Number.isFinite(st.reported_at) || !Number.isFinite(st.fetched_at)) return null;
    const quiet = t - st.reported_at;
    // Zeekr still answers (else it is a cloud problem, alerted separately) but returns the same old report.
    if (t - st.fetched_at > 20 * 60 || st.fetched_at - st.reported_at < QUIET_S || quiet < QUIET_S || quiet > 6 * 3600) return null;
    const s = st.sections;
    if (s.modes.sentry === true) return null;
    if (!this.svc.places().some((p: Dict) => (cfg.safe_kinds || []).includes(p.kind))) return null;
    if (this.stillAtSafePlace(this.mem(vid), s, cfg)) return null; // GPS drift at home, not away
    if (this.zone(s.location.lat ?? null, s.location.lon ?? null, cfg)[0] !== "outside") return null;
    let how: string;
    if (s.driving.state === "driving") how = "while driving"; // a car does not go to sleep mid-drive: lost signal
    else if (s.driving.state === "parked") {
      // Only where Auto Sentry would still have armed: locked, not held back by a manual change or the
      // battery, and no attempt of its own at this stop (a failed attempt raises its own alert).
      const mem = this.mem(vid);
      if (s.security.locked !== true) return null;
      const odo = s.health.odometer ?? null, odoThen = mem.manual_odometer ?? null;
      const droveSince = odo !== null && odoThen !== null && odo - odoThen >= 0.5;
      if (mem.manual_at && !droveSince && t - mem.manual_at < Number(cfg.override_hours) * 3600) return null;
      const soc = s.battery.soc ?? null;
      if (soc !== null && soc < Number(cfg.min_soc)) return null;
      if (mem.last_action === "on" && mem.parked_since && (mem.last_action_at || 0) >= mem.parked_since) return null;
      how = "after parking";
    } else return null;
    const l = local(st.reported_at);
    const hhmm = `${String(l.hour).padStart(2, "0")}:${String(l.minute).padStart(2, "0")}`;
    const name = this.svc.vehicle(vid)?.display_name || "";
    const why = how === "while driving"
      ? "so Auto Sentry can not tell whether or where it parked"
      : `and Auto Sentry did not arm it: ${String(this.mem(vid).last_decision || "no decision yet").replace(/\.$/, "")}`;
    return this.svc.notifier.notify("sentry_unconfirmed", `${name ? name + ": " : ""}Sentry not on`,
      `The car's last report was ${how} at ${hhmm}, away from your safe places, and nothing new has come in since, ${why}. Turn Sentry on in the Zeekr app or the car if you need it.`,
      vid, `sentry_quiet:${s.health.odometer ?? st.reported_at}`);
  }

  status(vid: number): Dict {
    const cfg = this.config();
    const mem = this.mem(vid);
    const st = this.svc.state.get(vid);
    let where = "unknown", place: string | null = null;
    const stayed = cfg.enabled && st && this.stillAtSafePlace(mem, st.sections, cfg);
    if (stayed) {
      where = mem.safe.uncertain || st.sections.health.odometer == null ? "unknown" : "inside";
      place = stayed.name;
    } else if (st && st.sections.location.trusted === true) {
      const [w, p] = this.zone(st.sections.location.lat ?? null, st.sections.location.lon ?? null, cfg);
      where = w; place = p ? p.name : null;
    }
    const cap = this.db.one("SELECT verified_count, failed_count, last_status FROM capabilities WHERE vehicle_id = ? AND command = 'sentry_on'", vid);
    const overrideUntil = (mem.manual_at || 0) + Number(cfg.override_hours) * 3600;
    return {
      config: cfg, zone: where, nearest_safe_place: place, sentry: st ? st.sections.modes.sentry ?? null : null,
      last_decision: mem.last_decision, last_decision_at: mem.last_decision_at, last_action: mem.last_action, last_action_at: mem.last_action_at, last_result: mem.last_result ?? null,
      override_until: overrideUntil > now() ? overrideUntil : null, retry_after: (mem.retry_after || 0) > now() ? mem.retry_after : null,
      failures: mem.failures ?? 0, command_confirmed_on_this_car: !!(cap && cap.verified_count), command_history: cap,
    };
  }

  clearOverride(vid: number) {
    const mem = this.mem(vid);
    mem.manual_at = 0; mem.retry_after = 0; mem.failures = 0;
    this.save(vid, mem);
  }
}

// ---------------------------------------------------------------- pre-conditioning
const PRE_USER: SessionUser = { id: 0, email: "automation", name: "Automation: Air conditioning prestart", role: "admin", can_view_location: true, csrf: "", token_hash: "" };
const WINDOW_S = 10 * 60;
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const DEFAULT_SCHEDULE: Dict = { name: "Weekday mornings", enabled: true, days: ["mon", "tue", "wed", "thu", "fri"], ready_at: "07:30", temp: 22,
  lead_min: 10, duration_min: 15, steering_heat: false, min_soc: 20, skip_next: false };

export class ScheduleError extends Error {}

export function validateSchedule(raw: Dict): Dict {
  const picked = Object.fromEntries(Object.entries(raw).filter(([k]) => k in DEFAULT_SCHEDULE || k === "id"));
  const s: Dict = { ...DEFAULT_SCHEDULE, ...picked };
  s.name = String(s.name).trim().slice(0, 40) || "Schedule";
  const days = DAYS.filter((d) => (s.days || []).includes(d));
  if (!days.length) throw new ScheduleError("Pick at least one day.");
  s.days = days;
  const parts = String(s.ready_at).split(":");
  const h = Number(parts[0]), m = Number(parts[1]);
  if (parts.length !== 2 || !Number.isInteger(h) || !Number.isInteger(m) || parts.some((x) => !/^\s*\d+\s*$/.test(x)) || h < 0 || h > 23 || m < 0 || m > 59) {
    throw new ScheduleError("Ready time must be HH:MM.");
  }
  s.ready_at = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  for (const [key, lo, hi] of [["temp", 16, 30], ["lead_min", 0, 30], ["duration_min", 5, 15], ["min_soc", 0, 80]] as const) {
    const f = Number(s[key]);
    if (s[key] === null || typeof s[key] === "boolean" || !Number.isFinite(f)) throw new ScheduleError(`${key} must be a number.`);
    const v = Math.trunc(pyRound(f));
    if (v < lo || v > hi) throw new ScheduleError(`${key} must be between ${lo} and ${hi}.`);
    s[key] = v;
  }
  s.enabled = !!s.enabled;
  s.steering_heat = !!s.steering_heat;
  s.skip_next = !!s.skip_next;
  s.id = String(s.id || [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join(""));
  return s;
}

/** Epoch seconds the climate should start on a given local date. */
export function startTime(sched: Dict, day: LocalParts): number {
  const [h, m] = String(sched.ready_at).split(":").map(Number);
  return fromLocal(day.year, day.month, day.day, h, m) - sched.lead_min * 60;
}

export function nextRuns(sched: Dict, t: number, count = 1): number[] {
  const out: number[] = [];
  const base = local(t);
  for (let i = -1; i < 15; i++) {
    const d = addDays(base, i);
    if (!sched.days.includes(DAYS[d.weekday])) continue;
    const st = startTime(sched, d);
    if (st + WINDOW_S > t && st >= Number(sched.active_from ?? 0)) out.push(st); // the scheduler skips starts before a save
    if (out.length >= count) break;
  }
  return out;
}

const SETTLEMENT_FIELDS = ["settled", "confirmed", "pending", "status", "message"];
/** The caller's copy of a run with the stored settlement applied (other fields, e.g. wheel_sent, are kept). */
function withSettlement(mine: Dict, stored: Dict): Dict {
  const out: Dict = { ...mine };
  for (const k of SETTLEMENT_FIELDS) if (k in stored) out[k] = stored[k];
  out.wheel_sent = !!(mine.wheel_sent || stored.wheel_sent);
  return out;
}

export class Preconditioner {
  constructor(private svc: VehicleService) {}
  private get db() { return this.svc.db; }

  schedules(vid: number): Dict[] { return this.db.getSetting(`precondition:${vid}`, []) || []; }

  saveSchedules(vid: number, items: Dict[]): Dict[] {
    const old: Record<string, Dict> = {};
    for (const s of this.schedules(vid)) old[s.id] = s;
    const t = now();
    const clean = items.slice(0, 8).map((raw) => {
      const s = validateSchedule(raw);
      const prev = old[s.id];
      const timing = ["days", "ready_at", "lead_min", "enabled"];
      // A new or re-timed schedule never reports earlier runs as missed.
      s.active_from = !prev || timing.some((k) => JSON.stringify(prev[k]) !== JSON.stringify(s[k])) ? t : prev.active_from ?? t;
      return s;
    });
    this.db.setSetting(`precondition:${vid}`, clean);
    return clean;
  }

  /** The time zone changed, so every start moved: starts before t were not missed, they never applied. */
  startAgainFrom(vid: number, t: number) {
    const items = this.schedules(vid);
    if (items.length) this.db.setSetting(`precondition:${vid}`, items.map((s) => ({ ...s, active_from: t })));
  }

  private runs(vid: number): Dict { return this.db.getSetting(`precondition_runs:${vid}`, {}) || {}; }
  private saveRuns(vid: number, runs: Dict) {
    // Never overwrite a settled run with an older unsettled copy held by another caller.
    for (const [k, v] of Object.entries(this.runs(vid)) as [string, Dict][]) {
      if (!v.settled || (runs[k] && runs[k].settled)) continue;
      runs[k] = runs[k] ? withSettlement(runs[k], v) : v;
    }
    const keys = Object.keys(runs);
    if (keys.length > 60) for (const k of keys.sort((a, b) => (runs[a].at ?? 0) - (runs[b].at ?? 0)).slice(0, keys.length - 60)) delete runs[k];
    this.db.setSetting(`precondition_runs:${vid}`, runs);
  }

  async evaluate(vid: number, t = now()): Promise<string[]> {
    const actions: string[] = [];
    const runs = this.runs(vid);
    let changed = false;
    this.reconcileAll(vid, runs, t);
    for (const sched of this.schedules(vid)) {
      if (!sched.enabled) continue;
      const today = local(t);
      // Ready dates around today: a start can fall on the evening before its ready date.
      for (const d of [addDays(today, 1), today, addDays(today, -1)]) {
        if (!sched.days.includes(DAYS[d.weekday])) continue;
        const start = startTime(sched, d);
        if (start < Number(sched.active_from ?? 0)) continue;
        const key = `${sched.id}:${isoDate(d)}`;
        const run = runs[key];
        if (start - t > 60 && start - t <= 180) {
          // One fresh read a minute before the start, so the checks use current data.
          const due = this.svc.dueFor(vid);
          due.status = Math.min(due.status ?? start - 60, start - 60);
          this.svc.saveRt();
        }
        if (t < start || (run && ["started", "skipped", "missed", "done", "failed"].includes(run.status))) {
          if (run && run.pending && !run.settled) this.reconcile(vid, runs, key, sched, run, t);
          const cur = runs[key];
          if (cur && cur.status === "started" && sched.steering_heat && !cur.wheel_sent) {
            if (await this.sendWheel(vid, runs, cur, t, start)) changed = true;
          }
          continue;
        }
        if (t > start + WINDOW_S) {
          runs[key] = { status: "missed", at: t, message: "The start time passed while the server or cloud was unavailable." };
          this.event(vid, sched, "precondition_missed", "Air conditioning prestart missed", runs[key].message, "warning");
          changed = true;
          continue;
        }
        if (sched.skip_next) {
          sched.skip_next = false;
          this.saveSchedules(vid, this.schedules(vid).map((s) => (s.id === sched.id ? sched : s)));
          runs[key] = { status: "skipped", at: t, message: "Skipped once, as requested." };
          this.event(vid, sched, "precondition_skipped", "Air conditioning prestart skipped", "Skipped once, as requested.");
          changed = true;
          continue;
        }
        const reason = this.blocker(vid, sched);
        if (reason === "wait") continue;
        if (reason) {
          runs[key] = { status: "skipped", at: t, message: reason };
          this.event(vid, sched, "precondition_skipped", "Air conditioning prestart skipped", reason);
          changed = true;
          continue;
        }
        // Record the run before sending, so a restart during the send can never send it twice.
        runs[key] = { status: "started", at: t, command_id: null, wheel_sent: false, pending: true };
        this.saveRuns(vid, runs);
        let cmd: Dict;
        try {
          cmd = await this.svc.submitCommand(vid, PRE_USER, "climate", { on: true, temp: sched.temp, duration: sched.duration_min }, true, true);
        } catch (e) {
          runs[key] = { status: "failed", at: t, message: (e as Error).message };
          this.event(vid, sched, "precondition_failed", "Air conditioning prestart could not start", (e as Error).message, "warning");
          changed = true;
          continue;
        }
        if (cmd.status === "rejected" || cmd.status === "error") {
          runs[key] = { status: "failed", at: t, command_id: cmd.id, message: cmd.message };
          this.event(vid, sched, "precondition_failed", "Air conditioning prestart could not start", cmd.message || "The cloud did not accept the command.", "warning");
          changed = true;
          continue;
        }
        // "Started" is only announced once the car confirms (onCommandFinished).
        runs[key] = { status: "started", at: t, command_id: cmd.id ?? null, wheel_sent: false, pending: true };
        this.saveRuns(vid, runs); // so onCommandFinished can find the run by its command id
        // The check may have finished in between (before the id was stored): settle it now.
        const row = cmd.id ? this.svc.command(cmd.id) : null;
        if (row && ["verified", "not_verified", "rejected", "error"].includes(row.status)) cmd = row;
        this.svc.recordEvent(vid, { kind: "precondition_sent", category: "climate", title: "Air conditioning prestart sent",
          detail: { message: `${sched.name}: ${sched.temp}°C, ready at ${sched.ready_at}.`, schedule: sched.name } }, "automation");
        if (["verified", "not_verified", "rejected", "error"].includes(cmd.status)) this.settle(vid, runs, key, sched, cmd); // check already finished
        actions.push(sched.id);
        changed = true;
      }
    }
    if (changed) this.saveRuns(vid, runs);
    return actions;
  }

  private blocker(vid: number, sched: Dict): string | null {
    const st = this.svc.state.get(vid);
    if (!st) return "No vehicle status available.";
    if (now() - (st.fetched_at || 0) > 20 * 60) return "wait"; // retry once a fresh read arrives (within the window)
    const s = st.sections;
    if (s.driving.state === "driving") return "The car is being driven.";
    if (s.driving.state !== "parked") return "The car is not reported as parked.";
    const soc = s.battery.soc;
    if (soc === null || soc === undefined) return "The battery level is not reported.";
    if (soc !== null && soc < sched.min_soc) return `Battery ${fmt0(soc)}% is below the ${sched.min_soc}% minimum.`;
    if (s.climate.ac_on === true) return "Air conditioning was already running.";
    if (this.svc.inFlight(vid)) return "wait";
    return null;
  }

  private async sendWheel(vid: number, runs: Dict, run: Dict, t: number, start: number): Promise<boolean> {
    if (t > start + WINDOW_S + 5 * 60) { run.wheel_sent = true; return true; }
    // Steering heat only follows a climate start the car confirmed (or the cloud accepted with nothing to check).
    const climate = run.command_id ? this.db.one("SELECT status FROM commands WHERE id = ?", run.command_id) : null;
    if (!climate || ["error", "rejected", "not_verified"].includes(climate.status)) { run.wheel_sent = true; return true; }
    if (climate.status !== "verified" && climate.status !== "done") return false;
    if (this.svc.inFlight(vid)) return false;
    run.wheel_sent = true;
    this.saveRuns(vid, runs); // recorded before sending: never sent twice, even after a restart
    try { await this.svc.submitCommand(vid, PRE_USER, "steering_heat_on", {}, true, true); } catch (e) { console.warn("pre-conditioning: steering heat not sent", e); }
    run.wheel_sent = true;
    return true;
  }

  /** Announce a prestart as started only when the car confirms the air conditioning. */
  onCommandFinished(vid: number, command: Dict) {
    if (command.command !== "climate" || (command.user_id !== null && command.user_id !== undefined)) return;
    const runs = this.runs(vid);
    const key = Object.keys(runs).find((k) => (runs[k] as Dict).command_id === command.id);
    if (!key) return; // not recorded yet: evaluate() settles it straight after the send
    const sched = this.schedules(vid).find((s) => key.startsWith(s.id + ":")) || { name: "Prestart", id: key.split(":")[0] };
    this.settle(vid, runs, key, sched, command);
  }

  /** Every run still waiting (any date, even if its schedule changed since). Database only, so it also
   *  runs while the cloud is unreachable (status() calls it too). */
  private reconcileAll(vid: number, runs: Dict, t: number) {
    for (const [key, run] of Object.entries(runs) as [string, Dict][]) {
      if (run.pending && !run.settled) {
        const sched = this.schedules(vid).find((x) => key.startsWith(x.id + ":")) || { id: key.split(":")[0], name: "Prestart" };
        this.reconcile(vid, runs, key, sched, run, t);
      }
    }
  }

  /** A run still waiting: pick up a result the hook missed, or close it if the send never completed (e.g. a restart). */
  private reconcile(vid: number, runs: Dict, key: string, sched: Dict, run: Dict, t: number) {
    const row = run.command_id ? this.svc.command(run.command_id) : null;
    if (row && ["verified", "not_verified", "rejected", "error"].includes(row.status)) this.settle(vid, runs, key, sched, row);
    else if (!row && t - (run.at ?? t) > 300) this.settle(vid, runs, key, sched, { status: "error", message: "The server restarted while sending; the result is unknown." });
  }

  /** Record the car's answer for a prestart once, on the stored copy (so two callers can not both announce it). */
  private settle(vid: number, runs: Dict, key: string, sched: Dict, command: Dict) {
    if (!["verified", "not_verified", "rejected", "error"].includes(command.status)) return;
    const stored = this.runs(vid);
    let cur: Dict = stored[key] || runs[key] || {};
    if (cur.settled) { runs[key] = cur; return; } // already announced
    const ok = command.status === "verified";
    cur = { ...cur, settled: true, confirmed: ok, pending: false };
    if (!ok) Object.assign(cur, { status: "failed", message: command.message ?? "" });
    stored[key] = runs[key] = cur;
    this.saveRuns(vid, stored);
    if (ok) {
      this.event(vid, sched, "precondition_started", "Air conditioning prestart running",
        `The car confirms the air conditioning is on, ready at ${sched.ready_at ?? ""}.`);
    } else {
      this.event(vid, sched, "precondition_failed", "Air conditioning prestart not confirmed",
        command.message || "The car did not report the air conditioning on.", "warning");
    }
  }

  private event(vid: number, sched: Dict, kind: string, title: string, message: string, severity = "info") {
    this.svc.recordEvent(vid, { kind, category: "climate", severity, title, detail: { message, schedule: sched.name } }, "automation");
    const rule = ({ precondition_started: "precondition_started", precondition_skipped: "precondition_problem", precondition_missed: "precondition_problem",
      precondition_failed: "precondition_problem" } as Dict)[kind];
    if (rule) {
      const name = this.svc.vehicle(vid)?.display_name || "";
      this.svc.notifier.notify(rule, `${name}: ${title}`, `${sched.name}: ${message}`, vid, `${kind}:${sched.id}`);
    }
  }

  status(vid: number, t = now()): Dict {
    const runs = this.runs(vid);
    this.reconcileAll(vid, runs, t);
    return {
      schedules: this.schedules(vid).map((s) => {
        // A run that already happened (or was skipped) today is not shown as "next".
        const nxt = (s.enabled ? nextRuns(s, t, 2) : []).filter((x) => !(`${s.id}:${isoDate(local(x + s.lead_min * 60))}` in runs)).slice(0, 1);
        const mine = Object.entries(runs).filter(([k]) => k.startsWith(s.id + ":"));
        const last = mine.length ? mine.reduce((a, b) => ((b[1] as Dict).at > (a[1] as Dict).at ? b : a)) : null;
        return { ...s, next_start: nxt[0] ?? null, next_ready: nxt.length ? nxt[0] + s.lead_min * 60 : null, last_run: last ? last[1] : null };
      }),
    };
  }
}
