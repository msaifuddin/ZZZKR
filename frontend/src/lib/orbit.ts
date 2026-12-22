import type { Part } from './seven';

// Where the viewer stands around the car. Azimuth 0 is the front, positive toward the car's left.
export type View = { az: number; el: number };
export const near = 0.043; // the height the studio photos were taken from
export const overhead = Math.PI / 2 - 0.02;

export function wrap(az: number) {
  const turn = 2 * Math.PI;
  return ((az + Math.PI) % turn + turn) % turn - Math.PI;
}

// How much of each photo to use: the five taken, then the three quarter/side ones mirrored to the right.
const stops = [0, 45, 90, 135, 180, -45, -90, -135].map(a => a * Math.PI / 180);
const ease = (t: number) => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };
export function shares({ az, el }: View) {
  // Each photo fades evenly into the next over the whole way between them.
  const raw = stops.map(s => ease(1 - Math.abs(wrap(az - s)) / (Math.PI / 4)));
  const sum = raw.reduce((a, b) => a + b, 0);
  const closest = Math.min(...stops.map(s => Math.abs(wrap(az - s))));
  // The next photos round fill what the main ones saw only at a slant.
  // From above both sides show at once, so every photo takes part and the best-placed one wins.
  const lift = Math.max(0, Math.min(1, (el - 0.5) / 0.7));
  const share = raw.map((w, i) => w / sum * (1 - lift) + 0.6 * lift + 0.05 * Math.max(0, 0.25 + Math.cos(az - stops[i])));
  const low = Math.abs(el - near);
  const exact = Math.max(0, 1 - closest / 0.03) * Math.max(0, 1 - low / 0.03);
  const hold = ease(1 - closest / 0.09) * ease(1 - low / 0.09);
  return { share, exact, hold };
}

const quarter = Math.PI / 4;
const names = ['Front', 'Front left', 'Left side', 'Rear left', 'Rear', 'Rear right', 'Right side', 'Front right'];
export const viewName = ({ az, el }: View) => el > 0.95 ? 'Top' : names[(Math.round(wrap(az) / quarter) + 8) % 8];

// The shortest way round to an azimuth, without winding back.
export const shortest = (from: number, to: number) => from + wrap(to - from);

const level = (el: number) => Math.max(near, Math.min(overhead, el));
// One drag across the stage is half a turn, and the same distance down goes from eye level to overhead.
export function dragView(start: View, dx: number, dy: number, width: number): View {
  return { az: start.az - Math.PI * dx / width, el: level(start.el + Math.PI * dy / width) };
}

// After letting go the car keeps turning and slows down evenly, wherever that ends. Speeds are per second.
export function glide(view: View, speed: View, seconds: number): { view: View; speed: View; done: boolean } {
  const kept = Math.exp(-seconds / 0.38), reach = 0.38 * (1 - kept);
  const el = level(view.el + speed.el * reach);
  const next = { az: speed.az * kept, el: el === near || el === overhead ? 0 : speed.el * kept };
  return { view: { az: view.az + speed.az * reach, el }, speed: next, done: Math.hypot(next.az, next.el) < 0.03 };
}

type Vec = [number, number, number];
// Where each part is on the car (metres: forward, left, up) and which way it faces.
// Parts on both sides are listed once, for the left. The charge port is only on the left.
export const anchors: Record<Part, { at: Vec; out: Vec; both?: boolean }> = {
  doors: { at: [0.32, 0.95, 0.78], out: [0, 1, 0], both: true },
  windows: { at: [-0.72, 0.76, 1.3], out: [0, 0.9, 0.42], both: true },
  port: { at: [-1.55, 0.93, 0.98], out: [-0.1, 1, 0], },
  lights: { at: [1.98, 0.74, 0.735], out: [0.8, 0.6, 0], both: true },
  frunk: { at: [1.62, 0, 1.06], out: [0.42, 0, 0.9] },
  boot: { at: [-2.4, 0, 0.98], out: [-1, 0, 0.1] },
  shade: { at: [-0.55, 0, 1.64], out: [0, 0, 1] },
  sentry: { at: [0.72, 0, 1.38], out: [0.55, 0, 0.83] }
};
// The view that shows a part best when it is out of sight.
export function lookAt(from: View, part: Part): View {
  const right = wrap(from.az) < 0 ? -1 : 1;
  const az = { doors: 2 * right, windows: 2 * right, port: 3, lights: right, frunk: right, boot: 3 * right, shade: 2 * right, sentry: right }[part];
  return { az: shortest(from.az, az * quarter), el: part === 'shade' ? 0.6 : near };
}
