import paint5 from '../assets/7x/Brook-Blue.png';
import paint4 from '../assets/7x/Tech-Grey-Black-Roof-AWD-1.png';
import paint3 from '../assets/7x/Crystal-White-AWD.png';
import paint2 from '../assets/7x/Tech-Grey-AWD-1.png';
import paint1 from '../assets/7x/Onyx-Black-AWD.png';
import paint0 from '../assets/7x/Forest-Green-AWD.png';
import type { VehicleState } from './types';

const images = import.meta.glob<string>('../assets/7x/views/*.webp', {eager:true, import:'default'});
const tops = import.meta.glob<string>('../assets/7x/model/*-top.webp', {eager:true, import:'default'});
const rail = [0.7, 0.71, 0.74] as [number, number, number], darkRail = [0.4, 0.41, 0.44] as [number, number, number];
const views = (paint:string) => Array.from({length:5}, (_, i) => images[`../assets/7x/views/${paint}-${i}.webp`]);

const top = (paint:string) => tops[`../assets/7x/model/${paint}-top.webp`];

export const finishes = [
  { src: paint0, views: views('green'), top: top('green'), rail, name: 'Forest Green', paint: '#214a33', codes: ['i50', 'green', 'pbahj0081967'] },
  { src: paint1, views: views('black'), top: top('black'), rail, name: 'Onyx Black', paint: '#22262e', codes: ['717', 'black', 'pbahj0161967'] },
  { src: paint2, views: views('grey'), top: top('grey'), rail, name: 'Tech Grey', paint: '#888f99', codes: ['zk01', 'c34', 'pbahj0201967', 'grey', 'gray'] },
  // Zeekr Australia sells one white: its configurator says Pearl White, its model page Crystal White.
  { src: paint3, views: views('pearl'), top: top('pearl'), rail, name: 'Pearl White', paint: '#f6f7fc', codes: ['707', 'white', 'crystalwhite', 'pbahj0181967'] },
  { src: paint4, views: views('two-tone'), top: top('two-tone'), rail: darkRail, name: 'Tech Grey · Black roof', paint: '#888f99', roof: '#10141c', codes: ['techgreyblackroof', 'techgreywithblackroof'] },
  // No longer on the Australian site; kept for cars already sold in it. Only one angle exists.
  { src: paint5, offsetY: 2, name: 'Brook Blue · Silver roof', paint: '#79acc5', roof: '#dae1eb', codes: ['2040b50g','brookblue','brookeblue','brookbluewithsilverroof'] }
];
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
export function finishFor(value: string | null | undefined) {
  const code = key(value || '').replace('gray','grey');
  return finishes.find(f => key(f.name) === code || f.codes.includes(code));
}
export function vehicleFinish(saved?: string, reported?: string) {
  return finishFor(saved) ?? finishFor(reported) ?? finishes[0];
}
export const parts = {
  doors: 'Doors', windows: 'Windows', frunk: 'Frunk', boot: 'Boot',
  shade: 'Sunshade', port: 'Charge port', lights: 'Lights', sentry: 'Sentry'
};
export type Part = keyof typeof parts;
// Windows have no command here: the cloud only offers one that moves all four together,
// and no command for a single window is known. Doors are central locking only.
export const commands: Record<Part,string[]> = {
  doors:['lock','unlock'], windows:[], frunk:['frunk_open'],
  boot:['boot_open'], port:['charge_lid_open','charge_lid_close'], shade:['sunshade_open','sunshade_close'],
  lights:['flash'], sentry:['sentry_on','sentry_off']
};
export type Sections = VehicleState['sections'];
export function reported(s: Sections | null, part: Part) {
  if (!s) return null;
  switch (part) {
    case 'doors': return s.security.locked;
    case 'windows': return s.windows.any_open;
    case 'boot': return s.security.boot.open;
    case 'frunk': return s.security.frunk.open;
    case 'port': return s.charging.lid == null ? null : s.charging.lid === 'open';
    case 'shade': return s.windows.sunshade.open;
    case 'sentry': return s.modes.sentry;
    default: return null;
  }
}
export function stateLabel(part: Part, value: boolean | null) {
  if (part === 'lights') return 'Flash only';
  if (value == null) return 'Unknown';
  if (part === 'doors') return value ? 'Locked' : 'Unlocked';
  if (part === 'sentry') return value ? 'On' : 'Off';
  return value ? 'Open' : 'Closed';
}
