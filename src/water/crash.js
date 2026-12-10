import * as THREE from "three";
import { TUNING } from "../config.js";
import { BREAKER_COLUMNS, BREAKER_FIELDS, BREAKER_SLOTS, breakerShapeGLSL } from "./shaders.js";
import { WHITEWATER_FRAG } from "./whitewater.js";

/**
 * The crash of a plunging lip. When the lip of a big wave lands it does not
 * leave a white patch on the water: it punches into the trough and the
 * water explodes back up. A billowing mass of whitewater, as tall as a third
 * of the wave, boils up and rolls forward ahead of the face. Spray is thrown
 * up out of it in plumes, some higher than the crest, and a veil of mist
 * hangs over the whole of it and drifts downwind.
 *
 * Drawn from the breaker columns (breaker.js) on the GPU, with no work on the
 * CPU: a fixed set of particles per column, each living a short cycle. Each
 * frame a particle finds the crest of its column whose lip has landed and
 * places itself relative to where that lip is coming down now, so the whole
 * crash travels with the wave. Its size and reach scale with the wave's
 * height, and it fades in as the lip lands and out as the tube collapses
 * into a bore.
 */

const PER_COLUMN = 24;

const VERT = /* glsl */ `
  precision highp float;
  attribute vec4 aSeed;
  attribute float aCol;
  uniform sampler2D uBrkCols;
  uniform vec4 uBrkWindow;
  uniform vec4 uBrkCfg2;
  uniform float uBrkOn;
  uniform vec4 uRoller;
  uniform sampler2D uFoamSrc;
  uniform vec4 uFoamSimView;
  uniform float uTime;
  uniform vec4 uWave;      // travel x, z, deep phase speed, peak k
  uniform vec4 uWWind;     // wind x, z, size scale, on
  uniform vec3 uCamPos;
  varying vec2 vCorner;
  varying float vAlpha;
  varying float vKind;
  varying float vSeed;
  varying float vDist;
  varying vec3 vRight;
  varying vec3 vUp;
  varying float vBottom;
  varying float vShade;

  ${breakerShapeGLSL}

  float hash11(float p) {
    p = fract(p * 0.1031);
    p *= p + 33.33;
    p *= p + p;
    return fract(p);
  }

  void hide() { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vAlpha = 0.0; }

  void main() {
    vCorner = position.xy;
    vSeed = aSeed.w;
    vShade = 1.0;
    if (uWWind.w < 0.5 || uBrkOn < 0.5) { hide(); return; }
    int j = int(aCol + 0.5);
    float T = mix(1.6, 3.6, aSeed.x);
    float tt = uTime / T + aSeed.y;
    float cyc = floor(tt);
    float age = tt - cyc;
    float h1 = hash11(cyc * 1.618 + aSeed.z * 917.0);
    float h2 = hash11(cyc * 2.414 + aSeed.w * 613.0 + 7.0);
    float h3 = hash11(cyc * 3.303 + aSeed.x * 211.0 + 3.0);
    float h4 = hash11(cyc * 5.119 + aSeed.y * 347.0 + 1.0);

    // The crest of this column whose lip has come down (if several, one at
    // random each cycle).
    int pick = -1;
    float best = -1.0;
    for (int k = 0; k < ${BREAKER_SLOTS}; k++) {
      vec4 t0 = texelFetch(uBrkCols, ivec2(j, k * ${BREAKER_FIELDS}), 0);
      if (t0.w < 0.12) continue;
      vec4 t1 = texelFetch(uBrkCols, ivec2(j, k * ${BREAKER_FIELDS} + 1), 0);
      if (t1.w < 0.25 || t1.w > 2.3) continue;
      float sc = hash11(float(k) * 7.7 + cyc * 1.3 + aSeed.z * 31.0);
      if (sc > best) { best = sc; pick = k; }
    }
    if (pick < 0) { hide(); return; }    BrkCol c = brkFetch(j, pick);
    float kindR = aSeed.w;
    bool feather = kindR >= 0.82;
    // Crash, from the impact on: its strength, and the phase of the crash
    // (stage past landing) that drives the splash-up cycles.
    float crash = smoothstep(0.92, 1.08, c.stage) * (1.0 - smoothstep(1.6, 2.3, c.stage))
      * smoothstep(0.12, 0.5, c.amp) * mix(0.35, 1.0, c.plunge);
    // Spray torn off the lip while it is in the air.
    float pitch = smoothstep(0.3, 0.6, c.stage) * (1.0 - smoothstep(1.0, 1.3, c.stage)) * smoothstep(0.2, 0.6, c.amp);
    // Spray and mist come out of the impact: none where the lip is still
    // in the air (a veil hanging in the trough before it lands read as
    // smoke). The section beside a crash gets the foam ball instead
    // (shaders.js), and the spray spreads along the crest from it.
    float crashS = smoothstep(0.95, 1.1, c.stage) * (1.0 - smoothstep(1.6, 2.3, c.stage))
      * smoothstep(0.12, 0.5, c.amp) * mix(0.35, 1.0, c.plunge);
    if ((feather ? pitch : (kindR < 0.45 ? crash : crashS)) < 0.01) { hide(); return; }

    vec2 S = uWave.xy;
    vec2 C = vec2(-S.y, S.x);
    float H = c.H * c.amp;
    // Where the lip comes down: the tip of the sheet at full throw (in
    // lab plunging breakers the jet lands 0.7 to 0.9 H ahead of the crest
    // and 0.6 to 0.8 H below it; the sheet's shape puts it there).
    BrkShape s = brkShape(c);
    vec2 nn;
    vec2 q = brkSheet(s, BRK_THETA, 1.0, nn);
    vec2 land = c.crest.xz + S * q.x;
    // The water there: the simulated surface where there is one, else the
    // face's foot.
    float surf = c.foot.y + 0.08 * H;
    vec2 uvL = (land - uFoamSimView.xy) / uFoamSimView.z + 0.5;
    if (uFoamSimView.w > 0.5 && uvL.x > 0.01 && uvL.x < 0.99 && uvL.y > 0.01 && uvL.y < 0.99) {
      surf = texture2D(uFoamSrc, uvL).a;
    }
    // Each column's share spreads a little along the crest (more for the
    // heap, which boils out sideways), so the crash has no hard edge.
    float lat = (h1 - 0.5) * (uBrkWindow.y * 1.3 + (kindR < 0.45 ? 0.35 : 0.2) * H);
    float ta = age * T;
    float cW = uWave.z;
    // The jet's impact throws up a splash-up, which falls and throws up
    // another, smaller one further ahead: about three cycles before the
    // crash settles into a rolling bore (Erinin et al.). As a lip peels
    // along the crest these pulses run along the wave with it.
    float u = clamp(c.stage - 1.0, 0.0, 1.4);
    float g1 = exp(-pow((u - 0.12) / 0.13, 2.0));
    float g2 = exp(-pow((u - 0.48) / 0.14, 2.0));
    float g3 = exp(-pow((u - 0.85) / 0.16, 2.0));
    float pulse = g1 + 0.65 * g2 + 0.4 * g3;
    float ahead = (0.1 * g1 + 0.35 * g2 + 0.6 * g3) / max(0.05, pulse) * H;
    float kind;
    float size;
    // Spray streams: drawn stretched along its flight, not as puffs.
    float stretch = 1.0;
    vec3 center;
    float life = smoothstep(0.0, 0.15, age) * (1.0 - smoothstep(0.6, 1.0, age));
    if (kindR < 0.45) {
      // The boiling mass: a heap of whitewater standing up from where the
      // lip lands, as tall as most of the wave in the first splash-up and
      // settling into a bore about a third of it, rolling forward.
      kind = 0.0;
      float along = ahead + (h2 - 0.35) * H * 0.8 + age * H * 0.15;
      float prof = exp(-pow((along - ahead) / (0.5 * H), 2.0));
      float heapH = H * (0.28 + 0.5 * pulse) * prof;
      float billow = sin(3.14159 * min(1.0, age * 1.2));
      float up = heapH * pow(h4, 0.7) * (0.6 + 0.4 * billow);
      size = H * mix(0.05, 0.14, h3 * h3) * (0.75 + 0.6 * age) * (0.8 + 0.4 * pulse) * uWWind.z;
      center = vec3(land.x + S.x * along + C.x * lat, surf + up, land.y + S.y * along + C.y * lat);
      vAlpha = life * crash * 0.95;
      vShade = clamp(up / max(1.0, heapH) * 0.75 + 0.3, 0.0, 1.0);
    } else if (kindR < 0.7) {
      // Plumes of spray thrown up out of the splash-ups, the first above
      // the crest, slowed by the air.
      kind = 1.0;
      float v0 = sqrt(2.0 * 9.81 * H * (0.45 + 0.85 * pulse)) * mix(0.35, 1.0, h3 * (0.5 + 0.5 * h4));
      float drag = 0.5;
      float ex = (1.0 - exp(-drag * ta)) / drag;
      float rise = max(0.0, v0 * ex - 9.81 * (ta - ex) / drag);
      float along = ahead + (h2 - 0.4) * H * 0.45 - cW * 0.2 * ex;
      size = H * mix(0.03, 0.08, h2) * (1.0 + 2.5 * age) * uWWind.z;
      center = vec3(land.x + S.x * along + C.x * lat, surf + 0.5 + rise, land.y + S.y * along + C.y * lat);
      center.xz += uWWind.xy * 3.0 * ta;
      vAlpha = life * crashS * (0.3 + 0.3 * pulse);
      stretch = 1.8;
    } else if (!feather) {
      // Mist: a veil over the whole crash, drifting downwind.
      kind = 1.0;
      float along = ahead + (h2 - 0.45) * H * 1.1;
      size = H * mix(0.18, 0.35, h3) * (0.8 + 0.6 * age) * uWWind.z;
      center = vec3(land.x + S.x * along + C.x * lat, surf + H * (0.15 + 0.55 * h4) + 1.5 * ta, land.y + S.y * along + C.y * lat);
      center.xz += uWWind.xy * 4.0 * ta;
      vAlpha = life * crashS * 0.16;
    } else {
      // Feathering: spray torn off the top of the lip and off its leading
      // edge as it is thrown, blown on by the wind and falling.
      kind = 1.0;
      float tauF = h2 < 0.5 ? h2 * 0.3 : mix(0.75, 1.0, h2);
      vec2 qf = brkSheet(s, s.tipA * tauF, 1.0, nn);
      vec2 base = c.crest.xz + S * qf.x;
      float y0 = c.crest.y + qf.y;
      float up0 = mix(1.0, 4.0, h3);
      float rise = up0 * ta - 4.0 * ta * ta;
      size = H * mix(0.04, 0.08, h3) * (1.0 + 3.0 * age) * uWWind.z;
      center = vec3(base.x + C.x * lat, y0 + 0.4 + rise, base.y + C.y * lat);
      center.xz += (uWWind.xy * 4.0 + S * cW * 0.15) * ta;
      vAlpha = life * pitch * 0.09;
      // Off the top it never falls back through the sheet into the tube:
      // it fades out before its lower edge sinks past the curl's ceiling.
      // (Falling inside, a sprite metres across was cut off by the tube's
      // wall and ceiling into a flat, hard-edged pane hanging in the barrel.)
      float xr = dot(center.xz - c.crest.xz, S);
      if (h2 < 0.5 && xr > -2.0 && xr < s.a * sin(min(s.tipA, 1.5708))) {
        float alT = min(asin(clamp(xr / s.a, 0.0, 1.0)), s.tipA);
        float yIn = c.crest.y + brkSheet(s, alT, -1.0, nn).y;
        vAlpha *= smoothstep(0.0, 1.0, center.y - 0.8 * size - yIn);
      }
    }

    vKind = kind;
    vDist = length(center - uCamPos);
    vAlpha *= (kind < 0.5 ? smoothstep(3.0, 10.0, vDist) : smoothstep(6.0, 20.0, vDist));
    vAlpha *= 1.0 - smoothstep(520.0, 700.0, vDist);
    if (vAlpha < 0.004) { hide(); return; }
    float ang = stretch > 1.0 ? (aSeed.y - 0.5) * 0.3 : aSeed.y * 6.2831853 + age * (aSeed.x - 0.5) * 1.5;
    vec2 cr = vec2(cos(ang), sin(ang));
    vec2 p2 = vec2(position.x * cr.x - position.y * cr.y, position.x * cr.y + position.y * cr.x);
    vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vRight = right * cr.x + up * cr.y;
    vUp = -right * cr.y + up * cr.x;
    vec3 world = center + (right * p2.x / sqrt(stretch) + up * p2.y * stretch) * size;
    vBottom = (world.y - surf) / max(0.1, size);
    gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
  }
`;

