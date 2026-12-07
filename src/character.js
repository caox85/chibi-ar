import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const DEFAULT_SCALE = 0.45;
const MIN_SCALE = 0.15;
const MAX_SCALE = 1.2;
const CROSSFADE_SEC = 0.22;

const DANCE_LABELS = {
  bubble_dance: 'Danza de la Burbuja',
  funnydancing_03: 'Divertido Baile 3',
  hip_hop_dance_2: 'Baile de Hip Hop 2',
  hip_hop_dance_3: 'Baile de Hip Hop 3',
  all_night_dance: 'Baile Toda la Noche',
  boom_dance: 'Baile Boom',
  step_hip_hop_dance: 'Paso de Hip Hop',
  superlove_pop_dance: 'Baile Pop Superlove',
  denim_pop_dance: 'Baile Denim Pop',
  indoor_swing: 'Swing de Salón',
  joyful_dance_with_hand_sway: 'Baile Alegre con Manos',
};

const NON_DANCE_CLIPS = new Set([
  'alert',
  'idle',
  'walking',
  'walk',
  'skip_forward',
  'confident_strut',
  'running',
  'run',
  'saludo1',
  'saludo3',
  'wave',
  'greeting',
]);

function createShadowTexture() {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(size / 2, size / 2, 4, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.45)');
  grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.18)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function shortestAngleDiff(current, target) {
  let diff = ((target - current + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

/**
 * Manages the Meshy.ai GLB chibi model, contact shadow, animations, and AR locomotion.
 */
export class ChibiCharacter {
  constructor(config = {}) {
    this.defaultScale = config.defaultScale ?? DEFAULT_SCALE;
    this.minScale = config.minScale ?? MIN_SCALE;
    this.maxScale = config.maxScale ?? MAX_SCALE;
    this.shadowSize = config.shadowSize ?? 1.15;

    this.group = new THREE.Group();
    this.group.visible = false;
    this.scaleFactor = this.defaultScale;
    this.group.scale.setScalar(this.scaleFactor);

    this.mixer = null;
    this.actions = {
      idle: null,
      walk: null,
      run: null,
      wave: null,
      roll: null,
    };
    this.walkActions = [];
    this.danceEntries = [];
    this.lastDanceIndex = -1;
    this.currentAction = null;
    this.currentState = 'idle';
    this.activeActionType = null;
    this.actionTargetYaw = null;
    this.onActionStateChange = null;
    this.onDanceModeChange = null;

    this.runMode = false;
    this.danceMode = false;
    this._lastCameraPos = null;
    this.rootMotionCurves = new Map();
    this.activeCurveName = null;
    this.prevCurveTime = 0;
    this.idleTimer = 0;
    this.nextAutoWaveDelay = 9 + Math.random() * 5;
    this._lastInputMag = 0;
    this._rollFinishedThisTick = false;

    this._camForward = new THREE.Vector3();
    this._camRight = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);
  }

  async load(url, onProgress) {
    const loader = new GLTFLoader();
    const gltf = await new Promise((resolve, reject) => {
      loader.load(
        url,
        resolve,
        (xhr) => {
          if (xhr.lengthComputable && onProgress) {
            const pct = Math.min(100, Math.round((xhr.loaded / xhr.total) * 100));
            onProgress(pct);
          }
        },
        reject
      );
    });

    const model = gltf.scene;
    model.traverse((obj) => {
      if (obj.isMesh) {
        obj.castShadow = false;
        obj.receiveShadow = false;
        obj.frustumCulled = false;
      }
    });

    this.group.add(model);

    // Soft contact shadow disc on the floor under the character's feet
    const shadowGeo = new THREE.PlaneGeometry(this.shadowSize, this.shadowSize);
    const shadowMat = new THREE.MeshBasicMaterial({
      map: createShadowTexture(),
      transparent: true,
      depthWrite: false,
      opacity: 0.9,
    });
    const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
    shadowMesh.rotation.x = -Math.PI / 2;
    shadowMesh.position.y = 0.002;
    this.group.add(shadowMesh);

    this._setupAnimations(model, gltf.animations);
    onProgress?.(100);
  }

  _extractRootMotionCurves(clips) {
    this.rootMotionCurves.clear();
    for (const clip of clips) {
      const key = clip.name.toLowerCase();
      if (NON_DANCE_CLIPS.has(key)) continue;

      const track = clip.tracks.find(
        (t) =>
          t instanceof THREE.VectorKeyframeTrack &&
          t.name.endsWith('.position') &&
          /hips/i.test(t.name)
      );
      if (!track || track.times.length === 0 || track.values.length < track.times.length * 3) {
        continue;
      }

      const count = track.times.length;
      const x0 = track.values[0];
      const z0 = track.values[2];
      const xLast = track.values[(count - 1) * 3];
      const zLast = track.values[(count - 1) * 3 + 2];

      let maxExcursion = 0;
      for (let i = 0; i < count; i++) {
        const dist = Math.hypot(track.values[i * 3] - x0, track.values[i * 3 + 2] - z0);
        if (dist > maxExcursion) maxExcursion = dist;
      }

      const netDisp = Math.hypot(xLast - x0, zLast - z0);
      if (key !== 'roll_dodge_2' && netDisp <= 0.15 && maxExcursion <= 0.25) {
        continue;
      }

      const times = Float32Array.from(track.times);
      const x = new Float32Array(count);
      const z = new Float32Array(count);

      for (let i = 0; i < count; i++) {
        const base = i * 3;
        x[i] = track.values[base];
        z[i] = track.values[base + 2];
        track.values[base] = x0;
        track.values[base + 2] = z0;
      }

      this.rootMotionCurves.set(key, { times, x, z });
    }
  }

  _sampleRootCurve(curve, t) {
    if (!curve || curve.times.length === 0) return { x: 0, z: 0 };
    const { times, x, z } = curve;
    const n = times.length;
    if (n === 1 || t <= times[0]) return { x: x[0], z: z[0] };
    if (t >= times[n - 1]) return { x: x[n - 1], z: z[n - 1] };

    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= t) lo = mid;
      else hi = mid;
    }

    const t0 = times[lo];
    const t1 = times[hi];
    const alpha = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
    return {
      x: x[lo] + (x[hi] - x[lo]) * alpha,
      z: z[lo] + (z[hi] - z[lo]) * alpha,
    };
  }

  _setupAnimations(model, clips) {
    this._extractRootMotionCurves(clips);
    this.mixer = new THREE.AnimationMixer(model);

    const findClip = (name) =>
      clips.find((c) => c.name.toLowerCase() === name.toLowerCase()) || null;

    const findFirstClip = (candidates) => {
      for (const name of candidates) {
        const match = findClip(name);
        if (match) return match;
      }
      return null;
    };

    const makeOnceAction = (clip, clampWhenFinished = false) => {
      const action = this.mixer.clipAction(clip);
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = clampWhenFinished;
      return action;
    };

    const idleClip = findFirstClip(['Alert', 'Idle']) || clips[0] || null;
    const walkClips = ['Walking', 'Skip_Forward', 'Confident_Strut'].map(findClip).filter(Boolean);
    if (walkClips.length === 0 && idleClip) {
      walkClips.push(idleClip);
    }
    const runClip = findFirstClip(['Running', 'Run']) || walkClips[0] || idleClip;
    const primaryWaveClip = findFirstClip(['saludo3', 'saludo1', 'Wave', 'Greeting']) || null;
    const waveClip = primaryWaveClip || findFirstClip(['Joyful_Dance_with_Hand_Sway']) || null;
    const rollClip = findClip('Roll_Dodge_2');

    if (idleClip) this.actions.idle = this.mixer.clipAction(idleClip);
    this.walkActions = walkClips.map((clip) => this.mixer.clipAction(clip));
    this.actions.walk = this.walkActions[0] || null;
    if (runClip) this.actions.run = this.mixer.clipAction(runClip);
    if (waveClip) this.actions.wave = makeOnceAction(waveClip);
    if (rollClip) this.actions.roll = makeOnceAction(rollClip, true);

    const coreClips = new Set(
      [idleClip, ...walkClips, runClip, primaryWaveClip, rollClip].filter(Boolean)
    );
    this.danceEntries = [];
    for (const clip of clips) {
      const key = clip.name.toLowerCase();
      if (coreClips.has(clip) && !(key in DANCE_LABELS)) continue;
      if (!coreClips.has(clip) || key in DANCE_LABELS || /dance|baile/i.test(clip.name)) {
        this.danceEntries.push({
          clipName: clip.name,
          label: DANCE_LABELS[key] || clip.name.replace(/_/g, ' '),
          action: makeOnceAction(clip),
        });
      }
    }

    this.mixer.addEventListener('finished', (e) => {
      if (e.action === this.currentAction && this.activeActionType !== null) {
        const wasRoll = this.activeActionType === 'roll';
        const wasDance = this.activeActionType === 'dance';
        if (wasRoll) {
          this._stepRollMotion(0);
          this._rollFinishedThisTick = true;
        } else if (wasDance && this.activeCurveName) {
          this._stepDanceMotion();
        }
        if (wasDance && this.danceMode && this._lastInputMag < 0.12 && this.danceEntries.length > 0) {
          this.activeCurveName = null;
          this.prevCurveTime = 0;
          this._startNextRandomDance(this._lastCameraPos, 0.24);
          return;
        }
        this._clearActiveAction();
        if (wasRoll && this._lastInputMag >= 0.12) {
          this._transitionToLocomotion(0.14);
        } else {
          this._transitionTo(this.actions.idle, 'idle', wasRoll ? 0.2 : CROSSFADE_SEC);
        }
      }
    });

    if (this.actions.idle) {
      this.actions.idle.play();
      this.currentAction = this.actions.idle;
      this.currentState = 'idle';
    }
  }

  _clearActiveAction() {
    this.activeActionType = null;
    this.actionTargetYaw = null;
    this.activeCurveName = null;
    this.prevCurveTime = 0;
    this.idleTimer = 0;
    this.onActionStateChange?.(null, null);
  }

  cancelAction() {
    if (this.activeActionType === null) return;
    this._clearActiveAction();
    this._transitionTo(this.actions.idle, 'idle', 0.12);
  }

  setRunMode(enabled) {
    this.runMode = Boolean(enabled);
    return this.runMode;
  }

  toggleRunMode() {
    return this.setRunMode(!this.runMode);
  }

  setDanceMode(enabled, cameraPos = null) {
    const next = Boolean(enabled) && this.danceEntries.length > 0;
    this.danceMode = next;
    this.onDanceModeChange?.(next);

    if (next) {
      if (this._lastInputMag < 0.12) {
        this._startNextRandomDance(cameraPos || this._lastCameraPos);
      }
    } else if (this.activeActionType === 'dance') {
      this._clearActiveAction();
      this._transitionTo(this.actions.idle, 'idle', CROSSFADE_SEC);
    }

    return this.danceMode;
  }

  toggleDanceMode(cameraPos = null) {
    return this.setDanceMode(!this.danceMode, cameraPos);
  }

  _setTargetYawToward(cameraPos) {
    if (!cameraPos) {
      this.actionTargetYaw = null;
      return;
    }
    const dx = cameraPos.x - this.group.position.x;
    const dz = cameraPos.z - this.group.position.z;
    this.actionTargetYaw = Math.hypot(dx, dz) > 0.01 ? Math.atan2(dx, dz) : null;
  }

  _getCameraMoveVector(input, camera) {
    if (!camera || !input) return null;
    camera.getWorldDirection(this._camForward);
    this._camForward.y = 0;
    if (this._camForward.lengthSq() < 1e-6) {
      this._camForward.set(0, 0, -1);
    } else {
      this._camForward.normalize();
    }
    this._camRight.crossVectors(this._camForward, this._up).normalize();

    const moveX = this._camRight.x * input.x + this._camForward.x * input.y;
    const moveZ = this._camRight.z * input.x + this._camForward.z * input.y;
    if (Math.hypot(moveX, moveZ) < 1e-5) return null;
    return { x: moveX, z: moveZ };
  }

  _transitionTo(
    nextAction,
    nextState,
    duration = CROSSFADE_SEC,
    forceRestart = false,
    timeScale = 1
  ) {
    if (!nextAction) return;
    if (this.currentAction === nextAction && !forceRestart) return;

    nextAction.enabled = true;
    nextAction.reset();
    nextAction.setEffectiveTimeScale(timeScale);
    nextAction.setEffectiveWeight(1);
    nextAction.play();

    if (this.currentAction && this.currentAction !== nextAction) {
      this.currentAction.crossFadeTo(nextAction, duration, true);
    }

    this.currentAction = nextAction;
    this.currentState = nextState;
  }

  _transitionToLocomotion(fadeDuration = CROSSFADE_SEC) {
    const targetAnim = this.runMode ? 'run' : 'walk';
    if (targetAnim === 'walk' && this.walkActions.length > 0 && this.currentState !== 'walk') {
      this.actions.walk =
        this.walkActions[Math.floor(Math.random() * this.walkActions.length)];
    }
    this._transitionTo(this.actions[targetAnim], targetAnim, fadeDuration);
  }

  _stepRollMotion(clampedDt) {
    const rollAction = this.actions.roll;
    if (!rollAction) return 0;

    const rollTime = rollAction.time;
    const curve = this.rootMotionCurves.get('roll_dodge_2');
    let deltaDist = 0;
    if (curve && rollTime > this.prevCurveTime) {
      const p1 = this._sampleRootCurve(curve, this.prevCurveTime);
      const p2 = this._sampleRootCurve(curve, rollTime);
      deltaDist = Math.hypot(p2.x - p1.x, p2.z - p1.z) * 1.15;
    }
    if (this.runMode && clampedDt > 0 && deltaDist < 0.005 * clampedDt * 60) {
      deltaDist = 1.6 * clampedDt;
    }
    this.prevCurveTime = rollTime;

    if (deltaDist > 0) {
      this.group.position.x += Math.sin(this.group.rotation.y) * deltaDist * this.scaleFactor;
      this.group.position.z += Math.cos(this.group.rotation.y) * deltaDist * this.scaleFactor;
    }
    return rollTime;
  }

  _stepDanceMotion() {
    if (!this.activeCurveName || !this.currentAction) return;
    const curve = this.rootMotionCurves.get(this.activeCurveName);
    if (!curve) return;

    const t = this.currentAction.time;
    if (t > this.prevCurveTime) {
      const p1 = this._sampleRootCurve(curve, this.prevCurveTime);
      const p2 = this._sampleRootCurve(curve, t);
      const dx = p2.x - p1.x;
      const dz = p2.z - p1.z;
      const cosY = Math.cos(this.group.rotation.y);
      const sinY = Math.sin(this.group.rotation.y);
      this.group.position.x += (dx * cosY + dz * sinY) * this.scaleFactor;
      this.group.position.z += (-dx * sinY + dz * cosY) * this.scaleFactor;
    }
    this.prevCurveTime = t;
  }

  setScale(nextScale) {
    this.scaleFactor = THREE.MathUtils.clamp(nextScale, this.minScale, this.maxScale);
    this.group.scale.setScalar(this.scaleFactor);
    return this.scaleFactor;
  }

  multiplyScale(factor) {
    return this.setScale(this.scaleFactor * factor);
  }

  placeAt(position, lookAtPos, { autoWave = false } = {}) {
    this.group.position.copy(position);
    this.idleTimer = 0;
    this.prevCurveTime = 0;
    if (lookAtPos) {
      const dx = lookAtPos.x - position.x;
      const dz = lookAtPos.z - position.z;
      if (Math.hypot(dx, dz) > 0.001) {
        this.group.rotation.y = Math.atan2(dx, dz);
      }
    }
    this.group.visible = true;
    if (this.danceMode && this.danceEntries.length > 0) {
      this._startNextRandomDance(lookAtPos);
    } else if (autoWave) {
      this.triggerWave(lookAtPos);
    }
  }

  triggerWave(cameraPos) {
    if (!this.actions.wave) return;

    this._setTargetYawToward(cameraPos);
    this.activeCurveName = null;
    this.prevCurveTime = 0;
    this.idleTimer = 0;
    this.activeActionType = 'wave';
    this.onActionStateChange?.('wave', null);
    this._transitionTo(this.actions.wave, 'wave', 0.18, true);
  }

  triggerRoll(input, camera) {
    if (!this.actions.roll) return;

    if ((input?.magnitude ?? 0) >= 0.12 && camera) {
      const move = this._getCameraMoveVector(input, camera);
      if (move) {
        this.group.rotation.y = Math.atan2(move.x, move.z);
      }
    }

    this.actionTargetYaw = null;
    this.activeCurveName = 'roll_dodge_2';
    this.prevCurveTime = 0;
    this.idleTimer = 0;
    this.activeActionType = 'roll';
    this.onActionStateChange?.('roll', null);
    this._transitionTo(this.actions.roll, 'roll', 0.14, true, 1.2);
  }

  _startNextRandomDance(cameraPos, fadeDuration = 0.18) {
    if (this.danceEntries.length === 0) return null;

    let idx = Math.floor(Math.random() * this.danceEntries.length);
    if (this.danceEntries.length > 1 && idx === this.lastDanceIndex) {
      idx =
        (idx + 1 + Math.floor(Math.random() * (this.danceEntries.length - 1))) %
        this.danceEntries.length;
    }
    this.lastDanceIndex = idx;
    const entry = this.danceEntries[idx];

    this._setTargetYawToward(cameraPos);
    const clipKey = entry.clipName.toLowerCase();
    this.activeCurveName = this.rootMotionCurves.has(clipKey) ? clipKey : null;
    this.prevCurveTime = 0;
    this.idleTimer = 0;
    this.activeActionType = 'dance';
    this.onActionStateChange?.('dance', entry.label);
    this._transitionTo(entry.action, 'dance', fadeDuration, true);
    return entry.label;
  }

  triggerDance(cameraPos) {
    this.setDanceMode(true, cameraPos);
  }

  update(dt, input, camera) {
    if (!this.mixer) return;

    if (camera) {
      this._lastCameraPos = camera.position;
    }

    const clampedDt = Math.min(dt, 0.05);
    const mag = input?.magnitude ?? 0;
    this._lastInputMag = mag;
    this._rollFinishedThisTick = false;

    this.mixer.update(clampedDt);

    if (!this.group.visible) return;

    if (this._rollFinishedThisTick) {
      this.idleTimer = 0;
      return;
    }

    // Cancel wave or dance (never roll!) if user pushes the joystick
    if (
      (this.activeActionType === 'wave' || this.activeActionType === 'dance') &&
      mag >= 0.18
    ) {
      this._clearActiveAction();
    }

    if (this.activeActionType === 'roll') {
      this.idleTimer = 0;
      const rollTime = this._stepRollMotion(clampedDt);
      const duration = this.actions.roll.getClip().duration;

      // Gentle steering during late recovery
      if (rollTime >= duration * 0.65 && mag >= 0.12) {
        const move = this._getCameraMoveVector(input, camera);
        if (move) {
          const targetYaw = Math.atan2(move.x, move.z);
          const diff = shortestAngleDiff(this.group.rotation.y, targetYaw);
          this.group.rotation.y += diff * Math.min(1, clampedDt * 6);
        }
      }

      // Seamless early exit into walk/run when joystick is held
      if (rollTime >= duration * 0.85 && mag >= 0.12) {
        this._clearActiveAction();
        this._transitionToLocomotion(0.14);
      }
      return;
    }

    if (this.activeActionType !== null) {
      this.idleTimer = 0;
      if (this.activeActionType === 'dance') {
        this._stepDanceMotion();
      }
      if (this.actionTargetYaw !== null) {
        const diff = shortestAngleDiff(this.group.rotation.y, this.actionTargetYaw);
        this.group.rotation.y += diff * Math.min(1, clampedDt * 8);
      }
      return;
    }

    if (mag < 0.12) {
      if (this.danceMode && this.danceEntries.length > 0) {
        this._startNextRandomDance(camera?.position);
        return;
      }
      if (this.currentState !== 'idle') {
        this._transitionTo(this.actions.idle, 'idle', CROSSFADE_SEC);
      }
      if (this.currentState === 'idle') {
        this.idleTimer += clampedDt;
        if (this.idleTimer >= this.nextAutoWaveDelay) {
          this.triggerWave(camera?.position);
          this.idleTimer = 0;
          this.nextAutoWaveDelay = 10 + Math.random() * 5;
        }
      }
      return;
    }

    this.idleTimer = 0;
    this._transitionToLocomotion(CROSSFADE_SEC);

    const move = this._getCameraMoveVector(input, camera);
    if (!move) return;

    const baseSpeed = this.runMode ? 3.2 : 1.75;
    const speed = baseSpeed * this.scaleFactor * Math.min(1, mag);

    this.group.position.x += move.x * speed * clampedDt;
    this.group.position.z += move.z * speed * clampedDt;

    const targetYaw = Math.atan2(move.x, move.z);
    const diff = shortestAngleDiff(this.group.rotation.y, targetYaw);
    this.group.rotation.y += diff * Math.min(1, clampedDt * 10);
  }
}
