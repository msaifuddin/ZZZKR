import { anchors, dragView, glide, lookAt, near, overhead, shares, shortest, viewName } from './orbit';
import { facing, project, viewCamera } from './car3d';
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

it('turns all the way round, right side included, and never winds back',()=>{
  const start={az:0,el:near};
  expect(viewName(dragView(start,-180,0,360))).toBe('Left side');
  expect(viewName(dragView(start,180,0,360))).toBe('Right side');
  expect(viewName(dragView(start,-360,0,360))).toBe('Rear');
  expect(viewName(dragView(start,-540,0,360))).toBe('Right side');
  expect(shortest(3,-3)).toBeCloseTo(2*Math.PI-3);
});
it('looks down to the roof and stays between the floor and straight above',()=>{
  expect(dragView({az:0,el:near},0,-500,360).el).toBe(near);
  expect(dragView({az:0,el:near},0,900,360).el).toBe(overhead);
  expect(viewName({az:1,el:overhead})).toBe('Top');
});
it('glides on after a flick, the same at any screen rate, and never past the limits',()=>{
  const run=(rate:number,speed={az:4,el:1})=>{
    let state={view:{az:0,el:0.3},speed,done:false},n=0;
    while(!state.done && n++<9999)state=glide(state.view,state.speed,1/rate);
    return {...state.view,seconds:n/rate};
  };
  expect(run(60).az).toBeCloseTo(run(120).az,1);
  expect(run(60).az).toBeGreaterThan(1.3);
  expect(run(60).seconds).toBeLessThan(2.5);
  expect(run(60,{az:0,el:9}).el).toBe(overhead);
  expect(run(60,{az:0,el:-9}).el).toBe(near);
});
it('shows the plain photo at each stop and changes evenly between them',()=>{
  let before=shares({az:-Math.PI,el:near});
  for(let a=-179;a<=180;a++){
    const now=shares({az:a*Math.PI/180,el:near});
    if(a%45===0){expect(now.exact).toBeCloseTo(1);expect(Math.max(...now.share)).toBeGreaterThan(0.99);}
    now.share.forEach((w,i)=>expect(Math.abs(w-before.share[i])).toBeLessThan(0.05));
    before=now;
  }
});
it('keeps the camera steady over many turns and the car the same size from above',()=>{
  const a=viewCamera({az:0.6,el:near}),b=viewCamera({az:0.6+6*Math.PI,el:near});
  expect(b.d).toBeCloseTo(a.d);expect(b.tx).toBeCloseTo(a.tx);
  expect(viewCamera({az:0,el:0.8}).d).toBeCloseTo(viewCamera({az:Math.PI/2,el:0.8}).d);
});
it('puts parts where the car has them and keeps the car inside the frame',()=>{
  const right={az:-Math.PI/2,el:near},left={az:Math.PI/2,el:near};
  expect(facing(left,anchors.port.out)).toBeGreaterThan(0.9);
  expect(facing(right,anchors.port.out)).toBeLessThan(0);
  expect(project(left,[2,0,0.7]).x).toBeLessThan(50);
  expect(project(right,[2,0,0.7]).x).toBeGreaterThan(50);
  expect(viewName(lookAt(right,'port'))).toBe('Rear left');
  for(let az=-180;az<=180;az+=15)for(let el=near;el<=overhead;el+=0.1){
    const view={az:az*Math.PI/180,el};
    for(const x of [-2.4,2.2])for(const y of [-0.75,0.75])for(const z of [0.15,0.95]){
      const p=project(view,[x,y,z]);
      expect(p.x).toBeGreaterThan(0);expect(p.x).toBeLessThan(100);expect(p.y).toBeGreaterThan(0);expect(p.y).toBeLessThan(100);
    }
  }
  expect(viewCamera(left).d).toBeCloseTo(11.27,1);
});
