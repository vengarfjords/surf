import * as THREE from "three";
import { TUNING } from "../config.js";

/**
 * Whitewater and the foam it leaves, simulated on the GPU around the camera.
 *
 * Foam is made where a wave loses energy: in the roller on the front of a
 * broken wave and in the splash-up where a lip lands (rollerAt in
 * shaders.js). A source pass draws the sea mesh from straight above with
 * those as its colour, so the source is exactly the whitewater on screen.
 * The foam is then carried by the water and fades as its bubbles rise:
 *
 *  - fresh foam (R) is the dense, churned whitewater. Inside a roller it is
 *    carried forward with the bore at its phase speed, so it piles up at the
 *    roller's toe and is dropped behind as the bore passes. Its bubbles rise
 *    out in a few seconds (foamFreshLife), leaving
 *  - residual foam (G), the thin sheet of spent foam and lace that drifts
 *    with the surface (wind drift plus Stokes drift) and is torn into
 *    streaks and holes by the eddies the breaking leaves behind (a small
 *    curl-noise velocity), and lasts tens of seconds (foamResidualLife).
 *
 * Everything lives in parameter space (the undisplaced positions the wave
 * field is evaluated at), so the sea's vertex shader reads it at each
 * vertex's own parameter point and the foam sways back and forth with the
 * water under it instead of sliding over it.
 *
 * The grid is FOAM_SIM_SIZE cells across FOAM_SIM_EXTENT metres, centred on
 * the camera and moved in whole cells; foam that leaves it is forgotten.
 */
export const FOAM_SIM_SIZE = 512;
export const FOAM_SIM_EXTENT = 768;

const stepFragmentShader = /* glsl */ `
  precision highp float;
  uniform sampler2D uPrev;
  uniform sampler2D uSource;
  uniform vec4 uView;     // centre x, z, extent, unused
  uniform vec4 uPrevView; // centre x, z of the previous step
  uniform vec4 uStep;     // dt, fresh life, residual life, source rate
  uniform vec4 uFlow;     // drift x, z, eddy speed, time
  uniform vec4 uWave;     // travel x, z, deep phase speed, peak k
  varying vec2 vUv;

  vec2 hash2(vec2 p) {
    p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
    return fract(sin(p) * 43758.5453) * 2.0 - 1.0;
  }
  float gnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(dot(hash2(i), f), dot(hash2(i + vec2(1.0, 0.0)), f - vec2(1.0, 0.0)), u.x),
               mix(dot(hash2(i + vec2(0.0, 1.0)), f - vec2(0.0, 1.0)), dot(hash2(i + vec2(1.0)), f - vec2(1.0)), u.x), u.y);
  }
  // Divergence-free eddies: the curl of a slowly changing noise field.
  vec2 curl(vec2 p, float t) {
    float e = 0.5;
    vec2 q = p + vec2(t * 0.07, -t * 0.05);
    float n1 = gnoise(q + vec2(0.0, e)) - gnoise(q - vec2(0.0, e));
    float n2 = gnoise(q + vec2(e, 0.0)) - gnoise(q - vec2(e, 0.0));
    return vec2(n1, -n2) / (2.0 * e);
  }

  vec2 worldOf(vec2 uv) { return uView.xy + (uv - 0.5) * uView.z; }
  vec2 uvIn(vec2 w, vec4 view) { return (w - view.xy) / uView.z + 0.5; }

  void main() {
    vec2 w = worldOf(vUv);
    float dt = uStep.x;
    vec4 src = texture2D(uSource, vUv);
    float roller = src.r;
    float splash = src.g;
    // Phase speed over the local depth (src.b): foam in the roller moves
    // with the bore.
    float depth = max(0.3, src.b);
    float ratio = clamp(1.0 / sqrt(tanh(max(1e-4, uWave.w * depth))), 0.65, 4.5);
    float c = uWave.z / ratio;
    vec2 vel = uFlow.xy + uWave.xy * c * 0.85 * clamp(roller * 1.6, 0.0, 1.0);
    vel += curl(w * 0.025, uFlow.w) * uFlow.z + curl(w * 0.09 + 17.0, uFlow.w * 1.7) * uFlow.z * 0.45;
    vec2 back = uvIn(w - vel * dt, uPrevView);
    vec4 prev = vec4(0.0);
    if (back.x > 0.0 && back.x < 1.0 && back.y > 0.0 && back.y < 1.0) prev = texture2D(uPrev, back);
    float kf = exp(-dt / uStep.y);
    float kr = exp(-dt / uStep.z);
    float fresh = prev.r * kf + (roller + splash * 1.5) * uStep.w * dt;
    // What rises out of the fresh foam is left on the surface as a thin sheet.
    float residual = prev.g * kr + prev.r * (1.0 - kf) * 0.6;
    gl_FragColor = vec4(min(fresh, 1.6), min(residual, 1.0), 0.0, 1.0);
  }
`;

