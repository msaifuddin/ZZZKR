// A small WebGL viewer for the 7X. The body shape was measured from Zeekr Australia's five
// studio photos, and those photos are projected back onto it. The right side is the left side
// mirrored; the roof, which no photo shows, comes from the "-top" picture. See assets/7x/model/README.md.
import { near, shares, wrap, type View } from './orbit';

type Vec = [number, number, number];
// The studio camera of each photo: azimuth, elevation, distance (m), and image shift (px).
export const studio = [
  [0, 0.04511, 11.39657, -0.26950, 61.46455],
  [0.78540, 0.04268, 11.28081, -16.78131, 62.27107],
  [1.57080, 0.04260, 11.26990, -26.70746, 62.03615],
  [2.35619, 0.04323, 11.22987, -20.16774, 62.06489],
  [3.14159, 0.04081, 11.23376, -0.13077, 64.03652]
];
// Measured azimuths, kept apart from the ideal ones above so a photo lands exactly on its pixels.
const measured = [-0.00035, 0.78331, 1.56410, 2.35403, 3.14145];
const FOCAL = 2543.17466, CX = 790, CY = 444.5, TARGET = 0.7;
// Part of each 1580 x 889 photo that holds the car.
const CROP = { x: 210, y: 270, w: 1152, h: 448 };
// Part of the same picture plane that the canvas shows. The canvas is always 5:3.
export const FRAME = { x: 190, y: 146, w: 1200, h: 720 };
const NEAR = 7, FAR = 28;

type Camera = { n: Vec; r: Vec; u: Vec; d: number; tx: number; ty: number };
function camera(az: number, el: number, d: number, tx: number, ty: number): Camera {
  const ca = Math.cos(az), sa = Math.sin(az), ce = Math.cos(el), se = Math.sin(el);
  return { n: [ca * ce, sa * ce, se], r: [-sa, ca, 0], u: [-ca * se, -sa * se, ce], d, tx, ty };
}
const photoCamera = (i: number) => camera(measured[i], studio[i][1], studio[i][2], studio[i][3], studio[i][4]);

const corners: Vec[] = [-1, 1].flatMap(y => [[-2.42, 0.75 * y, 0.2], [-2.42, 0.75 * y, 0.95], [2.22, 0.75 * y, 0.2], [2.22, 0.75 * y, 0.9],
  [-1.8, 0.55 * y, 1.55], [0.68, 1.05 * y, 1.15], [1.45, 0.93 * y, 0], [-1.45, 0.93 * y, 0]] as Vec[]);
// How far back to stand at this height so the whole car fits whichever way it is turned.
// The same for every direction, so the car keeps its size while it turns.
let fitted = { el: NaN, d: 0 };
function fit(el: number) {
  if (fitted.el === el) return fitted.d;
  const lift = Math.max(0, Math.min(1, (el - near) / (Math.PI / 2 - near))), middle = CY + 62 - 10 * lift;
  let d = 0;
  for (let k = 0; k < 24; k++) {
    const c = camera(k * Math.PI / 12, el, 0, 0, 0);
    for (const [x, y, z] of corners) {
      const along = (v: Vec) => x * v[0] + y * v[1] + (z - TARGET) * v[2];
      const up = along(c.u), room = up > 0 ? middle - FRAME.y - 14 : FRAME.y + FRAME.h - 14 - middle;
      d = Math.max(d, along(c.n) + FOCAL * Math.max(Math.abs(up) / room, Math.abs(along(c.r)) / (FRAME.w / 2 - 25)));
    }
  }
  fitted = { el, d };
  return d;
}
// Between two photos the camera moves between their exact positions.
export function viewCamera(view: View): Camera {
  const az = wrap(view.az), el = view.el;
  const side = az < 0 ? -1 : 1, a = Math.abs(az);
  const i = Math.min(3, Math.floor(a / (Math.PI / 4))), t = a / (Math.PI / 4) - i;
  const mix = (k: number) => studio[i][k] * (1 - t) + studio[i + 1][k] * t;
  const azimuth = measured[i] * (1 - t) + measured[i + 1] * t;
  const lift = Math.max(0, Math.min(1, (el - near) / (Math.PI / 2 - near)));
  const low = Math.max(0, 1 - (el - near) / 0.12); // the photos' own distance at their height
  return camera(side * azimuth, mix(1) + Math.max(0, el - near), mix(2) * low + Math.max(mix(2), fit(el)) * (1 - low), side * mix(3) * (1 - lift), mix(4) - 10 * lift);
}

