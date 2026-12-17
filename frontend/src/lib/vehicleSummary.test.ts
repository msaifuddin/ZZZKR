import { expect, it } from 'vitest';
import { attention, openParts, positionsSummary, positionText, reportAge, sentryLabel, tyreWarning } from './vehicleSummary';
import type { Sections } from './seven';
import type { Tyre } from './types';

it('separates an unknown Sentry reading from off or armed',()=>{
  expect(sentryLabel(undefined)).toBe('Unknown');
  expect(sentryLabel(null)).toBe('Unknown');
  expect(sentryLabel(false)).toBe('Off');
  expect(sentryLabel(true)).toBe('Armed');
});

it('prefers car timestamps and distinguishes server checks',()=>{
  expect(reportAge({reported_at:100,fetched_at:29999},30000).level).toBe('stale');
  expect(reportAge({reported_at:null,fetched_at:29999},30000).text).toBe('Checked just now');
  expect(reportAge(undefined,30000).level).toBe('unavailable');
});

it('keeps independent tyre alerts even if pressure is missing',()=>{
  const tyre:Tyre={pressure_kpa:null,temp_c:null,warning:true,temp_warning:false};
  expect(tyreWarning(tyre)).toBe('Pressure');
  expect(tyreWarning({...tyre,temp_warning:true})).toBe('Pressure and temperature');
  expect(tyreWarning({...tyre,warning:null,temp_warning:true})).toBe('Temperature');
  expect(tyreWarning(undefined)).toBe('');
});

it('describes each position and never guesses an unreported one',()=>{
  expect(positionText(undefined)).toBe('Not reported');
  expect(positionText({open:null,position:null})).toBe('Not reported');
  expect(positionText({open:false,position:0})).toBe('Closed');
  expect(positionText({open:true,position:40})).toBe('Open 40%');
  expect(positionText({open:true})).toBe('Open');
});

it('claims all closed only when all four positions are reported closed',()=>{
  const at=(open:boolean|null)=>({open});
  const closed={fl:at(false),fr:at(false),rl:at(false),rr:at(false)};
  expect(positionsSummary(closed)).toBe('All closed');
  expect(positionsSummary({...closed,rr:at(null)})).toBe('Not all reported');
  expect(positionsSummary({...closed,rr:at(true)})).toBe('1 open');
  expect(positionsSummary({fl:at(true),fr:at(true),rl:at(true),rr:at(true)})).toBe('All open');
  expect(positionsSummary(undefined)).toBe('Unknown');
  expect(positionsSummary(undefined,true)).toBe('At least one open');
});

it('flags individual openings even when locked or aggregate data is missing',()=>{
  const s={security:{locked:true,doors:{fr:{open:true}},boot:{open:true},frunk:{}},
    charging:{lid:'open',plugged:true},windows:{windows:{rl:{open:true}},sunshade:{}}} as Sections;
  expect(openParts(s)).toEqual(['Front right door','Boot','Rear left window','Charge port']);
  expect(attention(s,'doors')).toBe(true);
  expect(attention(s,'windows')).toBe(true);
  expect(attention(s,'port')).toBe(false);
  expect(openParts(null)).toEqual([]);
});
