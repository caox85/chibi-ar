import * as THREE from 'three';
import { ChibiCharacter } from './character.js?v=3';
import { resolveCharacterFromURL } from './characters.js?v=3';
import { createControls } from './controls.js?v=2';

const activeCharConfig = resolveCharacterFromURL();

const videoEl = document.getElementById('camera-feed');
const containerEl = document.getElementById('scene-container');
const overlayEl = document.getElementById('ar-overlay');
const partyAudioEl = document.getElementById('party-audio');
const partyFxEl = document.getElementById('party-fx');
const landingBgEl = document.getElementById('landing-bg');
const landingBgImgEl = document.getElementById('landing-bg-img');
const startScreenEl = document.getElementById('start-screen');
const characterTitleEl = document.getElementById('character-title');
const hudEl = document.getElementById('hud');
const modeSubtitleEl = document.getElementById('mode-subtitle');
const progressWrapEl = document.getElementById('progress-wrap');
const progressFillEl = document.getElementById('progress-fill');
const progressLabelEl = document.getElementById('progress-label');
const startArBtn = document.getElementById('btn-start-ar');
const preview3dBtn = document.getElementById('btn-preview-3d');
const startErrorEl = document.getElementById('start-error');
const statusPillEl = document.getElementById('status-pill');

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.01, 60);

const renderer = new THREE.WebGLRenderer({
  antialias: true,
  alpha: true,
  powerPreference: 'high-performance',
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
renderer.xr.enabled = true;
containerEl.appendChild(renderer.domElement);

// Bright, balanced lighting suitable for real-world AR scenes
const hemiLight = new THREE.HemisphereLight(0xffffff, 0x64748b, 1.35);
hemiLight.position.set(0, 3, 0);
scene.add(hemiLight);

const keyLight = new THREE.DirectionalLight(0xffffff, 1.45);
keyLight.position.set(1.8, 3.5, 2.2);
scene.add(keyLight);

const fillLight = new THREE.DirectionalLight(0xdbeafe, 0.55);
fillLight.position.set(-2.0, 1.5, -1.5);
scene.add(fillLight);

// Festive 3D party lights (active only when music is playing)
const partyLightA = new THREE.PointLight(0xff3b5c, 0, 8);
const partyLightB = new THREE.PointLight(0x38bdf8, 0, 8);
scene.add(partyLightA, partyLightB);

// WebXR floor placement reticle
const reticle = new THREE.Mesh(
  new THREE.RingGeometry(0.12, 0.16, 36).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0x38bdf8, side: THREE.DoubleSide })
);
reticle.matrixAutoUpdate = false;
reticle.visible = false;
scene.add(reticle);

// Subtle floor grid for 3D Preview fallback mode
const previewGrid = new THREE.GridHelper(10, 20, 0x38bdf8, 0x334155);
previewGrid.position.y = -0.55;
previewGrid.visible = false;
scene.add(previewGrid);

const character = new ChibiCharacter(activeCharConfig || {});
scene.add(character.group);

let webxrSupported = false;
let activeMode = null; // 'webxr' | 'camera' | 'preview'
let xrSession = null;
let hitTestSource = null;
let hitTestSourceRequested = false;
let xrPlaced = false;
let mediaStream = null;
let lastFrameTime = performance.now();
let defaultStatusText = 'Listo';
let musicPlaying = false;

// Gyroscope state for iOS / non-WebXR camera passthrough
const gyro = {
  enabled: false,
  baseAlpha: null,
  baseBeta: null,
  targetYaw: 0,
  targetPitch: 0,
  currentYaw: 0,
  currentPitch: 0,
};

function setStatus(text) {
  statusPillEl.textContent = text;
}

function setDefaultStatus(text) {
  defaultStatusText = text;
  setStatus(text);
}

function showStartError(msg) {
  startErrorEl.textContent = msg;
  startErrorEl.classList.remove('hidden');
}

function clearStartError() {
  startErrorEl.textContent = '';
  startErrorEl.classList.add('hidden');
}

function setLandingVisible(visible) {
  startScreenEl.classList.toggle('hidden', !visible);
  if (activeCharConfig?.landingImage) {
    landingBgEl?.classList.toggle('hidden', !visible);
  }
}

function setPartyMode(active) {
  if (!partyAudioEl) return;

  if (active) {
    musicPlaying = true;
    partyFxEl?.classList.remove('hidden');
    controls.setMusicUI?.(true);

    partyAudioEl.pause();
    partyAudioEl.currentTime = 0;
    partyAudioEl.muted = false;
    const playPromise = partyAudioEl.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch((err) => {
        console.warn('Audio playback failed:', err);
        setPartyMode(false);
      });
    }
  } else {
    musicPlaying = false;
    partyAudioEl.pause();
    partyAudioEl.currentTime = 0;
    partyAudioEl.muted = true;
    partyFxEl?.classList.add('hidden');
    partyLightA.intensity = 0;
    partyLightB.intensity = 0;
    controls.setMusicUI?.(false);
  }
}