const sourceFragmentShader = /* glsl */ `
  precision highp float;
  varying vec3 vRoller;
  varying float vDepth;
  varying vec3 vWorld;
  void main() {
    // Alpha: the surface height there (whitewater.js stands its clots on it).
    gl_FragColor = vec4(vRoller.x, vRoller.z, vDepth, vWorld.y);
  }
`;

export class FoamSim {
  constructor(renderer, ocean) {
    this.renderer = renderer;
    this.ocean = ocean;
    const N = FOAM_SIM_SIZE;
    const opts = {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    };
    this.targets = [new THREE.WebGLRenderTarget(N, N, opts), new THREE.WebGLRenderTarget(N, N, opts)];
    for (const t of this.targets) t.texture.colorSpace = THREE.NoColorSpace;
    // The source is coarser: the roller is metres across.
    this.source = new THREE.WebGLRenderTarget(N / 2, N / 2, opts);
    this.source.texture.colorSpace = THREE.NoColorSpace;
    this.current = 0;
    this.center = new THREE.Vector2(0, 0);
    this.prevCenter = new THREE.Vector2(0, 0);
    this.accumulator = 0;
    this.rate = 20;
    this.enabled = true;
    this.fresh = true;

    // Source: the sea mesh seen from straight above, at its parameter
    // positions (FOAM_SOURCE in the vertex shader).
    this.sourceMaterial = new THREE.ShaderMaterial({
      uniforms: ocean.uniforms,
      vertexShader: "#define FOAM_SOURCE\n" + ocean.material.vertexShader,
      fragmentShader: sourceFragmentShader,
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    });
    this.sourceMesh = new THREE.Mesh(ocean.mesh.geometry, this.sourceMaterial);
    this.sourceMesh.frustumCulled = false;
    this.sourceScene = new THREE.Scene();
    this.sourceScene.add(this.sourceMesh);
    const E = FOAM_SIM_EXTENT;
    // Looking straight down with up = +z the view's right is -x; left and
    // right are swapped so texture u, v run with world x, z (a mirrored view:
    // the source pass draws both sides, so the flip does not matter).
    this.sourceCamera = new THREE.OrthographicCamera(E / 2, -E / 2, E / 2, -E / 2, 1, 4000);
    this.sourceCamera.up.set(0, 0, 1);

    this.stepUniforms = {
      uPrev: { value: null },
      uSource: { value: this.source.texture },
      uView: { value: new THREE.Vector4(0, 0, E, 0) },
      uPrevView: { value: new THREE.Vector4(0, 0, E, 0) },
      uStep: { value: new THREE.Vector4() },
      uFlow: { value: new THREE.Vector4() },
      uWave: { value: new THREE.Vector4() },
    };
    this.stepMaterial = new THREE.ShaderMaterial({
      uniforms: this.stepUniforms,
      vertexShader: "varying vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }",
      fragmentShader: stepFragmentShader,
      depthTest: false,
      depthWrite: false,
    });
    const tri = new THREE.BufferGeometry();
    tri.setAttribute("position", new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    const stepMesh = new THREE.Mesh(tri, this.stepMaterial);
    stepMesh.frustumCulled = false;
    this.stepScene = new THREE.Scene();
    this.stepScene.add(stepMesh);
    this.quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    // What the sea reads.
    this.uniforms = {
      uFoamSim: { value: this.targets[0].texture },
      uFoamSimView: { value: new THREE.Vector4(0, 0, E, 0) },
    };
    Object.assign(ocean.uniforms, this.uniforms);
    this._clear = new THREE.Color(0, 0, 0);
  }

  _clearAll() {
    const r = this.renderer;
    const prev = r.getRenderTarget();
    const prevColor = r.getClearColor(new THREE.Color());
    const prevAlpha = r.getClearAlpha();
    r.setClearColor(this._clear, 0);
    for (const t of this.targets) {
      r.setRenderTarget(t);
      r.clear(true, false, false);
    }
    r.setRenderTarget(prev);
    r.setClearColor(prevColor, prevAlpha);
  }

  update(dt, camera) {
    const cfg = TUNING.water;
    this.enabled = cfg.foamSim !== false;
    this.uniforms.uFoamSimView.value.w = this.enabled ? 1 : 0;
    if (!this.enabled) {
      this.fresh = true;
      return;
    }
    const E = FOAM_SIM_EXTENT;
    const cell = E / FOAM_SIM_SIZE;
    // Centre on the camera in whole source cells (two sim cells), so the
    // source grid never shifts by a fraction of a cell.
    const snap = cell * 2;
    const cx = Math.round(camera.position.x / snap) * snap;
    const cz = Math.round(camera.position.z / snap) * snap;
    if (this.fresh) {
      this._clearAll();
      this.center.set(cx, cz);
      this.fresh = false;
    }
    this.accumulator = Math.min(this.accumulator + dt * (cfg.timeScale ?? 1), 0.25);
    const step = 1 / this.rate;
    if (this.accumulator < step) return;
    // One step per update at most: it takes a bigger dt if frames are slow.
    const h = Math.min(this.accumulator, 0.15);
    this.accumulator = 0;
    this.prevCenter.copy(this.center);
    this.center.set(cx, cz);

    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    // Source pass.
    const sc = this.sourceCamera;
    sc.position.set(cx, 2000, cz);
    sc.lookAt(cx, 0, cz);
    sc.updateMatrixWorld();
    r.setRenderTarget(this.source);
    const prevColor = r.getClearColor(new THREE.Color());
    const prevAlpha = r.getClearAlpha();
    r.setClearColor(this._clear, 0);
    r.clear(true, false, false);
    r.render(this.sourceScene, sc);
    r.setClearColor(prevColor, prevAlpha);

    // Step.
    const W = this.ocean.water;
    const U = this.stepUniforms;
    const src = this.targets[this.current];
    const dst = this.targets[1 - this.current];
    U.uPrev.value = src.texture;
    U.uView.value.set(cx, cz, E, 0);
    U.uPrevView.value.set(this.prevCenter.x, this.prevCenter.y, E, 0);
    U.uStep.value.set(h, cfg.foamFreshLife ?? 3, cfg.foamResidualLife ?? 45, cfg.foamSource ?? 0.45);
    const wd = this.ocean.uniforms.uWindDir.value;
    const drift = cfg.foamDrift ?? 0.6;
    U.uFlow.value.set(wd.x * drift + W.peakDirX * 0.25, wd.y * drift + W.peakDirZ * 0.25, cfg.foamEddies ?? 0.9, W.time);
    U.uWave.value.set(W.peakDirX, W.peakDirZ, W.stats.peakPhaseSpeed, W.peakK);
    r.setRenderTarget(dst);
    r.render(this.stepScene, this.quadCamera);
    r.setRenderTarget(prevTarget);
    this.current = 1 - this.current;
    this.uniforms.uFoamSim.value = dst.texture;
    this.uniforms.uFoamSimView.value.set(cx, cz, E, 1);
  }
}
