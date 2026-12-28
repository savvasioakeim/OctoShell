// The octopus of the main hub, drawn with WebGL on a stage of 1920 by 1080: one arm to each of
// the four places, wound round the node of its card. An arm is a still picture laid on a grid.
// Each point of the grid follows the joints near it, and only the joints are worked out here, so
// a frame costs the processor very little.
import octopusUrl from "../assets/hub/octopus.webp";
import signUrl from "../assets/hub/sign.webp";
import arm1Url from "../assets/hub/arm-1.webp";
import arm2Url from "../assets/hub/arm-2.webp";
import arm3Url from "../assets/hub/arm-3.webp";
import arm4Url from "../assets/hub/arm-4.webp";

type Point = [number, number];
type Colour = readonly [number, number, number];

export interface ArmState {
  /** There is a workspace at its end. Without one the arm is dim. */
  lit: boolean;
  /** Holds the node tight. */
  tight: boolean;
  /** What its suckers shine with. Null is their own magenta. */
  colour: Colour | null;
}

/** The part of the stage a window always shows, and how wide a card's node is. */
export const STAGE = { width: 1760, height: 1080 };
/** Where the four nodes are, from the middle of the stage: up left, up right, down left, down right. */
export const NODES: Point[] = [[-620, -212], [604, -212], [-620, 368], [604, 368]];

interface Arm {
  url: string;
  /** Size of the drawing that `mid` is measured on. */
  size: Point;
  /** About how thick it is at its root and at its tip. */
  thick: Point;
  /** Down the middle of the drawing, from the root to the tip. */
  mid: Point[];
  /** Which side of `mid` the suckers are on. */
  suckers: 1 | -1;
  /** How far from `mid` they begin, for its thickness. */
  rim?: number;
  mirrored?: boolean;
  wide: number;
  /** It leaves the body here, heading `out`, and `pull` is how straight it comes to the node. */
  from: Point;
  out: Point;
  pull: number;
  /** Where on the circle round the node it arrives, and how far round it goes, in degrees. */
  at: number;
  round: number;
  speed: number;
  phase: number;
}

const ARMS: Arm[] = [
  {
    url: arm1Url, size: [2172, 724], thick: [170, 24], suckers: -1, wide: 1.3,
    mid: [[2061, 489], [1917, 381], [1779, 272], [1640, 224], [1501, 235], [1363, 288], [1224, 358], [1085, 415], [947, 457], [808, 478], [670, 478], [531, 462], [392, 427], [265, 369], [161, 288], [97, 196], [110, 131], [173, 103], [242, 127], [272, 180]],
    from: [730, 560], out: [-260, -130], pull: 230, at: 98, round: 275, speed: 0.62, phase: 0,
  },
  {
    url: arm2Url, size: [1536, 1024], thick: [160, 30], suckers: -1, rim: 0.4, mirrored: true, wide: 0.9,
    mid: [[1440, 895], [1350, 840], [1224, 755], [1150, 640], [1084, 545], [975, 480], [864, 468], [750, 510], [644, 528], [545, 515], [464, 465], [395, 400], [354, 320], [360, 240], [350, 165], [300, 100], [210, 70], [125, 100], [75, 185], [92, 232], [130, 256], [158, 243], [166, 220], [154, 200], [137, 201]],
    from: [1225, 560], out: [20, -330], pull: 200, at: 100, round: 265, speed: 0.51, phase: 2.1,
  },
  {
    url: arm3Url, size: [1536, 1024], thick: [150, 32], suckers: -1, wide: 0.74,
    mid: [[1420, 809], [1304, 759], [1205, 685], [1156, 586], [1172, 478], [1180, 371], [1131, 264], [1023, 206], [908, 222], [801, 297], [710, 396], [619, 487], [520, 541], [404, 553], [289, 520], [189, 454], [115, 363], [82, 255], [123, 181], [206, 161], [280, 198], [293, 255], [247, 289]],
    from: [770, 690], out: [-500, -210], pull: 210, at: 62, round: 285, speed: 0.56, phase: 4,
  },
  {
    url: arm4Url, size: [2172, 724], thick: [170, 24], suckers: 1, wide: 1.35,
    mid: [[157, 489], [265, 404], [381, 300], [508, 235], [646, 237], [774, 288], [901, 362], [1028, 427], [1155, 473], [1282, 494], [1409, 489], [1536, 450], [1652, 381], [1767, 311], [1894, 277], [2010, 249], [2074, 203], [2081, 143], [2033, 103], [1973, 115], [1945, 161]],
    from: [1215, 665], out: [190, 60], pull: 200, at: 84, round: 280, speed: 0.68, phase: 5.3,
  },
];

