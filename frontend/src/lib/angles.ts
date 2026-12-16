import type { Part } from './seven';

export const angles = ['Front','Front quarter','Side','Rear quarter','Rear'];
type Pins = Partial<Record<Part,[number, number]>>;
export const markers: Pins[] = [
  { frunk:[50,50], lights:[37,59], sentry:[50,34] },
  { frunk:[30,51], lights:[22,60], shade:[48,33], windows:[60,41], doors:[54,56], port:[72,51], boot:[76,40], sentry:[44,46] },
  { frunk:[24,49], lights:[17,57], shade:[51,32], windows:[61,40], doors:[43,56], port:[72,50], boot:[82,43], sentry:[37,46] },
  { shade:[49,32], windows:[39,40], doors:[39,55], port:[55,50], boot:[74,55], sentry:[30,46] },
  { boot:[50,54], sentry:[50,38] }
];

// The full set of five angles fits in two thirds of a horizontal drag.
export function dragPosition(start:number, distance:number, width:number) {
  return Math.max(0, Math.min(angles.length-1, start - 6*distance/width));
}

// Keep each photo centred. Restrict blending to the middle of a turn.
export function angleWeight(position:number,index:number) {
  const t=Math.max(0,Math.min(1,(0.72-Math.abs(position-index))/0.44));
  return t*t*(3-2*t);
}
