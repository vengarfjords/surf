import * as THREE from "three";
import { TUNING } from "../config.js";
import { clamp, smoothstep } from "../utils.js";
import { skewPhase } from "./field.js";
import {
  BREAKER_COLUMNS,
  BREAKER_FIELDS,
  BREAKER_SLOTS,
  BREAKER_THETA,
  MAX_WAVES,
  breakerShapeGLSL,
  surfaceDetailGLSL,
  waveFunctionsGLSL,
} from "./shaders.js";

export { BREAKER_COLUMNS, BREAKER_SLOTS, BREAKER_THETA };

/**
 * Plunging lips and tubes.
 *
 * The sea surface is a heightfield (one height per point), so it can stand a
 * wave's face up but never fold it over. A breaking crest is drawn as a second
 * surface: a curling sheet of water thrown forward from the crest, falling
 * under gravity and curling down and in until its tip lands in the trough in
 * front of the face. The space between the face and the sheet is the tube.
 *
 * The sheet is laid out in columns across the crest. Each column is a line
 * along the swell's travel direction; along it the crest of one wave (one
 * "slot") is found by Newton's method on the swell's face phase, and its lip
 * is shaped from the crest, the foot of the face below it and how far the
 * wave has travelled since it started to break. The GPU does this for every
 * column around the camera (breakerColumnShader); the CPU does it for the
 * column under the dolphin (BreakerProbe) so the lip it sees is the one it
 * hits.
 *
 * When does a crest throw a lip? A wave breaks when it is too tall for the
 * water under it: individual waves at about H / h = 0.8 (McCowan). The field
 * caps the height of broken water, so H here is the wave's unbroken height,
 * its envelope with Green's-law shoaling but without the cap. Breaking is
 * irreversible and runs on its own clock: from the moment the crest crosses
 * the threshold the lip takes about the free-fall time from crest to trough
 * to land, then collapses into whitewater. The onset is found without any
 * history: marching back along the wave's path from the crest, keeping the
 * crest's present envelope (in shallow water a crest keeps its envelope; it
 * is the depth and focusing that change), to the point where the wave was
 * still below the threshold. Distance over phase speed is the time since
 * onset. So a crest that shoals onto a steep reef throws fast and hard, and
 * one creeping up a gentle shelf spills.
 *
 * Shape. The jet is an elliptical arc from the crest: it leaves forward and
 * falls, its direction turning down and back, a tip that lands just in front
 * of the face's foot. a (forward) and b (down) are set from the face's
 * height H and its forward lean D. The stage s = time since onset / throw
 * time runs the tip along the arc (0..1, the lip pitching), then 1..2 the
 * tube collapsing to a whitewater roller, and the sheet fades by 2.5.
 * Spilling breakers (gentle bed, low Iribarren number) throw a short lip that
 * goes white at once; plunging ones (steep bed) the full tube.
 */

export const BREAKER_ROWS = 56;

// Columns over which a lip grows in from its shoulder (the taper pass).
const BREAKER_TAPER = 6;
// Columns on either side the lip's shape is smoothed over (taper pass).
const BREAKER_SMOOTH = 3;

const TAU = Math.PI * 2;

function wrapPi(x) {
  return x - TAU * Math.floor((x + Math.PI) / TAU);
}

/** Breaker settings with their defaults. */
export function breakerConfig() {
  const w = TUNING.water;
  return {
    enabled: w.tubes !== false,
    onset: w.tubeOnset ?? 0.62,
    plungeLow: w.tubePlungeLow ?? 0.25,
    plungeHigh: w.tubePlungeHigh ?? 0.6,
    throwTime: w.tubeThrowTime ?? 1.0,
    size: w.tubeSize ?? 1.0,
    thickness: w.tubeThickness ?? 0.11,
    minHeight: w.tubeMinHeight ?? 2.5,
    land: w.tubeLand ?? 0.6,
    join: w.tubeJoin ?? 0.95,
  };
}

/**
 * The lip of a column now (mirrors brkShape in shaders.js): radii a and b,
 * root thickness t0, the arc angle the tip has reached and the throw.
 */
export function lipShape(col, cfg, out = {}) {
  out.throwF = clamp(col.stage, 0, 1);
  const collapse = clamp(col.stage - 1, 0, 1.5);
  out.tipA = BREAKER_THETA * Math.pow(out.throwF, 0.8);
  out.a = Math.max(0.01, col.a * col.amp * (1 - 0.3 * collapse));
  out.b = Math.max(0.01, col.b * col.amp);
  out.t0 = col.H * cfg.thickness * col.amp * (1 + 1.2 * collapse);
  return out;
}

/** A point of the sheet relative to the crest (brkSheet): x along travel, y up. */
export function lipSheetPoint(s, al, side, out = {}) {
  const tau = s.tipA > 1e-4 ? al / s.tipA : 0;
  const jx = s.a * Math.sin(al);
  const jy = -s.b * (1 - Math.cos(al)) - 0.5 * s.t0;
  let nx = Math.sin(al) / s.a;
  let ny = Math.cos(al) / s.b;
  const nl = Math.hypot(nx, ny) || 1;
  nx /= nl;
  ny /= nl;
  let t = s.t0 * (1 - 0.65 * tau) * Math.sqrt(Math.max(0, 1 - Math.pow(tau, 6)));
  t = Math.max(t, s.t0 * 0.6 * (1 - s.throwF));
  out.x = jx + nx * 0.5 * t * side;
  out.y = jy + ny * 0.5 * t * side;
  out.nx = nx * side;
  out.ny = ny * side;
  return out;
}

const _q = {};
const _wp2 = {};

/**
 * The tube's back wall (mirrors brkWall in shaders.js): it leaves the curl's
 * ceiling at Q heading back along it, turns down through a circle of radius
 * r to V, then a cubic from V, leaving straight down, runs to the join J on
 * the face. All relative to the crest.
 */
export function tubeWall(col, s, out = {}) {
  const aq = Math.min(0.45, 0.5 * s.tipA);
  const Q = lipSheetPoint(s, aq, -1, _q);
  out.qx = Q.x;
  out.qy = Q.y;
  const B = lipSheetPoint(s, Math.max(0, aq - 0.03), -1, _q);
  const bx = Math.min(B.x - out.qx, -1e-3);
  const by = B.y - out.qy;
  const rise = clamp(by / Math.hypot(bx, by), -0.6, 0.6);
  out.hx = -Math.sqrt(1 - rise * rise);
  out.hy = rise;
  out.turn = Math.PI / 2 + Math.asin(rise);
  out.r = Math.min(0.35 * col.H * col.amp, (0.9 * Math.max(0, out.qx)) / (1 + rise));
  out.vx = out.qx + out.r * (-1 - rise);
  out.vy = out.qy - out.r * Math.sqrt(1 - rise * rise);
  out.jx = col.joinX;
  out.jy = Math.min(col.joinY, out.vy - 0.5);
  const sl = Math.min(-0.2, col.joinSlope);
  const tl = Math.hypot(1, sl);
  out.tjx = 1 / tl;
  out.tjy = sl / tl;
  out.steep =
    col.amp * smoothstep(0.1, 0.7, col.stage) * (1 - smoothstep(1.3, 2.2, col.stage)) * mix(0.3, 1, col.plunge);
  // Once thrown, the wall's top always meets the ceiling (brkWall).
  out.attach = smoothstep(0.02, 0.2, col.amp) * smoothstep(0.1, 0.4, col.stage) * (1 - smoothstep(1.3, 2.2, col.stage));
  out.xS = 0.3 * out.qx;
  const lc = out.turn * out.r;
  const lh = 1.15 * Math.hypot(out.jx - out.vx, out.jy - out.vy);
  out.split = Math.min(0.5, (2 * lc) / Math.max(1e-3, lc + lh));
  return out;
}

/** The wall at u (0 at Q, 1 at the join): its point in out.x, out.y (brkWallAt). */
export function tubeWallAt(w, u, out) {
  if (u < w.split) {
    const ps = (u / Math.max(1e-4, w.split)) * w.turn;
    const cs = Math.cos(ps);
    const sn = Math.sin(ps);
    const tx = w.hx * cs - w.hy * sn;
    const ty = w.hx * sn + w.hy * cs;
    out.x = w.qx + w.r * (-w.hy + ty);
    out.y = w.qy + w.r * (w.hx - tx);
    return out;
  }
  const t = (u - w.split) / Math.max(1e-4, 1 - w.split);
  const L = Math.hypot(w.jx - w.vx, w.jy - w.vy);
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = 3 * t2 - 2 * t3;
  const h11 = t3 - t2;
  out.x = h00 * w.vx + h01 * w.jx + h11 * w.tjx * L;
  out.y = h00 * w.vy + h10 * -1.6 * L + h01 * w.jy + h11 * w.tjy * L;
  return out;
}

const _wp = {};

