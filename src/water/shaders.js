/**
 * GLSL for the authoritative wave field. The component array is uploaded from
 * the exact CPU arrays in src/water/field.js; the vertex shader evaluates the
 * same Gerstner sum, so mesh and physics share one source of truth.
 *
 * The wave array is vec4(kx, kz, amplitude, phase). `phase` already includes
 * -omega * t, computed once per frame on the CPU, which keeps the shared clock
 * explicit and avoids a second time convention drifting.
 */
import { CHOP_COUNT, CHURN_COUNT } from "./detail.js";

export const MAX_WAVES = 128;
// Breaker column layout (breaker.js imports these).
// 8 crests and 384 columns 2 m apart: lips are drawn out to about 650 m
// along the swell and 380 m along the crest from the camera.
export const BREAKER_SLOTS = 8;
export const BREAKER_COLUMNS = 384;
// Texture rows per slot: crest, foot and stage, shape, the tube wall's join.
export const BREAKER_FIELDS = 4;
// Profile of a lip's arc in units of its two radii: the tip ends at this angle.
export const BREAKER_THETA = 2.35;

/**
 * Shared GLSL for the breaker columns (breaker.js): fetching a column, the
 * lip's shape and the tube's back wall. Used by the lip sheet and by the sea
 * surface, which stands its face up into that wall, so the two meet exactly.
 * Mirrored on the CPU by lipShape / tubeWall / tubePush in breaker.js. Needs
 * uBrkCols, uBrkWindow, uBrkOn, uBrkCfg2 (size, thickness, ...), uBrkCfg3
 * (land, join), uRoller, uPeakKx/Kz/K declared.
 */
