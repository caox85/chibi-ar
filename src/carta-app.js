import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MindARThree } from 'mindar-image-three';
import { resolveObjModelFromURL } from './obj-models.js?v=5';

const activeModelConfig = resolveObjModelFromURL();

const mindarContainerEl = document.getElementById('mindar-container');
const overlayEl = document.getElementById('ar-overlay');
const startScreenEl = document.getElementById('start-screen');
const modeBadgeEl = document.getElementById('mode-badge');
const modelTitleEl = document.getElementById('model-title');
const cardPreviewBoxEl = document.getElementById('card-preview-box');
const cardPreviewImgEl = document.getElementById('card-preview-img');
const modeSubtitleEl = document.getElementById('mode-subtitle');
const progressWrapEl = document.getElementById('progress-wrap');
const progressFillEl = document.getElementById('progress-fill');
const progressLabelEl = document.getElementById('progress-label');
const startCartaBtn = document.getElementById('btn-start-carta');
const floorModeBtn = document.getElementById('btn-floor-mode');
const startErrorEl = document.getElementById('start-error');

const hudEl = document.getElementById('hud');
const statusPillEl = document.getElementById('status-pill');
const scanGuideEl = document.getElementById('scan-guide');
const scanFrameEl = document.getElementById('scan-frame');
const scanThumbEl = document.getElementById('scan-thumb');
const scanCaptionEl = document.getElementById('scan-caption');
const dockHintEl = document.getElementById('dock-hint');
const exitBtn = document.getElementById('btn-exit');
const scaleSliderEl = document.getElementById('scale-slider');
const scaleReadoutEl = document.getElementById('scale-readout');
const scaleDownBtn = document.getElementById('btn-scale-down');
const scaleUpBtn = document.getElementById('btn-scale-up');

const defaultCardScale = activeModelConfig?.cardScale ?? 0.65;
const minCardScale = 0.2;
const maxCardScale = 1.8;
const cardRotationX = activeModelConfig?.cardRotationX ?? Math.PI / 2;
const cardCenterY = activeModelConfig?.cardCenterY ?? 0;
const cardLiftZ = activeModelConfig?.cardLiftZ ?? 0;
const cardPromptText = activeModelConfig?.cardPrompt || 'Apunta a la tarjeta impresa';
const cardFoundStatusText =
  activeModelConfig?.cardFoundStatus || '¡Tarjeta detectada! Mueve la carta libremente';
const cardHintText =
  activeModelConfig?.cardHint || 'Mueve la tarjeta · Arrastra para girar la figura';
const isCircularTarget = Boolean(activeModelConfig?.printableDiameterCm);
const startButtonLabel = activeModelConfig?.cardStartLabel || '🃏 Iniciar Carta AR';

let currentScale = defaultCardScale;
let targetPopScale = 1;
let currentPopScale = 1;
let preloadedModel = null;
let mindarThree = null;
let arRunning = false;
let targetVisible = false;

const pedestalGroup = new THREE.Group();
const standGroup = new THREE.Group();
standGroup.rotation.x = cardRotationX;
const spinGroup = new THREE.Group();
standGroup.add(spinGroup);
pedestalGroup.add(standGroup);

if (scaleSliderEl) {
  scaleSliderEl.min = String(minCardScale);
  scaleSliderEl.max = String(maxCardScale);
  scaleSliderEl.step = '0.01';
  scaleSliderEl.value = String(defaultCardScale);
}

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

function setFigurineScale(nextScale) {
  currentScale = THREE.MathUtils.clamp(nextScale, minCardScale, maxCardScale);
  spinGroup.scale.setScalar(currentScale);
  spinGroup.position.z = cardLiftZ * currentScale;
  if (scaleSliderEl) {
    scaleSliderEl.value = currentScale.toFixed(2);
  }
  if (scaleReadoutEl) {
    const pct = Math.round((currentScale / defaultCardScale) * 100);
    scaleReadoutEl.textContent = `${pct}%`;
  }
  return currentScale;
}

setFigurineScale(defaultCardScale);

function createCollectorBaseTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const half = size / 2;

  const grad = ctx.createRadialGradient(half, half, 12, half, half, half);
  grad.addColorStop(0, 'rgba(56, 189, 248, 0.55)');
  grad.addColorStop(0.58, 'rgba(245, 158, 11, 0.36)');
  grad.addColorStop(0.84, 'rgba(56, 189, 248, 0.72)');
  grad.addColorStop(1, 'rgba(56, 189, 248, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.75)';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(half, half, half * 0.76, 0, Math.PI * 2);
  ctx.stroke();

  const tex = new THREE.CanvasTexture(canvas);
  tex.encoding = THREE.sRGBEncoding;
  return tex;
}