/** A face point (x along, y up, from the crest) moved onto the wall (brkPush). */
export function tubePush(w, x, y, out) {
  out.x = x;
  out.y = y;
  if (!(Math.max(w.steep, w.attach) > 0) || x <= 0 || x >= w.jx) return out;
  let u = 0;
  let p = _wp;
  if (x < w.xS) {
    p.x = w.qx * (x / w.xS);
    p.y = w.qy * (x / w.xS);
  } else {
    u = (x - w.xS) / Math.max(1e-3, w.jx - w.xS);
    p = tubeWallAt(w, u, _wp);
  }
  const top = w.attach * (1 - smoothstep(w.split, Math.min(0.85, w.split + 0.3), u));
  const k = Math.max(w.steep, top) * (1 - smoothstep(0.9, 1, u));
  out.x = mix(x, p.x, k);
  out.y = mix(y, p.y, k);
  return out;
}

/**
 * CPU mirror of the GPU column pass: crest, face foot, lip stage and shape for
 * one column and slot. All in parameter space first, then displaced by the
 * same Gerstner field the vertex shader evaluates.
 */
export class BreakerProbe {
  constructor(wave) {
    this.wave = wave;
    this._ds = {};
    this._ds2 = {};
    this._f = {};
    this.col = {
      valid: false,
      stage: 0,
      plunge: 0,
      amp: 0,
      cx: 0,
      cy: 0,
      cz: 0,
      fx: 0,
      fy: 0,
      fz: 0,
      H: 0,
      D: 0,
      a: 0,
      b: 0,
      speed: 0,
      onsetDist: 0,
      ratio: 0,
    };
  }

  /**
   * Full surface at a parameter-space point, mirroring waterVertexShader:
   * height (swell with skew, wind sea, lip proxy, mega), horizontal
   * displacement, the swell's envelope and face phase.
   */
  fieldAt(px, pz, out = this._f) {
    const W = this.wave;
    const st = W.depthState(px, pz, this._ds);
    const ratio = st.ratio;
    const shoal = st.shoal;
    const delay = st.delay;
    const gX = st.gradX;
    const gZ = st.gradZ;
    const q = W.chop * st.chopScale;
    const windShoal = Math.min(1, shoal);
    const kx = W.kx;
    const kz = W.kz;
    const kk = W.k;
    const amp = W.amp;
    const phase = W.phase;
    const dirX = W.dirX;
    const dirZ = W.dirZ;
    const swellCount = W.swellCount;
    let h = 0;
    let dhdx = 0;
    let dhdz = 0;
    let hx = 0;
    let hz = 0;
    let swellH = 0;
    let swellSx = 0;
    let swellSz = 0;
    for (let i = 0; i < W.count; i++) {
      const swell = i < swellCount;
      const kxL = swell ? kx[i] + kk[i] * gX : kx[i];
      const kzL = swell ? kz[i] + kk[i] * gZ : kz[i];
      const arg = kx[i] * px + kz[i] * pz + (swell ? kk[i] * delay : 0) + phase[i];
      const s = Math.sin(arg);
      const c = Math.cos(arg);
      const a = amp[i] * (swell ? shoal : windShoal);
      h += a * s;
      dhdx += a * kxL * c;
      dhdz += a * kzL * c;
      const ha = a * q;
      hx += ha * dirX[i] * c;
      hz += ha * dirZ[i] * c;
      if (i === swellCount - 1) {
        swellH = h;
        swellSx = dhdx;
        swellSz = dhdz;
      }
    }
    const kLocal = W.peakK * ratio;
    const slopeAlong = (swellSx * W.peakDirX + swellSz * W.peakDirZ) / Math.max(1e-6, kLocal);
    const envelope = Math.hypot(swellH, slopeAlong);
    const hsLocal = Math.max(0.05, W.stats.height * shoal);
    let skewS = 0;
    if (st.skew > 0) {
      const A = Math.sqrt(Math.max(0.0004, swellH * swellH + slopeAlong * slopeAlong));
      skewS = Math.min(0.95, st.skew * smoothstep(0.25, 0.7, (2 * A) / hsLocal));
      if (skewS > 1e-3) {
        const sn = swellH / A;
        const cs = slopeAlong / A;
        h += (A / skewS) * Math.atan2(skewS * sn, 1 + skewS * cs) - swellH;
      } else skewS = 0;
    }
    const fpRaw = Math.atan2(-slopeAlong, swellH);
    const peakArg = W.peakKx * px + W.peakKz * pz + W.peakK * delay + W.peakPhaseNow;
    const lipPhase = peakArg - 0.55;
    const lipSin = Math.sin(lipPhase);
    const lipAmp = st.breakMask * TUNING.water.breakerLip * W.stats.height * shoal * (1 - skewS);
    h += lipAmp * Math.max(0, lipSin) ** 2;
    if (TUNING.water.megaWave) h += W.megaAt(px, pz, W._megaS).h;
    out.h = h;
    out.hx = hx;
    out.hz = hz;
    out.swellH = swellH;
    out.slopeAlong = slopeAlong;
    out.envelope = envelope;
    out.skewS = skewS;
    out.fpRaw = fpRaw;
    out.facePhase = skewPhase(fpRaw, skewS);
    out.peakArg = peakArg;
    out.ratio = ratio;
    out.shoal = shoal;
    out.shoalRaw = st.shoalRaw;
    out.depth = st.depth;
    out.breakMask = st.breakMask;
    return out;
  }

  /**
   * Column through parameter point (bx, bz) along the travel direction, crest
   * number n of the peak component (peakArg = pi/2 + 2 pi n). Fills this.col.
   */
  column(bx, bz, n, cfg = breakerConfig()) {
    const W = this.wave;
    const col = this.col;
    col.valid = false;
    col.amp = 0;
    const Sx = W.peakDirX;
    const Sz = W.peakDirZ;
    const k0 = W.peakK;
    // Guess: the peak component's crest n on this line.
    let s = 0;
    for (let it = 0; it < 2; it++) {
      const px = bx + Sx * s;
      const pz = bz + Sz * s;
      const delay = this.wave.bathy ? W.depthState(px, pz, this._ds).delay : 0;
      const arg0 = W.peakKx * bx + W.peakKz * bz + W.peakPhaseNow;
      s = (Math.PI / 2 + TAU * n - arg0 - k0 * delay) / k0;
    }
    // Newton on the unwrapped face phase: the visible (skewed) crest is at
    // raw phase asin(skew).
    let f = this._f;
    let ok = false;
    for (let it = 0; it < 5; it++) {
      f = this.fieldAt(bx + Sx * s, bz + Sz * s);
      const ref = f.peakArg - Math.PI / 2;
      const fpU = ref + wrapPi(f.fpRaw - ref);
      const target = Math.asin(f.skewS) + TAU * n;
      const err = fpU - target;
      const kEff = k0 * f.ratio;
      let step = -err / kEff;
      const lim = Math.PI / (2 * kEff);
      step = clamp(step, -lim, lim);
      s += step;
      if (Math.abs(err) < 0.01) {
        ok = true;
        break;
      }
    }
    if (!ok) f = this.fieldAt(bx + Sx * s, bz + Sz * s);
    const px = bx + Sx * s;
    const pz = bz + Sz * s;
    col.s = s;
    col.px = px;
    col.pz = pz;
    col.cx = px + f.hx;
    col.cy = f.h;
    col.cz = pz + f.hz;
    const envelope = f.envelope;
    const unbroken = 2 * envelope * (f.shoalRaw / Math.max(1e-3, f.shoal));
    const depth = Math.max(0.3, f.depth);
    const ratio = unbroken / depth;
    col.ratio = ratio;
    col.depth = depth;
    const skewS = f.skewS;
    const kEff = k0 * f.ratio;
    const phaseSpeed = W.stats.peakPhaseSpeed / f.ratio;
    col.speed = phaseSpeed;
    // The face below the crest: its foot most of the way down the (skewed)
    // front, a point on its upper part and the point the lip lands on.
    const front = (Math.PI - 2 * Math.asin(skewS)) / kEff;
    const faceAt = (frac, o) => {
      const sq = s + front * frac;
      const g = this.fieldAt(bx + Sx * sq, bz + Sz * sq, _foot);
      const wx = bx + Sx * sq + g.hx;
      const wz = bz + Sz * sq + g.hz;
      o.x = (wx - col.cx) * Sx + (wz - col.cz) * Sz;
      o.y = g.h - col.cy;
      o.wx = wx;
      o.wz = wz;
      return o;
    };
    const foot = faceAt(0.85, _pf);
    col.fx = foot.wx;
    col.fy = col.cy + foot.y;
    col.fz = foot.wz;
    const H = Math.max(0, -foot.y);
    const D = Math.max(0, foot.x);
    col.H = H;
    col.D = D;
    const up = faceAt(0.3, _pu);
    const land = faceAt(cfg.land, _pl);
    // Where the tube's back wall meets the face (the column pass's last row).
    let lo = 0.15;
    let hi = 0.85;
    const yT = -cfg.join * H;
    for (let it = 0; it < 8; it++) {
      const mid = 0.5 * (lo + hi);
      if (faceAt(mid, _pj).y > yT) lo = mid;
      else hi = mid;
    }
    const fj = 0.5 * (lo + hi);
    const jp = faceAt(fj, _pj);
    col.joinX = jp.x;
    col.joinY = jp.y;
    const ja = faceAt(fj - 0.02, _pja);
    const jb = faceAt(fj + 0.02, _pjb);
    col.joinSlope = (jb.y - ja.y) / Math.max(1e-3, jb.x - ja.x);
    // Distance travelled since the crest first passed the threshold, keeping
    // its present unbroken height and rescaling by the shoaling along the way.
    let onsetDist = 0;
    const thr = cfg.onset;
    if (ratio > thr) {
      const step = 4;
      const sr0 = Math.max(1e-3, f.shoalRaw);
      onsetDist = 30 * step;
      for (let i = 1; i <= 30; i++) {
        const qx = px - Sx * step * i;
        const qz = pz - Sz * step * i;
        const st = W.depthState(qx, qz, this._ds2);
        const r = (unbroken * (st.shoalRaw / sr0)) / Math.max(0.3, st.depth);
        if (r < thr) {
          // Interpolate the crossing inside the last step.
          const rPrev = i === 1 ? ratio : this._rPrev;
          const t = (rPrev - thr) / Math.max(1e-6, rPrev - r);
          onsetDist = step * (i - 1 + clamp(t, 0, 1));
          break;
        }
        this._rPrev = r;
      }
    }
    col.onsetDist = onsetDist;
    const fall = Math.sqrt((2 * Math.max(1, H)) / 9.81);
    const stage = ratio > thr ? onsetDist / Math.max(1, phaseSpeed * fall * cfg.throwTime) : 0;
    col.stage = stage;
    // Iribarren: steep bed under a long wave plunges, a gentle one spills.
    let plunge = 0;
    if (W.bathy) {
      const tanBeta = W.bathy.sampleSlope(px, pz);
      const xi = tanBeta / Math.sqrt(Math.max(0.01, W.stats.height / Math.max(1, W.stats.peakWavelength)));
      plunge = smoothstep(cfg.plungeLow, cfg.plungeHigh, xi);
      col.xi = xi;
    }
    col.plunge = plunge;
    // Lip amplitude: grows in from onset, holds through the throw and fades
    // while the tube collapses; small waves do not throw a visible lip.
    const fadeIn = smoothstep(0, 0.08, stage);
    const fadeOut = 1 - smoothstep(1.6, 2.5, stage);
    const sizeOk = smoothstep(cfg.minHeight, cfg.minHeight * 2, H);
    col.amp = cfg.enabled ? fadeIn * fadeOut * sizeOk * f.breakMask : 0;
    const ab = lipRadii(up.x, up.y, land.x, land.y, H, plunge, cfg.size);
    col.a = ab[0];
    col.b = ab[1];
    col.valid = ok && col.amp > 0.001;
    return col;
  }
}