const RING = { start: 50, end: 37 };
const MAX_JOINTS = Math.max(...ARMS.map((a) => a.mid.length * 2 - 1));
const GRID: Point = [110, 74];

const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const gap = (a: Point, b: Point) => Math.hypot(b[0] - a[0], b[1] - a[1]);
/** How far along the line each of its points is. */
const lengths = (line: Point[]) => {
  const out = [0];
  for (let i = 1; i < line.length; i++) out.push(out[i - 1] + gap(line[i - 1], line[i]));
  return out;
};
const heading = (line: Point[], i: number): Point => {
  const a = line[Math.max(0, i - 1)], b = line[Math.min(line.length - 1, i + 1)], d = gap(a, b) || 1;
  return [(b[0] - a[0]) / d, (b[1] - a[1]) / d];
};
/** Twice the points, on a curve through the ones given. */
const finer = (line: Point[]): Point[] => {
  const out: Point[] = [], last = line.length - 1;
  for (let i = 0; i < last; i++) {
    const a = line[Math.max(0, i - 1)], b = line[i], c = line[i + 1], d = line[Math.min(last, i + 2)];
    const between = (k: 0 | 1) => (9 * (b[k] + c[k]) - a[k] - d[k]) / 16;
    out.push(b, [between(0), between(1)]);
  }
  return [...out, line[last]];
};

interface Shape {
  joints: Point[];
  headings: Point[];
  /** The joints on the stage, at rest, how far along each is (0 to 1) and where the circle starts. */
  rest: Point[];
  along: number[];
  ringFrom: number;
  scale: number;
  node: Point;
  /** For each point of the grid: its place on the drawing, the joint it is at, and its side. */
  points: Float32Array;
  triangles: Uint16Array;
}

function shape(arm: Arm, node: Point): Shape {
  const joints = finer(arm.mid);
  const headings = joints.map((_, i) => heading(joints, i));
  const drawn = lengths(joints), whole = drawn[drawn.length - 1];
  const along = drawn.map((d) => d / whole);

  const side = node[0] < 960 ? 1 : -1;
  const ring = (deg: number): Point => {
    const a = ((arm.at + deg) * Math.PI) / 180, r = RING.start + ((RING.end - RING.start) * deg) / arm.round;
    return [node[0] + side * r * Math.cos(a), node[1] + r * Math.sin(a)];
  };
  const end = ring(0), into = heading([end, ring(2)], 0);
  const a: Point = [arm.from[0] + arm.out[0], arm.from[1] + arm.out[1]];
  const b: Point = [end[0] - into[0] * arm.pull, end[1] - into[1] * arm.pull];
  const way: Point[] = [];
  for (let i = 0; i <= 100; i++) {
    const u = i / 100, v = 1 - u;
    const on = (k: 0 | 1) => v * v * v * arm.from[k] + 3 * v * v * u * a[k] + 3 * v * u * u * b[k] + u * u * u * end[k];
    way.push([on(0), on(1)]);
  }
  for (let deg = 2.5; deg <= arm.round; deg += 2.5) way.push(ring(deg));
  const at = lengths(way), total = at[at.length - 1];
  let j = 0;
  const rest = along.map((s): Point => {
    while (j < way.length - 2 && at[j + 1] < s * total) j++;
    const u = Math.min(1, (s * total - at[j]) / (at[j + 1] - at[j]));
    return [way[j][0] + (way[j + 1][0] - way[j][0]) * u, way[j][1] + (way[j + 1][1] - way[j][1]) * u];
  });

  const [gx, gy] = GRID, last = joints.length - 1;
  const points = new Float32Array((gx + 1) * (gy + 1) * 4);
  for (let n = 0, y = 0; y <= gy; y++) for (let x = 0; x <= gx; x++, n += 4) {
    const px = (x / gx) * arm.size[0], py = (y / gy) * arm.size[1];
    let best = Infinity, joint = 0, off = 0;
    for (let i = 0; i < last; i++) {
      const [ax, ay] = joints[i], dx = joints[i + 1][0] - ax, dy = joints[i + 1][1] - ay;
      const u = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
      const ox = px - ax - dx * u, oy = py - ay - dy * u;
      // Near means near for how thick it is there, or the thin tip takes the skin of its neighbour.
      const thick = arm.thick[1] + (arm.thick[0] - arm.thick[1]) * (1 - (i + u) / last);
      const d = Math.hypot(ox, oy) / thick;
      if (d < best) { best = d; joint = i + u; off = d * Math.sign(dx * oy - dy * ox) * arm.suckers; }
    }
    points.set([px, py, joint, off], n);
  }
  const triangles: number[] = [];
  const add = (...t: number[]) => {
    const js = t.map((p) => points[p * 4 + 2]);
    // One that touches two far apart parts of the arm is only the empty space between them.
    if (Math.max(...js) - Math.min(...js) < 6) triangles.push(...t);
  };
  for (let y = 0; y < gy; y++) for (let x = 0; x < gx; x++) {
    const p = y * (gx + 1) + x, q = p + gx + 1;
    add(p, p + 1, q);
    add(q, p + 1, q + 1);
  }
  const ringFrom = at[100] / total;
  return { joints, headings, rest, along, ringFrom, scale: total / whole, node, points, triangles: new Uint16Array(triangles) };
}

