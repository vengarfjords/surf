import * as THREE from "three";
import { TUNING } from "../config.js";
import { glslNoise } from "../utils.js";
import { glslSky } from "../atmosphere.js";

/**
 * Whitewater with volume. A roller is not a white texture on the sea: it is
 * a tumbling heap of foam clots standing up out of the water, and a crash
 * throws spray and mist into the air above it. This draws both as soft, lit
 * billboards on the GPU, with no per-particle work on the CPU.
 *
 * Every particle is stateless. Each lives a short cycle; at the start of a
 * cycle it is dropped at a hashed spot in a tile anchored to the world and
 * wrapped around the camera, and it then rides with the bore. Each frame it
 * reads the foam simulation's source (roller cover, splash-up, depth and
 * the surface height, drawn from above at 20 Hz; foamsim.js) and the
 * simulated fresh foam where it is: a particle that is not on whitewater is
 * not drawn. Clots sit half sunk on the surface, so the sea's depth cuts
 * their bottoms off and they read as lumps standing out of it; spray is
 * thrown up ballistically and blown downwind.
 *
 * Three nested tiles (80, 220 and 760 m) put most particles near the camera
 * and keep a thinner spread out to the foam simulation's edge.
 */

const VERT = /* glsl */ `
  precision highp float;
  attribute vec4 aSeed;
  uniform sampler2D uFoamSrc;
  uniform sampler2D uFoamSim;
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
  varying float vBottom; // height above the water, in particle radii
  varying float vShade;  // how high in the heap (crash.js), 1 = on top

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
    if (uWWind.w < 0.5 || uFoamSimView.w < 0.5) { hide(); return; }
    // One life: 1.4 to 3.4 s.
    float T = mix(1.4, 3.4, aSeed.x);
    float tt = uTime / T + aSeed.y;
    float cyc = floor(tt);
    float age = tt - cyc;
    float h1 = hash11(cyc * 1.618 + aSeed.z * 917.0);
    float h2 = hash11(cyc * 2.414 + aSeed.w * 613.0 + 7.0);
    float h3 = hash11(cyc * 3.303 + aSeed.x * 211.0 + 3.0);
    // Tile (by seed): 80 m, 220 m or 760 m, anchored to the world and
    // wrapped around the camera.
    float L = aSeed.z < 0.5 ? 80.0 : (aSeed.z < 0.82 ? 220.0 : 760.0);
    vec2 inTile = vec2(h1, h2) * L;
    vec2 rel = mod(inTile - uCamPos.xz + 0.5 * L, L) - 0.5 * L;
    vec2 spawn = uCamPos.xz + rel;
    float edgeFade = 1.0 - smoothstep(0.36 * L, 0.5 * L, max(abs(rel.x), abs(rel.y)));
    // Sample where it spawned for the bore speed (over the local depth).
    vec2 uv0 = (spawn - uFoamSimView.xy) / uFoamSimView.z + 0.5;
    if (uv0.x < 0.0 || uv0.x > 1.0 || uv0.y < 0.0 || uv0.y > 1.0) { hide(); return; }
    float depth0 = max(0.3, texture2D(uFoamSrc, uv0).b);
    float ratio = clamp(1.0 / sqrt(tanh(max(1e-4, uWave.w * depth0))), 0.65, 4.5);
    float c = uWave.z / ratio;
    float ta = age * T;
    float kind = aSeed.w < 0.68 ? 0.0 : 1.0;
    vKind = kind;
    // Clots ride with the bore; spray leaves it more slowly and drifts
    // downwind.
    vec2 pos = spawn + uWave.xy * c * (kind < 0.5 ? 0.85 : 0.55) * ta + uWWind.xy * (kind < 0.5 ? 0.6 : 3.5) * ta;
    vec2 uv = (pos - uFoamSimView.xy) / uFoamSimView.z + 0.5;
    if (uv.x < 0.02 || uv.x > 0.98 || uv.y < 0.02 || uv.y > 0.98) { hide(); return; }
    vec4 src = texture2D(uFoamSrc, uv);
    vec2 sim = texture2D(uFoamSim, uv).rg;
    float roller = src.r;
    float splash = src.g;
    float surfaceY = src.a;
    float life = smoothstep(0.0, 0.12, age) * (1.0 - smoothstep(0.55, 1.0, age));
    float size;
    float y;
    float dens;
    if (kind < 0.5) {
      // A clot of the heap: on the roller, and in the fresh foam dropped
      // behind it, which is a heap too until its bubbles rise out.
      dens = max(roller * 1.2, min(1.0, sim.r * 0.5)) + splash;
      size = mix(0.7, 2.6, h3 * h3) * (0.6 + 0.6 * min(1.0, dens)) * uWWind.z;
      y = surfaceY + size * mix(-0.1, 0.3, roller) * (0.6 + 0.4 * sin(age * 3.14159));
      vAlpha = life * smoothstep(0.25, 0.65, dens) * 0.95;
    } else {
      // Spray and mist: thrown off the roller's top and out of a splash-up.
      dens = max(splash * 1.6, roller * 0.75);
      float v0 = mix(2.0, 7.5, h3) * (0.45 + 0.4 * roller + 1.4 * splash);
      float rise = max(0.0, v0 * ta - 4.0 * ta * ta);
      y = surfaceY + 0.3 + rise;
      size = mix(0.5, 1.8, h3) * (1.0 + 1.6 * age) * uWWind.z;
      vAlpha = life * smoothstep(0.3, 0.8, dens) * 0.22;
    }
    vAlpha *= edgeFade;
    if (vAlpha < 0.004) { hide(); return; }
    vec3 center = vec3(pos.x, y, pos.y);
    vDist = length(center - uCamPos);
    // Near the camera a particle covers a lot of screen: keep a share that
    // falls with the square of the distance, so the overdraw of each
    // distance band stays about the same (and the frame rate with it).
    if (fract(aSeed.y * 7.31 + aSeed.z * 3.7) > clamp(vDist * vDist / 625.0, 0.05, 1.0)) { hide(); return; }
    size *= mix(1.6, 1.0, clamp(vDist / 25.0, 0.0, 1.0));
    // Nothing right in front of the lens, and nothing far off, where a
    // clot is a few pixels and the sea's own foam stands for it.
    vAlpha *= kind < 0.5 ? smoothstep(2.0, 6.0, vDist) : smoothstep(5.0, 16.0, vDist);
    vAlpha *= 1.0 - smoothstep(140.0, 320.0, vDist);
    // Camera-facing, turned by a per-particle angle that slowly spins.
    float ang = aSeed.y * 6.2831853 + age * (aSeed.x - 0.5) * 2.0;
    vec2 cr = vec2(cos(ang), sin(ang));
    vec2 q = vec2(position.x * cr.x - position.y * cr.y, position.x * cr.y + position.y * cr.x);
    vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vRight = right * cr.x + up * cr.y;
    vUp = -right * cr.y + up * cr.x;
    vec3 world = center + (right * q.x + up * q.y) * size;
    vBottom = (world.y - surfaceY) / max(0.1, size);
    gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
  }
`;