const _foot = {};
const _pf = {};
const _pu = {};
const _pl = {};
const _pj = {};
const _pja = {};
const _pjb = {};
const _ab = [0, 0];

/**
 * Arc radii, forward a and down b, from the face (points relative to the
 * crest, x along travel, y up): the tip (angle THETA) lands on the face at
 * (xl, yl), and the arc clears the upper face at (xu, yu) by a tenth of the
 * height, so the curl hangs in front of the face with the tube under it.
 * Spilling breakers (plunge 0) throw a third of that. Mirrored in the
 * column shader.
 */
export function lipRadii(xu, yu, xl, yl, H, plunge, size) {
  const sT = Math.sin(BREAKER_THETA);
  const cT = 1 - Math.cos(BREAKER_THETA);
  const b = Math.max(0.3 * H, -yl) / cT;
  let a = Math.max(0.3 * H, xl) / sT;
  const cu = 1 + yu / Math.max(0.01, b);
  if (cu > -1 && cu < 1) {
    const su = Math.sqrt(1 - cu * cu);
    a = Math.max(a, (Math.max(0, xu) + 0.12 * H) / Math.max(0.25, su));
  }
  const reach = mix(0.35, 1.0, plunge) * size;
  _ab[0] = a * reach;
  _ab[1] = b * reach;
  return _ab;
}

/**
 * The lip near one point (the dolphin), for its physics. track() finds the
 * crest just behind the point (the wave it is on or under) once a frame and
 * keeps that column's lip; sheetAt() then tells whether a point is inside
 * the falling sheet of water and how fast that water moves.
 */
export class BreakerContact {
  constructor(probe) {
    this.probe = probe;
    this.active = false;
    this.lip = {};
    this.sheet = { inside: false, depth: 0, vx: 0, vy: 0, vz: 0, tau: 0, foam: 0 };
    this.shape = {};
    this.wall = { steep: 0 };
    // The pushed face from the crest down to the foot, relative to the
    // crest: x along travel, y up.
    this.wallN = 28;
    this.wallX = new Float32Array(this.wallN + 1);
    this.wallY = new Float32Array(this.wallN + 1);
    this._g = {};
  }

  track(x, z) {
    const P = this.probe;
    const W = P.wave;
    const cfg = breakerConfig();
    this.active = false;
    if (!cfg.enabled) return false;
    const Sx = W.peakDirX;
    const Sz = W.peakDirZ;
    // Column through the point; candidate crests around it.
    const sPt = x * Sx + z * Sz;
    const bx = x - Sx * sPt;
    const bz = z - Sz * sPt;
    const st = W.depthState(x, z, P._ds2);
    const arg = W.peakKx * x + W.peakKz * z + W.peakK * st.delay + W.peakPhaseNow;
    const n0 = Math.round((arg - Math.PI / 2) / TAU);
    let best = null;
    let bestBehind = Infinity;
    let bestN = 0;
    for (let n = n0 - 1; n <= n0 + 1; n++) {
      const col = P.column(bx, bz, n, cfg);
      if (!col.valid) continue;
      // How far the crest is behind the point along the travel direction;
      // the lip and the tube's wall reach at most to the face's foot.
      const behind = sPt - (col.cx * Sx + col.cz * Sz);
      if (behind < -4 || behind > Math.max(col.a * col.amp, col.D) + 6) continue;
      if (behind < bestBehind) {
        bestBehind = behind;
        bestN = n;
        best = Object.assign(this.lip, col);
      }
    }
    if (!best) return false;
    const lip = this.lip;
    // The taper pass on the GPU: a lip grows in over BREAKER_TAPER columns
    // from a neighbour that has none (or belongs to another crest).
    const cAlong = lip.cx * Sx + lip.cz * Sz;
    const cy0 = lip.cy;
    const span = BREAKER_TAPER * BREAKER_SPACING;
    let amp = lip.amp;
    for (const d of [-span, -span / 1.5, -span / 3, span / 3, span / 1.5, span]) {
      const col = P.column(bx - Sz * d, bz + Sx * d, bestN, cfg);
      let an = col.valid ? col.amp : 0;
      if (Math.abs(col.cx * Sx + col.cz * Sz - cAlong) > 6 || Math.abs(col.cy - cy0) > 6) an = 0;
      amp = Math.min(amp, an + Math.abs(d) / span);
    }
    lip.amp = amp;
    this.active = lip.amp > 0.001;
    this._buildWall(cfg);
    return this.active;
  }

  /** The face of the tracked crest, stood up into the tube's back wall. */
  _buildWall(cfg) {
    const lip = this.lip;
    const P = this.probe;
    const W = P.wave;
    const Sx = W.peakDirX;
    const Sz = W.peakDirZ;
    const s = lipShape(lip, cfg, this.shape);
    const w = tubeWall(lip, s, this.wall);
    this.lateral = -lip.px * Sz + lip.pz * Sx;
    if (!(Math.max(w.steep, w.attach) > 0)) return;
    const f = P.fieldAt(lip.px, lip.pz, this._g);
    const kEff = W.peakK * f.ratio;
    const front = (Math.PI - 2 * Math.asin(f.skewS)) / kEff;
    const bx = lip.px - Sx * lip.s;
    const bz = lip.pz - Sz * lip.s;
    for (let i = 0; i <= this.wallN; i++) {
      const sq = lip.s + front * 0.85 * (i / this.wallN);
      const g = P.fieldAt(bx + Sx * sq, bz + Sz * sq, this._g);
      const x = (bx + Sx * sq + g.hx - lip.cx) * Sx + (bz + Sz * sq + g.hz - lip.cz) * Sz;
      const p = tubePush(w, x, g.h - lip.cy, _wp2);
      this.wallX[i] = p.x;
      this.wallY[i] = p.y;
    }
  }