export const breakerShapeGLSL = /* glsl */ `
const float BRK_THETA = ${BREAKER_THETA.toFixed(4)};

// join: where the tube's back wall meets the face (x along travel and y up
// from the crest) and the face's slope dy/dx there.
struct BrkCol { vec3 crest; float amp; vec3 foot; float stage; float a; float b; float plunge; float H; vec3 join; };

BrkCol brkFetch(int j, int slot) {
  j = clamp(j, 0, ${BREAKER_COLUMNS - 1});
  int r = slot * ${BREAKER_FIELDS};
  vec4 t0 = texelFetch(uBrkCols, ivec2(j, r), 0);
  vec4 t1 = texelFetch(uBrkCols, ivec2(j, r + 1), 0);
  vec4 t2 = texelFetch(uBrkCols, ivec2(j, r + 2), 0);
  vec4 t3 = texelFetch(uBrkCols, ivec2(j, r + 3), 0);
  BrkCol c;
  c.crest = t0.xyz; c.amp = t0.w; c.foot = t1.xyz; c.stage = t1.w;
  c.a = t2.x; c.b = t2.y; c.plunge = t2.z; c.H = t2.w;
  c.join = t3.xyz;
  return c;
}

// The lip now: radii a (forward) and b (down), root thickness t0, how far
// along the arc the tip has got (tipA) and the throw fraction.
struct BrkShape { float a; float b; float t0; float tipA; float throwF; };

BrkShape brkShape(BrkCol c) {
  BrkShape s;
  s.throwF = clamp(c.stage, 0.0, 1.0);
  float collapse = clamp(c.stage - 1.0, 0.0, 1.5);
  s.tipA = BRK_THETA * pow(s.throwF, 0.8);
  s.a = max(0.01, c.a * c.amp * (1.0 - 0.3 * collapse));
  s.b = max(0.01, c.b * c.amp);
  s.t0 = c.H * uBrkCfg2.y * c.amp * (1.0 + 1.2 * collapse);
  return s;
}

// A point of the sheet in the travel/up plane, relative to the crest: angle
// al along the arc, side +1 the outside of the curl, -1 the inside; nOut is
// the outward normal of that side.
vec2 brkSheet(BrkShape s, float al, float side, out vec2 nOut) {
  float tau = s.tipA > 1e-4 ? al / s.tipA : 0.0;
  vec2 J = vec2(s.a * sin(al), -s.b * (1.0 - cos(al)) - 0.5 * s.t0);
  vec2 N = normalize(vec2(sin(al) / s.a, cos(al) / s.b));
  float t = s.t0 * (1.0 - 0.65 * tau) * sqrt(max(0.0, 1.0 - pow(tau, 6.0)));
  // A lip barely thrown is a short, thick roll, not a blade.
  t = max(t, s.t0 * 0.6 * (1.0 - s.throwF));
  nOut = N * side;
  return J + N * (0.5 * t * side);
}

// The tube's back wall: the face under the lip stood up and curled over
// into the curl's ceiling. It leaves the ceiling's inside at Q heading back
// along the ceiling itself, so the two are one smooth surface of water with
// no crease where they meet; a circle of radius r turns it on down to V, and
// a cubic leaves V straight down and leans out into the face at the join J,
// along the face's slope. The face from xS to J is laid along this wall,
// evenly by its length, so the mesh has vertices all round the bend.
struct BrkWall { vec2 Q; vec2 hQ; float r; float turn; vec2 V; vec2 J; vec2 tJ; float steep; float xS; float split; float lc; float lh; float attach; };

// How far round the curl (radians of its arc) the wall leaves the ceiling.
float brkAttachAngle(BrkShape s) {
  return min(0.45, 0.5 * s.tipA);
}

// The length of the sheet's middle from arc angle a0 to a1 (Simpson's rule;
// negative back toward the root).
float brkArcLen(BrkShape s, float a0, float a1) {
  float h = (a1 - a0) * 0.25;
  float sum = 0.0;
  for (int i = 0; i <= 4; i++) {
    float al = a0 + float(i) * h;
    float f = length(vec2(s.a * cos(al), s.b * sin(al)));
    sum += f * (i == 0 || i == 4 ? 1.0 : (i == 2 ? 2.0 : 4.0));
  }
  return sum * h / 3.0;
}

BrkWall brkWall(BrkCol c, BrkShape s) {
  BrkWall w;
  vec2 nq;
  float aq = brkAttachAngle(s);
  w.Q = brkSheet(s, aq, -1.0, nq);
  // The ceiling's own direction at Q, back toward the root (it rises that
  // way): the wall sets off along it.
  vec2 back = brkSheet(s, max(0.0, aq - 0.03), -1.0, nq) - w.Q;
  back.x = min(back.x, -1e-3);
  float rise = clamp(normalize(back).y, -0.6, 0.6);
  w.hQ = vec2(-sqrt(1.0 - rise * rise), rise);
  w.turn = 1.5708 + asin(rise);
  // A barrel is round inside: the bend is wide, as wide as fits in front
  // of the crest. (Its centre is r below the ceiling at Q.)
  w.r = min(0.35 * c.H * c.amp, 0.9 * max(0.0, w.Q.x) / (1.0 + rise));
  w.V = w.Q + w.r * vec2(-1.0 - rise, -sqrt(1.0 - rise * rise));
  w.J = vec2(c.join.x, min(c.join.y, w.V.y - 0.5));
  w.tJ = normalize(vec2(1.0, min(-0.2, c.join.z)));
  // The face stands up as the lip throws, and lies down again as the tube
  // collapses.
  w.steep = c.amp * smoothstep(0.1, 0.7, c.stage) * (1.0 - smoothstep(1.3, 2.2, c.stage))
    * mix(0.3, 1.0, c.plunge);
  // Once the lip is thrown, the wall's top always meets the ceiling: the
  // curl is the face's own water, and a face that only part stood up left
  // the lip's underside showing past its top, with a crease along the tube.
  w.attach = smoothstep(0.02, 0.2, c.amp) * smoothstep(0.1, 0.4, c.stage) * (1.0 - smoothstep(1.3, 2.2, c.stage));
  w.xS = 0.3 * w.Q.x;
  // The bend gets twice its share of the face's vertices: it is the tight
  // part, and the mesh far from the camera is coarse. lc and lh are the
  // bend's and the rest of the wall's lengths.
  w.lc = w.turn * w.r;
  w.lh = 1.15 * length(w.J - w.V);
  w.split = min(0.5, 2.0 * w.lc / max(1e-3, w.lc + w.lh));
  return w;
}

// The wall at u (0 at Q, 1 at J) and its tangent, pointing down the wall.
vec2 brkWallAt(BrkWall w, float u, out vec2 tang) {
  if (u < w.split) {
    float ps = u / max(1e-4, w.split) * w.turn;
    float cs = cos(ps);
    float sn = sin(ps);
    tang = vec2(w.hQ.x * cs - w.hQ.y * sn, w.hQ.x * sn + w.hQ.y * cs);
    return w.Q + w.r * (vec2(-w.hQ.y, w.hQ.x) + vec2(tang.y, -tang.x));
  }
  float t = (u - w.split) / max(1e-4, 1.0 - w.split);
  float L = length(w.J - w.V);
  vec2 m0 = vec2(0.0, -1.6 * L);
  vec2 m1 = w.tJ * L;
  float t2 = t * t;
  float t3 = t2 * t;
  vec2 d = (6.0 * t2 - 6.0 * t) * w.V + (3.0 * t2 - 4.0 * t + 1.0) * m0
    + (6.0 * t - 6.0 * t2) * w.J + (3.0 * t2 - 2.0 * t) * m1;
  tang = length(d) > 1e-5 ? normalize(d) : vec2(0.0, -1.0);
  return (2.0 * t3 - 3.0 * t2 + 1.0) * w.V + (t3 - 2.0 * t2 + t) * m0
    + (3.0 * t2 - 2.0 * t3) * w.J + (t3 - t2) * m1;
}

// The whitewater roller and splash-up on a broken wave's front face
// (rollerAt in field.js). uRoller = (onset, rollerSize, splashSize, on).
// Returns (height, d height / ds along travel, roller cover, splash cover).
// Along-crest strength of breaking (rollerVariation in field.js).
float rollerVariation(float lat, float time) {
  return 1.0 + 0.32 * sin(lat * 0.021 + time * 0.03 + 0.6) + 0.22 * sin(lat * 0.057 - time * 0.05 + 2.1);
}
// How much churn a point carries (churnWeight in detail.js).
float churnWeight(float beta, float gate, float phi, float splash) {
  float u = (phi + 0.3) / 1.6;
  float zone = smoothstep(-0.1, 0.15, u) * (1.0 - smoothstep(0.95, 1.2, u));
  float trail = phi < -0.3 ? exp((phi + 0.3) / 0.9) : 0.0;
  return min(1.0, beta * gate * (zone + 0.75 * trail) + splash);
}
vec4 rollerAt(float A, float phi, float rUnbroken, float skewS, float kLocal, float gate, float splash,
              float lat, float time, out float churn) {
  vec4 r = vec4(0.0);
  churn = 0.0;
  if (uRoller.w < 0.5) return r;
  float H = 2.0 * A;
  float vary = rollerVariation(lat, time);
  float onset = uRoller.x - 0.09 * (vary - 1.0);
  float beta = smoothstep(onset, onset + 0.2, rUnbroken) * smoothstep(0.8, 2.5, H);
  churn = churnWeight(beta, gate, phi, splash);
  if (beta <= 0.0 && splash <= 0.0) return r;
  float as = asin(min(0.95, skewS));
  float dphids = phi >= 0.0 ? kLocal * 3.14159265 / (3.14159265 - 2.0 * as)
                            : kLocal * 3.14159265 / (3.14159265 + 2.0 * as);
  float u = (phi + 0.3) / 1.6;
  if (beta > 0.0 && u > 0.0 && u < 1.0) {
    float sn = sin(3.14159265 * u);
    float prof = sn * sn * (1.0 - 0.5 * u);
    float dprof = 2.0 * sn * cos(3.14159265 * u) * 3.14159265 * (1.0 - 0.5 * u) - 0.5 * sn * sn;
    float lump = 1.0 + 0.28 * sin(lat * 0.37 + phi * 2.3 - time * 1.9) * sin(lat * 0.21 - phi * 3.1 + time * 1.1 + 1.7);
    float t = uRoller.y * H * beta * gate * vary;
    r.x = t * prof * lump;
    r.y = t * dprof * lump / 1.6 * dphids;
    r.z = beta * gate * smoothstep(0.0, 0.12, u) * (1.0 - smoothstep(0.82, 1.0, u));
  }
  if (splash > 0.0) {
    float v = (phi - 1.95) / 0.5;
    if (abs(v) < 3.0) {
      float e = exp(-v * v);
      float sh = uRoller.z * H * splash;
      r.x += sh * e;
      r.y += sh * e * -2.0 * v / 0.5 * dphids;
      r.w = splash * smoothstep(0.1, 0.5, e);
    }
  }
  return r;
}

// Gate and splash for the roller at a point (rollerGate in breaker.js): under
// a lip still in the air there is no roller yet; just after it lands there
// is a splash-up. Blended between the two nearest columns.
vec2 brkRollerGate(vec2 xz, vec2 S) {
  vec2 gs = vec2(1.0, 0.0);
  if (uBrkOn < 0.5) return gs;
  vec2 C = vec2(-S.y, S.x);
  float cjf = (dot(xz, C) - uBrkWindow.x) / uBrkWindow.y;
  if (cjf <= 0.0 || cjf >= ${BREAKER_COLUMNS - 1}.0) return gs;
  int j0 = int(cjf);
  float fj = cjf - float(j0);
  vec2 acc = vec2(0.0);
  for (int side = 0; side < 2; side++) {
    int j = j0 + side;
    vec2 g = vec2(1.0, 0.0);
    for (int k = 0; k < ${BREAKER_SLOTS}; k++) {
      int r0 = k * ${BREAKER_FIELDS};
      vec4 t0 = texelFetch(uBrkCols, ivec2(j, r0), 0);
      if (t0.w < 0.002) continue;
      vec4 t1 = texelFetch(uBrkCols, ivec2(j, r0 + 1), 0);
      float along = dot(xz - t0.xz, S);
      if (along < -25.0 || along > dot(t1.xz - t0.xz, S) + 15.0) continue;
      float plunge = texelFetch(uBrkCols, ivec2(j, r0 + 2), 0).z;
      // While the lip is up it is the crest: no roller may stand up through
      // its root until it has landed and the splash-up has taken over.
      g.x = min(g.x, 1.0 - min(1.0, t0.w * 1.6) * mix(0.6, 1.0, plunge) * (1.0 - smoothstep(1.05, 1.4, t1.w)));
      g.y = max(g.y, t0.w * plunge * smoothstep(1.0, 1.2, t1.w) * (1.0 - smoothstep(1.4, 2.0, t1.w)));
    }
    acc += (side == 0 ? 1.0 - fj : fj) * g;
  }
  return acc;
}

// A face point (x along travel, y up, from the crest) moved onto the wall
// (and the face above the wall's start into the lip's root).
// Returns the new point in xy and, in zw, the wall's normal there (zero
// where the face is left as it is); weight is how far it moved over, u where
// it is on the wall (0 at Q, 1 at the join) and arc its distance down the
// wall from Q (negative in the root).
vec4 brkPush(BrkWall w, float x, float y, out float weight, out float u, out float arc) {
  weight = 0.0;
  u = 0.0;
  arc = 0.0;
  if (max(w.steep, w.attach) <= 0.0 || x <= 0.0 || x >= w.J.x) return vec4(x, y, 0.0, 0.0);
  vec2 tang;
  vec2 p;
  if (x < w.xS) {
    // From the crest to Q, inside the lip's root where it is never seen:
    // the face's top, laid on a line so its neighbours on the wall stay
    // its neighbours. The line runs forward to Q and the wall comes back
    // from it, so the mesh folds there: its normal is the wall's at Q, or
    // the triangles across the fold blended an up-facing normal into the
    // down-facing top of the wall and lit a dark, ragged band all along
    // where the wall meets the ceiling.
    p = w.Q * (x / w.xS);
    tang = w.hQ;
    arc = -(1.0 - x / w.xS) * length(w.Q);
  } else {
    u = (x - w.xS) / max(1e-3, w.J.x - w.xS);
    p = brkWallAt(w, u, tang);
    arc = u < w.split ? u / max(1e-4, w.split) * w.lc : w.lc + (u - w.split) / max(1e-4, 1.0 - w.split) * w.lh;
  }
  // The bend is held to the ceiling whole (part laid on it, it would bulge
  // off the circle and crease where it meets the ceiling); below, the face
  // stands up as far as the throw has got; the last bit hands back to the
  // face itself (its own small waves).
  float top = w.attach * (1.0 - smoothstep(w.split, min(0.85, w.split + 0.3), u));
  weight = max(w.steep, top) * (1.0 - smoothstep(0.9, 1.0, u));
  return vec4(mix(vec2(x, y), p, weight), -tang.y, tang.x);
}

// Where a point arc metres down the wall from Q lies in the unrolled
// surface coordinate shared by the wall and the lip's inside (metres along
// travel from the crest): the face's own value at the join (by its height),
// less the way back up the wall. The lip's inside carries on from Q.
float brkWallU(BrkWall w, float arc) {
  return (w.J.x - w.J.y) - (w.lc + w.lh - arc);
}

// The phase the sea's shading takes where the wall meets the ceiling, which
// the lip's inside takes too (a little way down the front face).
const float BRK_JOIN_PHASE = 0.6;
`;