const controls = createControls({
  joystickZone: document.getElementById('joystick-zone'),
  joystickThumb: document.getElementById('joystick-thumb'),
  gaitButton: document.getElementById('btn-gait'),
  musicButton: document.getElementById('btn-music'),
  danceButton: document.getElementById('btn-dance'),
  scaleUpBtn: document.getElementById('btn-scale-up'),
  scaleDownBtn: document.getElementById('btn-scale-down'),
  recenterBtn: document.getElementById('btn-recenter'),
  exitBtn: document.getElementById('btn-exit'),
  onToggleRun: () => {
    const isRun = character.toggleRunMode();
    controls.setRunModeUI?.(isRun);
  },
  onToggleMusic: () => {
    setPartyMode(!musicPlaying);
  },
  onDance: () => {
    if (!character.group.visible) return;
    character.toggleDanceMode(camera.position);
  },
  onScaleChange: (factor) => {
    character.multiplyScale(factor);
  },
  onRecenter: () => {
    recenterCharacter();
  },
  onExit: () => {
    exitSession();
  },
});

controls.setRunModeUI?.(character.runMode);
controls.setDanceModeUI?.(character.danceMode);

character.onDanceModeChange = (enabled) => {
  controls.setDanceModeUI?.(enabled);
};

character.onActionStateChange = (type, label) => {
  if (type === 'wave') {
    setStatus('Saludando 👋');
  } else if (type === 'dance') {
    setStatus(`Bailando: ${label} 💃`);
  } else {
    setStatus(defaultStatusText);
  }
};

function recenterCharacter() {
  character.cancelAction();

  if (activeMode === 'webxr') {
    xrPlaced = false;
    character.group.visible = false;
    reticle.visible = false;
    setDefaultStatus('Apunta al piso y toca para colocar al personaje');
    return;
  }

  // Place character in front of current camera direction on virtual floor (y = -0.55)
  const forward = new THREE.Vector3();
  camera.getWorldDirection(forward);
  forward.y = 0;
  if (forward.lengthSq() < 1e-6) {
    forward.set(0, 0, -1);
  } else {
    forward.normalize();
  }

  const targetPos = new THREE.Vector3(
    camera.position.x + forward.x * 2.0,
    -0.55,
    camera.position.z + forward.z * 2.0
  );
  character.placeAt(targetPos, camera.position, { autoWave: true });
  gyro.baseAlpha = null;
  gyro.baseBeta = null;
}

function onDeviceOrientation(e) {
  if (e.alpha === null || e.beta === null) return;

  if (gyro.baseAlpha === null) {
    gyro.baseAlpha = e.alpha;
    gyro.baseBeta = e.beta;
  }

  let dAlpha = e.alpha - gyro.baseAlpha;
  if (dAlpha > 180) dAlpha -= 360;
  if (dAlpha < -180) dAlpha += 360;
  const dBeta = e.beta - gyro.baseBeta;

  gyro.targetYaw = THREE.MathUtils.clamp(THREE.MathUtils.degToRad(dAlpha) * 0.55, -0.85, 0.85);
  gyro.targetPitch = THREE.MathUtils.clamp(THREE.MathUtils.degToRad(dBeta) * 0.35, -0.4, 0.4);
}

async function startWebXR() {
  clearStartError();
  activeMode = 'webxr';
  xrPlaced = false;
  hitTestSource = null;
  hitTestSourceRequested = false;
  previewGrid.visible = false;
  videoEl.classList.remove('active');
  document.body.classList.remove('preview-mode');

  try {
    const session = await navigator.xr.requestSession('immersive-ar', {
      requiredFeatures: ['hit-test'],
      optionalFeatures: ['dom-overlay', 'local-floor'],
      domOverlay: { root: overlayEl },
    });

    xrSession = session;
    session.addEventListener('end', handleWebXREnd);
    session.addEventListener('select', handleWebXRSelect);

    renderer.xr.setReferenceSpaceType('local');
    await renderer.xr.setSession(session);

    setLandingVisible(false);
    hudEl.classList.remove('hidden');
    character.group.visible = false;
    setDefaultStatus('Apunta al piso y toca para colocar al personaje');
  } catch (err) {
    console.warn('WebXR failed, falling back to camera passthrough:', err);
    activeMode = null;
    await startCameraAR();
  }
}