// 1-finger horizontal drag to spin figurine + 2-finger pinch to resize
const activePointers = new Map();
let dragLastX = null;
let pinchStartDist = null;
let pinchStartScale = defaultCardScale;

function getPinchDistance() {
  const pts = Array.from(activePointers.values());
  if (pts.length < 2) return 0;
  return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
}

overlayEl.addEventListener('pointerdown', (e) => {
  if (!arRunning) return;
  if (e.target !== overlayEl && e.target !== hudEl && e.target !== scanGuideEl) return;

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

    if (activePointers.size === 1 && dragLastX !== null) {
      const dx = e.clientX - dragLastX;
      dragLastX = e.clientX;
      spinGroup.rotation.y += dx * 0.012;
    } else if (activePointers.size === 2 && pinchStartDist && pinchStartDist > 0) {
      const dist = getPinchDistance();
      setFigurineScale(pinchStartScale * (dist / pinchStartDist));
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
  setFigurineScale(parseFloat(scaleSliderEl.value));
});

scaleDownBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  setFigurineScale(currentScale / 1.15);
});

scaleUpBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  setFigurineScale(currentScale * 1.15);
});

exitBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  stopCartaAR();
});

function configureMindarVideo(videoEl) {
  if (!videoEl) return;
  videoEl.muted = true;
  videoEl.playsInline = true;
  videoEl.setAttribute('muted', '');
  videoEl.setAttribute('autoplay', '');
  videoEl.setAttribute('playsinline', '');
  videoEl.setAttribute('webkit-playsinline', '');
  videoEl.addEventListener(
    'loadedmetadata',
    () => {
      videoEl.play().catch(() => {});
    },
    { once: true }
  );
}

function formatCameraStartError(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Permiso de cámara denegado. Permite el acceso a la cámara en los ajustes del navegador y vuelve a intentar.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No se encontró ninguna cámara disponible en este dispositivo.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'La cámara está ocupada por otra aplicación. Cierra otras apps que usen la cámara e inténtalo de nuevo.';
  }
  if (name === 'SecurityError') {
    return 'El navegador bloqueó el acceso a la cámara. Abre este enlace directamente en Safari o Chrome con HTTPS.';
  }
  const detail = typeof err?.message === 'string' && err.message.trim() ? ` (${err.message.trim()})` : '';
  return `No se pudo iniciar la cámara para Carta AR. Verifica permisos, conexión HTTPS o ábrelo directamente en Safari/Chrome.${detail}`;
}