/**
 * Shared GLSL: the bathymetry/phase-delay lookup and the mega wave train.
 * Used by the water vertex shader and the breaker column pass, so both read
 * the field the same way. Needs uPhaseField, uPhaseFieldSize, uBathyExtent,
 * uFocusCenter, uMegaA and uMegaB declared before it.
 */
// Wind chop, gusts and churn (detail.js). Phases arrive wrapped from the CPU.
export const surfaceDetailGLSL = /* glsl */ `
uniform vec4 uChopWaves[${CHOP_COUNT}];
uniform vec4 uChurn[${CHURN_COUNT}];
// (crest sharpening q, on, fade radius, gust amount or 0)
uniform vec4 uChopCfg;
// (wind x, wind z, churn size, churn max)
uniform vec4 uChopWind;
// (gust phases 0..2, churn on)
uniform vec4 uGustPhase;

float gustAt(vec2 p) {
  if (uChopCfg.w <= 0.0) return 1.0;
  float s = dot(p, uChopWind.xy);
  float c = -p.x * uChopWind.y + p.y * uChopWind.x;
  float g1 = sin(s * 0.017 + uGustPhase.x) * sin(c * 0.023 + uGustPhase.y);
  float g2 = sin(s * 0.041 + c * 0.019 + uGustPhase.z);
  return clamp(1.0 + uChopCfg.w * (g1 * 1.1 + g2 * 0.45), 0.3, 1.7);
}

// Height, slope (xz) and horizontal displacement (xz) of the chop, and its
// displacement gradients (dxdx, dzdz, dxdz). amp scales it (distance fade).
void chopAt(vec2 p, float fade, out vec3 hs, out vec2 disp, out vec3 grad) {
  hs = vec3(0.0);
  disp = vec2(0.0);
  grad = vec3(0.0);
  if (uChopCfg.y < 0.5 || fade <= 0.0) return;
  float g = gustAt(p) * fade;
  for (int i = 0; i < ${CHOP_COUNT}; i++) {
    vec4 w = uChopWaves[i];
    float arg = w.x * p.x + w.y * p.y + w.w;
    float s = sin(arg);
    float c = cos(arg);
    float a = w.z * g;
    hs += vec3(a * s, a * w.x * c, a * w.y * c);
    float ha = a * uChopCfg.x;
    vec2 dir = w.xy / max(1e-6, length(w.xy));
    disp += ha * dir * c;
    grad -= ha * s * vec3(w.x * w.x, w.y * w.y, w.x * w.y);
  }
}

// Churn pattern (-1..1) and its gradient.
vec3 churnAt(vec2 p) {
  vec3 r = vec3(0.0);
  for (int i = 0; i < ${CHURN_COUNT}; i++) {
    vec4 w = uChurn[i];
    float arg = w.x * p.x + w.y * p.y + w.w;
    r += w.z * vec3(sin(arg), w.x * cos(arg), w.y * cos(arg));
  }
  return r;
}
`;

