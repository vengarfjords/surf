import { mulberry32, smoothstep } from "../utils.js";

// Surface detail the spectral swell is too coarse to carry, shared by the CPU
// (field.js) and the sea's vertex shader (surfaceDetailGLSL in shaders.js):
//
// - Chop: short, sharp-crested wind waves (about 7 to 25 m in a storm) as
//   real geometry, so the sea between the big crests is a lumpy, moving
//   surface instead of a smooth sheet with ripples painted on. Gerstner
//   waves with their own, gentler crest sharpening.
// - Gusts: the wind does not blow evenly. Patches of stronger wind, a few
//   hundred metres across and running downwind at gust speed, roughen the
//   chop, and the lulls between them lie smoother: the dark cat's paws and
//   pale slicks that keep a real sea from looking uniform.
// - Churn: broken water is turbulent. Inside a roller and in the bore it
//   leaves behind, the surface heaves in boils and lumps a few metres across
//   that well up, burst and are carried along with the water.
//
// Every phase is advanced here in double precision and handed to the GPU
// wrapped to [0, 2 pi), so both sides agree at any time.

export const CHOP_COUNT = 12;
export const CHURN_COUNT = 6;
const G = 9.81;
const TAU = Math.PI * 2;

const wrap = (a) => a - TAU * Math.floor(a / TAU);

export class SurfaceDetail {
  constructor() {
    this.kx = new Float64Array(CHOP_COUNT);
    this.kz = new Float64Array(CHOP_COUNT);
    this.k = new Float64Array(CHOP_COUNT);
    this.amp = new Float64Array(CHOP_COUNT);
    this.omega = new Float64Array(CHOP_COUNT);
    this.phase0 = new Float64Array(CHOP_COUNT);
    this.phase = new Float64Array(CHOP_COUNT);
    this.dirX = new Float64Array(CHOP_COUNT);
    this.dirZ = new Float64Array(CHOP_COUNT);
    this.ckx = new Float64Array(CHURN_COUNT);
    this.ckz = new Float64Array(CHURN_COUNT);
    this.cw = new Float64Array(CHURN_COUNT);
    this.comega = new Float64Array(CHURN_COUNT);
    this.cphase0 = new Float64Array(CHURN_COUNT);
    this.cphase = new Float64Array(CHURN_COUNT);
    this.gustPhase = new Float64Array(3);
    this.q = 0;
    this.on = false;
    this.windX = 1;
    this.windZ = 0;
    this.kMean = 0.5;
    this.churnSize = 0;
    this.churnMax = 0;
  }

  /** cfg: TUNING.water. peakDirX/Z: the swell's travel direction. */
  rebuild(cfg, peakDirX, peakDirZ, peakPhaseSpeed) {
    const rand = mulberry32(((cfg.seed >>> 0) ^ 0x9e3779b9) >>> 0);
    const wd = cfg.windSeaDirection ?? 0;
    this.windX = Math.cos(wd);
    this.windZ = Math.sin(wd);
    // The chop is the short end of the wind sea. A light sea's chop is
    // shorter than the mesh can draw, and the ripple normals carry it.
    const lamMax = Math.max(4, (cfg.windSeaWavelength ?? 20) * 0.34);
    const lamMin = Math.max(3, lamMax * 0.3);
    const fit = smoothstep(9, 18, lamMax) * Math.min(1, (cfg.windSeaHeight ?? 0) / 2.5);
    const sigma = (cfg.chopSlope ?? 0.15) * fit;
    this.on = cfg.surfaceChop !== false && sigma > 1e-4;
    // Each component's slope a k so that the set has rms slope sigma.
    const ak = sigma * Math.sqrt(2 / CHOP_COUNT);
    let sumAk = 0;
    for (let i = 0; i < CHOP_COUNT; i++) {
      const t = (i + rand()) / CHOP_COUNT;
      const lam = lamMin * Math.pow(lamMax / lamMin, t);
      const k = TAU / lam;
      // Short-crested: spread about the wind, wider for the shorter waves.
      const ang = wd + (rand() - 0.5) * (0.9 + 0.7 * (1 - t));
      this.k[i] = k;
      this.dirX[i] = Math.cos(ang);
      this.dirZ[i] = Math.sin(ang);
      this.kx[i] = k * this.dirX[i];
      this.kz[i] = k * this.dirZ[i];
      this.amp[i] = this.on ? ak / k : 0;
      this.omega[i] = Math.sqrt(G * k);
      this.phase0[i] = rand() * TAU;
      sumAk += ak;
    }
    this.kMean = TAU / Math.sqrt(lamMin * lamMax);
    // Crest sharpening of the chop on its own, kept small enough that with
    // the strongest gust (x1.7) on top of the swell's own it never loops.
    this.q = sumAk > 0 ? (cfg.chopSharpness ?? 0.3) / (1.7 * sumAk) : 0;

    // Churn: six boiling, drifting waves in scattered directions. Summed
    // they are a field of lumps with no visible direction or period.
    const lens = [9.5, 7.1, 5.3, 4.1, 3.2, 2.6];
    const boil = [0.55, 0.8, 1.05, 1.35, 1.7, 2.1];
    // Weighted toward the broader lumps (lambda^1.5), so the slopes stay
    // those of heaving water, not spikes.
    let wsum = 0;
    for (let i = 0; i < CHURN_COUNT; i++) wsum += Math.pow(lens[i], 1.5);
    const adv = (peakPhaseSpeed || 10) * 0.25;
    this.advX = peakDirX * adv;
    this.advZ = peakDirZ * adv;
    for (let i = 0; i < CHURN_COUNT; i++) {
      const ang = 0.7 + i * 2.39996 + (rand() - 0.5) * 0.5;
      const k = TAU / lens[i];
      this.ckx[i] = k * Math.cos(ang);
      this.ckz[i] = k * Math.sin(ang);
      // Normalised so the sum spans about -1..1.
      this.cw[i] = (Math.pow(lens[i], 1.5) / wsum) * 1.6;
      // Carried with the bore, and boiling in place.
      this.comega[i] = this.ckx[i] * this.advX + this.ckz[i] * this.advZ + boil[i];
      this.cphase0[i] = rand() * TAU;
    }
    this.churnSize = cfg.churnSize ?? 0.05;
    this.churnMax = cfg.churnMax ?? 0.6;
    this.churnOn = cfg.churn !== false;
    this.gustOn = cfg.gusts !== false;
    this.gustAmount = cfg.gustAmount ?? 0.55;
  }