/** Where the joints are now, into `out` as x, y, cosine and sine of the turn, for the shader. */
function pose(arm: Arm, s: Shape, time: number, move: number, grip: number, out: Float32Array) {
  const n = s.rest.length, t = time * arm.speed;
  const now = s.rest.map((p, i): Point => {
    const at = s.along[i];
    // The wave lives between the body and the node, so the arm never lets go of the node.
    const free = Math.sin(Math.PI * Math.min(1, at / s.ringFrom)) ** 2;
    const wave = move * free * (13.2 * Math.sin(t * 0.96 - at * 5 + arm.phase) + 5 * Math.sin(t * 1.62 - at * 9 + arm.phase * 1.7));
    const [hx, hy] = heading(s.rest, i);
    const dx = p[0] - hy * wave - s.node[0], dy = p[1] + hx * wave - s.node[1];
    const held = smooth(s.ringFrom * 0.7, 1, at), wound = smooth(s.ringFrom * 0.72, s.ringFrom * 1.1, at);
    const clockwise = s.node[0] < 960 ? 1 : -1;
    // Tighter is a smaller circle, and so the same length goes further round it.
    const turn = move * (1 - grip) * held * 0.088 * Math.sin(t * 0.96 - 4 + arm.phase)
      + clockwise * grip * 0.5 * Math.max(0, (at - s.ringFrom) / (1 - s.ringFrom));
    const size = (1 + move * held * 0.027 * Math.sin(t * 1.14 + arm.phase)) * (1 - 0.19 * grip * wound);
    const c = Math.cos(turn), d = Math.sin(turn);
    return [s.node[0] + (dx * c - dy * d) * size, s.node[1] + (dx * d + dy * c) * size];
  });
  const flip = arm.mirrored ? -1 : 1;
  for (let i = 0; i < n; i++) {
    const [hx, hy] = heading(now, i), [mx, my] = s.headings[i], x = hx * flip;
    out.set([now[i][0], now[i][1], x * mx + hy * my, hy * mx - x * my], i * 4);
  }
}