function handleWebXRSelect() {
  if (activeMode !== 'webxr' || xrPlaced || !reticle.visible) return;
  const pos = new THREE.Vector3().setFromMatrixPosition(reticle.matrix);
  const camPos = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);
  xrPlaced = true;
  reticle.visible = false;
  setDefaultStatus('Usa el joystick para moverlo');
  character.placeAt(pos, camPos, { autoWave: true });
}

function handleWebXREnd() {
  xrSession = null;
  hitTestSource = null;
  hitTestSourceRequested = false;
  reticle.visible = false;
  xrPlaced = false;
  activeMode = null;
  character.setDanceMode(false);
  character.cancelAction();
  character.group.visible = false;
  setPartyMode(false);
  controls.resetStick();
  controls.setRunModeUI?.(character.runMode);
  hudEl.classList.add('hidden');
  setLandingVisible(true);
}

async function startCameraAR() {
  clearStartError();

  // CRITICAL iOS gesture order: request DeviceOrientation permission BEFORE awaiting getUserMedia
  let gyroGranted = false;
  if (typeof DeviceOrientationEvent !== 'undefined') {
    if (typeof DeviceOrientationEvent.requestPermission === 'function') {
      try {
        const res = await DeviceOrientationEvent.requestPermission();
        gyroGranted = res === 'granted';
      } catch (err) {
        console.warn('DeviceOrientation permission skipped/denied:', err);
      }
    } else {
      gyroGranted = true;
    }
  }

  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Tu navegador no permite acceso a la cámara (requiere HTTPS).');
    }

    mediaStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });

    videoEl.srcObject = mediaStream;
    await videoEl.play();
    videoEl.classList.add('active');
  } catch (err) {
    console.error('Camera access error:', err);
    showStartError(
      'No se pudo abrir la cámara. Verifica permisos del navegador o abre en vista 3D.'
    );
    return;
  }

  activeMode = 'camera';
  document.body.classList.remove('preview-mode');
  previewGrid.visible = false;
  reticle.visible = false;

  camera.position.set(0, 0, 0);
  camera.rotation.set(0, 0, 0);

  gyro.enabled = gyroGranted;
  gyro.baseAlpha = null;
  gyro.baseBeta = null;
  gyro.targetYaw = 0;
  gyro.targetPitch = 0;
  gyro.currentYaw = 0;
  gyro.currentPitch = 0;

  if (gyro.enabled) {
    window.addEventListener('deviceorientation', onDeviceOrientation);
  }

  setDefaultStatus('Cámara AR activa · Mueve al personaje');
  character.placeAt(new THREE.Vector3(0, -0.55, -2.0), camera.position, { autoWave: true });
  setLandingVisible(false);
  hudEl.classList.remove('hidden');
}

function startPreview3D() {
  clearStartError();
  activeMode = 'preview';
  document.body.classList.add('preview-mode');
  videoEl.classList.remove('active');
  reticle.visible = false;
  previewGrid.visible = true;

  camera.position.set(0, 0.35, 0.4);
  camera.rotation.set(-0.18, 0, 0);

  setDefaultStatus('Vista 3D · Usa joystick/WASD');
  character.placeAt(new THREE.Vector3(0, -0.55, -1.9), camera.position, { autoWave: true });
  setLandingVisible(false);
  hudEl.classList.remove('hidden');
}

async function exitSession() {
  controls.resetStick();

  if (xrSession) {
    await xrSession.end().catch(() => {});
    return;
  }

  if (mediaStream) {
    mediaStream.getTracks().forEach((track) => track.stop());
    mediaStream = null;
  }
  videoEl.srcObject = null;
  videoEl.classList.remove('active');

  if (gyro.enabled) {
    window.removeEventListener('deviceorientation', onDeviceOrientation);
    gyro.enabled = false;
  }

  previewGrid.visible = false;
  document.body.classList.remove('preview-mode');
  character.setDanceMode(false);
  character.cancelAction();
  character.group.visible = false;
  setPartyMode(false);
  controls.setRunModeUI?.(character.runMode);
  activeMode = null;

  hudEl.classList.add('hidden');
  setLandingVisible(true);
}

