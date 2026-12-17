import { ageOf, fmtAge, freshnessLevel } from './format';
import { openings, POS_LABEL } from './labels';
import type { Part, Sections } from './seven';
import type { Pos, Tyre } from './types';

type Reading = { open: boolean | null; position?: number | null };

export const corners = Object.keys(POS_LABEL) as Pos[];

export function tyreWarning(t?: Tyre) {
  if (t?.warning && t.temp_warning) return 'Pressure and temperature';
  if (t?.warning) return 'Pressure';
  if (t?.temp_warning) return 'Temperature';
  return '';
}

export function openParts(s:Sections|null) {
  const list = openings(s).list;
  if (s?.windows.any_open && !corners.some(p=>s.windows.windows[p]?.open)) list.push('Window');
  if (s?.charging.lid==='open') list.push('Charge port');
  return list;
}

/** One door or window, as the car reports it. */
export function positionText(r?:Reading) {
  if(r?.open==null)return 'Not reported';
  if(!r.open)return 'Closed';
  return r.position!=null ? `Open ${r.position}%` : 'Open';
}

/** Headline for the four doors or windows. "All closed" needs every one of them reported. */
export function positionsSummary(readings:Partial<Record<Pos,Reading>>|undefined, anyOpen:boolean|null=null) {
  const values=corners.map(p=>readings?.[p]?.open ?? null);
  const open=values.filter(v=>v===true).length;
  if(open)return open===corners.length ? 'All open' : `${open} open`;
  if(anyOpen)return 'At least one open';
  if(values.every(v=>v===false))return 'All closed';
  return values.some(v=>v===false) ? 'Not all reported' : 'Unknown';
}

export function attention(s:Sections|null,id:Part) {
  if(!s)return false;
  switch(id){
    case 'doors':return s.security.locked===false || corners.some(p=>s.security.doors[p]?.open);
    case 'windows':return !!s.windows.any_open || corners.some(p=>s.windows.windows[p]?.open);
    case 'boot':return !!s.security.boot.open;
    case 'frunk':return !!s.security.frunk.open;
    case 'port':return s.charging.lid==='open' && !s.charging.plugged;
    default:return false;
  }
}

export function reportAge(section:{reported_at:number|null; fetched_at:number|null}|undefined,now:number){
  const age=ageOf(section?.reported_at ?? section?.fetched_at,now);
  const level=freshnessLevel(age);
  const prefix=section?.reported_at==null?'Checked ':'';
  return { text:level==='unavailable'?'No timestamp':(level==='stale'?'Stale · ':'')+prefix+fmtAge(age), level };
}

export function sentryLabel(armed:boolean|null|undefined) {
  return armed==null?'Unknown':armed?'Armed':'Off';
}
