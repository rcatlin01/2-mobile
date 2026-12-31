// ==UserScript==
// @name         2MF Auto Event
// @namespace    https://2mobilefootball.com/
// @version      1.1.3
// @description  Automates repetitive 4th & Goal event grinding on 2mobilefootball.com
// @match        https://2mobilefootball.com/*
// @match        https://*.2mobilefootball.com/*
// @updateURL    https://raw.githubusercontent.com/rcatlin01/2-mobile/main/2mf-auto-event.user.js
// @downloadURL  https://raw.githubusercontent.com/rcatlin01/2-mobile/main/2mf-auto-event.user.js
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  const PANEL_ID = 'tmf-auto-panel';
  const STORAGE_KEY = '2mf_auto_cfg_v1';
  const TICK_MS = 100;

  // Clean up any previous instance if re-pasted into DevTools Console.
  try {
    const prevLocal = window.__2mfAuto;
    if (prevLocal && typeof prevLocal.destroy === 'function') prevLocal.destroy();
  } catch {
    // Ignore cleanup errors.
  }
  try {
    const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : null;
    if (pageWin && pageWin !== window && pageWin.__2mfAuto && typeof pageWin.__2mfAuto.destroy === 'function') {
      pageWin.__2mfAuto.destroy();
    }
  } catch {
    // Ignore cross-compartment cleanup errors.
  }

  const DEFAULT_CONFIG = {
    playType: 'PLAY ACTION',
    playName: 'PISTOL PA DEEP',
    receiver: '2',
    snapDelayMs: 250,
    throwDelayMs: 950,
    bulletHoldMs: 260,
    actionCooldownMs: 450,
    skipCutscene: true,
  };

  function loadConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_CONFIG };
      const parsed = JSON.parse(raw);
      return {
        ...DEFAULT_CONFIG,
        ...parsed,
        playType: String(parsed.playType ?? DEFAULT_CONFIG.playType).trim() || DEFAULT_CONFIG.playType,
        playName: String(parsed.playName ?? DEFAULT_CONFIG.playName).trim() || DEFAULT_CONFIG.playName,
        receiver: String(parsed.receiver ?? DEFAULT_CONFIG.receiver).trim().slice(0, 1) || DEFAULT_CONFIG.receiver,
        snapDelayMs: clampNum(parsed.snapDelayMs, 0, 5000, DEFAULT_CONFIG.snapDelayMs),
        throwDelayMs: clampNum(parsed.throwDelayMs, 0, 5000, DEFAULT_CONFIG.throwDelayMs),
        bulletHoldMs: clampNum(parsed.bulletHoldMs, 40, 2000, DEFAULT_CONFIG.bulletHoldMs),
        actionCooldownMs: clampNum(parsed.actionCooldownMs, 100, 5000, DEFAULT_CONFIG.actionCooldownMs),
        skipCutscene: parsed.skipCutscene !== undefined ? Boolean(parsed.skipCutscene) : DEFAULT_CONFIG.skipCutscene,
      };
    } catch {
      return { ...DEFAULT_CONFIG };
    }
  }

  function saveConfig() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    } catch {
      // Ignore storage errors (private mode / quota).
    }
  }

  function clampNum(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  let cfg = loadConfig();
  let running = false;
  let playPhase = 'idle'; // 'idle' | 'snapping' | 'snapped' | 'throwing' | 'thrown'
  let lastActionAt = 0;
  let postPlayUntil = 0;
  let liveEndedAt = 0;
  let lastSkipTapAt = 0;
  let runs = 0;
  let statusText = 'Idle';
  let intervalId = null;
  let heldKey = null;
  const timers = new Set();

  function trackTimeout(fn, ms) {
    const id = setTimeout(() => {
      timers.delete(id);
      fn();
    }, ms);
    timers.add(id);
    return id;
  }

  function clearAllTimers() {
    for (const id of timers) {
      clearTimeout(id);
    }
    timers.clear();
  }

  function setStatus(text) {
    statusText = text;
    if (ui.status) ui.status.textContent = text;
  }

  function updateRunCount() {
    if (ui.runs) ui.runs.textContent = String(runs);
  }

  // ---- DOM helpers ----

  function normText(el) {
    return ((el && (el.innerText || el.textContent)) || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest('#' + PANEL_ID)) return false;
    if (el.closest('[hidden]')) return false;
    if (el.disabled) return false;
    if (el.getAttribute('aria-disabled') === 'true') return false;

    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (parseFloat(style.opacity) <= 0.05) return false;
    if (style.pointerEvents === 'none') return false;

    const rect = el.getBoundingClientRect();
    return rect.width > 8 && rect.height > 8;
  }

  function hasMatchingDescendant(el, predicate) {
    const descendants = el.querySelectorAll('button, [role="button"], div, li');
    for (const child of descendants) {
      if (isVisible(child) && predicate(child)) return true;
    }
    return false;
  }

  function clickElement(el) {
    if (!el) return;
    el.click();
  }

  function findReplayButton() {
    const targets = ['PLAY AGAIN', 'TRY AGAIN', 'RETRY'];
    const candidates = document.querySelectorAll('button, [role="button"]');
    for (const el of candidates) {
      if (el.id === 'rp' || el.getAttribute('data-g') === 'replay') continue;
      if (!isVisible(el)) continue;
      const text = normText(el);
      if (targets.includes(text)) {
        return { el, text };
      }
    }
    return null;
  }

  function isPlaycallOpen() {
    const labels = ['PLAYCALL', 'SUGGESTED', 'PLAY TYPE', 'FORMATION'];
    const candidates = document.querySelectorAll('h1, h2, h3, h4, button, [role="button"], [role="tab"], div, span');
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const text = normText(el);
      if (labels.includes(text)) return true;
    }
    return false;
  }

  function isCutsceneActive() {
    if (isPlaycallOpen()) return false;
    if (isVisible(document.getElementById('rp'))) return true;
    const banner = document.getElementById('banner');
    if (banner && banner.classList.contains('go') && isVisible(banner)) return true;
    return Date.now() < postPlayUntil;
  }

  function tapCanvasToSkip() {
    const field = document.getElementById('field') || document.getElementById('game');
    if (!field || !field.isConnected) return false;
    const rect = field.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;

    const clientX = Math.round(rect.left + rect.width * 0.25);
    const clientY = Math.round(rect.top + rect.height * 0.35);
    const baseInit = {
      bubbles: true,
      cancelable: true,
      clientX,
      clientY,
      screenX: clientX,
      screenY: clientY,
      button: 0,
      buttons: 1,
    };

    const makePointerOrMouse = (type, overrides = {}) => {
      if (typeof PointerEvent === 'function') {
        return new PointerEvent(type, {
          ...baseInit,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          ...overrides,
        });
      }
      return new MouseEvent(type, { ...baseInit, ...overrides });
    };

    field.dispatchEvent(makePointerOrMouse('pointerdown'));
    field.dispatchEvent(new MouseEvent('mousedown', baseInit));
    field.dispatchEvent(makePointerOrMouse('pointerup', { buttons: 0 }));
    field.dispatchEvent(new MouseEvent('mouseup', { ...baseInit, buttons: 0 }));
    field.dispatchEvent(new MouseEvent('click', { ...baseInit, buttons: 0 }));
    return true;
  }

  function findPlayButton(playName) {
    const target = String(playName || '').trim().toUpperCase();
    if (!target) return null;

    const matchesPlay = (el) => {
      const text = normText(el);
      if (!text) return false;
      return (
        text === target ||
        text.startsWith(target + ' ') ||
        (text.includes(target) && text.length <= target.length + 25)
      );
    };

    const buttons = document.querySelectorAll('button, [role="button"]');
    for (const el of buttons) {
      if (!isVisible(el)) continue;
      if (matchesPlay(el)) return el;
    }

    const cards = document.querySelectorAll('div, li');
    for (const el of cards) {
      if (!isVisible(el)) continue;
      if (window.getComputedStyle(el).cursor !== 'pointer') continue;
      if (!matchesPlay(el)) continue;
      if (hasMatchingDescendant(el, matchesPlay)) continue;
      return el;
    }

    return null;
  }

  function hasOtherPlayTypeIndicator(excludedUpper) {
    const otherCategories = ['RUN', 'SHORT PASS', 'LONG PASS', 'RPO'];
    const candidates = document.querySelectorAll('button, [role="button"], div, span, li');
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const text = normText(el);
      if (!text || text.length > 40) continue;
      if (excludedUpper && text.startsWith(excludedUpper)) continue;
      if (/\b\d+\s+PLAYS\b/.test(text)) return true;
      if (otherCategories.some((cat) => text === cat || text.startsWith(cat + ' '))) {
        return true;
      }
    }
    return false;
  }

  function findPlayTypeButton(playType) {
    const target = String(playType || '').trim().toUpperCase();
    if (!target) return null;

    // Guard: don't match the "◀ PLAY ACTION" back header on the play-list screen.
    if (findPlayButton(cfg.playName)) return null;
    if (!hasOtherPlayTypeIndicator(target)) return null;

    const exactRe = new RegExp('^' + escapeRegex(target) + '(\\s+\\d+\\s+PLAYS)?$');
    const matchesCategory = (el) => {
      const text = normText(el);
      if (!text) return false;
      if (text.includes('◀') || text.includes('←') || text.includes('BACK')) return false;
      return text === target || exactRe.test(text);
    };

    const buttons = document.querySelectorAll('button, [role="button"]');
    for (const el of buttons) {
      if (!isVisible(el)) continue;
      if (matchesCategory(el)) return el;
    }

    const cards = document.querySelectorAll('div, li');
    for (const el of cards) {
      if (!isVisible(el)) continue;
      if (window.getComputedStyle(el).cursor !== 'pointer') continue;
      if (!matchesCategory(el)) continue;
      if (hasMatchingDescendant(el, matchesCategory)) continue;
      return el;
    }

    return null;
  }

  function findSnapButton() {
    const pads = document.getElementById('pads');
    if (!pads || pads.classList.contains('live')) return null;

    const buttons = pads.querySelectorAll('button, [role="button"]');
    for (const el of buttons) {
      if (!isVisible(el)) continue;
      if (normText(el).includes('SNAP')) return el;
    }
    return null;
  }

  // ---- Input helpers ----

  function dispatchKey(type, key, code, keyCode) {
    const target = document.body || document.documentElement || document;
    const evt = new KeyboardEvent(type, {
      key,
      code,
      keyCode,
      which: keyCode,
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(evt);
  }

  function releaseHeldKey() {
    if (!heldKey) return;
    const { key, code, keyCode } = heldKey;
    heldKey = null;
    dispatchKey('keyup', key, code, keyCode);
  }

  function tapKey(key, code, keyCode, holdMs = 60) {
    dispatchKey('keydown', key, code, keyCode);
    trackTimeout(() => {
      dispatchKey('keyup', key, code, keyCode);
    }, Math.max(20, Number(holdMs) || 60));
  }

  function throwToReceiver(numStr, holdMs) {
    const digit = String(numStr).trim().slice(0, 1);
    const num = Number(digit);
    const isDigit = Number.isInteger(num) && num >= 0 && num <= 9;
    const key = isDigit ? digit : '2';
    const code = 'Digit' + key;
    const keyCode = 48 + Number(key);
    const duration = Math.max(40, Number(holdMs) || DEFAULT_CONFIG.bulletHoldMs);

    playPhase = 'throwing';
    heldKey = { key, code, keyCode };
    setStatus(`Throwing bullet to #${key} (${duration}ms)`);
    dispatchKey('keydown', key, code, keyCode);

    trackTimeout(() => {
      if (heldKey && heldKey.key === key) {
        heldKey = null;
        dispatchKey('keyup', key, code, keyCode);
      }
      playPhase = 'thrown';
      if (running) setStatus(`Threw to #${key} — waiting...`);
    }, duration);
  }

  // ---- State machine ----

  function promotePanel(panel) {
    if (!panel || !panel.isConnected) return;
    try {
      if (typeof panel.showPopover === 'function' && !panel.matches(':popover-open')) {
        panel.showPopover();
      }
    } catch {
      // Ignore if popover API is unsupported or unavailable.
    }
  }

  function ensurePanelMounted() {
    if (!ui.panel) return;
    const root = document.documentElement;
    if (root && (!ui.panel.isConnected || ui.panel.parentElement !== root)) {
      root.appendChild(ui.panel);
    }
    promotePanel(ui.panel);
  }

  function tick() {
    ensurePanelMounted();
    if (!running) return;

    const pads = document.getElementById('pads');
    const isLive = Boolean(pads && pads.classList.contains('live'));

    if (isLive) {
      if (playPhase === 'idle' || playPhase === 'snapping') {
        playPhase = 'snapped';
        const delay = clampNum(cfg.throwDelayMs, 0, 5000, DEFAULT_CONFIG.throwDelayMs);
        setStatus(`Live — throwing #${cfg.receiver} in ${delay}ms`);
        trackTimeout(() => {
          if (!running) return;
          const nowPads = document.getElementById('pads');
          if (!nowPads || !nowPads.classList.contains('live')) return;
          if (playPhase !== 'snapped') return;
          throwToReceiver(cfg.receiver, cfg.bulletHoldMs);
        }, delay);
      }
      return;
    }

    // If a live play just ended without hitting a replay button yet, open post-play skip window.
    if (playPhase === 'snapped' || playPhase === 'throwing' || playPhase === 'thrown') {
      releaseHeldKey();
      playPhase = 'idle';
      liveEndedAt = Date.now();
      postPlayUntil = liveEndedAt + 8000;
    }

    const now = Date.now();
    const cooldown = clampNum(cfg.actionCooldownMs, 100, 5000, DEFAULT_CONFIG.actionCooldownMs);
    if (now - lastActionAt >= cooldown) {
      const replay = findReplayButton();
      if (replay) {
        lastActionAt = now;
        postPlayUntil = 0;
        playPhase = 'idle';
        if (replay.text === 'PLAY AGAIN') {
          runs += 1;
          updateRunCount();
        }
        setStatus(`Clicking ${replay.text}`);
        clickElement(replay.el);
        return;
      }

      const playBtn = findPlayButton(cfg.playName);
      if (playBtn) {
        lastActionAt = now;
        postPlayUntil = 0;
        playPhase = 'idle';
        setStatus(`Picking ${cfg.playName.toUpperCase()}`);
        clickElement(playBtn);
        return;
      }

      const playTypeBtn = findPlayTypeButton(cfg.playType);
      if (playTypeBtn) {
        lastActionAt = now;
        postPlayUntil = 0;
        playPhase = 'idle';
        setStatus(`Opening ${cfg.playType.toUpperCase()}`);
        clickElement(playTypeBtn);
        return;
      }

      if (playPhase === 'idle') {
        const snapBtn = findSnapButton();
        if (snapBtn) {
          lastActionAt = now;
          postPlayUntil = 0;
          playPhase = 'snapping';
          const snapDelay = clampNum(cfg.snapDelayMs, 0, 5000, DEFAULT_CONFIG.snapDelayMs);
          setStatus(`Snapping in ${snapDelay}ms`);

          trackTimeout(() => {
            if (!running || playPhase !== 'snapping') return;
            const currentSnap = findSnapButton();
            if (currentSnap) {
              setStatus('Clicking SNAP');
              clickElement(currentSnap);
            }

            // Fallback: if click didn't start the play within 400ms, press Space.
            trackTimeout(() => {
              if (!running || playPhase !== 'snapping') return;
              const checkPads = document.getElementById('pads');
              if (checkPads && checkPads.classList.contains('live')) return;

              setStatus('SNAP fallback: Space');
              tapKey(' ', 'Space', 32, 60);

              trackTimeout(() => {
                if (!running || playPhase !== 'snapping') return;
                const retryPads = document.getElementById('pads');
                if (!retryPads || !retryPads.classList.contains('live')) {
                  playPhase = 'idle';
                  setStatus('Retrying snap...');
                }
              }, 450);
            }, 400);
          }, snapDelay);
          return;
        }
      }
    }

    if (
      cfg.skipCutscene &&
      playPhase === 'idle' &&
      isCutsceneActive() &&
      now - liveEndedAt >= 250 &&
      now - lastSkipTapAt >= 350
    ) {
      if (tapCanvasToSkip()) {
        lastSkipTapAt = now;
        setStatus('Skipping cutscene...');
      }
    }
  }

  // ---- Control API ----

  function start() {
    if (running) return;
    running = true;
    playPhase = 'idle';
    postPlayUntil = 0;
    lastActionAt = 0;
    syncToggleButton();
    setStatus('Running...');
    tick();
  }

  function stop(reason = 'Stopped') {
    running = false;
    playPhase = 'idle';
    postPlayUntil = 0;
    clearAllTimers();
    releaseHeldKey();
    syncToggleButton();
    setStatus(reason);
  }

  function onGlobalKeydown(e) {
    if (e.isTrusted && e.key === 'Escape' && running) {
      stop('Stopped (Esc)');
    }
  }

  function destroy() {
    stop('Destroyed');
    if (intervalId !== null) {
      clearInterval(intervalId);
      intervalId = null;
    }
    window.removeEventListener('keydown', onGlobalKeydown, true);
    const existingPanel = document.getElementById(PANEL_ID);
    if (existingPanel) existingPanel.remove();
    delete window.__2mfAuto;
  }

  // ---- Floating UI ----

  const ui = {};

  function syncToggleButton() {
    if (!ui.toggleBtn) return;
    if (running) {
      ui.toggleBtn.textContent = 'Stop';
      ui.toggleBtn.style.background = '#c0392b';
      ui.toggleBtn.style.borderColor = '#e74c3c';
    } else {
      ui.toggleBtn.textContent = 'Start';
      ui.toggleBtn.style.background = '#1e8449';
      ui.toggleBtn.style.borderColor = '#2ecc71';
    }
  }

  function makeField(labelText, value, type, onChange, extraAttrs = {}) {
    const row = document.createElement('label');
    row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:#d0d7de;';

    const span = document.createElement('span');
    span.textContent = labelText;
    span.style.cssText = 'white-space:nowrap;flex-shrink:0;';

    const input = document.createElement('input');
    input.type = type;
    input.value = String(value);
    Object.entries(extraAttrs).forEach(([k, v]) => input.setAttribute(k, String(v)));
    input.style.cssText = [
      'width:118px',
      'padding:2px 5px',
      'font-size:11px',
      'color:#fff',
      'background:rgba(255,255,255,0.1)',
      'border:1px solid rgba(255,255,255,0.2)',
      'border-radius:4px',
      'outline:none',
      'box-sizing:border-box',
    ].join(';');

    input.addEventListener('change', () => {
      onChange(input.value);
      saveConfig();
    });
    // Prevent game hotkeys from firing while typing in panel inputs.
    input.addEventListener('keydown', (e) => e.stopPropagation());
    input.addEventListener('keyup', (e) => e.stopPropagation());

    row.appendChild(span);
    row.appendChild(input);
    return { row, input };
  }

  function buildPanel() {
    const panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.setAttribute('popover', 'manual');
    panel.style.cssText = [
      'all:initial',
      'position:fixed !important',
      'inset:auto !important',
      'top:56px !important',
      'left:12px !important',
      'right:auto !important',
      'bottom:auto !important',
      'margin:0 !important',
      'display:block !important',
      'visibility:visible !important',
      'opacity:1 !important',
      'z-index:2147483647 !important',
      'pointer-events:auto !important',
      'box-sizing:border-box !important',
      'width:225px !important',
      'padding:8px 10px !important',
      'background:rgba(13,17,23,0.92) !important',
      'color:#f0f6fc !important',
      'border:1px solid rgba(255,255,255,0.22) !important',
      'border-radius:8px !important',
      'box-shadow:0 6px 20px rgba(0,0,0,0.45) !important',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif !important',
      'font-size:12px !important',
      'line-height:1.35 !important',
      'backdrop-filter:blur(6px)',
      'user-select:none',
    ].join(';');

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;';

    const title = document.createElement('strong');
    title.textContent = '2MF Auto';
    title.style.cssText = 'font-size:12px;letter-spacing:0.3px;';

    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.textContent = '–';
    collapseBtn.title = 'Collapse / expand';
    collapseBtn.style.cssText = [
      'width:20px',
      'height:20px',
      'padding:0',
      'line-height:18px',
      'text-align:center',
      'font-size:14px',
      'color:#f0f6fc',
      'background:rgba(255,255,255,0.1)',
      'border:1px solid rgba(255,255,255,0.2)',
      'border-radius:4px',
      'cursor:pointer',
    ].join(';');

    header.appendChild(title);
    header.appendChild(collapseBtn);

    const body = document.createElement('div');
    body.style.cssText = 'display:flex;flex-direction:column;gap:6px;';

    const controlsRow = document.createElement('div');
    controlsRow.style.cssText = 'display:flex;align-items:center;gap:8px;';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.style.cssText = [
      'flex:1',
      'padding:5px 8px',
      'font-size:12px',
      'font-weight:600',
      'color:#fff',
      'border:1px solid #2ecc71',
      'border-radius:5px',
      'cursor:pointer',
    ].join(';');
    toggleBtn.addEventListener('click', () => {
      if (running) stop('Stopped');
      else start();
    });
    ui.toggleBtn = toggleBtn;

    const runsWrap = document.createElement('div');
    runsWrap.style.cssText = 'font-size:11px;color:#9da7b3;white-space:nowrap;';
    runsWrap.appendChild(document.createTextNode('Runs: '));
    const runsVal = document.createElement('span');
    runsVal.textContent = '0';
    runsVal.style.cssText = 'color:#f0f6fc;font-weight:600;';
    runsWrap.appendChild(runsVal);
    ui.runs = runsVal;

    controlsRow.appendChild(toggleBtn);
    controlsRow.appendChild(runsWrap);

    const statusEl = document.createElement('div');
    statusEl.textContent = statusText;
    statusEl.style.cssText = [
      'padding:3px 6px',
      'font-size:11px',
      'color:#c9d1d9',
      'background:rgba(255,255,255,0.06)',
      'border-radius:4px',
      'white-space:nowrap',
      'overflow:hidden',
      'text-overflow:ellipsis',
    ].join(';');
    ui.status = statusEl;

    const fieldsWrap = document.createElement('div');
    fieldsWrap.style.cssText = 'display:flex;flex-direction:column;gap:4px;margin-top:2px;';

    fieldsWrap.appendChild(
      makeField('Play Type', cfg.playType, 'text', (v) => {
        cfg.playType = v.trim() || DEFAULT_CONFIG.playType;
      }).row
    );
    fieldsWrap.appendChild(
      makeField('Play Name', cfg.playName, 'text', (v) => {
        cfg.playName = v.trim() || DEFAULT_CONFIG.playName;
      }).row
    );
    fieldsWrap.appendChild(
      makeField(
        'Receiver #',
        cfg.receiver,
        'number',
        (v) => {
          cfg.receiver = String(clampNum(v, 1, 9, Number(DEFAULT_CONFIG.receiver)));
        },
        { min: 1, max: 9, step: 1 }
      ).row
    );
    fieldsWrap.appendChild(
      makeField(
        'Throw Delay',
        cfg.throwDelayMs,
        'number',
        (v) => {
          cfg.throwDelayMs = clampNum(v, 0, 5000, DEFAULT_CONFIG.throwDelayMs);
        },
        { min: 0, max: 5000, step: 50 }
      ).row
    );
    fieldsWrap.appendChild(
      makeField(
        'Bullet Hold',
        cfg.bulletHoldMs,
        'number',
        (v) => {
          cfg.bulletHoldMs = clampNum(v, 40, 2000, DEFAULT_CONFIG.bulletHoldMs);
        },
        { min: 40, max: 2000, step: 20 }
      ).row
    );

    const skipRow = document.createElement('label');
    skipRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:#d0d7de;cursor:pointer;';
    const skipSpan = document.createElement('span');
    skipSpan.textContent = 'Skip Cutscene';
    const skipInput = document.createElement('input');
    skipInput.type = 'checkbox';
    skipInput.checked = Boolean(cfg.skipCutscene);
    skipInput.style.cssText = 'margin:0;cursor:pointer;';
    skipInput.addEventListener('change', () => {
      cfg.skipCutscene = skipInput.checked;
      saveConfig();
    });
    skipRow.appendChild(skipSpan);
    skipRow.appendChild(skipInput);
    fieldsWrap.appendChild(skipRow);

    const hint = document.createElement('div');
    hint.textContent = 'Press Esc to stop • times in ms';
    hint.style.cssText = 'font-size:10px;color:#8b949e;text-align:center;';

    let collapsed = false;
    collapseBtn.addEventListener('click', () => {
      collapsed = !collapsed;
      body.style.display = collapsed ? 'none' : 'flex';
      collapseBtn.textContent = collapsed ? '+' : '–';
      header.style.marginBottom = collapsed ? '0' : '6px';
    });

    body.appendChild(controlsRow);
    body.appendChild(statusEl);
    body.appendChild(fieldsWrap);
    body.appendChild(hint);

    panel.appendChild(header);
    panel.appendChild(body);
    ui.panel = panel;
    document.documentElement.appendChild(panel);
    promotePanel(panel);

    syncToggleButton();
  }

  function exposeApi(name, api) {
    window[name] = api;
    try {
      const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : null;
      if (pageWin && pageWin !== window) {
        if (typeof cloneInto === 'function' && typeof exportFunction === 'function') {
          const exported = {};
          for (const [k, v] of Object.entries(api)) {
            if (typeof v === 'function') {
              exported[k] = exportFunction(
                (...args) => {
                  const res = v(...args);
                  if (res && typeof res === 'object') {
                    try {
                      return cloneInto(res, pageWin, { cloneFunctions: false });
                    } catch {
                      return undefined;
                    }
                  }
                  return res;
                },
                pageWin
              );
            } else {
              exported[k] = v;
            }
          }
          pageWin[name] = cloneInto(exported, pageWin, { cloneFunctions: true });
        } else {
          pageWin[name] = api;
        }
      }
    } catch {
      // Ignore cross-compartment export issues.
    }
  }

  buildPanel();
  window.addEventListener('keydown', onGlobalKeydown, true);
  intervalId = setInterval(tick, TICK_MS);

  exposeApi('__2mfAuto', {
    start,
    stop,
    destroy,
    getConfig: () => ({ ...cfg }),
  });

  console.log('[2MF Auto] Ready. Click Start in the top-left panel (or call __2mfAuto.start()). Press Esc to stop.');
})();