async function startCartaAR() {
  if (!preloadedModel || !activeModelConfig?.cardTarget) return;
  clearStartError();

  if (!window.isSecureContext) {
    showStartError(
      'La cámara AR requiere conexión segura (HTTPS). Abre este enlace directamente en Safari o Chrome.'
    );
    return;
  }

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    showStartError(
      'Este navegador no permite abrir la cámara. Abre el enlace directamente en Safari (iPhone) o Chrome (Android), no desde un visor interno.'
    );
    return;
  }

  startCartaBtn.disabled = true;
  startCartaBtn.textContent = 'Abriendo cámara…';

  let capturedCameraError = null;
  let rawGetUserMedia = null;
  let hadOwnGetUserMedia = false;
  let patchedGetUserMedia = false;
  let videoObserver = null;
  let startupTimerId = null;
  let rejectionHandler = null;
  let startPromise = null;

  try {
    // Observe dynamically created MindAR <video> so iOS Safari / Android Chrome autoplay reliably
    videoObserver = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeName === 'VIDEO') {
            configureMindarVideo(node);
          }
        }
      }
    });
    videoObserver.observe(mindarContainerEl, { childList: true });

    // Capture exact getUserMedia errors that MindAR 1.2.5 swallows (rejects with undefined),
    // and fall back once if facingMode:'environment' fails with OverconstrainedError/NotFoundError
    hadOwnGetUserMedia = Object.prototype.hasOwnProperty.call(
      navigator.mediaDevices,
      'getUserMedia'
    );
    rawGetUserMedia = navigator.mediaDevices.getUserMedia;
    try {
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        try {
          return await rawGetUserMedia.call(navigator.mediaDevices, constraints);
        } catch (camErr) {
          if (
            (camErr?.name === 'OverconstrainedError' || camErr?.name === 'NotFoundError') &&
            constraints?.video &&
            typeof constraints.video === 'object'
          ) {
            try {
              return await rawGetUserMedia.call(navigator.mediaDevices, {
                audio: false,
                video: true,
              });
            } catch (fallbackErr) {
              capturedCameraError = fallbackErr;
              throw fallbackErr;
            }
          }
          capturedCameraError = camErr;
          throw camErr;
        }
      };
      patchedGetUserMedia = true;
    } catch {
      // Ignore if mediaDevices.getUserMedia is non-writable
    }

    mindarThree = new MindARThree({
      container: mindarContainerEl,
      imageTargetSrc: activeModelConfig.cardTarget,
      uiLoading: 'no',
      uiScanning: 'no',
      uiError: 'no',
      filterMinCF: 0.0005,
      filterBeta: 0.005,
      missTolerance: activeModelConfig.missTolerance ?? 8,
    });

    const { renderer, scene, camera } = mindarThree;
    renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;

    const hemiLight = new THREE.HemisphereLight(0xffffff, 0x64748b, 1.35);
    hemiLight.position.set(0, 2, 2);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.45);
    keyLight.position.set(1.5, 2.5, 3.0);
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xdbeafe, 0.6);
    fillLight.position.set(-2.0, -1.0, 2.0);
    scene.add(fillLight);

    const anchor = mindarThree.addAnchor(0);
    anchor.group.add(pedestalGroup);

    anchor.onTargetFound = () => {
      targetVisible = true;
      currentPopScale = 0.25;
      targetPopScale = 1;
      scanGuideEl.classList.add('hidden');
      setStatus(cardFoundStatusText);
    };

    anchor.onTargetLost = () => {
      targetVisible = false;
      scanGuideEl.classList.remove('hidden');
      setStatus(cardPromptText);
    };

    // Guard against MindAR 1.2.5 _startAR() async-Promise bug that can hang forever on unhandled rejection
    const startGuard = new Promise((_, reject) => {
      rejectionHandler = (event) => {
        event.preventDefault();
        reject(
          event.reason instanceof Error
            ? event.reason
            : new Error(String(event.reason || 'Error interno al inicializar el rastreo AR'))
        );
      };
      window.addEventListener('unhandledrejection', rejectionHandler);
      startupTimerId = window.setTimeout(() => {
        reject(new Error('Tiempo de espera agotado al iniciar la cámara o cargar el objetivo AR'));
      }, 20000);
    });

    startPromise = mindarThree.start();
    await Promise.race([startPromise, startGuard]);

    if (mindarThree.video) {
      configureMindarVideo(mindarThree.video);
      if (mindarThree.video.paused) {
        await mindarThree.video.play().catch(() => {});
      }
    }

    arRunning = true;
    targetVisible = false;
    startScreenEl.classList.add('hidden');
    hudEl.classList.remove('hidden');
    scanGuideEl.classList.remove('hidden');
    setStatus(cardPromptText);

    let lastTime = performance.now();
    renderer.setAnimationLoop((now) => {
      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;

      if (targetVisible && Math.abs(targetPopScale - currentPopScale) > 0.002) {
        currentPopScale += (targetPopScale - currentPopScale) * Math.min(1, dt * 10);
        pedestalGroup.scale.setScalar(currentPopScale);
      } else if (targetVisible) {
        pedestalGroup.scale.setScalar(1);
      }

      renderer.render(scene, camera);
    });
  } catch (err) {
    startPromise?.catch(() => {});
    const effectiveErr = capturedCameraError || err;
    console.error('MindAR error:', effectiveErr);
    await stopCartaAR();
    showStartError(formatCameraStartError(effectiveErr));
  } finally {
    if (videoObserver) {
      videoObserver.disconnect();
    }
    if (startupTimerId !== null) {
      window.clearTimeout(startupTimerId);
    }
    if (rejectionHandler) {
      window.removeEventListener('unhandledrejection', rejectionHandler);
    }
    if (patchedGetUserMedia && rawGetUserMedia) {
      try {
        if (hadOwnGetUserMedia) {
          navigator.mediaDevices.getUserMedia = rawGetUserMedia;
        } else {
          delete navigator.mediaDevices.getUserMedia;
        }
      } catch {
        // Ignore restore errors
      }
    }
    startCartaBtn.textContent = startButtonLabel;
    startCartaBtn.disabled = false;
  }
}

async function stopCartaAR() {
  arRunning = false;
  targetVisible = false;
  activePointers.clear();

  if (mindarThree) {
    try {
      mindarThree.renderer?.setAnimationLoop?.(null);
      if (mindarThree.controller) {
        mindarThree.stop();
      }
    } catch {
      // Ignore MindAR cleanup errors if startup failed midway
    }
    try {
      const tracks = mindarThree.video?.srcObject?.getTracks?.() || [];
      tracks.forEach((track) => track.stop());
      if (mindarThree.video) {
        mindarThree.video.srcObject = null;
      }
    } catch {
      // Ignore stream cleanup errors
    }
    mindarThree = null;
  }

  mindarContainerEl.querySelectorAll('video').forEach((videoEl) => {
    try {
      const tracks = videoEl.srcObject?.getTracks?.() || [];
      tracks.forEach((track) => track.stop());
      videoEl.srcObject = null;
    } catch {
      // Ignore stream cleanup errors
    }
  });

  mindarContainerEl.innerHTML = '';
  hudEl.classList.add('hidden');
  startScreenEl.classList.remove('hidden');
  startCartaBtn.textContent = startButtonLabel;
}

