import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { resolveObjModelFromURL } from './obj-models.js?v=4';

const activeModelConfig = resolveObjModelFromURL();

const videoEl = document.getElementById('camera-feed');
const containerEl = document.getElementById('scene-container');
const overlayEl = document.getElementById('ar-overlay');
const startScreenEl = document.getElementById('start-screen');
const modelTitleEl = document.getElementById('model-title');
const hudEl = document.getElementById('hud');
const modeSubtitleEl = document.getElementById('mode-subtitle');
const progressWrapEl = document.getElementById('progress-wrap');
const progressFillEl = document.getElementById('progress-fill');
const progressLabelEl = document.getElementById('progress-label');
const startArBtn = document.getElementById('btn-start-ar');
const cardArBtn = document.getElementById('btn-card-ar');
const preview3dBtn = document.getElementById('btn-preview-3d');
const startErrorEl = document.getElementById('start-error');
const statusPillEl = document.getElementById('status-pill');

const scaleSliderEl = document.getElementById('scale-slider');
const scaleReadoutEl = document.getElementById('scale-readout');
const scaleDownBtn = document.getElementById('btn-scale-down');
const scaleUpBtn = document.getElementById('btn-scale-up');
const repositionBtn = document.getElementById('btn-reposition');
const exitBtn = document.getElementById('btn-exit');
const resizeDockEl = document.getElementById('resize-dock');

// Prevent HUD touches from triggering WebXR floor-placement select events
[
  resizeDockEl,
  scaleDownBtn,
  scaleUpBtn,
  scaleSliderEl,
  repositionBtn,
  exitBtn,
].forEach((el) => {
  el?.addEventListener('beforexrselect', (e) => {
    e.preventDefault();
  });
});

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

const hemiLight = new THREE.HemisphereLight(0xffffff, 0x64748b, 1.35);
hemiLight.position.set(0, 3, 0);
scene.add(hemiLight);

const keyLight = new THREE.DirectionalLight(0xffffff, 1.45);
keyLight.position.set(1.8, 3.5, 2.2);
scene.add(keyLight);

const fillLight = new THREE.DirectionalLight(0xdbeafe, 0.55);
fillLight.position.set(-2.0, 1.5, -1.5);
scene.add(fillLight);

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
previewGrid.position.y = -0.65;
previewGrid.visible = false;
scene.add(previewGrid);

function createShadowTexture() {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(size / 2, size / 2, 4, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.42)');
  grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.16)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const modelGroup = new THREE.Group();
modelGroup.visible = false;
scene.add(modelGroup);

const defaultScale = activeModelConfig?.defaultScale ?? 0.45;
const minScale = activeModelConfig?.minScale ?? 0.1;
const maxScale = activeModelConfig?.maxScale ?? 1.8;
let currentScale = defaultScale;

if (scaleSliderEl) {
  scaleSliderEl.min = String(minScale);
  scaleSliderEl.max = String(maxScale);
  scaleSliderEl.step = '0.01';
  scaleSliderEl.value = String(defaultScale);
}

let webxrSupported = false;
let activeMode = null; // 'webxr' | 'camera' | 'preview'
let xrSession = null;
let hitTestSource = null;
let hitTestSourceRequested = false;
let xrPlaced = false;
let mediaStream = null;
let lastFrameTime = performance.now();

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

function showStartError(msg) {
  startErrorEl.textContent = msg;
  startErrorEl.classList.remove('hidden');
}

function clearStartError() {
  startErrorEl.textContent = '';
  startErrorEl.classList.add('hidden');
}

function setModelScale(nextScale) {
  currentScale = THREE.MathUtils.clamp(nextScale, minScale, maxScale);
  modelGroup.scale.setScalar(currentScale);
  if (scaleSliderEl) {
    scaleSliderEl.value = currentScale.toFixed(2);
  }
  if (scaleReadoutEl) {
    const pct = Math.round((currentScale / defaultScale) * 100);
    scaleReadoutEl.textContent = `${pct}%`;
  }
  return currentScale;
}

setModelScale(defaultScale);

function placeModelAt(position, lookAtPos) {
  modelGroup.position.copy(position);
  if (lookAtPos) {
    const dx = lookAtPos.x - position.x;
    const dz = lookAtPos.z - position.z;
    if (Math.hypot(dx, dz) > 0.001) {
      modelGroup.rotation.y = Math.atan2(dx, dz);
    }
  }
  modelGroup.visible = true;
}

function repositionModel() {
  if (activeMode === 'webxr') {
    xrPlaced = false;
    modelGroup.visible = false;
    reticle.visible = false;
    setStatus('Apunta al piso y toca para colocarlo');
    return;
  }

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
    -0.65,
    camera.position.z + forward.z * 2.0
  );
  placeModelAt(targetPos, camera.position);
  gyro.baseAlpha = null;
  gyro.baseBeta = null;
}

// 1-finger horizontal drag to rotate + 2-finger pinch to scale
const activePointers = new Map();
let pinchStartDist = null;
let pinchStartScale = defaultScale;
let dragLastX = null;

function getPinchDistance() {
  const pts = Array.from(activePointers.values());
  if (pts.length < 2) return 0;
  return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
}

overlayEl.addEventListener('pointerdown', (e) => {
  if (!activeMode || !modelGroup.visible) return;
  if (e.target !== overlayEl && e.target !== hudEl) return;

  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (activePointers.size === 1) {
    dragLastX = e.clientX;
    pinchStartDist = null;
  } else if (activePointers.size === 2) {
    dragLastX = null;
    pinchStartDist = getPinchDistance();
    pinchStartScale = currentScale;
  }
});