const FRAG = /* glsl */ `
  precision highp float;
  uniform vec3 uSunDir;
  uniform vec3 uCamPos;
  uniform vec4 uSeaLook;
  uniform float uHorizonFog;
  uniform float uTime;
  varying vec2 vCorner;
  varying float vAlpha;
  varying float vKind;
  varying float vSeed;
  varying float vDist;
  varying vec3 vRight;
  varying vec3 vUp;
  varying float vBottom;
  varying float vShade;
  ${glslNoise}
  ${glslSky}

  void main() {
    if (vAlpha < 0.004) discard;
    vec2 p = vCorner;
    float r = length(p);
    if (r > 1.0) discard;
    // A ragged, lumpy outline, different for every particle.
    vec2 np = p * 2.2 + vSeed * 37.0;
    float n = vnoise(np) * 0.6 + vnoise(np * 2.3 + 5.0) * 0.3 + vnoise(np * 5.1 - 3.0) * 0.1;
    // Fine clumps and bubbles, seen up close.
    float fine = vnoise(np * 11.0 + 2.0) * 0.6 + vnoise(np * 27.0 - 9.0) * 0.4;
    n = mix(n, n * 0.8 + fine * 0.2, 1.0 - smoothstep(10.0, 40.0, vDist));
    float edge = r + (n - 0.5) * (vKind < 0.5 ? 0.55 : 0.8);
    #ifdef CRASH
    // The crash is one billowing mass, not a heap of balls: soft lumps
    // that merge into each other, thinner toward their edges.
    float shape = vKind < 0.5 ? (1.0 - smoothstep(0.4, 0.95, edge)) * (0.55 + 0.45 * smoothstep(0.25, 0.7, n))
      : 1.0 - smoothstep(0.1, 1.0, edge);
    #else
    float shape = vKind < 0.5 ? 1.0 - smoothstep(0.72, 0.92, edge) : 1.0 - smoothstep(0.2, 1.0, edge);
    #endif
    if (shape < 0.01) discard;
    vec3 toCam = normalize(cross(vRight, vUp));
    // A lumpy ball: a sphere's normal, bumped by the same noise.
    float nz = sqrt(max(0.0, 1.0 - r * r));
    vec2 bump = vec2(vnoise(np * 1.7 + 1.0) - 0.5, vnoise(np * 1.7 - 4.0) - 0.5) * 1.2
      + vec2(vnoise(np * 6.0 + 8.0) - 0.5, vnoise(np * 6.0 - 1.0) - 0.5) * 0.7 * (1.0 - smoothstep(10.0, 40.0, vDist));
    vec3 N = normalize(vRight * (p.x + bump.x) + vUp * (p.y + bump.y) + toCam * (nz + 0.25));
    float skyL = 0.55 + 0.45 * N.y;
    float sunL = max(dot(N, uSunDir), 0.0);
    vec3 ambient = mix(SKY_HORIZON_AWAY, SKY_MID, 0.5);
    vec3 col;
    if (vKind < 0.5) {
      // Foam scatters the whole sky: as bright as the foam on the sea,
      // greyer in its own shadow and in the hollows of its lumps.
      col = ambient * (0.78 + 0.42 * skyL) + SKY_HORIZON_SUN * 0.08 * sunL;
      col *= 0.85 + 0.25 * n;
      #ifdef CRASH
      // Lit from the sky above: the billows' tops are bright, their
      // undersides and the folds between them grey, and the mass darker
      // low down, where it is in its own shadow.
      float fold = smoothstep(0.25, 0.75, n);
      col = ambient * (0.42 + 0.55 * skyL) * (0.72 + 0.28 * fold) * mix(0.62, 1.0, vShade)
        + SKY_HORIZON_SUN * 0.06 * sunL;
      #endif
    } else {
      // Spray and mist: a pale veil, brightest toward the sun.
      vec3 vd = -toCam;
      float fwd = pow(max(dot(vd, uSunDir), 0.0), 3.0);
      col = ambient * 1.05 + SKY_HORIZON_SUN * (0.06 + 0.25 * fwd);
    }
    col *= uSeaLook.z;
    vec3 vd = -toCam;
    vec3 horizon = skyHorizonColor(normalize(vec3(vd.x, 0.0, vd.z) + vec3(1e-4, 0.0, 0.0)), uSunDir);
    col = mix(col, horizon, clamp(seaHaze(vDist, uHorizonFog), 0.0, 0.97));
    // Where it meets the water it merges into the foam there instead of
    // being cut off along a hard line.
    float a = vAlpha * shape * smoothstep(-0.15, 0.35, vBottom);
    gl_FragColor = vec4(col, a);
  }
`;