const HEAD = "#version 300 es\nprecision highp float;\n";
const ARM_VERTEX = `${HEAD}
layout(location=0) in vec4 point;
uniform vec4 drawn[${MAX_JOINTS}], now[${MAX_JOINTS}];
uniform vec2 view, size;
uniform float joints, scale, wide, flip;
out vec2 uv; out vec2 place;
void main() {
  float at = point.z, near = 1.7 - .8 * smoothstep(.6, .85, at / joints), sum = 0.;
  vec2 to = vec2(0.);
  int first = max(0, int(at) - 4), last = min(int(joints) - 1, int(at) + 5);
  for (int i = first; i <= last; i++) {
    float d = (float(i) - at) / near, w = exp(-d * d);
    vec4 m = drawn[i], n = now[i];
    vec2 o = point.xy - m.xy, across = vec2(-m.w, m.z);
    o += across * dot(o, across) * (wide - 1.);
    o *= scale;
    to += w * (n.xy + vec2((o.x * n.z - o.y * n.w) * flip, o.x * n.w + o.y * n.z));
    sum += w;
  }
  uv = point.xy / size;
  place = vec2(at / joints, point.w);
  gl_Position = vec4((to / sum - vec2(960., 540.)) * view, 0, 1);
}`;
const ARM_FRAGMENT = `${HEAD}
in vec2 uv; in vec2 place;
uniform sampler2D picture;
uniform float lit, time, rim;
uniform vec4 colour;
out vec4 pixel;
void main() {
  vec4 c = texture(picture, uv);
  float magenta = smoothstep(.05, .25, min(c.r, c.b) - c.g) * smoothstep(rim, rim + .2, place.y) * colour.a;
  // While it shines in a colour, light runs down the suckers to the node.
  float run = fract(place.x * 1.6 - time * .32), flow = .85 + .75 * smoothstep(.55, 1., run) * smoothstep(1., .97, run);
  c.rgb = min(mix(c.rgb, colour.rgb * max(c.r, c.b) * flow * 1.15, magenta), vec3(c.a));
  float grey = dot(c.rgb, vec3(.3, .5, .2));
  pixel = vec4(mix(vec3(grey), c.rgb, mix(.5, 1., lit)) * mix(.42, 1., lit), c.a);
}`;
const BODY_VERTEX = `${HEAD}
layout(location=0) in vec4 point;
uniform vec2 view;
uniform float time, move;
out vec2 uv;
void main() {
  vec2 p = point.xy * vec2(1408., 1117.), o = p - vec2(707., 520.);
  float breath = sin(time * .9), head = 1. - smoothstep(300., 560., p.y);
  float arms = smoothstep(180., 700., length(o * vec2(1., 1.1))) * (1. - head * .8);
  vec2 d = arms * vec2(
    9. * sin(time * .75 + p.y * .0075 + p.x * .003) + 4. * sin(time * 1.25 - p.x * .009),
    7. * sin(time * .62 + p.x * .0085) + 3. * cos(time * 1.1 + p.y * .01));
  d.y -= 3.5 * breath * head;
  o = o * (1. + move * breath * (.011 * head + .003)) + move * d - vec2(0., 38.);
  uv = point.xy;
  gl_Position = vec4((o * (860. / 1408.) + vec2(0., 20.)) * view, 0, 1);
}`;
const BODY_FRAGMENT = `${HEAD}
in vec2 uv; uniform sampler2D picture; out vec4 pixel;
void main() { pixel = texture(picture, uv); }`;
const SIGN_VERTEX = `${HEAD}
layout(location=0) in vec4 point;
uniform vec2 view;
out vec2 uv;
void main() {
  uv = point.xy;
  gl_Position = vec4(((point.xy - vec2(.5, .527)) * vec2(2172., 724.) * .28 + vec2(0., -424.)) * view, 0, 1);
}`;
// Two lights go round the frame of the sign, on the lines that already shine in the picture.
const SIGN_FRAGMENT = `${HEAD}
in vec2 uv; uniform sampler2D picture; uniform float time, move; out vec4 pixel;
void main() {
  vec4 c = texture(picture, uv);
  vec2 q = (uv - vec2(.5, .527)) / vec2(.475, .35), a = abs(q);
  float round = a.y >= a.x
    ? (q.y < 0. ? (q.x / a.y + 1.) * .21 : .5 + (1. - q.x / a.y) * .21)
    : (q.x > 0. ? .42 + (q.y / a.x + 1.) * .04 : .92 + (1. - q.y / a.x) * .04);
  float light = 0.;
  for (int i = 0; i < 2; i++) {
    float e = fract(time * .11 + float(i) * .5 - round + .5) - .5;
    light += e > 0. ? exp(-e * 17.) : exp(e * 70.);
  }
  float letters = smoothstep(.09, .115, uv.x) * smoothstep(.935, .91, uv.x) * smoothstep(.31, .34, uv.y) * smoothstep(.675, .645, uv.y);
  vec3 soft = texture(picture, uv, 2.).rgb;
  vec3 glow = c.rgb * smoothstep(.3, .75, max(c.r, c.b)) * 1.8 + soft * smoothstep(.22, .6, max(soft.r, soft.b)) * .9;
  pixel = vec4(c.rgb + glow * light * (1. - letters) * move, c.a);
}`;

