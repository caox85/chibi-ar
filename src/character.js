import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const DEFAULT_SCALE = 0.45;
const MIN_SCALE = 0.15;
const MAX_SCALE = 1.2;
const CROSSFADE_SEC = 0.22;

const DANCE_DEFS = [
  { clipName: 'Bubble_Dance', label: 'Danza de la Burbuja' },
  { clipName: 'FunnyDancing_03', label: 'Divertido Baile 3' },
  { clipName: 'Hip_Hop_Dance_2', label: 'Baile de Hip Hop 2' },
];

const ROOT_MOTION_CLIPS = new Set(['roll_dodge_2', 'hip_hop_dance_2']);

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
  constructor() {
    this.group = new THREE.Group();
    this.group.visible = false;
    this.scaleFactor = DEFAULT_SCALE;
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

    this.hipsBone = null;
    this.hipsRestX = 0;
    this.hipsRestZ = 0;
    this.rootMotionActive = false;
    this.prevHips = null;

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

    this.hipsBone = model.getObjectByName('mixamorig:Hips') || null;
    if (this.hipsBone) {
      this.hipsRestX = this.hipsBone.position.x;
      this.hipsRestZ = this.hipsBone.position.z;
    }

    this.group.add(model);

    // Soft contact shadow disc on the floor under the character's feet
    const shadowGeo = new THREE.PlaneGeometry(1.15, 1.15);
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

  _setupAnimations(model, clips) {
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

    const makeOnceAction = (clip) => {
      const action = this.mixer.clipAction(clip);
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = false;
      return action;
    };

    const idleClip = findFirstClip(['Alert', 'Idle']) || clips[0] || null;
    const walkClips = ['Walking', 'Skip_Forward'].map(findClip).filter(Boolean);
    if (walkClips.length === 0 && idleClip) {
      walkClips.push(idleClip);
    }
    const runClip = findFirstClip(['Running', 'Run']) || walkClips[0] || idleClip;
    const waveClip = findFirstClip(['saludo3', 'saludo1', 'Wave', 'Greeting']) || null;
    const rollClip = findClip('Roll_Dodge_2');

    if (idleClip) this.actions.idle = this.mixer.clipAction(idleClip);
    this.walkActions = walkClips.map((clip) => this.mixer.clipAction(clip));
    this.actions.walk = this.walkActions[0] || null;
    if (runClip) this.actions.run = this.mixer.clipAction(runClip);
    if (waveClip) this.actions.wave = makeOnceAction(waveClip);
    if (rollClip) this.actions.roll = makeOnceAction(rollClip);

    this.danceEntries = [];
    for (const def of DANCE_DEFS) {
      const clip = findClip(def.clipName);
      if (clip) {
        this.danceEntries.push({
          clipName: clip.name,
          label: def.label,
          action: makeOnceAction(clip),
        });
      }
    }

    this.mixer.addEventListener('finished', (e) => {
      if (e.action === this.currentAction && this.activeActionType !== null) {
        this._clearActiveAction();
        this._transitionTo(this.actions.idle, 'idle', CROSSFADE_SEC);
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
    this.rootMotionActive = false;
    this.prevHips = null;
    this.onActionStateChange?.(null, null);
  }

  cancelAction() {
    if (this.activeActionType === null) return;
    this._clearActiveAction();
    this._transitionTo(this.actions.idle, 'idle', 0.12);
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

  _transitionTo(nextAction, nextState, duration = CROSSFADE_SEC, forceRestart = false) {
    if (!nextAction) return;
    if (this.currentAction === nextAction && !forceRestart) return;

    this.prevHips = null;

    nextAction.enabled = true;
    nextAction.reset();
    nextAction.setEffectiveTimeScale(1);
    nextAction.setEffectiveWeight(1);
    nextAction.play();

    if (this.currentAction && this.currentAction !== nextAction) {
      this.currentAction.crossFadeTo(nextAction, duration, true);
    }

    this.currentAction = nextAction;
    this.currentState = nextState;
  }

  setScale(nextScale) {
    this.scaleFactor = THREE.MathUtils.clamp(nextScale, MIN_SCALE, MAX_SCALE);
    this.group.scale.setScalar(this.scaleFactor);
    return this.scaleFactor;
  }

  multiplyScale(factor) {
    return this.setScale(this.scaleFactor * factor);
  }

  placeAt(position, lookAtPos) {
    this.group.position.copy(position);
    this.prevHips = null;
    if (lookAtPos) {
      const dx = lookAtPos.x - position.x;
      const dz = lookAtPos.z - position.z;
      if (Math.hypot(dx, dz) > 0.001) {
        this.group.rotation.y = Math.atan2(dx, dz);
      }
    }
    this.group.visible = true;
  }

  triggerWave(cameraPos) {
    if (!this.actions.wave) return;

    this._setTargetYawToward(cameraPos);
    this.rootMotionActive = false;
    this.prevHips = null;
    this.activeActionType = 'wave';
    this.onActionStateChange?.('wave', null);
    this._transitionTo(this.actions.wave, 'wave', 0.18, true);
  }

  triggerRoll() {
    if (!this.actions.roll) return;

    this.actionTargetYaw = null;
    this.rootMotionActive = true;
    this.prevHips = null;
    this.activeActionType = 'roll';
    this.onActionStateChange?.('roll', null);
    this._transitionTo(this.actions.roll, 'roll', 0.16, true);
  }

  triggerDance(cameraPos) {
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
    this.rootMotionActive = ROOT_MOTION_CLIPS.has(entry.clipName.toLowerCase());
    this.prevHips = null;
    this.activeActionType = 'dance';
    this.onActionStateChange?.('dance', entry.label);
    this._transitionTo(entry.action, 'dance', 0.18, true);
    return entry.label;
  }

  update(dt, input, camera) {
    if (!this.mixer) return;

    const clampedDt = Math.min(dt, 0.05);
    this.mixer.update(clampedDt);

    if (this.rootMotionActive && this.hipsBone) {
      const rx = this.hipsBone.position.x;
      const rz = this.hipsBone.position.z;
      if (this.prevHips !== null) {
        const dx = rx - this.prevHips.x;
        const dz = rz - this.prevHips.z;
        const cosY = Math.cos(this.group.rotation.y);
        const sinY = Math.sin(this.group.rotation.y);
        this.group.position.x += (dx * cosY + dz * sinY) * this.scaleFactor;
        this.group.position.z += (-dx * sinY + dz * cosY) * this.scaleFactor;
      }
      this.prevHips = { x: rx, z: rz };
      this.hipsBone.position.x = this.hipsRestX;
      this.hipsBone.position.z = this.hipsRestZ;
    }

    if (!this.group.visible) return;

    const mag = input?.magnitude ?? 0;

    // Interrupt one-shot action cleanly if user pushes the joystick
    if (this.activeActionType !== null && mag >= 0.18) {
      this._clearActiveAction();
    }

    if (this.activeActionType !== null) {
      if (this.actionTargetYaw !== null) {
        const diff = shortestAngleDiff(this.group.rotation.y, this.actionTargetYaw);
        this.group.rotation.y += diff * Math.min(1, clampedDt * 8);
      }
      return;
    }

    if (mag < 0.12) {
      if (this.currentState !== 'idle') {
        this._transitionTo(this.actions.idle, 'idle', CROSSFADE_SEC);
      }
      return;
    }

    const isRunning = mag >= 0.72;
    const targetAnim = isRunning ? 'run' : 'walk';
    if (this.currentState !== targetAnim) {
      if (targetAnim === 'walk' && this.walkActions.length > 0) {
        this.actions.walk =
          this.walkActions[Math.floor(Math.random() * this.walkActions.length)];
      }
      this._transitionTo(this.actions[targetAnim], targetAnim, CROSSFADE_SEC);
    }

    // Camera-relative horizontal movement vectors on XZ plane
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

    const baseSpeed = isRunning ? 3.0 : 1.75;
    const speed = baseSpeed * this.scaleFactor * Math.min(1, mag);

    this.group.position.x += moveX * speed * clampedDt;
    this.group.position.z += moveZ * speed * clampedDt;

    if (Math.hypot(moveX, moveZ) > 0.001) {
      const targetYaw = Math.atan2(moveX, moveZ);
      const diff = shortestAngleDiff(this.group.rotation.y, targetYaw);
      this.group.rotation.y += diff * Math.min(1, clampedDt * 10);
    }
  }
}