  /**
   * The roller's gate and splash at (x, z) from the tracked lip (mirrors
   * brkRollerGate in shaders.js): no roller under a lip still in the air,
   * a splash-up just after it lands. Lowers out.gate, raises out.splash.
   */
  gateAt(x, z, out) {
    if (!this.active) return out;
    const W = this.probe.wave;
    const Sx = W.peakDirX;
    const Sz = W.peakDirZ;
    const lip = this.lip;
    const along = (x - lip.cx) * Sx + (z - lip.cz) * Sz;
    if (along < -25 || along > lip.D + 15) return out;
    const dl = Math.abs(-x * Sz + z * Sx - this.lateral);
    if (dl > 40) return out;
    const k = 1 - smoothstep(25, 40, dl);
    const amp = lip.amp * k;
    out.gate = Math.min(out.gate, 1 - Math.min(1, amp * 1.6) * mix(0.6, 1, lip.plunge) * (1 - smoothstep(1.05, 1.4, lip.stage)));
    out.splash = Math.max(
      out.splash,
      amp * lip.plunge * smoothstep(1.0, 1.2, lip.stage) * (1 - smoothstep(1.4, 2.0, lip.stage)),
    );
    return out;
  }

  /**
   * Water height at (x, z) with the tube's wall: in front of the stood-up
   * face the sea surface is lower than the heightfield says (the air
   * pocket). h is the heightfield's height there.
   */
  heightAt(x, z, h) {
    if (!this.active || !(Math.max(this.wall.steep, this.wall.attach) > 0)) return h;
    const W = this.probe.wave;
    const Sx = W.peakDirX;
    const Sz = W.peakDirZ;
    const lat = -x * Sz + z * Sx;
    const dl = Math.abs(lat - this.lateral);
    if (dl > 40) return h;
    const lip = this.lip;
    const X = (x - lip.cx) * Sx + (z - lip.cz) * Sz;
    if (X <= this.wall.vx || X >= this.wall.jx) return h;
    const wx = this.wallX;
    const wy = this.wallY;
    // The last crossing from the crest: the lowest, where the face is.
    for (let i = this.wallN - 1; i >= 0; i--) {
      const a = wx[i] - X;
      const b = wx[i + 1] - X;
      if (a * b > 0) continue;
      const t = Math.abs(a - b) > 1e-6 ? a / (a - b) : 0;
      const y = lip.cy + wy[i] + (wy[i + 1] - wy[i]) * t;
      // Fade out over the last 15 m across the crest.
      const k = 1 - smoothstep(25, 40, dl);
      return Math.min(h, h + (y - h) * k);
    }
    return h;
  }

