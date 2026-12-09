import * as THREE from "three";
import { TUNING, PALETTE, SUN_DIRECTION } from "./config.js";
import { Ocean } from "./ocean.js";
import { Seabed } from "./sand.js";
import { Reefs, Seagrass, sharedShader } from "./habitat.js";
import { Dolphin } from "./dolphin.js";
import { CameraRig } from "./camera.js";
import { ParticleFX, MarineSnow, NearMotes } from "./particles.js";
import { Input } from "./input.js";
import { OceanAudio } from "./audio.js";
import { HUD } from "./hud.js";
import { Post } from "./post.js";
import { Spindrift } from "./spindrift.js";
import { buildEnvironments } from "./environment.js";
import { WaterRefraction, REFRACTION_LAYER } from "./refraction.js";
import { WaterDebug } from "./water/debug.js";
import { createScenarios } from "./water/scenarios.js";
import { clamp, damp, lerp, MAX_FRAME_DT, smoothstep } from "./utils.js";

const frame = () => new Promise((resolve) => setTimeout(resolve, 0));

async function boot() {
  const canvas = document.getElementById("scene");
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    alpha: false,
    stencil: false,
    powerPreference: "high-performance",
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = TUNING.visuals.exposure;
  renderer.shadowMap.enabled = false;
  renderer.setClearColor(PALETTE.fogDeep, 1);
  // The composer renders the scene and then several fullscreen passes. Keep
  // the renderer's counters accumulated across those passes so the perf
  // readout reports the whole frame, not just the last pass.
  renderer.info.autoReset = false;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(PALETTE.fogDeep);
  scene.fog = new THREE.FogExp2(PALETTE.fogDeep, TUNING.visuals.underwaterDensity);

  const camera = new THREE.PerspectiveCamera(
    TUNING.camera.baseFov,
    window.innerWidth / window.innerHeight,
    0.08,
    12000
  );
  camera.position.set(0, -2, 0);
  camera.rotation.order = "YXZ";

  const lights = createLights(scene);
  const ocean = new Ocean(renderer, scene);
  const loadingText = document.getElementById("loadingText");
  loadingText.textContent = "reading the swell";
  await frame();

  const seabed = new Seabed(scene, camera);
  const reefs = new Reefs(scene);
  loadingText.textContent = "reading the reef";
  await reefs.loadReferenceCorals();
  const seagrass = new Seagrass(scene);
  loadingText.textContent = "growing the meadows";
  await frame();

  const effects = new ParticleFX(scene);
  effects.ocean = ocean;
  seabed.sim.onSediment = (event) => {
    const surface = seabed.getSurfaceHeight(event.x, event.z);
    effects.sandPlume(event.x, event.z, event.amount, event.radius, surface);
  };
  seabed.ocean = ocean;
  seabed.swell.onCloud = (event) => {
    const surface = seabed.getSurfaceHeight(event.x, event.z);
    effects.sandCloud(event.x, event.z, event.strength, surface, event.vx, event.vz);
  };
  seabed.sim.onRipple = (event) => {
    const surface = seabed.getSurfaceHeight(event.x, event.z);
    effects.rippleDust(event.x, event.z, event.strength, surface);
  };
  const snow = new MarineSnow(scene, 3400);
  const motes = new NearMotes(scene, 240);
  const spindrift = new Spindrift(scene, ocean);
  const audio = new OceanAudio();
  audio.prepare();
  const input = new Input(canvas);
  loadingText.textContent = "finding the dolphin";
  await frame();

  const dolphin = await Dolphin.create(scene);
  // Wet skin reflects the sky above the water and the lit surface below it.
  const envMaps = buildEnvironments(renderer, ocean.sunDir);
  dolphin.tailUniforms.waterLevel = dolphin.tailUniforms.waterLevel || { value: -1e5 };
  const dolphinMaterials = [];
  (dolphin.model || dolphin.root).traverse((o) => {
    if (o.isMesh && o.material && o.material.isMeshStandardMaterial) {
      o.material.envMap = envMaps.above;
      o.material.envMapIntensity = 1;
      dolphinMaterials.push(o.material);
    }
  });
  // The dolphin (and the lights on it) also go into the pass that lets the
  // water show what is under its surface.
  const refraction = new WaterRefraction(renderer);
  for (const part of [dolphin.model, dolphin.root]) {
    part?.traverse((o) => {
      if (o.isMesh) o.layers.enable(REFRACTION_LAYER);
    });
  }
  scene.traverse((o) => {
    if (o.isLight) o.layers.enable(REFRACTION_LAYER);
  });
  const cameraRig = new CameraRig(camera, ocean);
  const post = new Post(renderer, scene, camera);
  const waterDebug = new WaterDebug(scene, ocean, dolphin);
  const scenarios = createScenarios({
    ocean,
    dolphin,
    input,
    water: ocean.water,
    effects,
    seabed,
    freeze: (value) => {
      frozen = value;
    },
    cameraRig,
  });

  let started = false;
  let elapsed = 0;
  let lastBreaches = 0;
  let lastImpactSound = 0;
  let wasSurge = false;
  let ventClock = 0;
  let surfSprayAccumulator = 0;
  let surfRoar = 0;
  const surfRoarSample = {};
  const surfRoarLook = new THREE.Vector3();
  let surfBubbleAccumulator = 0;
  let frozen = false;
  let freeView = null;
  let postEnabled = TUNING.debug.postProcessing;

  const idleInput = {
    consumeMouse: () => ({ dx: 0, dy: 0 }),
    forward: false,
    brake: false,
    left: false,
    right: false,
    rise: false,
    dive: false,
    boost: false,
    pitchUpKeys: false,
    pitchDownKeys: false,
  };
  const bubbleVents = [
    { x: 7.5, z: 18 },
    { x: -18, z: 41 },
    { x: 36, z: 76 },
    { x: -52, z: 92 },
    { x: 12, z: -20 },
    { x: 84, z: 36 },
  ];

  const hud = new HUD({
    tuning: TUNING,
    input,
    audio,
    onStart: () => {
      started = true;
      elapsed = 0;
      input.enabled = true;
      audio.start();
      input.requestPointerLock();
    },
    onRelock: () => {
      input.requestPointerLock();
    },
  });

  const fogAbove = new THREE.Color(PALETTE.skyHorizonAway);
  const fogShallow = new THREE.Color(PALETTE.fogShallow);
  const fogDeep = new THREE.Color(PALETTE.fogDeep);
  const skyHorizon = new THREE.Color(PALETTE.skyHorizon);
  const sunWarm = new THREE.Color(PALETTE.sunColor);
  const sunCool = new THREE.Color(0xd6ecf5);
  const sunDeep = new THREE.Color(0x6fa9d6);
  const hemiShallow = lights.hemi.color.clone();
  const hemiDeep = new THREE.Color(0x4f8fd0);
  const ambientShallow = lights.ambient.color.clone();
  const ambientDeep = new THREE.Color(0x143a6e);
  const fogColor = new THREE.Color();
  const speckLight = new THREE.Color(1, 1, 1);
  const current = new THREE.Vector3(
    TUNING.movement.currentX,
    TUNING.movement.currentY,
    TUNING.movement.currentZ
  );

  function resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    post.setSize(w, h);
  }
  // Resizing the canvas clears it. Done between frames (after a render, or
  // from the resize event), the browser shows that cleared, black canvas
  // until the next frame is drawn; Safari takes long enough reallocating
  // the render targets that it reads as a black flash. So a resize is only
  // requested here and carried out at the top of the next frame, in the
  // same task as the render that refills the canvas.
  let resizePending = false;
  window.addEventListener("resize", () => {
    resizePending = true;
  });

  canvas.addEventListener("click", () => {
    if (started && !hud.tunerOpen && !document.pointerLockElement) input.requestPointerLock();
  });

  // Warm the shader cache behind the loading card. If this fails, the first
  // frame still compiles everything, just less gracefully.
  const warmCam = cameraRig.update(1 / 60, dolphin, seabed, false);
  try {
    // First draw every reef/grass chunk once with culling disabled so their
    // instance buffers are resident, then run one full post frame so the
    // volumetric, bloom and film shaders are compiled before play starts.
    const warmEntries = [];
    const warmGroup = (group) => {
      group.traverse((object) => {
        if (!object.isInstancedMesh) return;
        warmEntries.push([object, object.visible, object.frustumCulled]);
        object.visible = true;
        object.frustumCulled = false;
      });
    };
    warmGroup(reefs.group);
    warmGroup(seagrass.group);
    post.render(1 / 60, {
      underwater: warmCam.underwater,
      wetness: 0,
      speedNorm: 0,
      waterLevel: warmCam.waterHeight,
    });
    for (const [object, visible, frustumCulled] of warmEntries) {
      object.visible = visible;
      object.frustumCulled = frustumCulled;
    }
    reefs.updateCulling(camera);
    seagrass.updateCulling(camera);
  } catch (error) {
    console.warn("warm-up frame failed", error);
  }
  try {
    // Compile every material, including those hidden at the start (the sky
    // above water, spray, spindrift, surface particles), for the target the
    // scene really draws into. Compiled for the canvas instead, the
    // programs differ (output colour space) and each of these compiled the
    // first time it appeared in play, a visible hitch.
    renderer.setRenderTarget(post.sceneTarget);
    const compiling = renderer.compileAsync(scene, camera);
    renderer.setRenderTarget(null);
    await Promise.race([compiling, new Promise((resolve) => setTimeout(resolve, 3200))]);
  } catch (e) {
    renderer.setRenderTarget(null);
  }
  await frame();
  hud.setLoading(true);
  hud.setSound(true);

  // Lightweight instrumentation. GPU timing uses one timer query in flight;
  // the extension is optional, so every consumer must tolerate null.
  const gl = renderer.getContext();
  const timerExt = gl.getExtension("EXT_disjoint_timer_query_webgl2");
  let pendingGpuQuery = null;
  let gpuFrameMs = 0;
  let perfAccum = 0;
  let perfFrames = 0;
  let perfOcean = 0;
  let perfSeabed = 0;
  let perfDolphin = 0;
  let perfEffects = 0;
  let perfWave = 0;
  let perfGpu = 0;
  let perfGpuSamples = 0;
  let frameMsAvg = 16.7;
  let slowQualityTime = 0;
  let qualityCooldown = 0;
  const perf = {
    frameMs: 16.7,
    gpuMs: 0,
    waveUpdateMs: 0,
    oceanMs: 0,
    seabedMs: 0,
    dolphinMs: 0,
    hullMs: 0,
    effectsMs: 0,
    drawCalls: 0,
    triangles: 0,
    components: 0,
    waveField: 0,
  };
  window.OCEAN_PERF = perf;

  let lastFrameTime = performance.now();
  let total = 0;

  const surfSpraySample = {};
  function emitSurfSpray(dt, underwater) {
    if (!TUNING.water.surfSpray || underwater > 0.9) return;
    const rate = TUNING.water.surfSprayRate;
    if (rate <= 0) return;
    // The foam field travels with the camera, so the mist comes off whatever
    // is breaking around it: the reef, or in a storm the whole shelf edge.
    const field = ocean.foamField;
    surfSprayAccumulator = Math.min(surfSprayAccumulator + dt, 0.2);
    const period = 1 / rate;
    let emitted = 0;
    while (surfSprayAccumulator >= period && emitted < 4) {
      surfSprayAccumulator -= period;
      let x = 0;
      let z = 0;
      let strength = 0;
      let found = false;
      const active = field.enabled ? field.randomActive() : null;
      if (active) {
        x = active.x;
        z = active.z;
        strength = active.foam;
        found = true;
      } else {
        for (let attempt = 0; attempt < 8; attempt++) {
          x = field.centerX + (Math.random() - 0.5) * field.extent;
          z = field.centerZ + (Math.random() - 0.5) * field.extent;
          const s = ocean.water.sampleSurface(x, z, surfSpraySample);
          if (s.breakMask > 0.35 && s.crest > 0.45) {
            strength = s.breakMask;
            found = true;
            break;
          }
        }
      }
      if (!found) break;
      const height = ocean.getWaterHeight(x, z);
      const peak = ocean.water.peak;
      effects.surfMist(
        x,
        height + 0.08,
        z,
        strength,
        peak ? peak.dx : 1,
        peak ? peak.dz : 0
      );
      emitted++;
    }
  }

  // Spray off pitching lips and the splash-up where they land.
  let lipSprayAccumulator = 0;
  function emitLipSpray(dt, underwater) {
    if (!TUNING.water.surfSpray || underwater > 0.9 || !ocean.lips.enabled) return;
    const rate = TUNING.water.lipSprayRate ?? 40;
    lipSprayAccumulator = Math.min(lipSprayAccumulator + dt, 0.2);
    const period = 1 / Math.max(1, rate);
    let emitted = 0;
    while (lipSprayAccumulator >= period && emitted < 6) {
      lipSprayAccumulator -= period;
      const tip = ocean.lips.randomLip();
      if (!tip) break;
      effects.lipSpray(tip);
      emitted++;
    }
  }

  // Spray and mist torn off the top of the whitewater rollers in view: a
  // broken wave smokes along its whole length, not only where a lip lands.
  let rollerSprayAccumulator = 0;
  const rollerSpraySample = {};
  const rollerSprayForward = new THREE.Vector3();
  function emitRollerSpray(dt, underwater) {
    if (!TUNING.water.surfSpray || underwater > 0.9 || TUNING.water.roller === false) return;
    const rate = TUNING.water.rollerSprayRate ?? 24;
    if (rate <= 0) return;
    camera.getWorldDirection(rollerSprayForward);
    const fxz = Math.hypot(rollerSprayForward.x, rollerSprayForward.z) || 1;
    const fx = rollerSprayForward.x / fxz;
    const fz = rollerSprayForward.z / fxz;
    rollerSprayAccumulator = Math.min(rollerSprayAccumulator + dt, 0.2);
    const period = 1 / rate;
    let emitted = 0;
    const peak = ocean.water.peak;
    while (rollerSprayAccumulator >= period && emitted < 5) {
      rollerSprayAccumulator -= period;
      // A few looks in a cone ahead of the camera for a roller.
      for (let attempt = 0; attempt < 6; attempt++) {
        const dist = 8 + Math.random() * Math.random() * 140;
        const lateral = (Math.random() - 0.5) * dist * 1.4;
        const x = camera.position.x + fx * dist - fz * lateral;
        const z = camera.position.z + fz * dist + fx * lateral;
        const s = ocean.water.sampleSurface(x, z, rollerSpraySample);
        const cover = s.rollerCover || 0;
        if (cover > 0.3 && Math.random() < cover) {
          effects.surfMist(x, s.height + 0.15, z, Math.min(1.2, cover * (0.5 + s.envelope / 4)), peak ? peak.dx : 1, peak ? peak.dz : 0);
          emitted++;
          break;
        }
      }
    }
  }

  const surfBubbleSample = {};
  const surfBubbleFieldSample = {};
  const surfBubbleForward = new THREE.Vector3();
  function emitSurfBubbles(dt, underwater) {
    if (!TUNING.water.surfBubbles || underwater < 0.05) return;
    const rate = TUNING.water.surfBubblesRate;
    if (rate <= 0) return;
    const field = ocean.foamField;
    const dx = camera.position.x - field.centerX;
    const dz = camera.position.z - field.centerZ;
    if (dx * dx + dz * dz > 160 * 160) {
      surfBubbleAccumulator = 0;
      return;
    }
    camera.getWorldDirection(surfBubbleForward);
    const fxz = Math.hypot(surfBubbleForward.x, surfBubbleForward.z) || 1;
    const fx = surfBubbleForward.x / fxz;
    const fz = surfBubbleForward.z / fxz;
    const rx = -fz;
    const rz = fx;
    surfBubbleAccumulator = Math.min(surfBubbleAccumulator + dt, 0.2);
    const period = 1 / rate;
    let emitted = 0;
    while (surfBubbleAccumulator >= period && emitted < 4) {
      surfBubbleAccumulator -= period;
      let x = 0;
      let z = 0;
      let strength = 0;
      let found = false;
      // Sample a cone in front of the camera. This concentrates the plume on
      // the break section actually in view instead of the whole ring.
      for (let attempt = 0; attempt < 8 && !found; attempt++) {
        const dist = 12 + Math.random() * 36;
        const lateral = (Math.random() - 0.5) * 22;
        x = camera.position.x + fx * dist + rx * lateral;
        z = camera.position.z + fz * dist + rz * lateral;
        if (field.enabled) {
          const f = field.sample(x, z, surfBubbleFieldSample);
          if (f.foam > 0.2 && f.mask > 0.05) {
            strength = f.foam;
            found = true;
          }
        } else {
          const s = ocean.water.sampleSurface(x, z, surfBubbleSample);
          if (s.breakMask > 0.3 && s.crest > 0.4) {
            strength = s.breakMask;
            found = true;
          }
        }
      }
      if (!found) break;
      const s = ocean.water.sampleSurface(x, z, surfBubbleSample);
      const maxDepth = Math.max(0.5, Math.min(2.2, s.depth - 0.35));
      effects.surfBubbleBurst(x, s.height, z, maxDepth, strength);
      emitted++;
    }
  }
  // Draws one frame from the state the update left: the dolphin alone into
  // the refraction target (when the water should show it), then the scene
  // and the post chain. The benchmark calls this repeatedly on a held frame.
  let lastCamState = null;
  function drawFrame(camState, dt) {
    // The lens gets wet when it breaks the surface, or when it is close
    // enough to the dolphin to be caught by its spray; a breach seen from a
    // few body lengths away leaves the lens dry, as it would a real camera.
    const lensSpray = 1 - THREE.MathUtils.smoothstep(camera.position.distanceTo(dolphin.position), 2.5, 6);
    // Seen from the air, the water shows the dolphin under its surface
    // until it is too deep to make out.
    const dolphinDepth = dolphin.tailUniforms.waterLevel.value - dolphin.position.y;
    const refractionOn = camState.underwater < 0.5 && dolphinDepth > -1.5 && dolphinDepth < 14;
    if (refractionOn) {
      const t = post.composer.renderTarget1;
      refraction.setSize(t.width * 0.5, t.height * 0.5);
      // Under the water the skin reflects the water around it, not the sky.
      for (const m of dolphinMaterials) {
        m.envMap = envMaps.below;
        m.envMapIntensity = 0.12;
      }
      refraction.render(scene, camera);
      for (const m of dolphinMaterials) {
        m.envMap = envMaps.above;
        m.envMapIntensity = 0.8;
      }
    }
    ocean.setRefraction(refraction, refractionOn, camera);
    post.render(dt, {
      underwater: camState.underwater,
      wetness: Math.max(camState.wetness, dolphin.wetness * 0.6 * lensSpray),
      speedNorm: camState.speedNorm,
      waterLevel: camState.waterHeight,
    });
  }

  // Per-frame timings for the benchmark (?bench, src/bench.js).
  let frameHook = null;

  // One frame: update and draw. The benchmark's GPU mode calls it directly,
  // since a hidden page gets no animation frames.
  function frameStep(now = performance.now()) {
    const cpuStart = performance.now();
    // The tuning panel (or the governor) changed the render scale.
    if (TUNING.visuals.renderScale !== post.appliedScale) resizePending = true;
    if (resizePending) {
      resizePending = false;
      resize();
    }
    const rawDt = (now - lastFrameTime) / 1000;
    lastFrameTime = now;
    const dt = Math.min(Math.max(rawDt, 0.0001), MAX_FRAME_DT);
    total += dt;
    if (started) {
      elapsed += dt;
    }
    sharedShader.time.value = total;

    const stepInput = started ? input : idleInput;
    const dolphinStart = performance.now();
    const telemetry = frozen
      ? dolphin.telemetry
      : dolphin.update(dt, stepInput, ocean, seabed, effects);
    const dolphinMs = performance.now() - dolphinStart;
    telemetry.x = dolphin.position.x;
    telemetry.z = dolphin.position.z;
    telemetry.y = dolphin.position.y;

    const camState = cameraRig.update(dt, dolphin, seabed, started);

    // Fixed cinematic camera for screenshots / comparisons. Physics and the
    // wave clock keep running; only the view is pinned.
    if (freeView) {
      camera.position.copy(freeView.position);
      camera.up.set(0, 1, 0);
      camera.lookAt(freeView.look);
      camera.fov = freeView.fov ?? TUNING.camera.baseFov;
      camera.updateProjectionMatrix();
      const wh = ocean.getWaterHeight(camera.position.x, camera.position.z);
      camState.underwater = camera.position.y < wh ? 1 : 0;
      camState.underwaterTarget = camState.underwater;
      camState.waterHeight = wh;
      camState.wetness = 0;
    }

    // Reef and seagrass chunks are submitted only when they can still be
    // seen: inside the readable fog envelope and, with the camera fully
    // under water, nearer than where the water column replaces the scene.
    // Every frame, so the exact limit holds while the camera moves (a few
    // hundred distance checks).
    const fullyUnderwater = camState.underwater >= 0.998;
    reefs.updateCulling(camera, fullyUnderwater);
    seagrass.updateCulling(camera, fullyUnderwater);

    const camWaterY = ocean.getWaterHeight(camera.position.x, camera.position.z);
    const camDepth = Math.max(0, camWaterY - camera.position.y);
    // Opaque things are drawn nearest first, so the depth test turns away
    // the pixels behind them before they are shaded. From above, the water
    // surface hides everything under it, so it goes first; from below, the
    // seabed, reef and dolphin stand in front of it, so it goes last. The
    // picture is the same either way.
    ocean.mesh.renderOrder = camera.position.y > camWaterY ? -1 : 1;
    ocean.lips.mesh.renderOrder = ocean.mesh.renderOrder - 1;
    const waterFade = smoothstep(0, 31, camDepth);
    fogColor.copy(fogShallow).lerp(fogDeep, waterFade);
    fogColor.lerp(fogAbove, 1 - camState.underwater);
    const fogDensity = lerp(TUNING.visuals.aboveDensity, TUNING.visuals.underwaterDensity, camState.underwater);
    scene.fog.color.copy(fogColor);
    scene.fog.density = fogDensity;
    scene.background.copy(fogColor);
    renderer.setClearColor(fogColor, 1);

    // Lights warm and soften once the camera breaks through. Under the storm
    // overcast the sun is a diffuse glow: weak direct light, more sky light.
    lights.sun.intensity = lerp(4.0, 3.3, camState.underwater);
    lights.hemi.intensity = lerp(1.1, 1.0, camState.underwater);
    lights.ambient.intensity = lerp(0.28, 0.34, camState.underwater);
    // The sun stays warm in the air, but once the camera is under the surface
    // the light is filtered toward the cyan end of the spectrum.
    lights.sun.color
      .copy(skyHorizon)
      .lerp(sunWarm, 0.55)
      .lerp(sunCool, camState.underwater * 0.55);
    // Daylight dies away with depth, the red and green first: below the
    // sunlit shelf (about 8 m) everything dims toward a blue twilight, to
    // about two fifths of the surface light at 30 m and a fifth at 60 m.
    const depthLoss = camState.underwater * (1 - Math.exp(-Math.max(0, camDepth - 8) * 0.05));
    lights.sun.intensity *= 1 - 0.85 * depthLoss;
    lights.hemi.intensity *= 1 - 0.7 * depthLoss;
    lights.ambient.intensity *= 1 - 0.6 * depthLoss;
    lights.sun.color.lerp(sunDeep, depthLoss * 0.7);
    // The sky light and the fill go the same way: at depth a grey body is
    // a blue-grey body, not a neutral one.
    lights.hemi.color.copy(hemiShallow).lerp(hemiDeep, depthLoss * 0.8);
    lights.ambient.color.copy(ambientShallow).lerp(ambientDeep, depthLoss * 0.8);

    const envUnder = camState.underwater > 0.5;
    const envNow = envUnder ? envMaps.below : envMaps.above;
    for (const m of dolphinMaterials) {
      if (m.envMap !== envNow) m.envMap = envNow;
      // Skin against water reflects far less than skin against air.
      m.envMapIntensity = envUnder ? 0.12 : 0.8;
    }
    dolphin.tailUniforms.waterLevel.value = ocean.getWaterHeight(dolphin.position.x, dolphin.position.z);

    const seabedStart = performance.now();
    seabed.update(dt, dolphin, camera, fogColor, fogDensity);
    const seabedMs = performance.now() - seabedStart;
    const oceanStart = performance.now();
    ocean.update(
      dt,
      dolphin.position,
      camera,
      camState.underwater,
      Math.max(camState.wetness, dolphin.wetness * 0.65),
      { fogColor, fogDensity, dolphinSpeed: dolphin.speed }
    );
    const oceanMs = performance.now() - oceanStart;
    waterDebug.setStarted(started);
    waterDebug.update(dt);

    const currentStrength = 1 + Math.sin(total * 0.13) * 0.22;
    current.set(
      TUNING.movement.currentX * currentStrength,
      TUNING.movement.currentY,
      TUNING.movement.currentZ * currentStrength
    );
    ventClock -= dt;
    if (ventClock <= 0 && camState.underwater > 0.4) {
      ventClock = 0.22;
      for (const vent of bubbleVents) {
        const dx = vent.x - dolphin.position.x;
        const dz = vent.z - dolphin.position.z;
        if (dx * dx + dz * dz > 42 * 42) continue;
        if (Math.random() > 0.55) continue;
        const floor = seabed.getSurfaceHeight(vent.x, vent.z);
        effects.bubbleBurst(vent.x + (Math.random() - 0.5) * 1.5, floor + 0.18, vent.z + (Math.random() - 0.5) * 1.5, 1, 0.3, 0.45 + Math.random() * 0.7);
      }
    }
    const effectsStart = performance.now();
    emitSurfSpray(dt, camState.underwater);
    emitLipSpray(dt, camState.underwater);
    emitRollerSpray(dt, camState.underwater);
    emitSurfBubbles(dt, camState.underwater);
    effects.update(dt, camera, fogColor, fogDensity, current);
    effects.updateBodyShed(dt, dolphin);
    // Drifting specks are lit by what daylight is left at this depth.
    speckLight.setRGB(1 - 0.9 * depthLoss, 1 - 0.78 * depthLoss, 1 - 0.6 * depthLoss);
    snow.update(dt, camera, fogColor, fogDensity, camState.underwater, speckLight);
    motes.update(dt, camera, fogColor, fogDensity, camState.underwater, speckLight);
    spindrift.update(dt, camera, camState.underwater);
    effects.updateWindSpray(dt, camera, camState.underwater);
    const effectsMs = performance.now() - effectsStart;

    hud.update(dt, telemetry, elapsed, camState.underwater, clamp(dolphin.speed / TUNING.movement.boostSpeed, 0, 1.2));

    if (started) {
      if (telemetry.breaches > lastBreaches) {
        audio.event("breach", clamp(dolphin.speed / 8, 0.45, 1.3));
        hud.toast("breach", "the surface closes over again");
        lastBreaches = telemetry.breaches;
      }
      if (dolphin.impact > 0.42 && total - lastImpactSound > 1.1) {
        audio.event("impact", clamp(dolphin.impact, 0.2, 1));
        lastImpactSound = total;
      }
      if (input.boost && !wasSurge) audio.event("whoosh", 0.75);
      wasSurge = input.boost;
      if (dolphin.edgeWarning) hud.boundaryToast(elapsed);
      const sdx = camera.position.x - TUNING.water.surfZoneX;
      const sdz = camera.position.z - TUNING.water.surfZoneZ;
      const surfDist = Math.hypot(sdx, sdz) || 1;
      // Surf roar: the reef, or wherever the sea is breaking around you
      // (under the camera and 60 m along the view).
      camera.getWorldDirection(surfRoarLook);
      const lookXZ = Math.hypot(surfRoarLook.x, surfRoarLook.z) || 1;
      let breakingNear = ocean.water.sampleSurface(camera.position.x, camera.position.z, surfRoarSample).breakMask;
      breakingNear = Math.max(
        breakingNear,
        ocean.water.sampleSurface(
          camera.position.x + (surfRoarLook.x / lookXZ) * 60,
          camera.position.z + (surfRoarLook.z / lookXZ) * 60,
          surfRoarSample
        ).breakMask * 0.8
      );
      surfRoar = damp(surfRoar, breakingNear, 0.8, dt);
      const surf = Math.max(1 - smoothstep(70, 320, surfDist), surfRoar);
      audio.update(dt, {
        underwater: camState.underwater,
        depth: telemetry.depth,
        speed: dolphin.speed,
        surf,
      });
    }

    // Gentle exposure response to depth, so deep water goes velvety rather
    // than uniformly black.
    renderer.toneMappingExposure =
      TUNING.visuals.exposure * lerp(1.04, 0.92, smoothstep(5, 34, camDepth) * camState.underwater);

    if (TUNING.debug.postProcessing !== postEnabled) {
      postEnabled = TUNING.debug.postProcessing;
      post.setEnabled(postEnabled);
    }

    renderer.info.reset();
    const startGpuQuery = timerExt && !pendingGpuQuery;
    if (startGpuQuery) {
      pendingGpuQuery = gl.createQuery();
      gl.beginQuery(timerExt.TIME_ELAPSED_EXT, pendingGpuQuery);
    }
    const renderStart = performance.now();
    lastCamState = camState;
    drawFrame(camState, dt);
    const renderMs = performance.now() - renderStart;
    if (startGpuQuery) {
      gl.endQuery(timerExt.TIME_ELAPSED_EXT);
    } else if (pendingGpuQuery) {
      const available = gl.getQueryParameter(pendingGpuQuery, gl.QUERY_RESULT_AVAILABLE);
      if (available) {
        const disjoint = gl.getParameter(timerExt.GPU_DISJOINT_EXT);
        if (!disjoint) {
          const ms = gl.getQueryParameter(pendingGpuQuery, gl.QUERY_RESULT) / 1e6;
          gpuFrameMs = ms;
          perfGpu += ms;
          perfGpuSamples++;
        }
        gl.deleteQuery(pendingGpuQuery);
        pendingGpuQuery = null;
      }
    }

    perfAccum += dt;
    perfFrames++;
    perfOcean += oceanMs;
    perfSeabed += seabedMs;
    perfDolphin += dolphinMs;
    perfEffects += effectsMs;
    perfWave += ocean.water.lastUniformMs || 0;
    if (perfAccum > 0.75) {
      const inv = 1 / perfFrames;
      frameMsAvg = perfAccum * 1000 * inv;
      perf.frameMs = frameMsAvg;
      perf.gpuMs = perfGpuSamples ? perfGpu / perfGpuSamples : gpuFrameMs;
      perf.oceanMs = perfOcean * inv;
      perf.seabedMs = perfSeabed * inv;
      perf.dolphinMs = perfDolphin * inv;
      perf.hullMs = dolphin.hullMs || 0;
      perf.effectsMs = perfEffects * inv;
      perf.waveUpdateMs = perfWave * inv;
      perf.drawCalls = renderer.info.render.calls;
      perf.triangles = renderer.info.render.triangles;
      perf.components = ocean.water.count;
      perf.waveField = ocean.water.stats.height;
      perfOcean = 0;
      perfSeabed = 0;
      perfDolphin = 0;
      perfEffects = 0;
      perfWave = 0;
      perfGpu = 0;
      perfGpuSamples = 0;
      perfAccum = 0;
      perfFrames = 0;
    }

    // Quality governor. After sustained slow frames it lowers the render
    // scale in proportion to how slow they were, so one step usually lands
    // it, with a cooldown so it cannot oscillate or fight the tuning panel.
    // When the GPU timer shows the GPU is not what is slow (physics or the
    // browser is), it leaves the resolution alone.
    qualityCooldown -= dt;
    if (TUNING.visuals.dynamicQuality && qualityCooldown <= 0) {
      if (rawDt > 0.0185) slowQualityTime += dt;
      else slowQualityTime = Math.max(0, slowQualityTime - dt * 0.5);
      const gpuBound = !(perf.gpuMs > 0) || perf.gpuMs > 11;
      if (slowQualityTime > 1.1 && gpuBound) {
        // Pixel cost goes with the square of the scale; aim for ~15 ms.
        // Step from the scale actually rendered: a setting above the pixel
        // budget or the display's density is already capped.
        const ratio = Math.sqrt(15 / Math.max(15, frameMsAvg));
        const current = post.composerScale();
        const next = Math.max(
          TUNING.visuals.dynamicQualityMinScale,
          Math.min(current - 0.05, current * ratio)
        );
        if (next < current - 1e-4) {
          TUNING.visuals.renderScale = Math.round(next * 100) / 100;
          // Applied before the next render, not now: see resizePending.
          resizePending = true;
          slowQualityTime = 0;
          qualityCooldown = 2.5;
        }
      }
    } else {
      slowQualityTime = 0;
    }

    if (frameHook) {
      frameHook({
        t: now,
        dt: rawDt * 1000,
        cpu: performance.now() - cpuStart,
        dolphin: dolphinMs,
        seabed: seabedMs,
        ocean: oceanMs,
        effects: effectsMs,
        render: renderMs,
        programs: renderer.info.programs.length,
        textures: renderer.info.memory.textures,
        geometries: renderer.info.memory.geometries,
        calls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
      });
    }
  }
  function animate(now) {
    frameStep(now);
    requestAnimationFrame(animate);
  }
  requestAnimationFrame(animate);

  // Headless capture mode: ?shot=underwater|waterline|breach. This only poses
  // the camera/animal; it is used for documentation screenshots.
  const captureParams = new URLSearchParams(location.search);
  const shotMode = captureParams.get("shot");
  if (shotMode) {
    if (captureParams.get("foam") === "0") {
      TUNING.water.foamAmount = 0;
      TUNING.water.foamThreshold = 2;
    }
    if (captureParams.get("detail") === "0") TUNING.water.detailStrength = 0;
    if (captureParams.get("foamfield") === "0") TUNING.water.foamFieldEnabled = false;
    if (captureParams.get("surfspray") === "0") TUNING.water.surfSpray = false;
    if (captureParams.get("surfbubbles") === "0") TUNING.water.surfBubbles = false;
    setTimeout(() => {
      const O = window.OCEAN;
      if (!O) return;
      O.start();
      O.tuning.debug.postProcessing = shotMode !== "breach";
      O.tuning.debug.probe = false;
      O.tuning.debug.readout = false;
      O.hud.el.startPrompt.classList.add("is-hidden");
      O.hud.el.title.classList.add("is-away");
      O.hud.el.toast.classList.remove("is-visible");
      if (shotMode === "underwater") {
        const h = O.ocean.getWaterHeight(120, 40);
        O.setFreeView([120, h - 3.5, 40], [120, h + 20, 40.2], 64);
      } else if (shotMode === "waterline") {
        const h = O.ocean.getWaterHeight(120, 40);
        O.freeze(true);
        O.pose(120, h + 0.12, 40, Math.atan2(O.water.peak.dx, O.water.peak.dz), 0.03);
        O.setFreeView([116, h + 0.04, 32], [121, h + 0.15, 42], 62);
      } else if (shotMode === "breach") {
        const h = O.ocean.getWaterHeight(120, 40);
        O.freeze(true);
        O.pose(120, h + 14, 40, Math.atan2(O.water.peak.dx, O.water.peak.dz), -0.9);
        O.setFreeView([112, h + 18.5, 32], [120, h + 15.2, 40], 56);
      } else if (shotMode === "solver") {
        O.freeze(false);
        O.water.setPreset("moderate");
        O.setFreeView([260, 16, 140], [260 - 0.46 * 140, 2, 140 + 0.55 * 140], 62);
      }
    }, 2800);
  }

  window.OCEAN = {
    tuning: TUNING,
    scene,
    camera,
    renderer,
    ocean,
    water: ocean.water,
    waterDebug,
    scenarios,
    seabed,
    dolphin,
    cameraRig,
    perf,
    reefs,
    referenceCorals: reefs.referenceCorals,
    seagrass,
    effects,
    motes,
    snow,
    audio,
    hud,
    input,
    post,
    start: () => hud.begin(),
    teleport: (x, y, z, yaw) => {
      dolphin.position.set(x, y, z);
      if (typeof yaw === "number") {
        dolphin.yaw = yaw;
        dolphin.targetYaw = yaw;
      }
      dolphin.velocity.set(0, 0, 0);
      dolphin.resetVisualChain();
      dolphin.resetRide();
      cameraRig.initialized = false;
    },
    // Debug / capture helpers. `freeze` stops dolphin physics only; waves and
    // rendering keep running so screenshots feel alive.
    freeze: (value = true) => {
      frozen = value;
    },
    pose: (x, y, z, yaw = dolphin.yaw, pitch = 0) => {
      dolphin.position.set(x, y, z);
      dolphin.yaw = yaw;
      dolphin.targetYaw = yaw;
      dolphin.pitch = pitch;
      dolphin.targetPitch = pitch;
      dolphin.roll = 0;
      dolphin.targetRoll = 0;
      dolphin.velocity.set(0, 0, 0);
      dolphin.resetRide();
      dolphin.update(0.0001, idleInput, ocean, seabed, effects);
      dolphin.root.position.copy(dolphin.position);
      cameraRig.initialized = false;
    },
    setFreeView: (position, look, fov = TUNING.camera.baseFov) => {
      freeView = {
        position: new THREE.Vector3(position[0], position[1], position[2]),
        look: new THREE.Vector3(look[0], look[1], look[2]),
        fov,
      };
    },
    clearFreeView: () => {
      freeView = null;
      cameraRig.initialized = false;
    },
    setPreset: (name) => ocean.water.setPreset(name),
    get info() {
      return {
        fpsHint: "~",
        vertices: renderer.info.render.vertices,
        calls: renderer.info.render.calls,
        dolphin: dolphin.position.toArray(),
        cam: camera.position.toArray(),
        started,
      };
    },
  };

  // ?bench: play a fixed set of scenes and measure every frame.
  if (captureParams.has("bench")) {
    const benchApi = {
      setFrameHook: (fn) => {
        frameHook = fn;
      },
      drawFrame: () => {
        if (lastCamState) drawFrame(lastCamState, 1 / 60);
      },
      // Advance the game one frame by hand (the GPU mode, for hidden pages).
      step: (ms = 1000 / 60) => frameStep(lastFrameTime + ms),
      resize,
      refraction,
      spindrift,
    };
    import("./bench.js")
      .then((m) => m.runBench(window.OCEAN, benchApi))
      .catch((error) => console.error("benchmark failed", error));
  }
}

function createLights(scene) {
  const hemi = new THREE.HemisphereLight(0xbde3ea, 0x0a2230, 0.46);
  scene.add(hemi);
  const ambient = new THREE.AmbientLight(0x214f66, 0.16);
  scene.add(ambient);
  const sunColor = new THREE.Color(PALETTE.sunColor);
  const sun = new THREE.DirectionalLight(sunColor, 3.55);
  sun.position.set(SUN_DIRECTION.x * 120, SUN_DIRECTION.y * 120, SUN_DIRECTION.z * 120);
  sun.target.position.set(0, 0, 0);
  sun.castShadow = false;
  scene.add(sun);
  scene.add(sun.target);
  return { sun, hemi, ambient };
}

boot().catch((err) => {
  console.error(err);
  const loading = document.getElementById("loading");
  const text = document.getElementById("loadingText");
  if (text) text.textContent = "the water is not responding — see console";
  if (loading) {
    loading.style.color = "#ffc6a8";
    loading.classList.remove("is-done");
  }
});