function program(gl: WebGL2RenderingContext, vertex: string, fragment: string) {
  const p = gl.createProgram()!;
  for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const s = gl.createShader(kind)!;
    gl.shaderSource(s, source);
    gl.compileShader(s);
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`The hub's octopus: ${gl.getProgramInfoLog(p)}`);
  const at: Record<string, WebGLUniformLocation | null> = {};
  return { use: () => gl.useProgram(p), at: (name: string) => (at[name] ??= gl.getUniformLocation(p, name)) };
}

function mesh(gl: WebGL2RenderingContext, points: Float32Array, triangles: Uint16Array) {
  const v = gl.createVertexArray();
  gl.bindVertexArray(v);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, points, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, triangles, gl.STATIC_DRAW);
  return () => { gl.bindVertexArray(v); gl.drawElements(gl.TRIANGLES, triangles.length, gl.UNSIGNED_SHORT, 0); };
}

function plainGrid(gx: number, gy: number): [Float32Array, Uint16Array] {
  const points: number[] = [], triangles: number[] = [];
  for (let y = 0; y <= gy; y++) for (let x = 0; x <= gx; x++) points.push(x / gx, y / gy, 0, 0);
  for (let y = 0; y < gy; y++) for (let x = 0; x < gx; x++) {
    const p = y * (gx + 1) + x, q = p + gx + 1;
    triangles.push(p, p + 1, q, q, p + 1, q + 1);
  }
  return [new Float32Array(points), new Uint16Array(triangles)];
}

const picture = async (url: string) => {
  const img = new Image();
  img.src = url;
  await img.decode();
  return img;
};
// Kept once made: coming back to the hub has to be instant.
let ready: Promise<{ pictures: HTMLImageElement[]; shapes: Shape[] }> | undefined;
const prepare = () => (ready ??= Promise.all([octopusUrl, signUrl, ...ARMS.map((a) => a.url)].map(picture)).then((pictures) => ({
  pictures,
  shapes: ARMS.map((a, i) => shape(a, [NODES[i][0] + 960, NODES[i][1] + 540])),
})));