export function project(view: View, p: Vec) {
  const c = viewCamera(view), q = [p[0], p[1], p[2] - TARGET];
  const dot = (v: Vec) => q[0] * v[0] + q[1] * v[1] + q[2] * v[2];
  const z = c.d - dot(c.n);
  return {
    x: (CX + c.tx + FOCAL * dot(c.r) / z - FRAME.x) / FRAME.w * 100,
    y: (CY + c.ty - FOCAL * dot(c.u) / z - FRAME.y) / FRAME.h * 100
  };
}
export const facing = (view: View, n: Vec) => {
  const c = viewCamera(view);
  return c.n[0] * n[0] + c.n[1] * n[1] + c.n[2] * n[2];
};

// Clip-space position for a camera whose picture is cropped to a rectangle.
const LENS = `
struct Cam { vec3 n, r, u; vec3 lens; };
vec4 lens(Cam c, vec3 p, vec4 crop) {
  vec3 q = p - vec3(0., 0., ${TARGET});
  float z = c.lens.x - dot(q, c.n);
  float x = (${CX}. + c.lens.y - crop.x) * z + ${FOCAL} * dot(q, c.r);
  float y = (${CY} + c.lens.z - crop.y) * z - ${FOCAL} * dot(q, c.u);
  return vec4(x * 2. / crop.z - z, z - y * 2. / crop.w, z * ${((FAR + NEAR) / (FAR - NEAR)).toFixed(6)} - ${(2 * FAR * NEAR / (FAR - NEAR)).toFixed(6)}, z);
}`;
const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2DArray; precision highp sampler2DArrayShadow;`;
const ARCH = `
bool arch(vec3 p, int part) {
  return part == 0 && abs(p.y) > .6 && min(distance(p.xz, vec2(1.45, .372)), distance(p.xz, vec2(-1.45, .372))) < .424;
}`;
const depthVS = `${HEAD}
layout(location=0) in vec4 a; uniform Cam cam; uniform vec4 crop; out vec3 p; flat out int part;
void main() { p = a.xyz * 3.; part = int(round(a.w * 32767.)); gl_Position = lens(cam, p, crop); }`.replace('uniform Cam', LENS + '\nuniform Cam');
const depthFS = `${HEAD}
in vec3 p; flat in int part; ${ARCH}
void main() { if (arch(p, part)) discard; }`;

const carVS = `${HEAD}${LENS}
layout(location=0) in vec4 a; layout(location=1) in vec3 b;
uniform Cam cam; uniform vec4 crop; uniform float flip; uniform float grow;
invariant gl_Position;
out vec3 p; out vec3 n; flat out int part;
void main() {
  part = int(round(a.w * 32767.)); n = b; p = a.xyz * 3. + b * grow;
  gl_Position = lens(cam, vec3(p.xy, p.z * flip), crop);
}`;
const carFS = `${HEAD}${LENS}${ARCH}
in vec3 p; in vec3 n; flat in int part;
uniform Cam photo[5]; uniform vec4 frame; uniform float share[8];
uniform sampler2DArray photos; uniform sampler2DArrayShadow depths; uniform sampler2D over;
uniform float flip, el, exact, hold, tall; uniform vec3 rail;
out vec4 colour;

