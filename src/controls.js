/**
 * Touch virtual joystick (Pointer Events) + HUD button & desktop keyboard wiring.
 * Prevents WebXR dom-overlay touches from firing XR `select` events via `beforexrselect`.
 */
export function createControls({
  joystickZone,
  joystickThumb,
  waveButton,
  rollButton,
  danceButton,
  scaleUpBtn,
  scaleDownBtn,
  recenterBtn,
  exitBtn,
  onWave,
  onRoll,
  onDance,
  onScaleChange,
  onRecenter,
  onExit,
}) {
  const MAX_RADIUS = 38;
  let activePointerId = null;
  let center = { x: 0, y: 0 };

  const stickInput = { x: 0, y: 0, magnitude: 0 };
  const keysDown = new Set();

  const blockXRSelect = (el) => {
    if (!el) return;
    el.addEventListener('beforexrselect', (e) => {
      e.preventDefault();
    });
  };

  [
    joystickZone,
    waveButton,
    rollButton,
    danceButton,
    scaleUpBtn,
    scaleDownBtn,
    recenterBtn,
    exitBtn,
  ].forEach(blockXRSelect);

  function updateStickFromPoint(clientX, clientY) {
    const dx = clientX - center.x;
    const dy = clientY - center.y;
    const dist = Math.hypot(dx, dy);
    const clampedDist = Math.min(dist, MAX_RADIUS);
    const angle = Math.atan2(dy, dx);

    const knobX = Math.cos(angle) * clampedDist;
    const knobY = Math.sin(angle) * clampedDist;

    if (joystickThumb) {
      joystickThumb.style.transform = `translate(${knobX.toFixed(1)}px, ${knobY.toFixed(1)}px)`;
    }

    const normMag = clampedDist / MAX_RADIUS;
    stickInput.x = knobX / MAX_RADIUS;
    // Invert screen Y so pushing UP produces positive forward (+1)
    stickInput.y = -knobY / MAX_RADIUS;
    stickInput.magnitude = normMag;
  }

  function resetStick() {
    activePointerId = null;
    joystickZone?.classList.remove('active');
    if (joystickThumb) {
      joystickThumb.style.transform = 'translate(0px, 0px)';
    }
    stickInput.x = 0;
    stickInput.y = 0;
    stickInput.magnitude = 0;
  }

  if (joystickZone) {
    joystickZone.addEventListener('pointerdown', (e) => {
      if (activePointerId !== null) return;
      e.preventDefault();
      activePointerId = e.pointerId;
      joystickZone.setPointerCapture(e.pointerId);
      joystickZone.classList.add('active');

      const rect = joystickZone.getBoundingClientRect();
      center = {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      };
      updateStickFromPoint(e.clientX, e.clientY);
    });

    joystickZone.addEventListener(
      'pointermove',
      (e) => {
        if (e.pointerId !== activePointerId) return;
        e.preventDefault();
        updateStickFromPoint(e.clientX, e.clientY);
      },
      { passive: false }
    );

    const endHandler = (e) => {
      if (e.pointerId !== activePointerId) return;
      e.preventDefault();
      resetStick();
    };

    joystickZone.addEventListener('pointerup', endHandler);
    joystickZone.addEventListener('pointercancel', endHandler);
  }

  waveButton?.addEventListener('click', (e) => {
    e.stopPropagation();
    onWave?.();
  });

  rollButton?.addEventListener('click', (e) => {
    e.stopPropagation();
    onRoll?.();
  });

  danceButton?.addEventListener('click', (e) => {
    e.stopPropagation();
    onDance?.();
  });

  scaleUpBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    onScaleChange?.(1.18);
  });

  scaleDownBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    onScaleChange?.(1 / 1.18);
  });

  recenterBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    onRecenter?.();
  });

  exitBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    onExit?.();
  });

  // Desktop keyboard fallback (WASD / Arrow keys + Space wave, R roll, B dance)
  const onKeyDown = (e) => {
    if (e.code === 'Space') {
      if (!e.repeat) onWave?.();
      return;
    }
    if (e.code === 'KeyR') {
      if (!e.repeat) onRoll?.();
      return;
    }
    if (e.code === 'KeyB') {
      if (!e.repeat) onDance?.();
      return;
    }
    keysDown.add(e.code);
  };

  const onKeyUp = (e) => {
    keysDown.delete(e.code);
  };

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);

  function getInput() {
    if (stickInput.magnitude > 0.01) {
      return { ...stickInput };
    }

    let kx = 0;
    let ky = 0;
    if (keysDown.has('KeyW') || keysDown.has('ArrowUp')) ky += 1;
    if (keysDown.has('KeyS') || keysDown.has('ArrowDown')) ky -= 1;
    if (keysDown.has('KeyD') || keysDown.has('ArrowRight')) kx += 1;
    if (keysDown.has('KeyA') || keysDown.has('ArrowLeft')) kx -= 1;

    if (kx !== 0 || ky !== 0) {
      const len = Math.hypot(kx, ky);
      const speedFactor = keysDown.has('ShiftLeft') || keysDown.has('ShiftRight') ? 1.0 : 0.65;
      return {
        x: (kx / len) * speedFactor,
        y: (ky / len) * speedFactor,
        magnitude: speedFactor,
      };
    }

    return { x: 0, y: 0, magnitude: 0 };
  }

  function setActiveActionUI(actionType) {
    waveButton?.classList.toggle('waving', actionType === 'wave');
    rollButton?.classList.toggle('waving', actionType === 'roll');
    danceButton?.classList.toggle('waving', actionType === 'dance');
  }

  return {
    getInput,
    resetStick,
    setActiveActionUI,
    setWavingUI(isWaving) {
      setActiveActionUI(isWaving ? 'wave' : null);
    },
  };
}