  /** Is (x, y, z) inside the lip sheet? Mirrors lipPoint() in the shader. */
  sheetAt(x, y, z, out = this.sheet) {
    out.inside = false;
    out.depth = 0;
    if (!this.active) return out;
    const c = this.lip;
    const W = this.probe.wave;
    const Sx = W.peakDirX;
    const Sz = W.peakDirZ;
    const cfg = breakerConfig();
    const px = (x - c.cx) * Sx + (z - c.cz) * Sz;
    const py = y - c.cy;
    const throwF = clamp(c.stage, 0, 1);
    const collapse = clamp(c.stage - 1, 0, 1.5);
    const tipA = BREAKER_THETA * Math.pow(throwF, 0.8);
    const a = Math.max(0.01, c.a * c.amp * (1 - 0.3 * collapse));
    const b = Math.max(0.01, c.b * c.amp);
    const t0 = c.H * cfg.thickness * c.amp * (1 + 1.2 * collapse);
    if (px < -t0 || px > a + t0 || py > t0 || py < -2 * b - t0) return out;
    // Nearest point on the centre line, coarse then refined.
    let bestA = 0;
    let bestD = Infinity;
    const N = 24;
    for (let i = 0; i <= N; i++) {
      const al = (tipA * i) / N;
      const jx = a * Math.sin(al);
      const jy = -b * (1 - Math.cos(al)) - 0.5 * t0;
      const d = (px - jx) * (px - jx) + (py - jy) * (py - jy);
      if (d < bestD) {
        bestD = d;
        bestA = al;
      }
    }
    let lo = Math.max(0, bestA - tipA / N);
    let hi = Math.min(tipA, bestA + tipA / N);
    for (let it = 0; it < 10; it++) {
      const m1 = lo + (hi - lo) / 3;
      const m2 = hi - (hi - lo) / 3;
      const d1 = (px - a * Math.sin(m1)) ** 2 + (py + b * (1 - Math.cos(m1)) + 0.5 * t0) ** 2;
      const d2 = (px - a * Math.sin(m2)) ** 2 + (py + b * (1 - Math.cos(m2)) + 0.5 * t0) ** 2;
      if (d1 < d2) hi = m2;
      else lo = m1;
    }
    const al = 0.5 * (lo + hi);
    const dist = Math.sqrt((px - a * Math.sin(al)) ** 2 + (py + b * (1 - Math.cos(al)) + 0.5 * t0) ** 2);
    const tau = tipA > 1e-4 ? al / tipA : 0;
    let t = t0 * (1 - 0.65 * tau) * Math.sqrt(Math.max(0, 1 - Math.pow(tau, 6)));
    t = Math.max(t, t0 * 0.6 * (1 - throwF));
    const half = 0.5 * t;
    if (dist > half) return out;
    out.inside = true;
    out.depth = half - dist;
    out.tau = tau;
    // The sheet's water: carried forward with the wave and falling, faster
    // the further it has dropped from the crest.
    const drop = b * (1 - Math.cos(al));
    const fall = Math.sqrt(2 * 9.81 * Math.max(0, drop));
    out.vx = Sx * c.speed;
    out.vz = Sz * c.speed;
    out.vy = -fall;
    out.foam = clamp(smoothstep(0.85, 1.5, c.stage) + (1 - c.plunge) * 0.55, 0, 1);
    return out;
  }
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

// ---------------------------------------------------------------------------
// GPU: the column pass and the lip sheet.


export const BREAKER_SPACING = 2;

const waveUniformsGLSL = /* glsl */ `
  #define MAX_WAVES ${MAX_WAVES}
  uniform int uWaveCount;
  uniform int uSwellCount;
  uniform vec4 uWaves[MAX_WAVES];
  uniform float uChop;
  uniform sampler2D uPhaseField;
  uniform float uPhaseFieldSize;
  uniform float uBathyExtent;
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
  uniform float uMegaOn;
  uniform vec4 uMegaA;
  uniform vec4 uMegaB;
`;

// Column pass: one texel per (column, slot, field). Mirrors
// BreakerProbe.fieldAt / column above, line for line.
const columnFragmentShader = /* glsl */ `
  precision highp float;
  ${waveUniformsGLSL}
  uniform vec4 uBrkWindow; // c0, spacing, nBase, unused
  uniform vec4 uBrkCfg;    // onset, plungeLow, plungeHigh, throwTime
  uniform vec4 uBrkCfg2;   // size, thickness, minHeight, enabled
  uniform vec4 uBrkCfg3;   // land, unused
  uniform vec4 uBrkView;   // camera x, z, fade distance along travel, along crest
  uniform float uPeakPhaseSpeed;
  uniform float uPeakWavelength;

  ${waveFunctionsGLSL}

  const float PI = 3.14159265358979;
  const float TAU = 6.28318530717959;

  float wrapPi(float x) { return x - TAU * floor((x + PI) / TAU); }

  // WaveField.depthState: depth, ratio, shoal, shoalRaw, breakMask, skew,
  // delay, chopScale.
  void depthState(vec2 p, out float depth, out float ratio, out float shoal, out float shoalRaw,
                  out float breakMask, out float skew, out float delay, out float chopScale) {
    vec2 field = phaseFieldSample(p);
    vec2 dir = vec2(uPeakKx, uPeakKz) / max(1e-6, uPeakK);
    float megaH = uMegaOn > 0.5 ? megaAt(p, dir).x : 0.0;
    depth = max(0.3, field.x) + megaH;
    ratio = 1.0; shoal = 1.0; shoalRaw = 1.0; breakMask = 0.0; skew = 0.0; delay = 0.0;
    if (uDepthResponse > 0.5) {
      float x0 = max(1e-4, uPeakK * depth);
      ratio = clamp(1.0 / sqrt(tanh(x0)), 0.65, 4.5);
      vec2 fo = p - uFocusCenter;
      float fs = dot(fo, dir);
      float fc = -fo.x * dir.y + fo.y * dir.x;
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
    chopScale = pow(max(1.0, shoal * ratio), -0.75);
  }

  // BreakerProbe.fieldAt. Returns height and horizontal displacement in
  // (h, hx, hz) and the swell's state in the out parameters.
  vec3 fieldAt(vec2 p, out float envelope, out float skewS, out float fpRaw, out float peakArg,
               out float ratio, out float shoal, out float shoalRaw, out float depth, out float breakMask) {
    float skew; float delay; float chopScale;
    depthState(p, depth, ratio, shoal, shoalRaw, breakMask, skew, delay, chopScale);
    vec2 dir = vec2(uPeakKx, uPeakKz) / max(1e-6, uPeakK);
    vec2 g = (ratio - 1.0) * dir;
    float q = uChop * chopScale;
    float h = 0.0; vec2 hor = vec2(0.0); vec2 sl = vec2(0.0);
    float swellH = 0.0; vec2 swellSlope = vec2(0.0);
    for (int i = 0; i < MAX_WAVES; i++) {
      if (i >= uWaveCount) break;
      vec4 w = uWaves[i];
      float kMag = length(w.xy);
      float swellOn = i < uSwellCount ? 1.0 : 0.0;
      vec2 kL = w.xy + kMag * g * swellOn;
      float arg = w.x * p.x + w.y * p.y + kMag * delay * swellOn + w.w;
      float s = sin(arg);
      float c = cos(arg);
      float a = w.z * mix(min(shoal, 1.0), shoal, swellOn);
      h += a * s;
      sl += a * kL * c;
      hor += a * q * (w.xy / max(kMag, 1e-8)) * c;
      if (i < uSwellCount) { swellH = h; swellSlope = sl; }
    }
    float kLocal = uPeakK * ratio;
    float slopeAlong = dot(swellSlope, dir) / max(1e-6, kLocal);
    envelope = length(vec2(swellH, slopeAlong));
    float hsLocal = max(0.05, uHs * shoal);
    skewS = 0.0;
    if (skew > 0.0) {
      float A = sqrt(max(0.0004, swellH * swellH + slopeAlong * slopeAlong));
      skewS = min(0.95, skew * smoothstep(0.25, 0.7, (2.0 * A) / hsLocal));
      if (skewS > 1e-3) {
        float sn = swellH / A;
        float cs = slopeAlong / A;
        h += (A / skewS) * atan(skewS * sn, 1.0 + skewS * cs) - swellH;
      } else {
        skewS = 0.0;
      }
    }
    fpRaw = atan(-slopeAlong, swellH);
    peakArg = uPeakKx * p.x + uPeakKz * p.y + uPeakK * delay + uPeakPhase;
    float lipSin = sin(peakArg - 0.55);
    float lipAmp = breakMask * uBreakerLip * uHs * shoal * (1.0 - skewS);
    h += lipAmp * max(0.0, lipSin) * max(0.0, lipSin);
    if (uMegaOn > 0.5) h += megaAt(p, dir).x;
    return vec3(h, hor);
  }

  // A point on the face: the surface at parameter distance sq along the column.
  vec3 faceAt(vec2 B, vec2 S, float sq) {
    float e; float sk; float fp; float pa; float r; float sh; float sr; float d; float bm;
    vec2 p = B + S * sq;
    vec3 g = fieldAt(p, e, sk, fp, pa, r, sh, sr, d, bm);
    return vec3(p.x + g.y, g.x, p.y + g.z);
  }

  void main() {
    int j = int(gl_FragCoord.x);
    int row = int(gl_FragCoord.y);
    int slot = row / ${BREAKER_FIELDS};
    int field = row - slot * ${BREAKER_FIELDS};
    vec2 S = vec2(uPeakKx, uPeakKz) / max(1e-6, uPeakK);
    vec2 C = vec2(-S.y, S.x);
    float n = uBrkWindow.z + float(slot);
    vec2 B = C * (uBrkWindow.x + float(j) * uBrkWindow.y);
    float k0 = uPeakK;

    float env; float skewS; float fpRaw; float peakArg; float ratio; float shoal; float shoalRaw; float depth; float breakMask;
    float dd; float dr; float dsh; float dsr; float dbm; float dsk; float delay; float dcs;
    float s = 0.0;
    for (int it = 0; it < 2; it++) {
      depthState(B + S * s, dd, dr, dsh, dsr, dbm, dsk, delay, dcs);
      float arg0 = uPeakKx * B.x + uPeakKz * B.y + uPeakPhase;
      s = (PI * 0.5 + TAU * n - arg0 - k0 * delay) / k0;
    }
    vec3 f;
    bool ok = false;
    for (int it = 0; it < 5; it++) {
      f = fieldAt(B + S * s, env, skewS, fpRaw, peakArg, ratio, shoal, shoalRaw, depth, breakMask);
      float ref = peakArg - PI * 0.5;
      float fpU = ref + wrapPi(fpRaw - ref);
      float err = fpU - (asin(skewS) + TAU * n);
      float kEff = k0 * ratio;
      float lim = PI / (2.0 * kEff);
      s += clamp(-err / kEff, -lim, lim);
      if (abs(err) < 0.01) { ok = true; break; }
    }
    if (!ok) f = fieldAt(B + S * s, env, skewS, fpRaw, peakArg, ratio, shoal, shoalRaw, depth, breakMask);
    vec2 p = B + S * s;
    vec3 crest = vec3(p.x + f.y, f.x, p.y + f.z);
    float unbroken = 2.0 * env * (shoalRaw / max(1e-3, shoal));
    float dep = max(0.3, depth);
    float hr = unbroken / dep;
    float kEff = k0 * ratio;
    float phaseSpeed = uPeakPhaseSpeed / ratio;
    float front = (PI - 2.0 * asin(skewS)) / kEff;
    vec3 foot = faceAt(B, S, s + front * 0.85);
    vec3 upP = faceAt(B, S, s + front * 0.3);
    vec3 landP = faceAt(B, S, s + front * uBrkCfg3.x);
    float H = max(0.0, crest.y - foot.y);
    vec2 up = vec2(dot(upP.xz - crest.xz, S), upP.y - crest.y);
    vec2 land = vec2(dot(landP.xz - crest.xz, S), landP.y - crest.y);

    float thr = uBrkCfg.x;
    float onsetDist = 0.0;
    if (hr > thr) {
      float stepL = 4.0;
      float sr0 = max(1e-3, shoalRaw);
      onsetDist = 30.0 * stepL;
      float rPrev = hr;
      for (int i = 1; i <= 30; i++) {
        vec2 qp = p - S * stepL * float(i);
        float qd; float qr; float qs; float qsr; float qbm; float qsk; float qdl; float qcs;
        depthState(qp, qd, qr, qs, qsr, qbm, qsk, qdl, qcs);
        float r = (unbroken * (qsr / sr0)) / max(0.3, qd);
        if (r < thr) {
          float t = (rPrev - thr) / max(1e-6, rPrev - r);
          onsetDist = stepL * (float(i - 1) + clamp(t, 0.0, 1.0));
          break;
        }
        rPrev = r;
      }
    }
    float fall = sqrt(2.0 * max(1.0, H) / 9.81);
    float stage = hr > thr ? onsetDist / max(1.0, phaseSpeed * fall * uBrkCfg.w) : 0.0;
    float e = 8.0;
    float gx = (phaseFieldSample(p - vec2(e, 0.0)).x - phaseFieldSample(p + vec2(e, 0.0)).x) / (2.0 * e);
    float gz = (phaseFieldSample(p - vec2(0.0, e)).x - phaseFieldSample(p + vec2(0.0, e)).x) / (2.0 * e);
    float xi = length(vec2(gx, gz)) / sqrt(max(0.01, uHs / max(1.0, uPeakWavelength)));
    float plunge = smoothstep(uBrkCfg.y, uBrkCfg.z, xi);
    float fadeIn = smoothstep(0.0, 0.08, stage);
    float fadeOut = 1.0 - smoothstep(1.6, 2.5, stage);
    float sizeOk = smoothstep(uBrkCfg2.z, uBrkCfg2.z * 2.0, H);
    float amp = uBrkCfg2.w * fadeIn * fadeOut * sizeOk * breakMask;
    if (!ok) amp = 0.0;
    // Fade out toward the edge of the window around the camera (the CPU
    // probe skips this: it only ever looks near the dolphin).
    vec2 dv = crest.xz - uBrkView.xy;
    amp *= (1.0 - smoothstep(uBrkView.z * 0.7, uBrkView.z, abs(dot(dv, S))))
      * (1.0 - smoothstep(uBrkView.w * 0.75, uBrkView.w, abs(dot(dv, C))));
    // lipRadii()
    float sT = sin(${BREAKER_THETA.toFixed(4)});
    float cT = 1.0 - cos(${BREAKER_THETA.toFixed(4)});
    float b = max(0.3 * H, -land.y) / cT;
    float a = max(0.3 * H, land.x) / sT;
    float cu = 1.0 + up.y / max(0.01, b);
    if (cu > -1.0 && cu < 1.0) {
      float su = sqrt(1.0 - cu * cu);
      a = max(a, (max(0.0, up.x) + 0.12 * H) / max(0.25, su));
    }
    float reach = mix(0.35, 1.0, plunge) * uBrkCfg2.x;
    a *= reach;
    b *= reach;

    if (field == 0) gl_FragColor = vec4(crest, amp);
    else if (field == 1) gl_FragColor = vec4(foot, stage);
    else if (field == 2) gl_FragColor = vec4(a, b, plunge, H);
    else {
      // Where the tube's back wall meets the face: the face at join * H
      // below the crest (bisection down the front), and its slope there.
      float lo = 0.15;
      float hi = 0.85;
      float yT = crest.y - uBrkCfg3.y * H;
      for (int it = 0; it < 8; it++) {
        float mid = 0.5 * (lo + hi);
        if (faceAt(B, S, s + front * mid).y > yT) lo = mid; else hi = mid;
      }
      float fj = 0.5 * (lo + hi);
      vec3 jp = faceAt(B, S, s + front * fj);
      vec3 ja = faceAt(B, S, s + front * (fj - 0.02));
      vec3 jb = faceAt(B, S, s + front * (fj + 0.02));
      float slope = (jb.y - ja.y) / max(1e-3, dot(jb.xz - ja.xz, S));
      gl_FragColor = vec4(dot(jp.xz - crest.xz, S), jp.y - crest.y, slope, 0.0);
    }
  }
`;

// Taper pass: a lip grows in over BREAKER_TAPER columns from a neighbour
// that has none (or whose crest is another one), so it thins out at its
// shoulders instead of ending in a cut. Copies everything else.
const taperFragmentShader = /* glsl */ `
  precision highp float;
  uniform sampler2D uBrkRaw;
  uniform float uPeakKx;
  uniform float uPeakKz;
  uniform float uPeakK;
  bool sameCrest(vec4 a, vec4 b, vec2 S) {
    return abs(dot(b.xz - a.xz, S)) <= 6.0 && abs(b.y - a.y) <= 6.0;
  }
  void main() {
    ivec2 ij = ivec2(gl_FragCoord.xy);
    vec4 v = texelFetch(uBrkRaw, ij, 0);
    int slot = ij.y / ${BREAKER_FIELDS};
    int r0 = slot * ${BREAKER_FIELDS};
    vec4 c0 = texelFetch(uBrkRaw, ivec2(ij.x, r0), 0);
    if (c0.w <= 0.0) { gl_FragColor = v; return; }
    vec2 S = vec2(uPeakKx, uPeakKz) / max(1e-6, uPeakK);
    // Each column is worked out on its own, so neighbours 2 m apart can
    // disagree on the lip's reach, height or stage by a metre or more: the
    // sheet showed those as creases running down the curl. Smooth every
    // field over the columns of the same crest within ${BREAKER_SMOOTH} on
    // either side.
    vec4 acc = v * ${BREAKER_SMOOTH + 1}.0;
    float wsum = ${BREAKER_SMOOTH + 1}.0;
    for (int d = 1; d <= ${BREAKER_SMOOTH}; d++) {
      for (int sg = -1; sg <= 1; sg += 2) {
        int jn = ij.x + sg * d;
        if (jn < 0 || jn >= ${BREAKER_COLUMNS}) continue;
        vec4 n0 = texelFetch(uBrkRaw, ivec2(jn, r0), 0);
        if (n0.w <= 0.0 || !sameCrest(c0, n0, S)) continue;
        float w = float(${BREAKER_SMOOTH + 1} - d);
        acc += texelFetch(uBrkRaw, ivec2(jn, ij.y), 0) * w;
        wsum += w;
      }
    }
    vec4 sm = acc / wsum;
    // Crest and foot are positions: smooth them along the travel direction
    // only, so a column stays on its own line across the crest.
    if (ij.y - r0 <= 1) sm.xz = v.xz + S * dot(sm.xz - v.xz, S);
    if (ij.y == r0) {
      // A lip grows in over BREAKER_TAPER columns from a neighbour that has
      // none (or belongs to another crest), so it narrows to nothing at its
      // shoulders instead of ending in a cut.
      float amp = c0.w;
      for (int d = 1; d <= ${BREAKER_TAPER}; d++) {
        for (int sg = -1; sg <= 1; sg += 2) {
          int jn = ij.x + sg * d;
          if (jn < 0 || jn >= ${BREAKER_COLUMNS}) continue;
          vec4 nb = texelFetch(uBrkRaw, ivec2(jn, ij.y), 0);
          float an = nb.w;
          if (!sameCrest(c0, nb, S)) an = 0.0;
          amp = min(amp, an + float(d) / ${BREAKER_TAPER}.0);
        }
      }
      sm.w = amp;
    }
    gl_FragColor = sm;
  }
`;

// The lip sheet. One vertex per (column, row, slot); rows run from the crest
// out along the outside of the curl to the tip, then back along its inside.
function lipVertexShader(rows) {
  const mo = (rows - 1) / 2;
  return /* glsl */ `
  precision highp float;
  uniform sampler2D uBrkCols;
  uniform vec4 uBrkWindow; // c0, spacing, nBase, unused
  uniform vec4 uBrkCfg2;   // size, thickness, minHeight, enabled
  uniform vec4 uBrkCfg3;   // land, join
  uniform float uBrkOn;
  uniform vec4 uRoller;
  uniform float uPeakKx;
  uniform float uPeakKz;
  uniform float uPeakK;
  uniform vec2 uCenter;
  uniform float uTime;
  uniform float uMaxCrest;

  varying vec3 vWorld;
  varying vec3 vNormalW;
  varying float vWaveHeight;
  varying float vCrest;
  varying float vJacobian;
  varying float vDistance;
  varying vec2 vSlope;
  varying float vBreak;
  varying float vBreakZone;
  varying vec2 vFacePhaseCS;
  varying vec2 vCapSlope;
  varying float vShoal;
  varying float vDepth;
  varying float vPeakCrest;
  varying float vXi;
  varying float vSolverFoam;
  varying float vFoamField;
  varying vec4 vLip;
  varying vec2 vLipUV;
  varying float vLipUnroll;
  varying float vLipRoot;
  varying float vLipTear;
  varying vec2 vTube;
  varying vec4 vUnroll;
  varying vec3 vRoller;
  varying vec2 vFoamSim;
  varying vec2 vDetail;

  const float MO = ${mo.toFixed(1)};

  vec2 gS;

  ${breakerShapeGLSL}
  ${surfaceDetailGLSL}

  // The sheet at row m: rows run from the crest along the outside of the
  // curl to the tip and back along its inside. Returns the point and, in
  // side, +1 on the outside, -1 inside, with that side's normal (in the
  // travel/up plane) in nOut.
  vec3 lipPoint(BrkCol c, float m, out vec2 nOut, out float tau, out float side) {
    BrkShape s = brkShape(c);
    side = m <= MO ? 1.0 : -1.0;
    tau = m <= MO ? m / MO : (2.0 * MO - m) / MO;
    vec2 q = brkSheet(s, s.tipA * tau, side, nOut);
    return c.crest + vec3(gS.x * q.x, q.y, gS.y * q.x);
  }

  void main() {
    gS = vec2(uPeakKx, uPeakKz) / max(1e-6, uPeakK);
    int j = int(position.x + 0.5);
    float m = position.y;
    int slot = int(position.z + 0.5);
    BrkCol c = brkFetch(j, slot);
    // Most columns have no lip: skip the neighbours for those.
    BrkCol cl = c;
    BrkCol cr = c;
    float jump = 0.0;
    if (c.amp >= 0.002) {
      cl = brkFetch(j - 1, slot);
      cr = brkFetch(j + 1, slot);
      // A neighbour whose crest is far off is another crest (or none):
      // fold the sheet away there so it never spans the gap.
      jump = max(abs(dot(c.crest.xz - cl.crest.xz, gS)), abs(dot(c.crest.xz - cr.crest.xz, gS)));
      jump = max(jump, max(abs(c.crest.y - cl.crest.y), abs(c.crest.y - cr.crest.y)));
      if (jump > 6.0) c.amp = 0.0;
    }

    vLip = vec4(0.0);
    vLipUV = vec2(0.0);
    vTube = vec2(0.0);
    vRoller = vec3(0.0);
    vFoamSim = vec2(0.0);
    vDetail = vec2(0.0, 1.0);
    vLipUnroll = 0.0;
    vLipRoot = 0.0;
    vLipTear = 0.0;
    vUnroll = vec4(0.0);
    vBreak = 0.0;
    vBreakZone = 0.0;
    vFacePhaseCS = vec2(1.0, 0.0);
    vCapSlope = vec2(0.0);
    vShoal = 1.0;
    vDepth = 24.0;
    vPeakCrest = 1.0;
    vXi = 0.0;
    vSolverFoam = 0.0;
    vFoamField = 0.0;
    // Crest-thin glow comes from vLip.y instead (thin far from the root).
    vCrest = 0.35;
    vJacobian = 1.0;
    vSlope = vec2(0.0);

    if (c.amp < 0.002 || c.H < 0.5) {
      // Collapsed: every vertex of the column on its crest, so its triangles
      // have no area and draw nothing.
      vWorld = c.crest;
      vNormalW = vec3(0.0, 1.0, 0.0);
      vWaveHeight = c.crest.y;
      vDistance = length(c.crest.xz - uCenter);
      gl_Position = projectionMatrix * viewMatrix * vec4(c.crest, 1.0);
      return;
    }
    if (jump > 6.0) { cl = c; cr = c; }
    if (cl.amp < 0.002) cl = c;
    if (cr.amp < 0.002) cr = c;

    vec2 nArc; float tau; float side;
    vec3 P = lipPoint(c, m, nArc, tau, side);
    vec2 nd; float td; float sd;
    vec3 Pm0 = lipPoint(c, max(0.0, m - 0.5), nd, td, sd);
    vec3 Pm1 = lipPoint(c, min(2.0 * MO, m + 0.5), nd, td, sd);
    vec3 Pl = lipPoint(cl, m, nd, td, sd);
    vec3 Pr = lipPoint(cr, m, nd, td, sd);
    vec3 dm = Pm1 - Pm0;
    vec3 dj = Pr - Pl;
    vec3 ref = vec3(gS.x * nArc.x, nArc.y, gS.y * nArc.x);
    vec3 n = cross(dj, dm);
    if (dot(n, ref) < 0.0) n = -n;
    n = length(n) > 1e-6 ? normalize(n) : ref;

    float throwF = clamp(c.stage, 0.0, 1.0);
    // A lip stays clear water until it lands; the impact tears it up and
    // the whole crashing section turns to whitewater within moments.
    float collapse = smoothstep(0.96, 1.18, c.stage);
    // Foam: the tumbling tip, the feathered crest it left, and all of it as
    // the tube collapses. Spilling breakers are white almost at once.
    float tipFoam = smoothstep(0.6, 1.0, tau) * (0.4 + 0.6 * throwF);
    float rootFoam = (1.0 - smoothstep(0.0, 0.18, tau)) * 0.35 * (side > 0.0 ? 1.0 : 0.3);
    // As the lip comes down toward the water it is already being torn up
    // from its leading edge back, so the section about to land whitens.
    float approach = smoothstep(0.6, 1.0, c.stage) * smoothstep(0.15, 0.8, tau) * 0.8;
    float spill = 1.0 - c.plunge;
    // A storm sea's wave carries foam streaks up its face and over the
    // lip from the breaking that came before (torn into lace by the
    // pattern in the sea's shader).
    float storm = 0.3;
    float foam = clamp(max(max(max(tipFoam, rootFoam), collapse), approach) + spill * spill * 0.6 + storm, 0.0, 1.0);
    // Thin water glows: the curtain far from the root, inside and out.
    float glow = smoothstep(0.15, 0.7, tau) * (1.0 - collapse) * (0.5 + 0.5 * c.plunge);

    // At its root the sheet grows out of the sea, which carries the wind
    // chop (detail.js) that the columns leave out: lay the same chop on
    // the root so the two meet without a step, fading it out up the curl.
    {
      // (Only outside: on the inside the sea's face is stood up into the
      // tube's wall, which carries none where it meets the ceiling.)
      float rootW = side > 0.0 ? 1.0 - smoothstep(0.0, 0.3, tau) : 0.0;
      if (rootW > 0.0) {
        vec3 chs; vec2 cdisp; vec3 cgrad;
        float fade = 1.0 - smoothstep(uChopCfg.z * 0.5, uChopCfg.z, length(P.xz - uCenter));
        chopAt(P.xz, fade, chs, cdisp, cgrad);
        P += vec3(cdisp.x, chs.x, cdisp.y) * rootW;
        n = normalize(n + vec3(-chs.y, 0.0, -chs.z) * rootW);
      }
    }

    vWorld = P;
    vNormalW = n;
    vWaveHeight = P.y;
    vDistance = length(P.xz - uCenter);
    // The water under a breaking crest is about its height deep.
    vDepth = c.H * 1.3;
    vXi = mix(0.5, 2.8, c.plunge);
    BrkShape bs = brkShape(c);
    float arcLen = max(1.0, (c.a + c.b) * 0.5 * c.amp * bs.tipA);
    // On the inside of the curl the ceiling runs into the tube's back wall
    // (the sea's face stood up, brkWall) at angle aQ: toward there the lip's
    // own shading hands over to the sea's, and both get the same shade of
    // the curl overhead, so the two read as one surface of water.
    float lipness = 1.0;
    float aQ = brkAttachAngle(bs);
    float tauQ = bs.tipA > 1e-4 ? aQ / bs.tipA : 0.0;
    if (side < 0.0) lipness = smoothstep(tauQ, tauQ + 0.3, tau);
    // On the outside, the root is the back of the wave: there too the
    // sheet takes the sea's shading, so the crest has no line along it.
    if (side > 0.0) lipness = smoothstep(0.02, 0.25, tau);
    {
      // The sea's own values where the sheet joins it (the crest outside,
      // the wall's top inside; shaders.js blends the wall's to these), for
      // the shading the sheet shares with the sea at its root.
      float pitching = smoothstep(0.1, 0.5, c.stage) * (1.0 - smoothstep(1.2, 2.0, c.stage));
      float below = smoothstep(0.5, 3.0, c.crest.y - P.y);
      vTube = vec2(below * c.amp * pitching * c.plunge, c.amp * (1.0 - smoothstep(0.9, 1.6, c.stage)));
      vTube *= 1.0 - lipness;
      vUnroll = vec4(0.0, 1.0, 0.5 * c.H, 0.0);
      vDetail = vec2(0.0, gustAt(P.xz));
      if (side < 0.0) vFacePhaseCS = vec2(cos(BRK_JOIN_PHASE), sin(BRK_JOIN_PHASE));
    }
    vLip = vec4(lipness, glow * lipness, foam * lipness, side);
    // Where the lip's foam is lit as a churned heap (the fragment's
    // rollerWW): outside, as it whitens; inside the tube, only once it has
    // landed, and at the torn tip. The inside of a curl still pitching is
    // clear green water, and a heap lit as if it faced the sky turned into
    // dark grey flecks all over its curtain.
    // (In .y: the sea's own roller values, .x and .z, stay zero on it.)
    vRoller = vec3(0.0, side > 0.0 ? 1.0 : max(collapse, smoothstep(0.75, 1.0, tau)), 0.0);
    // The sheet is the crest's water thrown forward: it keeps the crest's
    // shade all the way to the tip (the sea's own height where it hands
    // over at the back wall).
    vCrest = mix(clamp(P.y / max(0.25, uMaxCrest), -1.0, 1.0), clamp(c.crest.y / max(0.25, uMaxCrest), -1.0, 1.0), lipness);
    // Along the crest in world metres (the window's columns are snapped to
    // their spacing, so the foam does not slide as the camera moves).
    vLipUV = vec2(uBrkWindow.x + float(j) * uBrkWindow.y, (side > 0.0 ? tau : 2.0 - tau) * arcLen);
    // Unrolled: arc length from where the sheet joins the sea (the crest
    // outside, the back wall's top inside) minus the ground it covers
    // along the travel direction, so the patterns laid by it run on from
    // the sea's without a step and are not smeared down the curtain.
    {
      float xP = dot(P.xz - c.crest.xz, gS);
      // (The arc's true length: near the root a flat lip's arc runs
      // twice as far per radian as near the tip, and a pattern laid by an
      // even share of it was squeezed there against the sea's.)
      if (side > 0.0) {
        vLipUnroll = brkArcLen(bs, 0.0, tau * bs.tipA) - xP;
      } else {
        // Inside, it runs on from the tube's wall at Q (brkWallU), so the
        // ceiling's patterns carry on from the wall's without a step.
        BrkWall bw = brkWall(c, bs);
        vLipUnroll = brkWallU(bw, 0.0) - brkArcLen(bs, aQ, tau * bs.tipA) - xP;
      }
    }
    // On the sheet this carries how far along the curl a point is (0 at the
    // root, 1 at the tip), which tears the tip into tongues.
    vLipRoot = tau;
    // How deep the tip is torn: not while the lip is young, and less once
    // it is down inside the crash. Kept apart from tau, and eased over a
    // wide range of stages, so that neighbouring columns at different
    // stages never show a step in the edge.
    vLipTear = smoothstep(0.3, 0.7, throwF) * (1.0 - 0.6 * smoothstep(1.0, 1.8, c.stage));
    gl_Position = projectionMatrix * viewMatrix * vec4(P, 1.0);
  }
`;
}

export class BreakerLips {
  constructor(renderer, ocean) {
    this.renderer = renderer;
    this.ocean = ocean;
    this.wave = ocean.water;
    this.probe = new BreakerProbe(this.wave);
    const NC = BREAKER_COLUMNS;
    const rowsTex = BREAKER_SLOTS * BREAKER_FIELDS;
    this.target = new THREE.WebGLRenderTarget(NC, rowsTex, {
      type: THREE.FloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    this.target.texture.colorSpace = THREE.NoColorSpace;
    // The columns after the taper pass: what the lips and the sea read.
    this.tapered = this.target.clone();
    this.tapered.texture.colorSpace = THREE.NoColorSpace;
    const u = ocean.uniforms;
    this.uniforms = {
      uBrkWindow: { value: new THREE.Vector4(0, BREAKER_SPACING, 0, 0) },
      uBrkCfg: { value: new THREE.Vector4() },
      uBrkCfg2: { value: new THREE.Vector4() },
      uBrkCfg3: { value: new THREE.Vector4() },
      uBrkView: { value: new THREE.Vector4(0, 0, 650, 380) },
      uBrkCols: { value: this.tapered.texture },
      uPeakPhaseSpeed: { value: 1 },
      uBrkOn: { value: 0 },
    };
    // The sea's own shader reads the columns too (the shade under a curl).
    Object.assign(ocean.uniforms, this.uniforms);
    const colUniforms = {};
    for (const k of [
      "uWaveCount", "uSwellCount", "uWaves", "uChop", "uPhaseField", "uPhaseFieldSize", "uBathyExtent",
      "uDepthResponse", "uPeakK", "uShoalRef", "uShoalStrength", "uFocusCenter", "uFocusGain",
      "uFocusCross", "uFocusReach", "uBreakRatio", "uBreakFloor", "uBreakSoftness", "uHs", "uPeakKx",
      "uPeakKz", "uPeakPhase", "uBreakerLip", "uFaceSkew", "uMegaOn", "uMegaA", "uMegaB", "uPeakWavelength",
    ]) colUniforms[k] = u[k];
    Object.assign(colUniforms, this.uniforms);
    this.columnMaterial = new THREE.ShaderMaterial({
      uniforms: colUniforms,
      vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }",
      fragmentShader: columnFragmentShader,
      depthTest: false,
      depthWrite: false,
    });
    const quad = new THREE.BufferGeometry();
    quad.setAttribute("position", new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.columnMesh = new THREE.Mesh(quad, this.columnMaterial);
    this.columnMesh.frustumCulled = false;
    this.columnScene = new THREE.Scene();
    this.columnScene.add(this.columnMesh);
    this.columnCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.taperMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uBrkRaw: { value: this.target.texture },
        uPeakKx: u.uPeakKx,
        uPeakKz: u.uPeakKz,
        uPeakK: u.uPeakK,
      },
      vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }",
      fragmentShader: taperFragmentShader,
      depthTest: false,
      depthWrite: false,
    });
    const taperMesh = new THREE.Mesh(quad, this.taperMaterial);
    taperMesh.frustumCulled = false;
    this.taperScene = new THREE.Scene();
    this.taperScene.add(taperMesh);