/** Draws the octopus into `host`, all of it, until the function it gives back is called. */
export function startOctopus(host: HTMLElement, read: () => ArmState[]): () => void {
  let stopped = false, frame = 0, clear = () => {};
  const still = matchMedia("(prefers-reduced-motion: reduce)");

  const begin = async () => {
    const { pictures, shapes } = await prepare();
    if (stopped) return;
    // A new canvas each time: one that lost its context never gets another.
    const canvas = document.createElement("canvas");
    canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
    const gl = canvas.getContext("webgl2", { antialias: true });
    if (!gl) return;
    host.append(canvas);
    canvas.animate([{ opacity: 0 }, { opacity: 1 }], 250);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    const [octopus, sign, ...skins] = pictures.map((img) => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    });
    const armP = program(gl, ARM_VERTEX, ARM_FRAGMENT), bodyP = program(gl, BODY_VERTEX, BODY_FRAGMENT), signP = program(gl, SIGN_VERTEX, SIGN_FRAGMENT);
    const armMeshes = shapes.map((s) => mesh(gl, s.points, s.triangles));
    const drawBody = mesh(gl, ...plainGrid(48, 40)), drawSign = mesh(gl, ...plainGrid(1, 1));
    const drawn = shapes.map((s) => new Float32Array(s.joints.flatMap((p, i) => [...p, ...s.headings[i]])));
    const joints = new Float32Array(MAX_JOINTS * 4);
    const eased = ARMS.map(() => ({ grip: 0, lit: -1, shine: 0, rgb: [1, 1, 1] }));

    let time = 0, before = performance.now(), last = "";
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      const dt = Math.min(0.05, (now - before) / 1000);
      before = now;
      const move = still.matches ? 0 : 1;
      time += dt * move;
      const near = (from: number, to: number, speed: number) => {
        const next = move ? to + (from - to) * Math.exp(-dt * speed) : to;
        return Math.abs(next - to) < 0.002 ? to : next;
      };
      read().forEach(({ lit, tight, colour }, i) => {
        const e = eased[i];
        e.lit = e.lit < 0 ? Number(lit) : near(e.lit, Number(lit), 5);
        // It takes hold faster than it lets go.
        e.grip = near(e.grip, Number(tight), tight ? 7 : 3.5);
        if (colour) e.rgb = e.shine ? e.rgb.map((v, k) => near(v, colour[k], 5)) : [...colour];
        e.shine = near(e.shine, colour ? 1 : 0, 5);
      });
      const ratio = Math.min(devicePixelRatio, 2), w = Math.round(host.clientWidth * ratio), h = Math.round(host.clientHeight * ratio);
      // Without motion there is only something to draw when something changed.
      const same = move ? "" : JSON.stringify([w, h, eased]);
      if (!w || !h || (same && same === last)) return;
      last = same;
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; gl.viewport(0, 0, w, h); }
      const fit = Math.min(w / STAGE.width, h / STAGE.height), vx = (2 * fit) / w, vy = (-2 * fit) / h;
      gl.clear(gl.COLOR_BUFFER_BIT);

      signP.use();
      gl.uniform2f(signP.at("view"), vx, vy);
      gl.uniform1f(signP.at("time"), time);
      gl.uniform1f(signP.at("move"), move);
      gl.bindTexture(gl.TEXTURE_2D, sign);
      drawSign();

      armP.use();
      gl.uniform2f(armP.at("view"), vx, vy);
      gl.uniform1f(armP.at("time"), time);
      ARMS.forEach((arm, i) => {
        const s = shapes[i], e = eased[i];
        pose(arm, s, time, move, e.grip, joints);
        gl.uniform4fv(armP.at("drawn"), drawn[i]);
        gl.uniform4fv(armP.at("now"), joints);
        gl.uniform2f(armP.at("size"), ...arm.size);
        gl.uniform1f(armP.at("joints"), s.joints.length);
        gl.uniform1f(armP.at("scale"), s.scale);
        gl.uniform1f(armP.at("wide"), arm.wide);
        gl.uniform1f(armP.at("flip"), arm.mirrored ? -1 : 1);
        gl.uniform1f(armP.at("lit"), e.lit);
        gl.uniform1f(armP.at("rim"), arm.rim ?? 0.22);
        gl.uniform4f(armP.at("colour"), e.rgb[0], e.rgb[1], e.rgb[2], e.shine);
        gl.bindTexture(gl.TEXTURE_2D, skins[i]);
        armMeshes[i]();
      });

      bodyP.use();
      gl.uniform2f(bodyP.at("view"), vx, vy);
      gl.uniform1f(bodyP.at("time"), time);
      // The body only breathes: it moves far less than the arms.
      gl.uniform1f(bodyP.at("move"), move * 0.3);
      gl.bindTexture(gl.TEXTURE_2D, octopus);
      drawBody();
    };
    frame = requestAnimationFrame(draw);

    clear = () => {
      cancelAnimationFrame(frame);
      canvas.remove();
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    };
    // The driver restarted, or the computer woke up: start again.
    canvas.addEventListener("webglcontextlost", () => { if (!stopped) { cancelAnimationFrame(frame); canvas.remove(); run(); } });
  };
  // Without it the hub still has its cards.
  const run = () => void begin().catch((e) => console.error(e));
  run();
  return () => { stopped = true; clear(); };
}