overlayEl.addEventListener(
  'pointermove',
  (e) => {
    if (!activePointers.has(e.pointerId)) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointers.size === 1 && dragLastX !== null && modelGroup.visible) {
      const dx = e.clientX - dragLastX;
      dragLastX = e.clientX;
      modelGroup.rotation.y += dx * 0.01;
    } else if (activePointers.size === 2 && pinchStartDist && pinchStartDist > 0) {
      const dist = getPinchDistance();
      setModelScale(pinchStartScale * (dist / pinchStartDist));
    }
  },
  { passive: true }
);

function removePointer(e) {
  activePointers.delete(e.pointerId);
  if (activePointers.size === 1) {
    const [remaining] = activePointers.values();
    dragLastX = remaining.x;
    pinchStartDist = null;
  } else if (activePointers.size === 0) {
    dragLastX = null;
    pinchStartDist = null;
  }
}

overlayEl.addEventListener('pointerup', removePointer);
overlayEl.addEventListener('pointercancel', removePointer);

scaleSliderEl?.addEventListener('input', () => {
  setModelScale(parseFloat(scaleSliderEl.value));
});

scaleDownBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  setModelScale(currentScale / 1.15);
});

scaleUpBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  setModelScale(currentScale * 1.15);
});

repositionBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  repositionModel();
});

exitBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  exitSession();
});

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

    startScreenEl.classList.add('hidden');
    hudEl.classList.remove('hidden');
    modelGroup.visible = false;
    setStatus('Apunta al piso y toca para colocarlo');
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
  setStatus('Ajusta el tamaño o arrastra para girar');
  placeModelAt(pos, camPos);
}

function handleWebXREnd() {
  xrSession = null;
  hitTestSource = null;
  hitTestSourceRequested = false;
  reticle.visible = false;
  xrPlaced = false;
  activeMode = null;
  modelGroup.visible = false;
  activePointers.clear();
  hudEl.classList.add('hidden');
  startScreenEl.classList.remove('hidden');
}

async function startCameraAR() {
  clearStartError();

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

  setStatus('Cámara AR activa · Ajusta el tamaño');
  placeModelAt(new THREE.Vector3(0, -0.65, -2.0), camera.position);
  startScreenEl.classList.add('hidden');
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

  setStatus('Vista 3D · Arrastra para girar o ajusta tamaño');
  placeModelAt(new THREE.Vector3(0, -0.65, -1.9), camera.position);
  startScreenEl.classList.add('hidden');
  hudEl.classList.remove('hidden');
}

async function exitSession() {
  activePointers.clear();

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
  modelGroup.visible = false;
  activeMode = null;

  hudEl.classList.add('hidden');
  startScreenEl.classList.remove('hidden');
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

async function loadModel(url) {
  const loader = new GLTFLoader();
  const gltf = await new Promise((resolve, reject) => {
    loader.load(
      url,
      resolve,
      (xhr) => {
        if (xhr.lengthComputable) {
          const pct = Math.min(100, Math.round((xhr.loaded / xhr.total) * 100));
          progressFillEl.style.width = `${pct}%`;
          progressLabelEl.textContent =
            pct < 100 ? `Cargando modelo 3D (${pct}%)…` : 'Modelo 3D listo';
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
    }
  });
  modelGroup.add(model);

  const shadowSize = activeModelConfig?.shadowSize ?? 1.15;
  const shadowMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(shadowSize, shadowSize),
    new THREE.MeshBasicMaterial({
      map: createShadowTexture(),
      transparent: true,
      depthWrite: false,
      opacity: 0.9,
    })
  );
  shadowMesh.rotation.x = -Math.PI / 2;
  shadowMesh.position.y = 0.002;
  modelGroup.add(shadowMesh);

  progressFillEl.style.width = '100%';
  progressLabelEl.textContent = 'Modelo 3D listo';
}

async function init() {
  if (!activeModelConfig) {
    document.title = 'QR no válido — Visor AR';
    if (modelTitleEl) modelTitleEl.textContent = 'QR no válido';
    modeSubtitleEl.textContent = 'Este enlace no corresponde a ningún modelo.';
    progressWrapEl.classList.add('hidden');
    startArBtn.disabled = true;
    preview3dBtn.disabled = true;
    showStartError('Código QR no válido. Escanea el código QR de tu modelo.');
    return;
  }

  document.title = `${activeModelConfig.name} — Visor AR`;
  if (modelTitleEl) modelTitleEl.textContent = activeModelConfig.name;

  if (activeModelConfig.cardTarget && cardArBtn) {
    cardArBtn.href = `./carta.html?m=${encodeURIComponent(activeModelConfig.id)}`;
    if (activeModelConfig.printableDiameterCm) {
      cardArBtn.textContent = `✨ Tapa QR AR (${activeModelConfig.printableDiameterCm} cm)`;
    }
    cardArBtn.classList.remove('hidden');
  }

  if (navigator.xr?.isSessionSupported) {
    try {
      webxrSupported = await navigator.xr.isSessionSupported('immersive-ar');
    } catch {
      webxrSupported = false;
    }
  }

  modeSubtitleEl.textContent = webxrSupported
    ? 'WebXR detectado: colócalo sobre el piso real y ajusta su tamaño.'
    : 'Modo Cámara AR compatible con iPhone/Android: colócalo en tu espacio y ajusta su tamaño.';

  try {
    await loadModel(activeModelConfig.modelUrl);
    startArBtn.disabled = false;
    preview3dBtn.disabled = false;
  } catch (err) {
    console.error('Model load error:', err);
    progressWrapEl.classList.add('hidden');
    showStartError(`No se pudo cargar el modelo 3D (${activeModelConfig.modelUrl}).`);
  }

  renderer.setAnimationLoop(renderLoop);
}

init();