  setTime(t) {
    for (let i = 0; i < CHOP_COUNT; i++) this.phase[i] = wrap(this.phase0[i] - this.omega[i] * t);
    for (let i = 0; i < CHURN_COUNT; i++) this.cphase[i] = wrap(this.cphase0[i] - this.comega[i] * t);
    // Gust cells run downwind at about 12 m/s and 9 m/s, and slowly change.
    this.gustPhase[0] = wrap(-0.017 * 12 * t + 1.3);
    this.gustPhase[1] = wrap(0.05 * t + 0.4);
    this.gustPhase[2] = wrap(-0.041 * 9 * t + 2.2);
  }

  /** Wind strength factor, 0.3..1.7, at a parameter-space point. */
  gustAt(x, z) {
    if (!this.gustOn) return 1;
    const s = x * this.windX + z * this.windZ;
    const c = -x * this.windZ + z * this.windX;
    const g1 = Math.sin(s * 0.017 + this.gustPhase[0]) * Math.sin(c * 0.023 + this.gustPhase[1]);
    const g2 = Math.sin(s * 0.041 + c * 0.019 + this.gustPhase[2]);
    const g = 1 + this.gustAmount * (g1 * 1.1 + g2 * 0.45);
    return Math.min(1.7, Math.max(0.3, g));
  }

  /**
   * Chop at parameter point (x, z): height, slope, horizontal displacement
   * gradients and the surface orbital velocity.
   */
  chopAt(x, z, out) {
    out.h = 0;
    out.dhdx = 0;
    out.dhdz = 0;
    out.dxdx = 0;
    out.dzdz = 0;
    out.dxdz = 0;
    out.vx = 0;
    out.vy = 0;
    out.vz = 0;
    out.gust = 1;
    if (!this.on) return out;
    const gust = this.gustAt(x, z);
    out.gust = gust;
    const q = this.q;
    for (let i = 0; i < CHOP_COUNT; i++) {
      const arg = this.kx[i] * x + this.kz[i] * z + this.phase[i];
      const s = Math.sin(arg);
      const c = Math.cos(arg);
      const a = this.amp[i] * gust;
      out.h += a * s;
      out.dhdx += a * this.kx[i] * c;
      out.dhdz += a * this.kz[i] * c;
      const ha = a * q;
      out.dxdx -= ha * this.kx[i] * this.kx[i] * s;
      out.dzdz -= ha * this.kz[i] * this.kz[i] * s;
      out.dxdz -= ha * this.kx[i] * this.kz[i] * s;
      const u = this.omega[i] * a * s;
      out.vx += u * this.dirX[i];
      out.vz += u * this.dirZ[i];
      out.vy -= this.omega[i] * a * c;
    }
    return out;
  }

  /** Churn pattern at (x, z): value about -1..1 and its gradient. */
  churnAt(x, z, out) {
    out.n = 0;
    out.dx = 0;
    out.dz = 0;
    for (let i = 0; i < CHURN_COUNT; i++) {
      const arg = this.ckx[i] * x + this.ckz[i] * z + this.cphase[i];
      const s = Math.sin(arg);
      const c = Math.cos(arg);
      out.n += this.cw[i] * s;
      out.dx += this.cw[i] * this.ckx[i] * c;
      out.dz += this.cw[i] * this.ckz[i] * c;
    }
    return out;
  }
}

/**
 * How much of the roller's churn a point carries (rollerAt computes beta, u
 * and the trail). Turbulence is strongest in the roller, and decays over the
 * back of the bore it leaves behind.
 */
export function churnWeight(beta, gate, phi, splash) {
  const u = (phi + 0.3) / 1.6;
  const zone = smoothstep(-0.1, 0.15, u) * (1 - smoothstep(0.95, 1.2, u));
  const trail = phi < -0.3 ? Math.exp((phi + 0.3) / 0.9) : 0;
  return Math.min(1, beta * gate * (zone + 0.75 * trail) + splash);
}