export class BreakerCrash {
  constructor(ocean) {
    this.ocean = ocean;
    const count = BREAKER_COLUMNS * PER_COLUMN;
    const base = new THREE.PlaneGeometry(2, 2);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = base.index;
    geo.setAttribute("position", base.getAttribute("position"));
    const seeds = new Float32Array(count * 4);
    const cols = new Float32Array(count);
    let s = 0x51ed270b;
    const rnd = () => {
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = 0; i < count * 4; i++) seeds[i] = rnd();
    for (let i = 0; i < count; i++) cols[i] = i % BREAKER_COLUMNS;
    geo.setAttribute("aSeed", new THREE.InstancedBufferAttribute(seeds, 4));
    geo.setAttribute("aCol", new THREE.InstancedBufferAttribute(cols, 1));
    geo.instanceCount = count;
    this.count = count;
    const u = ocean.uniforms;
    const lu = ocean.lips.uniforms;
    this.uniforms = {
      uBrkCols: lu.uBrkCols,
      uBrkWindow: lu.uBrkWindow,
      uBrkCfg2: lu.uBrkCfg2,
      uBrkOn: lu.uBrkOn,
      uRoller: u.uRoller,
      uFoamSrc: { value: ocean.foamSim.source.texture },
      uFoamSimView: u.uFoamSimView,
      uTime: u.uTime,
      uSunDir: u.uSunDir,
      uSeaLook: u.uSeaLook,
      uHorizonFog: u.uHorizonFog,
      uWave: { value: new THREE.Vector4(1, 0, 10, 0.02) },
      uWWind: { value: new THREE.Vector4(1, 0, 1, 1) },
      uCamPos: { value: new THREE.Vector3() },
    };
    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: VERT,
      fragmentShader: WHITEWATER_FRAG,
      defines: { CRASH: 1 },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
  }

  update(camera) {
    const cfg = TUNING.water;
    const on = cfg.tubeCrash !== false && this.ocean.lips.enabled;
    this.mesh.visible = on;
    if (!on) return;
    const W = this.ocean.water;
    const U = this.uniforms;
    U.uWave.value.set(W.peakDirX, W.peakDirZ, W.stats.peakPhaseSpeed, W.peakK);
    const wd = this.ocean.uniforms.uWindDir.value;
    U.uWWind.value.set(wd.x, wd.y, cfg.tubeCrashSize ?? 1, 1);
    U.uCamPos.value.copy(camera.position);
    // The foam simulation's surface height is only there while it runs.
    U.uFoamSrc.value = this.ocean.foamSim.source.texture;
  }
}