export const waveFunctionsGLSL = /* glsl */ `
// Manual bilinear over the float depth/phase-delay field, mirroring the
// CPU's sampleField() texel for texel (float textures are not filterable
// everywhere, and this keeps the two sides bit-for-bit comparable).
vec2 phaseFieldSample(vec2 world) {
  float n = uPhaseFieldSize;
  vec2 g = (world / uBathyExtent + 0.5) * n - 0.5;
  g = clamp(g, vec2(0.0), vec2(n - 1.001));
  vec2 g0 = floor(g);
  vec2 f = g - g0;
  ivec2 i0 = ivec2(g0);
  vec2 a = texelFetch(uPhaseField, i0, 0).rg;
  vec2 b = texelFetch(uPhaseField, i0 + ivec2(1, 0), 0).rg;
  vec2 c = texelFetch(uPhaseField, i0 + ivec2(0, 1), 0).rg;
  vec2 d = texelFetch(uPhaseField, i0 + ivec2(1, 1), 0).rg;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

// Mega wave train (WaveField.megaAt): sech^2 crests megaA.z apart, the
// nearest at megaA.x along the travel direction from the reef origin.
// megaA = (crest position mod L, crest index, L, height),
// megaB = (front width, back width, variation, lateral modulation).
// Returns (height, slope along travel, signed distance ahead of the
// nearest crest, that crest's height).
vec4 megaAt(vec2 p, vec2 dir) {
  vec2 o = p - uFocusCenter;
  float s = dot(o, dir);
  float c = -o.x * dir.y + o.y * dir.x;
  float L = uMegaA.z;
  float d = s - uMegaA.x;
  float n0 = floor(d / L);
  float h = 0.0;
  float ds = 0.0;
  float best = 1e9;
  float bestH = 0.0;
  for (int k = -1; k <= 2; k++) {
    float n = n0 + float(k);
    float xi = d - n * L;
    float lam = xi > 0.0 ? uMegaB.x : uMegaB.y;
    float g = n - uMegaA.y;
    float Hn = uMegaA.w * (1.0 + uMegaB.z * (0.5 + 0.5 * sin(g * 2.39996 + 0.7)))
      * (1.0 + uMegaB.w * sin(c / 700.0 + g * 1.3));
    float a = min(20.0, abs(xi) / lam);
    float ch = cosh(a);
    float sech2 = 1.0 / (ch * ch);
    h += Hn * sech2;
    ds -= 2.0 * Hn * sech2 * tanh(a) * sign(xi) / lam;
    if (abs(xi) < abs(best)) {
      best = xi;
      bestH = Hn;
    }
  }
  return vec4(h, ds, best, bestH);
}
`;