function renderLoop(now, frame) {
  const dt = (now - lastFrameTime) / 1000;
  lastFrameTime = now;

  if (activeMode === 'webxr' && frame) {
    const session = renderer.xr.getSession();
    if (session && !xrPlaced) {
      if (!hitTestSourceRequested) {
        hitTestSourceRequested = true;
        session
          .requestReferenceSpace('viewer')
          .then((viewerSpace) => session.requestHitTestSource({ space: viewerSpace }))
          .then((source) => {
            hitTestSource = source;
          })
          .catch(() => {});
      }

      if (hitTestSource) {
        const refSpace = renderer.xr.getReferenceSpace();
        const results = frame.getHitTestResults(hitTestSource);
        if (results.length > 0 && refSpace) {
          const pose = results[0].getPose(refSpace);
          if (pose) {
            reticle.visible = true;
            reticle.matrix.fromArray(pose.transform.matrix);
          }
        } else {
          reticle.visible = false;
        }
      }
    }
  } else if (activeMode === 'camera' && gyro.enabled) {
    const smooth = Math.min(1, dt * 8);
    gyro.currentYaw += (gyro.targetYaw - gyro.currentYaw) * smooth;
    gyro.currentPitch += (gyro.targetPitch - gyro.currentPitch) * smooth;
    camera.rotation.order = 'YXZ';
    camera.rotation.y = gyro.currentYaw;
    camera.rotation.x = gyro.currentPitch;
  }

  if (activeMode) {
    const input = controls.getInput();
    character.update(dt, input, camera);

    if (musicPlaying) {
      const t = now * 0.001;
      const hueA = (t * 0.28) % 1;
      const hueB = (hueA + 0.5) % 1;
      partyLightA.color.setHSL(hueA, 1, 0.58);
      partyLightB.color.setHSL(hueB, 1, 0.58);
      partyLightA.intensity = 2.2;
      partyLightB.intensity = 2.2;

      const base = character.group.position;
      const r = 1.6 * character.scaleFactor + 0.5;
      partyLightA.position.set(base.x + Math.cos(t * 2.1) * r, base.y + 1.2, base.z + Math.sin(t * 2.1) * r);
      partyLightB.position.set(base.x + Math.cos(t * 2.1 + Math.PI) * r, base.y + 1.0, base.z + Math.sin(t * 2.1 + Math.PI) * r);
    }
  }

  renderer.render(scene, camera);
}

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

startArBtn.addEventListener('click', () => {
  if (webxrSupported) {
    startWebXR();
  } else {
    startCameraAR();
  }
});

preview3dBtn.addEventListener('click', () => {
  startPreview3D();
});

async function init() {
  if (!activeCharConfig) {
    document.title = 'QR no válido — Chibi AR';
    if (characterTitleEl) characterTitleEl.textContent = 'QR no válido';
    modeSubtitleEl.textContent = 'Este enlace no corresponde a ningún personaje.';
    progressWrapEl.classList.add('hidden');
    startArBtn.disabled = true;
    preview3dBtn.disabled = true;
    showStartError('Código QR no válido. Escanea el código QR de tu personaje.');
    return;
  }

  document.title = `${activeCharConfig.name} — Chibi AR`;
  if (characterTitleEl) characterTitleEl.textContent = activeCharConfig.name;

  if (activeCharConfig.landingImage && landingBgImgEl) {
    landingBgImgEl.src = activeCharConfig.landingImage;
    landingBgEl?.classList.remove('hidden');
  }

  const isMinimalLanding = Boolean(activeCharConfig.minimalLanding);
  if (isMinimalLanding) {
    startScreenEl.classList.add('minimal-landing');
    startArBtn.textContent = 'Cargando… 0%';
  }

  if (navigator.xr?.isSessionSupported) {
    try {
      webxrSupported = await navigator.xr.isSessionSupported('immersive-ar');
    } catch {
      webxrSupported = false;
    }
  }

  modeSubtitleEl.textContent = webxrSupported
    ? 'WebXR detectado: podrás colocar al personaje sobre el piso real y moverlo.'
    : 'Modo Cámara AR compatible con iPhone/Android: coloca al personaje en tu espacio y muévelo.';

  try {
    await character.load(activeCharConfig.modelUrl, (pct) => {
      progressFillEl.style.width = `${pct}%`;
      progressLabelEl.textContent =
        pct < 100 ? `Cargando modelo 3D (${pct}%)…` : 'Modelo 3D listo';
      if (isMinimalLanding) {
        startArBtn.textContent = pct < 100 ? `Cargando… ${pct}%` : 'Iniciar AR';
      }
    });

    if (isMinimalLanding) {
      progressWrapEl.classList.add('loaded');
      startArBtn.textContent = 'Iniciar AR';
    }
    startArBtn.disabled = false;
    preview3dBtn.disabled = false;
  } catch (err) {
    console.error('Model load error:', err);
    progressWrapEl.classList.add('hidden');
    showStartError(`No se pudo cargar el modelo 3D (${activeCharConfig.modelUrl}).`);
  }

  renderer.setAnimationLoop(renderLoop);
}

init();