async function loadFigurine(url) {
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
            pct < 100 ? `Cargando modelo 3D (${pct}%)…` : 'Figurina lista';
        }
      },
      reject
    );
  });

  preloadedModel = gltf.scene;
  preloadedModel.traverse((obj) => {
    if (obj.isMesh) {
      obj.castShadow = false;
      obj.receiveShadow = false;
    }
  });

  spinGroup.clear();
  preloadedModel.position.set(0, cardCenterY, 0);
  spinGroup.add(preloadedModel);
  spinGroup.rotation.set(0, 0, 0);
  setFigurineScale(defaultCardScale);

  const baseSize = (activeModelConfig?.shadowSize ?? 1.15) * 0.72;
  const baseDisc = new THREE.Mesh(
    new THREE.PlaneGeometry(baseSize, baseSize),
    new THREE.MeshBasicMaterial({
      map: createCollectorBaseTexture(),
      transparent: true,
      depthWrite: false,
    })
  );
  baseDisc.position.z = 0.004;
  pedestalGroup.add(baseDisc);

  progressFillEl.style.width = '100%';
  progressLabelEl.textContent = 'Figurina lista';
}

startCartaBtn?.addEventListener('click', startCartaAR);

async function init() {
  if (!activeModelConfig || !activeModelConfig.cardTarget) {
    document.title = 'Carta AR no disponible';
    if (modelTitleEl) modelTitleEl.textContent = 'Carta no válida';
    modeSubtitleEl.textContent = 'Este enlace no tiene una Carta AR configurada o aún no ha sido publicada.';
    progressWrapEl.classList.add('hidden');
    startCartaBtn.disabled = true;
    showStartError(
      'Código QR no reconocido o página desactualizada. Escanea el código QR oficial de la carta.'
    );
    return;
  }

  const modeTitle = activeModelConfig.subtitle || 'Carta AR';
  document.title = `${activeModelConfig.name} — ${modeTitle}`;
  if (modeBadgeEl && activeModelConfig.cardBadge) {
    modeBadgeEl.textContent = activeModelConfig.cardBadge;
  }
  if (modelTitleEl) {
    modelTitleEl.textContent = isCircularTarget
      ? `${activeModelConfig.name} · Tapa QR AR`
      : `${activeModelConfig.name} · Carta AR`;
  }
  if (modeSubtitleEl && activeModelConfig.cardSubtitle) {
    modeSubtitleEl.textContent = activeModelConfig.cardSubtitle;
  }
  if (startCartaBtn && activeModelConfig.cardStartLabel) {
    startCartaBtn.textContent = activeModelConfig.cardStartLabel;
  }
  if (scanCaptionEl) {
    scanCaptionEl.textContent = cardPromptText;
  }
  if (statusPillEl) {
    statusPillEl.textContent = cardPromptText;
  }
  if (dockHintEl) {
    dockHintEl.textContent = cardHintText;
  }
  if (floorModeBtn) {
    floorModeBtn.href = `./visor.html?m=${encodeURIComponent(activeModelConfig.id)}`;
  }

  if (isCircularTarget) {
    cardPreviewBoxEl?.classList.add('circular');
    scanFrameEl?.classList.add('circular');
    scanThumbEl?.classList.add('circular');
  }

  if (activeModelConfig.cardImage) {
    if (cardPreviewImgEl) {
      cardPreviewImgEl.src = activeModelConfig.cardImage;
      cardPreviewImgEl.alt = isCircularTarget
        ? `Tapa QR AR de ${activeModelConfig.name}`
        : `Tarjeta de referencia de ${activeModelConfig.name}`;
      cardPreviewBoxEl?.classList.remove('hidden');
    }
    if (scanThumbEl) {
      if (!isCircularTarget && scanFrameEl) {
        scanThumbEl.addEventListener('load', () => {
          if (scanThumbEl.naturalWidth > 0 && scanThumbEl.naturalHeight > 0) {
            scanFrameEl.style.aspectRatio = `${scanThumbEl.naturalWidth} / ${scanThumbEl.naturalHeight}`;
            if (scanThumbEl.naturalWidth > scanThumbEl.naturalHeight) {
              scanFrameEl.style.width = 'min(300px, 82vw)';
            }
          }
        });
      }
      scanThumbEl.src = activeModelConfig.cardImage;
      scanThumbEl.classList.remove('hidden');
    }
  }

  try {
    await loadFigurine(activeModelConfig.modelUrl);
    startCartaBtn.disabled = false;
  } catch (err) {
    console.error('Figurine load error:', err);
    progressWrapEl.classList.add('hidden');
    showStartError(`No se pudo cargar la figurina (${activeModelConfig.modelUrl}).`);
  }
}

init();