vec3 patchAt(int i, vec2 px) { // Same paint without the charge flap: the car has one, on the left.
  vec4 box = i == 2 ? vec4(1104., 416., 84., 64.) : i == 3 ? vec4(854., 417., 76., 64.) : vec4(1124., 411., 52., 64.);
  float x0 = i == 2 ? 0. : i == 3 ? 88. : 168.;
  vec2 q = px - box.xy;
  if (i < 1 || i > 3 || any(lessThan(q, vec2(1.))) || any(greaterThan(q, box.zw - 1.))) return vec3(-1.);
  return textureLod(over, vec2((x0 + q.x) / 1280., (256. + q.y) / 320.), 0.).rgb;
}
float within(vec3 q, vec3 b) { q = abs(q) / b; return 1. - smoothstep(.9, 1.1, max(q.x, max(q.y, q.z))); }
float line(vec2 q, vec2 a, vec2 b) { b -= a; q -= a; return length(q - b * clamp(dot(q, b) / dot(b, b), 0., 1.)); }
vec2 spot(vec4 c) { vec2 q = c.xy / c.w * .5 + .5; return vec2(q.x, 1. - q.y); }
float emblem(vec2 q) { // The bonnet badge: a box with a stepped divider.
  q = (q - vec2(2.165, 0.)) / vec2(.036, .030);
  float d = abs(max(abs(q.x), abs(q.y)) - 1.);
  d = min(d, min(line(q, vec2(-1., -.3), vec2(-.4, -.3)), min(line(q, vec2(-.4, -.3), vec2(.3, .25)), line(q, vec2(.3, .25), vec2(1., .25)))));
  return 1. - smoothstep(.08, .22, d);
}
vec3 detail(int i, vec3 P) { // Fine lines of one photo without its overall shade.
  vec4 q = lens(photo[i], P, frame); vec2 t = q.xy / q.w * .5 + .5; t.y = 1. - t.y;
  vec4 a = textureLod(photos, vec3(t, float(i)), 0.), b = textureLod(photos, vec3(t, float(i)), 3.5);
  return a.rgb / max(a.a, .004) - b.rgb / max(b.a, .004);
}
void main() {
  if (arch(p, part)) discard;
  if (tall < 0.) { colour = vec4(0.); return; } // depth only
  vec3 N = normalize(n);
  float fade = 1.;
  if (flip < 0.) { fade = .30 * smoothstep(0., .16, gl_FragCoord.y / tall) * exp(-p.z * 2.6) * (1. - smoothstep(.12, .6, el)); if (fade < .004) discard; }
  bool inside = gl_FrontFacing == (flip < 0.);
  // Wheel wells and the underbody are only ever glimpsed: keep them dark.
  if (part == 4 || (part == 0 && (inside || (flip < 0. && N.z < -.3))) || (part == 3 && (N.y * sign(p.y) < -.2 || (p.z > .45 && abs(p.y) < .89)))) { colour = vec4(vec3(.022, .024, .028), 1.) * fade; return; }

  // Lettering must never be mirrored or doubled: take its lines from the straight-on photo only.
  float front = within(vec3(0., p.y, p.z - .595), vec3(1., .10, .06)) * step(2., p.x);
  float back = max(within(vec3(0., p.y, p.z - .865), vec3(1., .10, .06)), within(vec3(0., p.y, p.z - 1.235), vec3(1., .17, .045))) * step(p.x, -2.);
  float redo = 1. - exact * step(.5, share[0] + share[1] + share[2] + share[3] + share[4]); // the photos taken are already right
  float word = max(front, back) * redo;
  float badged = part == 0 && p.z > .8 ? smoothstep(2.07, 2.11, p.x) * (1. - smoothstep(2.212, 2.232, p.x)) * (1. - smoothstep(.10, .16, abs(p.y))) * redo : 0.;
  float ghost = within(p - vec3(-2.4, .575, .935), vec3(.25, .07, .05)); // the boot badge, mirrored to the wrong side
  float hub = min(distance(p.xz, vec2(1.45, .372)), distance(p.xz, vec2(-1.45, .372)));
  float over1 = smoothstep(.5, 1.2, el);
  vec3 sum = vec3(0.); float total = 0., best = 0., edge = 0., edgeW = 0.;
  for (int k = 0; k < 8; k++) {
    int i = k < 5 ? k : k - 4;
    float s = k < 5 ? 1. : -1.;
    vec3 P = vec3(p.x, p.y * s, p.z), M = vec3(N.x, N.y * s, N.z);
    if (k > 4 && part == 3 && hub < .05) P.x = 2. * (p.x > 0. ? 1.45 : -1.45) - P.x;
    vec3 eye = vec3(0., 0., ${TARGET}) + photo[i].n * photo[i].lens.x;
    float c = dot(M, normalize(eye - P));
    float lit = step(.5, share[k]), keep = hold * lit;
    // A photo only paints what it saw squarely. Right at its own angle it paints everything.
    float square = smoothstep(.10, .60, c);
    float w = share[k] * mix(square * square, 1., keep) * mix(1. - hold * .9998, 1., lit);
    vec4 q = lens(photo[i], P, frame);
    vec3 t = q.xyz / q.w * .5 + .5; t.y = 1. - t.y;
    vec2 gx = dFdx(t.xy), gy = dFdy(t.xy);
    if (w < 1e-6) continue;
    vec4 tex = textureGrad(photos, vec3(t.xy, float(i)), gx, gy);
    if (badged > 0.) { // plain paint from just behind the badge, in the tone found beside it
      vec3 back = vec3(-.115, 0., .05), beside = vec3(P.x, P.y < 0. ? -.18 : .18, P.z);
      #define LOOK(at) textureGrad(photos, vec3(spot(lens(photo[i], at, frame)), float(i)), gx, gy)
      vec4 plain = LOOK(P + back) + LOOK(beside) - LOOK(beside + back);
      tex = mix(tex, vec4(clamp(plain.rgb, 0., 1.), 1.), badged);
    }
    tex.rgb /= max(tex.a, .004);
    edge += lit * tex.a; edgeW += lit;
    q = lens(photo[i], P + M * .012, frame); vec3 e = q.xyz / q.w * .5 + .5;
    float seen = texture(depths, vec4(e.xy, float(i), e.z - .0016 - .0035 * (1. - max(c, 0.))));
    seen = max(seen, .02 * keep);
    float soft = max(word, k > 4 ? ghost : 0.);
    if (soft > 0.) { vec4 b = textureLod(photos, vec3(t.xy, float(i)), 3.5); tex.rgb = mix(tex.rgb, b.rgb / max(b.a, .004), soft); }
    if (k > 4) { vec3 f = patchAt(i, frame.xy + t.xy * frame.zw); if (f.x >= 0.) tex.rgb = f; }
    w *= mix(mix(1., c * c * c * c, over1), 1., keep) * seen * mix(smoothstep(.75, .98, tex.a), 1., exact * lit);
    sum += tex.rgb * w; total += w; best = max(best, c * seen * step(.02, share[k]));
  }
  vec3 shade = sum / max(total, 1e-6);
  if (word > 0.) shade += detail(p.x > 0. ? 0 : 4, p) * word;
  // The boot badge and the towing-eye cover exist on the right only, so the mirrored photos lack them.
  float mirrored = share[5] + share[6] + share[7];
  float badge = within(p - vec3(-2.4, -.575, .935), vec3(.25, .055, .04)), cover0 = within(p - vec3(2.2, -.595, .505), vec3(.25, .06, .06));
  if (badge > 0. && N.x < 0.) shade += detail(4, p) * badge * mirrored;
  if (cover0 > 0. && N.x > 0.) shade += detail(0, p) * cover0 * mirrored;
  // The top picture covers what the photos only graze, and the whole upper body from above.
  float raised = smoothstep(.05, .30, el);
  vec3 above = part == 2 ? rail * (.72 + .28 * N.z) : texture(over, vec2((2.56 - p.x) / 5.12, abs(p.y) * 250. / 320.)).rgb;
  float up = smoothstep(.25, .6, N.z);
  float w = up * max(raised * (1. - smoothstep(.10, .34, best)), smoothstep(.45, 1.1, el) * smoothstep(.62, .92, N.z));
  if (part == 1 || part == 3) { w = 0.; }
  if (part == 2) w = raised;
  float none = 1. - smoothstep(1e-7, 4e-6, total);
  if (part == 3) up = 0.;
  w = max(w, none * up);
  shade = mix(shade, vec3(.05), none * (1. - up));
  shade = mix(shade, above, w);
  if (badged > 0.) shade = mix(shade, shade.g > .7 ? vec3(.52, .53, .55) : vec3(.88, .89, .91), .85 * emblem(p.xy) * redo);
  // Standing exactly at a photo, use its own soft outline.
  float cover = mix(1., smoothstep(.02, .9, edge / max(edgeW, 1.)), exact);
  colour = vec4(shade, 1.) * cover * fade;
}`;
const floorVS = `${HEAD}${LENS}
uniform Cam cam; uniform vec4 crop; out vec2 p;
void main() { vec2 q = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2. - 1.; p = q * vec2(3.6, 2.6); gl_Position = lens(cam, vec3(p, 0.), crop); }`;
const floorFS = `${HEAD}
in vec2 p; uniform float light; uniform vec2 size; out vec4 colour;
float box(vec2 q, vec2 b, float r) { q = abs(q) - b + r; return length(max(q, 0.)) + min(max(q.x, q.y), 0.) - r; }
void main() {
  vec2 q = p - vec2(-.1, 0.);
  float s = box(q, vec2(2.35, .92), .5);
  float dark = .30 * (1. - smoothstep(-.55, .75, s)) + .42 * (1. - smoothstep(-.35, .12, s));
  vec2 w = abs(vec2(abs(p.x) - 1.45, abs(p.y) - .80)) / vec2(.22, .17);
  dark = max(dark, .86 * (1. - smoothstep(.55, 1.7, length(w))));
  float pool = light * (1. - smoothstep(.15, 1., length(q / vec2(2.9, 2.1))));
  vec2 rim = smoothstep(vec2(0.), vec2(.06, .09), .5 - abs(gl_FragCoord.xy / size - .5)); // no hard edge at the frame
  colour = vec4(vec3(pool) * (1. - dark), dark + pool * (1. - dark)) * rim.x * rim.y;
}`;

function program(gl: WebGL2RenderingContext, vs: string, fs: string) {
  const p = gl.createProgram()!;
  for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, source); gl.compileShader(s); gl.attachShader(p, s); gl.deleteShader(s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const log = gl.getAttachedShaders(p)!.map(s => gl.getShaderInfoLog(s)).join('\n');
    throw new Error('Car viewer: ' + (log || gl.getProgramInfoLog(p)));
  }
  const at = new Map<string, WebGLUniformLocation | null>();
  return { p, u: (name: string) => { if (!at.has(name)) at.set(name, gl.getUniformLocation(p, name)); return at.get(name)!; } };
}
type Program = ReturnType<typeof program>;

async function picture(url: string, crop?: typeof CROP) {
  const reply = await fetch(url);
  if (!reply.ok) throw new Error(`Car picture: HTTP ${reply.status}`);
  const image = await reply.blob(), raw = { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none' } as const;
  return crop ? createImageBitmap(image, crop.x, crop.y, crop.w, crop.h, raw) : createImageBitmap(image, raw);
}

export type Look = { photos: string[]; top: string; rail: Vec };

export class CarViewer {
  private gl: WebGL2RenderingContext;
  private car: Program; private floor: Program;
  private count: number; private shape: WebGLVertexArrayObject;
  private photos: WebGLTexture; private over: WebGLTexture; private depths: WebGLTexture;
  private rail: Vec = [0.7, 0.71, 0.74];

  static async create(canvas: HTMLCanvasElement, mesh: string, look: Look) {
    const [body, ...pictures] = await Promise.all([
      fetch(mesh).then(r => { if (!r.ok) throw new Error(`Car shape: HTTP ${r.status}`); return r.arrayBuffer(); }),
      ...look.photos.map(url => picture(url, CROP)), picture(look.top)
    ]);
    const viewer = new CarViewer(canvas, body as ArrayBuffer);
    viewer.paint(pictures as ImageBitmap[], look.rail);
    return viewer;
  }

  private constructor(private canvas: HTMLCanvasElement, body: ArrayBuffer) {
    const gl = canvas.getContext('webgl2', { alpha: true, antialias: true, premultipliedAlpha: true, powerPreference: 'low-power' });
    if (!gl) throw new Error('Car viewer: WebGL 2 is not available');
    this.gl = gl;
    this.car = program(gl, carVS, carFS);
    this.floor = program(gl, floorVS, floorFS);

    const [points, faces] = new Uint32Array(body, 0, 2);
    const corners = new Int16Array(body, 8, points * 4), index = new Uint16Array(body, 8 + points * 8, faces * 3);
    this.count = faces * 3;
    this.shape = gl.createVertexArray()!;
    gl.bindVertexArray(this.shape);
    const buffer = (target: number, data: ArrayBufferView<ArrayBuffer>) => { gl.bindBuffer(target, gl.createBuffer()); gl.bufferData(target, data, gl.STATIC_DRAW); };
    buffer(gl.ARRAY_BUFFER, corners); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.SHORT, true, 0, 0);
    buffer(gl.ARRAY_BUFFER, normals(corners, index)); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
    buffer(gl.ELEMENT_ARRAY_BUFFER, index);

    this.depths = this.photoDepths();
    this.photos = gl.createTexture()!;
    this.over = gl.createTexture()!;
  }

  // What each photo's camera could see, so a mirror is not also painted on the door behind it.
  private photoDepths() {
    const gl = this.gl, texture = gl.createTexture()!, target = gl.createFramebuffer();
    const depth = program(gl, depthVS, depthFS);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.DEPTH_COMPONENT24, CROP.w, CROP.h, 5);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE],
      [gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D_ARRAY, k, v);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.viewport(0, 0, CROP.w, CROP.h);
    gl.useProgram(depth.p);
    gl.enable(gl.DEPTH_TEST);
    gl.uniform4f(depth.u('crop'), CROP.x, CROP.y, CROP.w, CROP.h);
    for (let i = 0; i < 5; i++) {
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, texture, 0, i);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      this.aim(depth, 'cam', photoCamera(i));
      gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_SHORT, 0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(target); gl.deleteProgram(depth.p);
    return texture;
  }

  private aim(p: Program, name: string, c: Camera) {
    const gl = this.gl;
    gl.uniform3fv(p.u(name + '.n'), c.n); gl.uniform3fv(p.u(name + '.r'), c.r); gl.uniform3fv(p.u(name + '.u'), c.u);
    gl.uniform3f(p.u(name + '.lens'), c.d, c.tx, c.ty);
  }

  private paint(pictures: ImageBitmap[], rail: Vec) {
    const gl = this.gl;
    this.rail = rail;
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.photos);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 4, gl.RGBA8, CROP.w, CROP.h, 5);
    for (let i = 0; i < 5; i++) gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, CROP.w, CROP.h, 1, gl.RGBA, gl.UNSIGNED_BYTE, pictures[i]);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, this.over);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, pictures[5]);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    for (const p of pictures) p.close();
  }

  draw(view: View, light = 0.1) {
    const gl = this.gl, { car, floor, canvas } = this, cam = viewCamera(view), { share, exact, hold } = shares(view);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.bindVertexArray(this.shape);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.useProgram(car.p);
    this.aim(car, 'cam', cam);
    for (let i = 0; i < 5; i++) this.aim(car, `photo[${i}]`, photoCamera(i));
    gl.uniform4f(car.u('crop'), FRAME.x, FRAME.y, FRAME.w, FRAME.h);
    gl.uniform4f(car.u('frame'), CROP.x, CROP.y, CROP.w, CROP.h);
    gl.uniform1fv(car.u('share'), share);
    gl.uniform1f(car.u('el'), view.el); gl.uniform1f(car.u('exact'), exact); gl.uniform1f(car.u('hold'), hold); gl.uniform3fv(car.u('rail'), this.rail);
    gl.uniform1f(car.u('grow'), 0.004 + 0.008 * exact);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.photos); gl.uniform1i(car.u('photos'), 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.depths); gl.uniform1i(car.u('depths'), 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.over); gl.uniform1i(car.u('over'), 2);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    if (view.el < 0.6) this.layer(-1);

    gl.disable(gl.DEPTH_TEST);
    gl.useProgram(floor.p);
    this.aim(floor, 'cam', cam);
    gl.uniform4f(floor.u('crop'), FRAME.x, FRAME.y, FRAME.w, FRAME.h);
    gl.uniform1f(floor.u('light'), light);
    gl.uniform2f(floor.u('size'), canvas.width, canvas.height);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    gl.enable(gl.DEPTH_TEST); gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.useProgram(car.p);
    this.layer(1);
  }

  // Depth first, then colour, so soft edges never show the car's far side through them.
  private layer(flip: number) {
    const { gl, car } = this;
    gl.uniform1f(car.u('flip'), flip);
    for (const paint of [false, true]) {
      gl.colorMask(paint, paint, paint, paint);
      gl.uniform1f(car.u('tall'), paint ? this.canvas.height : -1);
      gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_SHORT, 0);
    }
  }

  dispose() { this.gl.getExtension('WEBGL_lose_context')?.loseContext(); }
}

function normals(corners: Int16Array, index: Uint16Array) {
  const out = new Float32Array(corners.length / 4 * 3);
  for (let i = 0; i < index.length; i += 3) {
    const [a, b, c] = [index[i], index[i + 1], index[i + 2]];
    const v = (p: number, q: number, k: number) => (corners[p * 4 + k] - corners[q * 4 + k]) / 1000;
    const x = v(b, a, 1) * v(c, a, 2) - v(b, a, 2) * v(c, a, 1);
    const y = v(b, a, 2) * v(c, a, 0) - v(b, a, 0) * v(c, a, 2);
    const z = v(b, a, 0) * v(c, a, 1) - v(b, a, 1) * v(c, a, 0);
    for (const p of [a, b, c]) { out[p * 3] += x; out[p * 3 + 1] += y; out[p * 3 + 2] += z; }
  }
  for (let i = 0; i < out.length; i += 3) {
    const l = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1;
    out[i] /= l; out[i + 1] /= l; out[i + 2] /= l;
  }
  return out;
}
