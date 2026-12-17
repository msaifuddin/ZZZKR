export type Freshness = { level: 'fresh' | 'aging' | 'stale' | 'unavailable'; age_s: number | null; source?: 'car' | 'server' };

export type Section<T> = T & {
  reported_at: number | null;
  fetched_at: number | null;
  available: boolean;
  freshness: Freshness;
};

export type Pos = 'fl' | 'fr' | 'rl' | 'rr';
export type Door = { open: boolean | null; locked: boolean | null };
export type Window = { open: boolean | null; position: number | null; raw_code?: string | null };
export type Tyre = { pressure_kpa: number | null; temp_c: number | null; warning: boolean | null; temp_warning: boolean | null };

export type VehicleState = {
  fetched_at: number | null;
  reported_at: number | null;
  server_time: number;
  synthetic: boolean;
  freshness: Freshness;
  sections: {
    battery: Section<{ soc: number | null; range_km: number | null;
      avg_consumption: number | null; calibration_needed: boolean | null; time_to_full_min: number | null; battery_12v: number | null; battery_12v_soc: number | null }>;
    charging: Section<{ state: 'charging' | 'plugged' | 'unplugged' | 'complete' | 'unknown'; plugged: boolean | null;
      power_kw: number | null; voltage: number | null; current: number | null; speed_kmh: number | null; limit: number | null;
      charge_type: 'AC' | 'DC' | null; lid: 'open' | 'closed' | null; raw_code: string | null }>;
    security: Section<{ locked: boolean | null; doors: Record<Pos, Door>; boot: Door; frunk: { open: boolean | null };
      park_brake: boolean | null; sentry: boolean | null; any_open: boolean | null }>;
    windows: Section<{ windows: Record<Pos, Window>; sunshade: { open: boolean | null; position: number | null }; any_open: boolean | null }>;
    climate: Section<{ interior_temp: number | null; exterior_temp: number | null; ac_on: boolean | null; defrost: boolean | null;
      steering_heat: boolean | null; air_blower: boolean | null; seats: Record<Pos, { heat: number | null; vent: number | null }> }>;
    driving: Section<{ state: 'parked' | 'driving' | 'unknown'; speed: number | null; heading: number | null; engine_status: string | null;
      usage_mode: string | null; trip_meter_km: number | null; avg_speed: number | null }>;
    location: Section<{ lat: number | null; lon: number | null; altitude: number | null; trusted: boolean | null; hidden?: boolean }>;
    health: Section<{ odometer: number | null; brake_fluid: string | null; coolant: string | null; tyres: Record<Pos, Tyre> }>;
    modes: Section<Record<'parking_comfort' | 'camping' | 'car_wash' | 'overheat_protection' | 'visitor' | 'privacy' | 'journey_log' | 'gps' | 'sentry' | 'panic', boolean | null>>;
    schedules: Section<{ charge_plan: { active: boolean | null; start: string | null; end: string | null };
      travel_plan: { active: boolean | null; scheduled_at: number | null; ac: boolean | null; steering_heat: boolean | null } }>;
  };
};

export type Command = {
  id: number; command: string; label: string; status: string; message: string; params: Record<string, unknown>;
  requested_at: number; accepted_at: number | null; finished_at: number | null; verified_at: number | null;
  user_label: string; verifiable: boolean;
};

export type CommandSpec = {
  id: string; label: string; group: string; support: 'reported';
  sensitive: boolean; min_role: string; params: Record<string, any>; verifiable: boolean; verify_note: string; note: string;
  enabled: boolean; history: { verified_count: number; failed_count: number; last_status: string; last_at: number } | null;
};

export type StateResponse = {
  vehicle: { id: number; name: string; model: string; colour: string; artwork_colour?: string; vin_masked: string; battery_kwh: number };
  state: VehicleState | null;
  pending_command: Command | null;
  connection: { last_poll_ok_at: number | null; last_poll_error: string; consecutive_failures: number; auth_paused_until: number | null; synthetic: boolean; configured: boolean };
  poll_interval_s: number;
  timezone?: string;
  trips_available?: boolean;
};

export type Me = { id: number; email: string; name: string; role: 'viewer' | 'operator' | 'admin'; can_view_location: boolean; can_control: boolean; is_admin: boolean; two_factor: boolean; csrf: string; timezone?: string; timezone_new?: boolean };

export type Release = { version: string; date: string; important?: boolean; summary: string; changes: string[] };
export type UpdateStatus = { current: string; auto: boolean; enabled: boolean; checked_at: number | null; error: string; latest: string | null; important: boolean; releases: Release[] };
export type Bootstrap = { app_name: string; version: string; mode: 'demo' | 'live'; synthetic: boolean; needs_setup: boolean; demo_login: boolean; secret_key_from_file: boolean; access?: boolean };

export type Trip = {
  id: number; source: 'cloud' | 'sampled'; started_at: number; ended_at: number; distance_km: number | null; duration_s: number | null;
  avg_speed: number | null; energy_kwh: number | null; consumption_kwh_100km: number | null; regen_kwh: number | null;
  start_odometer: number | null; end_odometer: number | null; start_place: string; end_place: string;
  start_lat: number | null; start_lon: number | null; end_lat: number | null; end_lon: number | null; has_track: boolean;
};

export type ChargeSession = {
  id: number; status: 'active' | 'completed' | 'interrupted' | 'schedule_end'; started_at: number; ended_at: number | null; start_soc: number | null; end_soc: number | null;
  max_power_kw: number | null; avg_power_kw: number | null; energy_kwh: number | null; grid_kwh?: number | null; energy_source: string; charge_type: string;
  place_name: string; place_kind: string | null; cost: number | null; cost_source: string; tariff_name: string; notes: string;
};

export type EventRow = { id: number; ts: number; kind: string; category: string; severity: string; title: string; detail: Record<string, any>; source: string };

export type Place = { id: number; name: string; kind: string; lat: number | null; lon: number | null; radius_m: number; private: number; hidden?: boolean };