export function waterVertexShader(maxWaves = MAX_WAVES) {
  return /* glsl */ `
    precision highp float;
    #define MAX_WAVES ${maxWaves}

    uniform vec2 uCenter;
    uniform int uWaveCount;
    uniform int uSwellCount;
    uniform vec4 uWaves[MAX_WAVES];
    uniform float uChop;
    uniform float uMaxCrest;
    uniform sampler2D uSimState;
    uniform vec2 uSimCenter;
    uniform float uSimExtent;
    uniform float uSimScale;

    uniform sampler2D uBathy;
    uniform sampler2D uPhaseField;
    uniform float uPhaseFieldSize;
    uniform float uBathyExtent;
    uniform float uBathyMaxDepth;
    uniform float uDepthResponse;
    uniform float uPeakK;
    uniform float uShoalRef;
    uniform float uShoalStrength;
    uniform vec2 uFocusCenter;
    uniform float uFocusGain;
    uniform float uFocusCross;
    uniform float uFocusReach;
    uniform float uBreakRatio;
    uniform float uBreakFloor;
    uniform float uBreakSoftness;
    uniform float uHs;
    uniform float uPeakKx;
    uniform float uPeakKz;
    uniform float uPeakPhase;
    uniform float uBreakerLip;
    uniform float uFaceSkew;
    uniform float uPeakWavelength;
    uniform float uMegaOn;
    uniform vec4 uMegaA;
    uniform vec4 uMegaB;
    uniform sampler2D uSolverTexture;
    uniform vec2 uSolverCenter;
    uniform float uSolverExtent;
    uniform vec2 uSolverTexel;
    uniform float uSolverCell;
    uniform float uSolverEnabled;
    uniform sampler2D uFoamTexture;
    uniform vec2 uFoamCenter;
    uniform float uFoamExtent;
    uniform float uFoamEnabled;

    varying vec3 vWorld;
    varying vec3 vNormalW;
    varying float vWaveHeight;
    varying float vCrest;
    varying float vJacobian;
    varying float vDistance;
    varying vec2 vSlope;
    varying float vBreak;
    varying float vBreakZone;
    // Face phase as a unit vector (cos, sin). The phase wraps from +pi to
    // -pi in every trough; interpolating the raw angle across that wrap
    // sweeps a triangle through 0 (the crest) and draws a zigzag of fresh
    // foam along the mesh edges in front of each wave.
    varying vec2 vFacePhaseCS;
    varying vec2 vCapSlope;
    varying float vShoal;
    varying float vDepth;
    varying float vPeakCrest;
    varying float vXi;
    varying float vSolverFoam;
    varying float vFoamField;
    // Breaker lip sheet (src/water/breaker.js): mask, glow, foam, side; and
    // coordinates along the crest and along the sheet in metres. The sea
    // surface itself leaves them at zero.
    varying vec4 vLip;
    varying vec2 vLipUV;
    varying float vLipUnroll;
    // 1 on the face's top between the crest and the tube wall's start,
    // which lies inside a lip's root (brkPush).
    varying float vLipRoot;
    varying float vLipTear;
    // Under a breaker's curl: how much of the sky it hides (x) and how
    // clean the face below a pitching lip stays (y).
    varying vec2 vTube;
    // Foam on a big, steep wave's face is laid out unrolled up the face:
    // offset along the travel direction (m), its weight, and the swell's
    // local amplitude (m).
    varying vec4 vUnroll;
    uniform sampler2D uBrkCols;
    uniform vec4 uBrkWindow;
    uniform vec4 uBrkCfg2;
    uniform vec4 uBrkCfg3;
    uniform float uBrkOn;
    uniform vec4 uRoller;
    uniform float uTime;
    // Simulated foam (foamsim.js) in parameter space: fresh, residual.
    uniform sampler2D uFoamSim;
    uniform vec4 uFoamSimView;
    varying vec2 vFoamSim;
    // Whitewater roller on the front of a broken wave: cover (0..1),
    // thickness in metres, splash-up cover.
    varying vec3 vRoller;

    vec2 simSample(vec2 world) {
      vec2 uv = (world - uSimCenter) / uSimExtent + 0.5;
      if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec2(0.0);
      return texture2D(uSimState, uv).rg;
    }

    ${waveFunctionsGLSL}
    ${breakerShapeGLSL}
    ${surfaceDetailGLSL}
    // (churn weight, gust) for the shading.
    varying vec2 vDetail;

    void main() {
      vec3 base = vec3(position.x + uCenter.x, 0.0, position.z + uCenter.y);

      vec2 field = phaseFieldSample(base.xz);
      vec2 megaDir = vec2(uPeakKx, uPeakKz) / max(1e-6, uPeakK);
      vec4 mega = uMegaOn > 0.5 ? megaAt(base.xz, megaDir) : vec4(0.0);
      // The mega wave deepens the water column the swell rides on.
      float depth = max(0.3, field.x) + mega.x;
      float delay = 0.0;
      float ratio = 1.0;
      float shoal = 1.0;
      float breakMask = 0.0;
      float skew = 0.0;
      float shoalRaw = 1.0;
      if (uDepthResponse > 0.5) {
        float x0 = max(1e-4, uPeakK * depth);
        ratio = clamp(1.0 / sqrt(tanh(x0)), 0.65, 4.5);
        // Reef canyon focusing (WaveField.focusAt).
        vec2 fo = base.xz - uFocusCenter;
        vec2 fDir = vec2(uPeakKx, uPeakKz) / max(1e-6, uPeakK);
        float fs = dot(fo, fDir);
        float fc = -fo.x * fDir.y + fo.y * fDir.x;
        float fAlong = smoothstep(-uFocusReach, -30.0, fs) * (1.0 - smoothstep(150.0, 360.0, fs));
        float focus = 1.0 + uFocusGain * fAlong * exp(-(fc * fc) / (2.0 * uFocusCross * uFocusCross));
        shoalRaw = clamp(pow(uShoalRef / depth, uShoalStrength), 0.5, 3.2) * focus;
        float hsLocal = uHs * shoalRaw;
        breakMask = smoothstep(uBreakRatio - uBreakSoftness, uBreakRatio + uBreakSoftness, hsLocal / depth);
        skew = uFaceSkew * smoothstep(uBreakRatio * 0.3, uBreakRatio * 0.95, hsLocal / depth);
        float cap = (uBreakRatio * depth) / max(0.3, uHs);
        float floorShoal = min(0.55, uBreakFloor / max(0.3, uHs));
        shoal = min(shoalRaw, max(floorShoal, cap * 1.05));
        delay = field.y;
      }
      vec2 peakDir = vec2(uPeakKx, uPeakKz) / max(1e-6, uPeakK);
      vec2 delayGrad = (ratio - 1.0) * peakDir;
      // Local Gerstner Q, eased by sqrt(shoal * ratio) so shoaled crests
      // never loop (WaveField.depthState chopScale).
      float chopLocal = uChop * pow(max(1.0, shoal * ratio), -0.75);

      float h = 0.0;
      float dhdx = 0.0;
      float dhdz = 0.0;
      float dxdx = 0.0;
      float dzdz = 0.0;
      float dxdz = 0.0;
      float horizX = 0.0;
      float horizZ = 0.0;
      float swellH = 0.0;
      vec2 swellSlope = vec2(0.0);

      for (int i = 0; i < MAX_WAVES; i++) {
        if (i >= uWaveCount) break;
        vec4 w = uWaves[i];
        float kMag = length(w.xy);
        // Only the swell feels the reef (WaveField.sampleSurface).
        float swellOn = i < uSwellCount ? 1.0 : 0.0;
        float kxL = w.x + kMag * delayGrad.x * swellOn;
        float kzL = w.y + kMag * delayGrad.y * swellOn;
        float arg = w.x * base.x + w.y * base.z + kMag * delay * swellOn + w.w;
        float s = sin(arg);
        float c = cos(arg);
        float amp = w.z * mix(min(shoal, 1.0), shoal, swellOn);
        h += amp * s;
        dhdx += amp * kxL * c;
        dhdz += amp * kzL * c;
        float ha = amp * chopLocal;
        // Horizontal displacement is Q*A*unitDirection*cos(theta). w.x/w.y
        // are kx/kz, so normalise them; using them directly adds a spurious
        // factor of k and makes the rendered surface disagree with the CPU.
        vec2 dir = w.xy / max(kMag, 1e-8);
        horizX += ha * dir.x * c;
        horizZ += ha * dir.y * c;
        dxdx -= ha * kxL * kxL * s;
        dzdz -= ha * kzL * kzL * s;
        dxdz -= ha * kxL * kzL * s;
        if (i < uSwellCount) {
          swellH = h;
          swellSlope = vec2(dhdx, dhdz);
        }
      }

      // Per-wave breaking, mirroring WaveField.sampleSurface: the swell's
      // local envelope and face phase say whether this wave, here, now, is
      // big enough to break, and the bore rides on its front face.
      float kLocalPeak = uPeakK * ratio;
      float slopeAlong = dot(swellSlope, peakDir) / max(1e-6, kLocalPeak);
      float envelope = length(vec2(swellH, slopeAlong));
      float hsLocal = max(0.05, uHs * shoal);

      // Wind chop (detail.js), faded out where the mesh grows too coarse to
      // draw it; the ripple normals carry it further out.
      float chopFade = 1.0 - smoothstep(uChopCfg.z * 0.5, uChopCfg.z, length(position.xz));
      vec3 chopHS; vec2 chopDisp; vec3 chopGrad;
      chopAt(base.xz, chopFade, chopHS, chopDisp, chopGrad);
      h += chopHS.x;
      dhdx += chopHS.y;
      dhdz += chopHS.z;
      horizX += chopDisp.x;
      horizZ += chopDisp.y;
      dxdx += chopGrad.x;
      dzdz += chopGrad.y;
      dxdz += chopGrad.z;
      vDetail = vec2(0.0, gustAt(base.xz));

      // Forward-pitched face (WaveField.sampleSurface): the swell's sine is
      // replaced by the skewed series atan2(s sin t, 1 + s cos t) / s, which
      // stands the front face up toward vertical as s -> 1.
      float skewS = 0.0;
      vec2 skewSlope = vec2(0.0);
      if (skew > 0.0) {
        float A = sqrt(max(0.0004, swellH * swellH + slopeAlong * slopeAlong));
        skewS = min(0.95, skew * smoothstep(0.25, 0.7, (2.0 * A) / hsLocal));
        if (skewS > 1e-3) {
          float sn = swellH / A;
          float cs = slopeAlong / A;
          float denom = 1.0 + 2.0 * skewS * cs + skewS * skewS;
          h += (A / skewS) * atan(skewS * sn, 1.0 + skewS * cs) - swellH;
          float dSkew = (A * (skewS + cs)) / denom - slopeAlong;
          skewSlope = dSkew * kLocalPeak * peakDir;
          dhdx += skewSlope.x;
          dhdz += skewSlope.y;
        } else {
          skewS = 0.0;
        }
      }

      // Per-wave breaking, mirroring WaveField.sampleSurface: the swell's
      // local envelope and face phase say whether this wave, here, now, is
      // big enough to break, and the bore rides on its front face. The phase
      // is remapped to the skewed face (skewPhase in field.js).
      float facePhase = atan(-slopeAlong, swellH);
      if (skewS > 0.0) {
        float a = asin(skewS);
        float front = 3.14159265 - 2.0 * a;
        float d = facePhase - a;
        d -= 6.28318531 * floor(d / 6.28318531);
        float mapped = d < front ? d * 3.14159265 / front : 3.14159265 + (d - front) * 3.14159265 / (6.28318531 - front);
        if (mapped > 3.14159265) mapped -= 6.28318531;
        facePhase = mapped;
      }
      float waveSize = smoothstep(0.32, 0.62, (2.0 * envelope) / hsLocal);
      float onFront = smoothstep(-0.45, 0.05, facePhase) * (1.0 - smoothstep(0.8, 1.5, facePhase));
      float waveBreak = breakMask * waveSize * onFront;

      // A big, steep wave's foam is laid out unrolled up its face (ocean.js):
      // the front face mapped by its height from trough to crest, the back
      // by its phase, so the foam's coordinates run on over a face that
      // stands near vertical instead of being projected straight down it.
      // Zero at every crest (where a lip's own unrolled coordinates join the
      // sea's) and the same on both sides of every trough. Only the steep
      // waves: on the rest the foam stays where it was.
      float unrollW = smoothstep(0.45, 0.9, kLocalPeak * envelope / max(0.05, 1.0 - skewS));
      float unrollH = 2.0 * envelope;
      float unrollF = facePhase >= 0.0 ? -unrollH * (0.5 - 0.5 * cos(facePhase)) : unrollH * facePhase / 3.14159265;
      // .w: the shift the ripples take, which is only a tube wall's (below).
      vUnroll = vec4(unrollF * unrollW, unrollW, envelope, 0.0);

      float peakArg = uPeakKx * base.x + uPeakKz * base.z + uPeakK * delay + uPeakPhase;
      float lipPhase = peakArg - 0.55;
      float lipSin = sin(lipPhase);
      float lipAmp = breakMask * uBreakerLip * uHs * shoal * (1.0 - skewS);
      float lip = lipAmp * max(0.0, lipSin) * max(0.0, lipSin);
      if (lipSin > 0.0) {
        float dLip = lipAmp * 2.0 * lipSin * cos(lipPhase);
        dhdx += dLip * (uPeakKx + uPeakK * delayGrad.x);
        dhdz += dLip * (uPeakKz + uPeakK * delayGrad.y);
      }
      h += lip;

      // The whitewater roller and the splash-up (rollerAt).
      vRoller = vec3(0.0);
      vec2 rollerSlope = vec2(0.0);
      if (uRoller.w > 0.5 && breakMask > 0.001) {
        vec2 xzA = base.xz + vec2(horizX, horizZ);
        vec2 gs = brkRollerGate(xzA, peakDir);
        float rawFp = atan(-slopeAlong, swellH);
        float phiR = rawFp;
        if (skewS > 0.0) {
          float a = asin(skewS);
          float front = 3.14159265 - 2.0 * a;
          float d = rawFp - a;
          d -= 6.28318531 * floor(d / 6.28318531);
          phiR = d < front ? d * 3.14159265 / front : 3.14159265 + (d - front) * 3.14159265 / (6.28318531 - front);
          if (phiR > 3.14159265) phiR -= 6.28318531;
        }
        float rUnb = (2.0 * envelope * (shoalRaw / max(1e-3, shoal))) / max(0.3, depth);
        float lat = dot(xzA, vec2(-peakDir.y, peakDir.x));
        float churnW;
        vec4 ro = rollerAt(envelope, phiR, rUnb, skewS, kLocalPeak, gs.x, gs.y, lat, uTime, churnW);
        if (ro.x != 0.0) {
          h += ro.x;
          rollerSlope = ro.y * peakDir;
          dhdx += rollerSlope.x;
          dhdz += rollerSlope.y;
        }
        // Broken water heaves in boils and lumps (detail.js churn).
        if (uGustPhase.w > 0.5 && (churnW > 0.001 || ro.x > 0.0)) {
          vec3 cn = churnAt(xzA);
          float ca = (min(uChopWind.z * 2.0 * envelope, uChopWind.w) * churnW + min(0.12 * ro.x, 0.6))
            * (1.0 - smoothstep(uChopCfg.z * 0.6, uChopCfg.z * 1.2, length(position.xz)));
          h += ca * cn.x;
          dhdx += ca * cn.y;
          dhdz += ca * cn.z;
          rollerSlope += ca * cn.yz;
        }
        vDetail.x = churnW;
        vRoller = vec3(ro.z, ro.x, ro.w);
      }

      // Mega wave height and slope, and its face phase and whitewater: the
      // upper front face of each crest feathers white.
      float swellOnlyH = h;
      if (mega.w > 0.0) {
        h += mega.x;
        dhdx += mega.y * megaDir.x;
        dhdz += mega.y * megaDir.y;
        float frontSpan = 2.5 * uMegaB.x;
        facePhase = mega.z >= 0.0
          ? 3.14159265 * min(1.0, mega.z / frontSpan)
          : -3.14159265 * min(1.0, -mega.z / max(1.0, uMegaA.z - frontSpan));
        float megaFoam = (mega.z >= 0.0 ? 1.0 : smoothstep(-0.25, 0.0, mega.z / uMegaB.x))
          * (1.0 - smoothstep(0.3, 1.0, mega.z / uMegaB.x))
          * smoothstep(0.6, 0.92, mega.x / mega.w);
        waveBreak = max(waveBreak, megaFoam * 0.85);
      }

      vec3 world = base + vec3(horizX, h, horizZ);

      // Local nonlinear surf-zone solver. Its height/foam replace the
      // spectral field inside the fixed bank window; the mask fades at the
      // window edge where the analytical boundary is imposed.
      vSolverFoam = 0.0;
      vec3 solverNormal = vec3(0.0, 1.0, 0.0);
      vec2 solverUv = (world.xz - uSolverCenter) / uSolverExtent + 0.5;
      float solverEdge = min(min(solverUv.x, 1.0 - solverUv.x), min(solverUv.y, 1.0 - solverUv.y));
      float solverMask = smoothstep(0.0, 0.035, solverEdge) * uSolverEnabled;
      if (solverMask > 0.001) {
        vec4 sc = texture2D(uSolverTexture, solverUv);
        float solverEta = sc.r * 6.0 - 3.0;
        float foam = sc.g;
        float eL = texture2D(uSolverTexture, solverUv - vec2(uSolverTexel.x, 0.0)).r * 6.0 - 3.0;
        float eR = texture2D(uSolverTexture, solverUv + vec2(uSolverTexel.x, 0.0)).r * 6.0 - 3.0;
        float eD = texture2D(uSolverTexture, solverUv - vec2(0.0, uSolverTexel.y)).r * 6.0 - 3.0;
        float eU = texture2D(uSolverTexture, solverUv + vec2(0.0, uSolverTexel.y)).r * 6.0 - 3.0;
        solverNormal = normalize(vec3(
          -(eR - eL) / (2.0 * uSolverCell),
          1.0,
          -(eU - eD) / (2.0 * uSolverCell)
        ));
        h = mix(h, solverEta, solverMask);
        world.y = h;
        vSolverFoam = foam * solverMask;
        breakMask = max(breakMask, foam * solverMask);
      }

      // Persistent advected foam/aeration state over the surf bank.
      vec2 foamUv = (world.xz - uFoamCenter) / uFoamExtent + 0.5;
      float foamEdge = min(min(foamUv.x, 1.0 - foamUv.x), min(foamUv.y, 1.0 - foamUv.y));
      float foamMask = smoothstep(0.0, 0.04, foamEdge) * uFoamEnabled;
      vFoamField = texture2D(uFoamTexture, foamUv).r * foamMask;

      // Local GPU contact heightfield (dolphin parting / wakes). It is
      // deliberately visual: the physics query does not include this field,
      // and the parity probe disables it with uSimScale = 0.
      vec2 sim = simSample(world.xz) * uSimScale;
      world.y += sim.r * ${0.92};
      float e = 0.7;
      float simX = (simSample(world.xz + vec2(e, 0.0)).r - simSample(world.xz - vec2(e, 0.0)).r) * uSimScale;
      float simZ = (simSample(world.xz + vec2(0.0, e)).r - simSample(world.xz - vec2(0.0, e)).r) * uSimScale;
      dhdx += simX / (2.0 * e);
      dhdz += simZ / (2.0 * e);

      vec3 tx = vec3(1.0 + dxdx, dhdx, dxdz);
      vec3 tz = vec3(dxdz, dhdz, 1.0 + dzdz);
      vec3 n = normalize(cross(tz, tx));
      if (n.y < 0.0) n = -n;
      n = normalize(mix(n, solverNormal, solverMask * 0.86));

      // Under a pitching lip the face stands up into the tube's back wall
      // (brkWall): laid onto it, blended between the two nearest breaker
      // columns, its normal turned with it. The lip's ceiling runs on into
      // this wall, so lip and face are one surface of water.
      float joinW = 0.0;
      float joinH = 1.0;
      float joinXi = 1.0;
      if (uBrkOn > 0.5) {
        vec2 bC = vec2(-peakDir.y, peakDir.x);
        float cjf = (dot(world.xz, bC) - uBrkWindow.x) / uBrkWindow.y;
        if (cjf > 0.0 && cjf < ${BREAKER_COLUMNS - 1}.0) {
          int j0 = int(cjf);
          float fj = cjf - float(j0);
          // Offset along travel, up, wall normal (along, up), weight.
          vec3 dOff = vec3(0.0);
          vec2 dN = vec2(0.0);
          float wSum = 0.0;
          float rootSum = 0.0;
          // The shared surface coordinate on the wall (offset along travel,
          // its weight) and how near the ceiling's join the point is, with
          // the height and plunge of the wave there.
          float oSum = 0.0;
          float cSum = 0.0;
          // Each column's wall point (along travel and up, absolute; z set
          // when there is one), for the wall's slope along the crest.
          vec3 pA = vec3(0.0);
          vec3 pB = vec3(0.0);
          vec3 jSum = vec3(0.0);
          for (int side = 0; side < 2; side++) {
            int j = j0 + side;
            float cw = side == 0 ? 1.0 - fj : fj;
            for (int k = 0; k < ${BREAKER_SLOTS}; k++) {
              vec4 t0 = texelFetch(uBrkCols, ivec2(j, k * ${BREAKER_FIELDS}), 0);
              if (t0.w < 0.002) continue;
              float along = dot(world.xz - t0.xz, peakDir);
              // Only the face between this crest and its join is moved.
              if (along <= 0.0 || along >= texelFetch(uBrkCols, ivec2(j, k * ${BREAKER_FIELDS} + 3), 0).x) continue;
              BrkCol c = brkFetch(j, k);
              BrkWall bw = brkWall(c, brkShape(c));
              float wt; float wu; float arc;
              vec4 pr = brkPush(bw, along, world.y - c.crest.y, wt, wu, arc);
              if (wt <= 0.0) continue;
              dOff += cw * vec3(pr.x - along, pr.y - (world.y - c.crest.y), 0.0);
              dN += cw * wt * pr.zw;
              wSum += cw * wt;
              rootSum += cw * (along < bw.xS && c.amp > 0.25 ? 1.0 : 0.0);
              // Down the wall the coordinate runs on from the ceiling's,
              // handing back to the face's own toward the join.
              float colB = wt * (1.0 - smoothstep(0.55, 1.0, wu));
              oSum += cw * colB * (brkWallU(bw, arc) - pr.x);
              cSum += cw * colB;
              float jw = cw * wt * (1.0 - smoothstep(0.05, 0.4, wu));
              jSum += vec3(jw, jw * c.H, jw * c.plunge);
              vec3 pc = vec3(dot(c.crest.xz, peakDir) + pr.x, c.crest.y + pr.y, 1.0);
              if (side == 0) pA = pc; else pB = pc;
              break;
            }
          }
          vLipRoot = rootSum;
          if (wSum > 1e-4) {
            world.xz += peakDir * dOff.x;
            world.y += dOff.y;
            h += dOff.y;
            swellOnlyH += dOff.y;
            // The unrolled coordinate runs on down the wall by its own
            // drop (laid by the face's height alone, the foam hung down the
            // wall in long teeth), and near the ceiling it is the one the
            // lip's inside uses, so patterns run across the join.
            vUnroll.x += dOff.y * vUnroll.y;
            // The ripples take only the wall's: the face's own unrolling
            // swings by metres from one vertex to the next where a small
            // wave's face stands up (its weight is steep in the skew), and
            // the ripples, a few tens of centimetres long, were sheared by it
            // into bright vertical streaks.
            if (cSum > 1e-4) {
              float wallU = -oSum / cSum;
              vUnroll.x = mix(vUnroll.x, wallU, clamp(cSum, 0.0, 1.0));
              vUnroll.w = wallU * clamp(cSum, 0.0, 1.0);
            }
            joinW = clamp(jSum.x, 0.0, 1.0);
            joinH = jSum.y / max(1e-4, jSum.x);
            joinXi = mix(0.5, 2.8, jSum.z / max(1e-4, jSum.x));
            vec3 S3 = vec3(peakDir.x, 0.0, peakDir.y);
            vec3 C3 = vec3(bC.x, 0.0, bC.y);
            // The wall's normal from its own shape: across it from the
            // wall's profile, and along the crest from how the wall changes
            // from one column to the next, which the lip's ceiling has too
            // (its normal comes from its neighbours). Seen edge on from
            // inside the tube, the face's own sideways tilt that the wall
            // carried before was enough to light the top of the wall a
            // shade darker than the ceiling it runs into.
            vec3 tC = C3;
            if (pA.z > 0.5 && pB.z > 0.5) {
              vec2 dP = clamp((pB.xy - pA.xy) / uBrkWindow.y, vec2(-2.0), vec2(2.0));
              tC += S3 * dP.x + vec3(0.0, dP.y, 0.0);
            }
            vec2 n2 = normalize(dN);
            vec3 nP = S3 * n2.x + vec3(0.0, n2.y, 0.0);
            vec3 nw = cross(tC, S3 * n2.y - vec3(0.0, n2.x, 0.0));
            nw = length(nw) > 1e-6 ? normalize(nw) : nP;
            if (dot(nw, nP) < 0.0) nw = -nw;
            n = normalize(mix(n, nw, clamp(wSum, 0.0, 1.0)));
          }
        }
      }

      vec4 mv = viewMatrix * vec4(world, 1.0);
      gl_Position = projectionMatrix * mv;

      // The simulated foam at this vertex's own parameter point, so it moves
      // to and fro with the water under it.
      vFoamSim = vec2(0.0);
      if (uFoamSimView.w > 0.5) {
        vec2 fuv = (base.xz - uFoamSimView.xy) / uFoamSimView.z + 0.5;
        if (fuv.x > 0.0 && fuv.x < 1.0 && fuv.y > 0.0 && fuv.y < 1.0) {
          float edge = min(min(fuv.x, 1.0 - fuv.x), min(fuv.y, 1.0 - fuv.y));
          vFoamSim = texture2D(uFoamSim, fuv).rg * smoothstep(0.0, 0.06, edge);
        }
      }
      #ifdef FOAM_SOURCE
      // The foam simulation's source pass draws the sea at its parameter
      // positions, seen from straight above.
      gl_Position = projectionMatrix * viewMatrix * vec4(base.x, 0.0, base.z, 1.0);
      #endif

      vWorld = world;
      vNormalW = n;
      vWaveHeight = h;
      vCrest = clamp(swellOnlyH / max(0.25, uMaxCrest), -1.0, 1.0);
      vJacobian = (1.0 + dxdx) * (1.0 + dzdz) - dxdz * dxdz;
      vDistance = length(world.xz - uCenter);
      vSlope = vec2(dhdx, dhdz);
      // Whitecaps come from the short wind sea; a long swell's smooth face
      // only contributes a third of its slope, so big groundswell stays glassy.
      // Whitecaps key off the wind sea: the swell's own slope (and the
      // steepened face it is reshaped into) is not a whitecap.
      vCapSlope = vSlope - swellSlope * 0.65 - skewSlope - rollerSlope - mega.y * megaDir;
      // Iribarren number for breaker type. Doing this in the vertex shader
      // costs four bathymetry taps per vertex instead of per fragment.
      float be = 8.0;
      float bL = texture2D(uBathy, (base.xz + vec2(be, 0.0)) / uBathyExtent + 0.5).r * uBathyMaxDepth;
      float bR = texture2D(uBathy, (base.xz - vec2(be, 0.0)) / uBathyExtent + 0.5).r * uBathyMaxDepth;
      float bD = texture2D(uBathy, (base.xz + vec2(0.0, be)) / uBathyExtent + 0.5).r * uBathyMaxDepth;
      float bU = texture2D(uBathy, (base.xz - vec2(0.0, be)) / uBathyExtent + 0.5).r * uBathyMaxDepth;
      float tanBeta = length(vec2(bR - bL, bU - bD)) / (2.0 * be);
      vXi = tanBeta / sqrt(max(0.01, uHs / max(1.0, uPeakWavelength)));

      vBreak = waveBreak;
      vBreakZone = breakMask;
      vFacePhaseCS = vec2(cos(facePhase), sin(facePhase));
      vShoal = shoal;
      vDepth = depth;
      vPeakCrest = 0.5 + 0.5 * sin(peakArg);
      vLip = vec4(0.0);
      vLipUV = vec2(0.0);
      vLipUnroll = 0.0;
      vLipRoot = 0.0;
      vLipTear = 0.0;

      // The breaker columns (breaker.js) over this point: inside a tube the
      // curl overhead hides most of the sky, and the face under a lip that
      // is still pitching is green water, not whitewater.
      vTube = vec2(0.0);
      float foamBall = 0.0;
      if (uBrkOn > 0.5) {
        vec2 bC = vec2(-peakDir.y, peakDir.x);
        float cj = (dot(world.xz, bC) - uBrkWindow.x) / uBrkWindow.y;
        if (cj > -0.5 && cj < ${BREAKER_COLUMNS}.0 - 0.5) {
          int j = int(cj + 0.5);
          for (int k = 0; k < ${BREAKER_SLOTS}; k++) {
            vec4 t0 = texelFetch(uBrkCols, ivec2(j, k * ${BREAKER_FIELDS}), 0);
            if (t0.w < 0.01) continue;
            vec4 t1 = texelFetch(uBrkCols, ivec2(j, k * ${BREAKER_FIELDS} + 1), 0);
            vec4 t2 = texelFetch(uBrkCols, ivec2(j, k * ${BREAKER_FIELDS} + 2), 0);
            float along = dot(world.xz - t0.xz, peakDir);
            float reachA = t2.x * t0.w;
            float under = smoothstep(-8.0, -2.0, along) * (1.0 - smoothstep(reachA * 0.85, reachA * 1.05 + 2.0, along));
            float below = smoothstep(0.5, 3.0, t0.y - world.y);
            float pitching = smoothstep(0.1, 0.5, t1.w) * (1.0 - smoothstep(1.2, 2.0, t1.w));
            vTube.x = max(vTube.x, under * below * t0.w * pitching * t2.z);
            vTube.y = max(vTube.y, under * t0.w * (1.0 - smoothstep(0.9, 1.6, t1.w)));
            // The foam ball: where the lip beside this section has landed,
            // its whitewater bursts out sideways too, into the tube of the
            // section still pitching, and boils up the face from its foot.
            if (t1.w < 1.15 && t0.w > 0.1 && under > 0.01) {
              float Hk = max(2.0, t2.w * t0.w);
              float hf = (world.y - t1.y) / max(1.0, t0.y - t1.y);
              float faceW = under * (1.0 - smoothstep(0.45, 0.95, hf));
              if (faceW > 0.01) {
                float reachL = 0.8 * Hk;
                float near = 0.0;
                for (int d = 1; d <= 6; d++) {
                  float dl = float(d * 2) * uBrkWindow.y;
                  if (dl > reachL + uBrkWindow.y) break;
                  float fall = 1.0 - smoothstep(0.15 * reachL, reachL, dl);
                  for (int sg = -1; sg <= 1; sg += 2) {
                    int jj = j + sg * d * 2;
                    if (jj < 0 || jj > ${BREAKER_COLUMNS} - 1) continue;
                    vec4 n0 = texelFetch(uBrkCols, ivec2(jj, k * ${BREAKER_FIELDS}), 0);
                    if (n0.w < 0.1) continue;
                    float st = texelFetch(uBrkCols, ivec2(jj, k * ${BREAKER_FIELDS} + 1), 0).w;
                    float landed = smoothstep(1.0, 1.15, st) * (1.0 - smoothstep(1.7, 2.3, st));
                    near = max(near, landed * fall * smoothstep(0.1, 0.4, n0.w));
                  }
                }
                foamBall = max(foamBall, near * faceW * smoothstep(0.1, 0.5, t0.w));
              }
            }
          }
        }
      }
      vRoller.x = max(vRoller.x, foamBall * 0.9);

      // Where the wall meets the ceiling the sea's shading takes the values
      // the lip's inside has there (breaker.js), so the two meshes shade
      // the water the same across the join and it has no line along it.
      if (joinW > 0.0) {
        vFoamSim *= 1.0 - joinW;
        vDetail = mix(vDetail, vec2(0.0, gustAt(world.xz)), joinW);
        vRoller *= 1.0 - joinW;
        vBreak *= 1.0 - joinW;
        vBreakZone *= 1.0 - joinW;
        vCapSlope *= 1.0 - joinW;
        vJacobian = mix(vJacobian, 1.0, joinW);
        vFacePhaseCS = normalize(mix(vFacePhaseCS, vec2(cos(BRK_JOIN_PHASE), sin(BRK_JOIN_PHASE)), joinW));
        vUnroll.yz = mix(vUnroll.yz, vec2(1.0, 0.5 * joinH), joinW);
        vDepth = mix(vDepth, 1.3 * joinH, joinW);
        vXi = mix(vXi, joinXi, joinW);
      }
    }
  `;
}

/**
 * Renders one pixel from straight above. The fragment writes the interpolated
 * vertex height as a 16-bit fixed-point pair; the CPU reads it back and
 * compares it with WaveField.sampleHeight. This measures the actual rendered
 * mesh (including tessellation error), not just a second analytic evaluation.
 */
export const probeFragmentShader = /* glsl */ `
  precision highp float;
  varying float vWaveHeight;
  // Heights are read back within +-8 m of this offset (the CPU height), so
  // the probe also works on 500 m waves.
  uniform float uProbeOffset;
  void main() {
    float v = clamp((vWaveHeight - uProbeOffset + 8.0) / 16.0, 0.0, 1.0);
    float q = floor(v * 65535.0 + 0.5);
    float hi = floor(q / 256.0);
    float lo = q - hi * 256.0;
    gl_FragColor = vec4(hi / 255.0, lo / 255.0, 0.0, 1.0);
  }
`;