export { FRAG as WHITEWATER_FRAG };

export class Whitewater {
  constructor(ocean, count = 14000) {
    this.ocean = ocean;
    const base = new THREE.PlaneGeometry(2, 2);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = base.index;
    geo.setAttribute("position", base.getAttribute("position"));
    const seeds = new Float32Array(count * 4);
    let s = 0x2f6b3a1d;
    const rnd = () => {
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = 0; i < count * 4; i++) seeds[i] = rnd();
    geo.setAttribute("aSeed", new THREE.InstancedBufferAttribute(seeds, 4));
    geo.instanceCount = count;
    this.count = count;
    const u = ocean.uniforms;
    this.uniforms = {
      uFoamSrc: { value: ocean.foamSim.source.texture },
      uFoamSim: u.uFoamSim,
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
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    // After the sea and the lips, before the dolphin's own spray.
    this.mesh.renderOrder = 3;
  }

  update(camera) {
    const cfg = TUNING.water;
    const on = cfg.whitewater !== false && cfg.roller !== false && this.ocean.foamSim.enabled;
    this.mesh.visible = on;
    if (!on) return;
    const W = this.ocean.water;
    const U = this.uniforms;
    U.uWave.value.set(W.peakDirX, W.peakDirZ, W.stats.peakPhaseSpeed, W.peakK);
    const wd = this.ocean.uniforms.uWindDir.value;
    U.uWWind.value.set(wd.x, wd.y, cfg.whitewaterSize ?? 1, 1);
    U.uCamPos.value.copy(camera.position);
    this.mesh.geometry.instanceCount = Math.max(0, Math.min(this.count, Math.round(cfg.whitewaterCount ?? this.count)));
  }
}