    // The sheet, drawn with the sea's own fragment shader.
    const rows = BREAKER_ROWS + 1;
    this.rows = rows;
    const pos = new Float32Array(NC * rows * BREAKER_SLOTS * 3);
    const index = [];
    let v = 0;
    for (let k = 0; k < BREAKER_SLOTS; k++) {
      const base = k * NC * rows;
      for (let j = 0; j < NC; j++) {
        for (let m = 0; m < rows; m++) {
          pos[v++] = j;
          pos[v++] = m;
          pos[v++] = k;
        }
      }
      for (let j = 0; j < NC - 1; j++) {
        for (let m = 0; m < rows - 1; m++) {
          const a = base + j * rows + m;
          const b = a + 1;
          const c = a + rows;
          const d = c + 1;
          index.push(a, b, c, b, d, c);
        }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setIndex(index);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    const lipUniforms = Object.assign({}, u, this.uniforms);
    this.material = new THREE.ShaderMaterial({
      uniforms: lipUniforms,
      side: THREE.DoubleSide,
      vertexShader: lipVertexShader(rows),
      fragmentShader: "#define LIP_SURFACE\n" + ocean.material.fragmentShader,
      depthWrite: true,
      fog: false,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
    const viewport = new THREE.Vector4();
    this.mesh.onBeforeRender = (r) => {
      r.getCurrentViewport(viewport);
      u.uViewport.value.set(viewport.z, viewport.w);
    };
    this.enabled = true;

    // A copy of the columns on the CPU, a few frames old, for the spray off
    // the lips (read back without stalling the GPU).
    this.cpu = new Float32Array(NC * rowsTex * 4);
    this.cpuReady = false;
    this.cpuTime = 0;
    this._reading = false;
    this._readFrame = 0;
    this._readBuf = new Float32Array(NC * rowsTex * 4);
    this._tip = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, stage: 0, amp: 0, H: 0, landX: 0, landY: 0, landZ: 0 };
  }

  _readBack() {
    const r = this.renderer;
    if (this._reading || !r.readRenderTargetPixelsAsync) return;
    if (++this._readFrame % 4 !== 0) return;
    this._reading = true;
    const t = this.wave.time;
    r.readRenderTargetPixelsAsync(this.tapered, 0, 0, this.tapered.width, this.tapered.height, this._readBuf)
      .then(() => {
        this.cpu.set(this._readBuf);
        this.cpuReady = true;
        this.cpuTime = t;
      })
      .catch(() => {})
      .finally(() => {
        this._reading = false;
      });
  }

  /**
   * A random point on the lip of a pitching or collapsing breaker near the
   * camera (from the CPU copy): its tip, the water's velocity there and
   * where it lands. Null when no lip is up.
   */
  randomLip(minAmp = 0.3) {
    if (!this.cpuReady) return null;
    const NC = BREAKER_COLUMNS;
    const W = this.wave;
    const Sx = W.peakDirX;
    const Sz = W.peakDirZ;
    const d = this.cpu;
    for (let attempt = 0; attempt < 12; attempt++) {
      const j = Math.floor(Math.random() * NC);
      const k = Math.floor(Math.random() * BREAKER_SLOTS);
      const i0 = (k * BREAKER_FIELDS * NC + j) * 4;
      const amp = d[i0 + 3];
      if (!(amp > minAmp)) continue;
      const i1 = ((k * BREAKER_FIELDS + 1) * NC + j) * 4;
      const i2 = ((k * BREAKER_FIELDS + 2) * NC + j) * 4;
      const stage = d[i1 + 3];
      if (stage < 0.25 || stage > 1.8) continue;
      const a = d[i2] * amp * (1 - 0.3 * clamp(stage - 1, 0, 1.5));
      const b = d[i2 + 1] * amp;
      const H = d[i2 + 3];
      const throwF = clamp(stage, 0, 1);
      const tipA = BREAKER_THETA * Math.pow(throwF, 0.8);
      // The crest has moved on since the copy was made.
      const speed = this.uniforms.uPeakPhaseSpeed.value / 1.4;
      const age = clamp(W.time - this.cpuTime, 0, 0.5);
      const ox = Sx * speed * age;
      const oz = Sz * speed * age;
      const tip = this._tip;
      const fx = a * Math.sin(tipA);
      const fy = -b * (1 - Math.cos(tipA));
      tip.x = d[i0] + Sx * fx + ox;
      tip.y = d[i0 + 1] + fy;
      tip.z = d[i0 + 2] + Sz * fx + oz;
      const fall = Math.sqrt(2 * 9.81 * Math.max(0, -fy));
      tip.vx = Sx * speed;
      tip.vz = Sz * speed;
      tip.vy = -fall;
      tip.stage = stage;
      tip.amp = amp;
      tip.H = H;
      tip.plunge = d[i2 + 2];
      return tip;
    }
    return null;
  }

  /** Window of columns and slots around the camera, then the column pass. */
  update(camera) {
    const cfg = breakerConfig();
    this.enabled = cfg.enabled;
    this.mesh.visible = cfg.enabled;
    this.uniforms.uBrkOn.value = cfg.enabled ? 1 : 0;
    if (!cfg.enabled) return;
    const W = this.wave;
    const Sx = W.peakDirX;
    const Sz = W.peakDirZ;
    const Cx = -Sz;
    const Cz = Sx;
    const cam = camera.position;
    const camC = cam.x * Cx + cam.z * Cz;
    const NC = BREAKER_COLUMNS;
    const c0 = Math.floor(camC / BREAKER_SPACING) * BREAKER_SPACING - (NC / 2) * BREAKER_SPACING;
    // Crest numbers: BREAKER_SLOTS of them centred on the camera, so the
    // slots always reach three local wavelengths either way.
    const st = W.depthState(cam.x, cam.z, this.probe._ds);
    const argCam = W.peakKx * cam.x + W.peakKz * cam.z + W.peakK * st.delay + W.peakPhaseNow;
    const nCam = (argCam - Math.PI / 2) / TAU;
    const nBase = Math.round(nCam - (BREAKER_SLOTS - 1) / 2);
    this.nBase = nBase;
    this.c0 = c0;
    const U = this.uniforms;
    U.uBrkWindow.value.set(c0, BREAKER_SPACING, nBase, 0);
    U.uBrkCfg.value.set(cfg.onset, cfg.plungeLow, cfg.plungeHigh, cfg.throwTime);
    U.uBrkCfg2.value.set(cfg.size, cfg.thickness, cfg.minHeight, 1);
    U.uBrkCfg3.value.set(cfg.land, cfg.join, 0, 0);
    U.uPeakPhaseSpeed.value = W.stats.peakPhaseSpeed;
    // Lips fade out toward the edge of what the slots and columns cover.
    const lamLocal = TAU / Math.max(1e-6, W.peakK * Math.max(1, st.ratio) * 1.1);
    const reach = Math.min(650, (BREAKER_SLOTS / 2 - 1) * lamLocal);
    U.uBrkView.value.set(cam.x, cam.z, reach, (NC / 2) * BREAKER_SPACING - 4);
    const r = this.renderer;
    const prev = r.getRenderTarget();
    r.setRenderTarget(this.target);
    r.render(this.columnScene, this.columnCamera);
    r.setRenderTarget(this.tapered);
    r.render(this.taperScene, this.columnCamera);
    r.setRenderTarget(prev);
    this._readBack();
  }
}
