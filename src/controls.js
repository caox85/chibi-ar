/**
 * Touch virtual joystick (Pointer Events) + HUD button & desktop keyboard wiring.
 * Prevents WebXR dom-overlay touches from firing XR `select` events via `beforexrselect`.
 */
export function createControls({
  joystickZone,
  joystickThumb,
  gaitButton,
  musicButton,
  danceButton,
  scaleUpBtn,
  scaleDownBtn,
  recenterBtn,
  exitBtn,
  onToggleRun,
  onToggleMusic,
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
    gaitButton,
    musicButton,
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

  gaitButton?.addEventListener('click', (e) => {
    e.stopPropagation();
    onToggleRun?.();
  });

  musicButton?.addEventListener('click', (e) => {
    e.stopPropagation();
    onToggleMusic?.();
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

  // Desktop keyboard fallback (WASD / Arrow keys + B dance, M music, Shift/C toggle run)
  const onKeyDown = (e) => {
    if (e.code === 'KeyB') {
      if (!e.repeat) onDance?.();
      return;
    }
    if (e.code === 'KeyM') {
      if (!e.repeat) onToggleMusic?.();
      return;
    }
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight' || e.code === 'KeyC') {
      if (!e.repeat) onToggleRun?.();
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
      return {
        x: kx / len,
        y: ky / len,
        magnitude: 1.0,
      };
    }

    return { x: 0, y: 0, magnitude: 0 };
  }

  function setRunModeUI(isRunning) {
    if (!gaitButton) return;
    const running = Boolean(isRunning);
    gaitButton.classList.toggle('is-running', running);
    gaitButton.setAttribute('aria-pressed', String(running));
    const emojiEl = gaitButton.querySelector('.gait-emoji, .action-emoji');
    const labelEl = gaitButton.querySelector('.gait-label, .action-label');
    if (emojiEl) emojiEl.textContent = running ? '🏃' : '🚶';
    if (labelEl) labelEl.textContent = running ? 'Correr' : 'Caminar';
  }

  function setMusicUI(isPlaying) {
    if (!musicButton) return;
    const playing = Boolean(isPlaying);
    musicButton.classList.toggle('is-playing', playing);
    musicButton.setAttribute('aria-pressed', String(playing));
    const emojiEl = musicButton.querySelector('.action-emoji');
    if (emojiEl) emojiEl.textContent = playing ? '🔊' : '🎵';
  }

  function setDanceModeUI(isDancing) {
    if (!danceButton) return;
    const active = Boolean(isDancing);
    danceButton.classList.toggle('waving', active);
    danceButton.setAttribute('aria-pressed', String(active));
  }

  function setActiveActionUI(actionType) {
    if (actionType === 'dance') {
      setDanceModeUI(true);
    }
  }

  return {
    getInput,
    resetStick,
    setRunModeUI,
    setMusicUI,
    setDanceModeUI,
    setActiveActionUI,
  };
}
