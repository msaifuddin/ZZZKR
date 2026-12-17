import { dragPosition, angleWeight } from './angles';
import { it, expect } from 'vitest';
import { vehicleFinish, finishFor, finishes, commands, reported, stateLabel, type Sections } from './seven';

it('maps AU paint codes and recognises the two-tone finishes before plain grey',()=>{
  for(const [i,id] of ['I50','717','C34','707','Tech Grey + Black Roof','2040B50G'].entries())
    expect(finishFor(id)).toBe(finishes[i]);
  for(const paint of finishes)expect(finishFor(paint.name)).toBe(paint);
  expect(finishFor('  Forest GREEN ')).toBe(finishes[0]);
  for(const white of ['Crystal White','Pearl White','PBAHJ018_1967'])expect(finishFor(white)?.name).toBe('Pearl White');
  expect(finishFor('')).toBeUndefined();
  expect(finishFor('unrecognised')).toBeUndefined();
});
it('shows unknown and distinguishes lock state from opening status',()=>{
  expect(stateLabel('doors',reported(null,'doors'))).toBe('Unknown');
  expect(stateLabel('doors',false)).toBe('Unlocked');
  expect(stateLabel('port',reported({charging:{lid:'closed'}} as Sections,'port'))).toBe('Closed');
  expect(commands.doors).toEqual(['lock','unlock']);
  expect(commands.windows).toEqual([]); // the only known command moves all four together
  expect(commands.boot).toEqual(['boot_open']);
  expect(commands.frunk).toEqual(['frunk_open']);
});

it('prefers the saved artwork, then the reported finish, then Forest Green',()=>{
  expect(new Set(finishes.map(f=>f.src)).size).toBe(6);
  expect(vehicleFinish('Onyx Black','707')).toBe(finishes[1]);
  expect(vehicleFinish('','707')).toBe(finishes[3]);
  expect(vehicleFinish('', 'unknown')).toBe(finishes[0]);
});

it('has five unique angles per supported finish',()=>{
  const views=finishes.flatMap(f=>f.views ?? []);
  expect(views.every(Boolean)).toBe(true);
  expect(new Set(views).size).toBe(25);
});

it('scrubs through all angles in place and stops at either end',()=>{
  expect(dragPosition(1,-60,360)).toBe(2);
  expect(dragPosition(1,-180,360)).toBe(4);
  expect(dragPosition(1,240,360)).toBe(0);
  expect(dragPosition(4,-30,360)).toBe(4);
});

it('blends neighbouring angles without fading out or leaving a double image at rest',()=>{
  for(let i=0;i<=400;i++){
    const weights=[0,1,2,3,4].map(n=>angleWeight(i/100,n));
    expect(weights.reduce((a,b)=>a+b)).toBeCloseTo(1);
    expect(weights.filter(w=>w>0).length).toBeLessThanOrEqual(2);
  }
  expect(angleWeight(1.22,1)).toBe(1);
  expect(angleWeight(1.5,1)).toBeCloseTo(.5);
});
