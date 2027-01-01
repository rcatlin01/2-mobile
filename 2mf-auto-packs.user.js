// ==UserScript==
// @name         2MF Auto Packs
// @namespace    https://2mobilefootball.com/
// @version      1.0.2
// @description  Automates opening saved packs in Store → My Packs on 2mobilefootball.com
// @match        https://2mobilefootball.com/*
// @match        https://*.2mobilefootball.com/*
// @updateURL    https://raw.githubusercontent.com/rcatlin01/2-mobile/main/2mf-auto-packs.user.js
// @downloadURL  https://raw.githubusercontent.com/rcatlin01/2-mobile/main/2mf-auto-packs.user.js
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  const PANEL_ID = 'tmf-packs-panel';
  const OTHER_PANEL_IDS = ['tmf-auto-panel', 'tmf-ah-panel', 'tmf-buy-packs-panel'];
  const STORAGE_KEY = '2mf_packs_cfg_v1';
  const TICK_MS = 50;

  // Clean up any previous instance if re-pasted into DevTools Console.
  try {
    const prevLocal = window.__2mfPacksAuto;
    if (prevLocal && typeof prevLocal.destroy === 'function') prevLocal.destroy();
  } catch {
    // Ignore cleanup errors.
  }
  try {
    const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : null;
    if (pageWin && pageWin !== window && pageWin.__2mfPacksAuto && typeof pageWin.__2mfPacksAuto.destroy === 'function') {
      pageWin.__2mfPacksAuto.destroy();
    }
  } catch {
    // Ignore cross-compartment cleanup errors.
  }

  const DEFAULT_CONFIG = {
    packFilter: '',
    quickSell: true,
    stepDelayMs: 120,
  };

  function clampNum(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  function loadConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_CONFIG };
      const parsed = JSON.parse(raw);
      return {
        packFilter: String(parsed.packFilter ?? DEFAULT_CONFIG.packFilter).trim(),
        quickSell: parsed.quickSell !== undefined ? Boolean(parsed.quickSell) : DEFAULT_CONFIG.quickSell,
        stepDelayMs: clampNum(parsed.stepDelayMs, 40, 2000, DEFAULT_CONFIG.stepDelayMs),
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

  let cfg = loadConfig();
  let running = false;
  let opened = 0;
  let lastActionAt = 0;
  let finishedSummary = false;
  let statusText = 'Idle';
  let intervalId = null;

  function setStatus(text) {
    statusText = text;
    if (ui.status) ui.status.textContent = text;
  }

  function updateCounters() {
    if (ui.opened) ui.opened.textContent = String(opened);
  }

  // ---- DOM helpers ----

  function normText(el) {
    return ((el && (el.innerText || el.textContent)) || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();
  }

  function isInsideAnyPanel(el) {
    if (!el || !el.closest) return false;
    if (el.closest('#' + PANEL_ID)) return true;
    for (const id of OTHER_PANEL_IDS) {
      if (el.closest('#' + id)) return true;
    }
    return false;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (isInsideAnyPanel(el)) return false;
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

  function isCloseButton(el, text) {
    const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`;
    return text === '×' || text === '✕' || text === 'X' || text === 'CLOSE' || /close/i.test(label);
  }

  function getOpenModal() {
    const modal = document.querySelector('dialog#modal[open]');
    return modal && isVisible(modal) ? modal : null;
  }

  function isOnPacksScreen() {
    const app = document.getElementById('app');
    if (!app) return false;

    const dataKey = (app.getAttribute('data-key') || '').toLowerCase();
    const isPacks = app.classList.contains('scr-packs') || dataKey.startsWith('packs');
    if (!isPacks) return false;

    const game = document.getElementById('game');
    if (game && !game.hasAttribute('hidden') && isVisible(game)) return false;
    return true;
  }

  function clickElement(el) {
    if (!el) return;
    el.click();
  }

  function findModalAction(modal) {
    const buttons = modal.querySelectorAll('button, [role="button"]');
    let skipBtn = null;
    let revealBtn = null;
    let nextPackBtn = null;
    let quickSellBtn = null;
    let continueBtn = null;

    for (const el of buttons) {
      if (!isVisible(el)) continue;
      const text = normText(el);
      if (!text || text === 'SAVE REST' || isCloseButton(el, text)) continue;

      if (!skipBtn && text === 'SKIP') {
        skipBtn = { kind: 'skip', el, text };
      } else if (!revealBtn && text === 'REVEAL ALL') {
        revealBtn = { kind: 'reveal', el, text };
      } else if (!nextPackBtn && text.startsWith('NEXT PACK')) {
        nextPackBtn = { kind: 'next', el, text };
      } else if (!quickSellBtn && text.startsWith('QUICK SELL')) {
        quickSellBtn = { kind: 'quicksell', el, text };
      } else if (!continueBtn && (text === 'CONTINUE' || text === 'DONE' || text === 'FINISH')) {
        continueBtn = { kind: 'continue', el, text };
      }
    }

    if (skipBtn) return skipBtn;
    if (revealBtn) return revealBtn;
    if (nextPackBtn) return nextPackBtn;
    if (cfg.quickSell && quickSellBtn) return quickSellBtn;
    if (continueBtn) return continueBtn;
    return null;
  }

  function findOpenPackButton() {
    const app = document.getElementById('app');
    if (!app) return null;

    const filter = String(cfg.packFilter || '').trim().toUpperCase();

    if (filter) {
      // Find visible pack card containers containing the filter text and an OPEN button.
      const candidates = app.querySelectorAll('article, section, li, div');
      const matches = [];
      for (const el of candidates) {
        if (!isVisible(el)) continue;
        if (el.closest('dialog#modal') || el.closest('header') || el.closest('nav')) continue;
        const text = normText(el);
        if (!text.includes(filter) || !text.includes('OPEN')) continue;
        const btns = Array.from(el.querySelectorAll('button, [role="button"]')).filter(
          (b) => isVisible(b) && !b.closest('dialog#modal')
        );
        const openBtns = btns.filter((b) => {
          const bt = normText(b);
          return bt.startsWith('OPEN ALL') || bt === 'OPEN' || bt === 'OPEN 1';
        });
        if (openBtns.length === 0) continue;
        matches.push({ el, openBtns });
      }

      // Keep smallest (deepest) card containers so we don't accidentally match the whole grid.
      const cards = matches.filter(
        (m) => !matches.some((other) => other !== m && m.el.contains(other.el))
      );

      for (const card of cards) {
        const allBtn = card.openBtns.find((b) => {
          const bt = normText(b);
          return bt.startsWith('OPEN ALL') && !/^OPEN ALL\b.*\bPACKS$/.test(bt);
        });
        if (allBtn) return allBtn;
        const singleBtn = card.openBtns.find((b) => {
          const bt = normText(b);
          return bt === 'OPEN' || bt === 'OPEN 1';
        });
        if (singleBtn) return singleBtn;
      }
      return null;
    }

    // No filter: prefer bottom-right "OPEN ALL <N> PACKS", then any "OPEN ALL", then "OPEN" / "OPEN 1".
    const buttons = Array.from(app.querySelectorAll('button, [role="button"]')).filter(
      (b) => isVisible(b) && !b.closest('dialog#modal')
    );

    const openAllPacks = buttons.find((b) => /^OPEN ALL\b.*\bPACKS$/.test(normText(b)));
    if (openAllPacks) return openAllPacks;

    const anyOpenAll = buttons.find((b) => normText(b).startsWith('OPEN ALL'));
    if (anyOpenAll) return anyOpenAll;

    const singleOpen = buttons.find((b) => {
      const bt = normText(b);
      return bt === 'OPEN' || bt === 'OPEN 1';
    });
    return singleOpen || null;
  }

  // ---- Panel mounting (modal-aware Top Layer) ----

  const ui = {};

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
    const modal = getOpenModal();
    // Mount inside dialog#modal when open so showModal() doesn't make the Stop button inert.
    const targetParent = modal || document.documentElement;
    if (targetParent && (!ui.panel.isConnected || ui.panel.parentElement !== targetParent)) {
      targetParent.appendChild(ui.panel);
    }
    promotePanel(ui.panel);
  }

  // ---- State machine ----

  function isBigOpeningSummary(modal) {
    if (!modal || modal.classList.contains('opening')) return false;
    const dataWhat = modal.getAttribute('data-what') || '';
    return normText(modal).includes('YOUR BIG OPENING') || /big opening/i.test(dataWhat);
  }

  function isMultiPackOpening(modal) {
    if (!modal || !modal.classList.contains('opening')) return false;
    return /\bPACK\s+\d+\s+OF\s+([2-9]|\d{2,})\b/.test(normText(modal));
  }

  function tick() {
    ensurePanelMounted();
    if (!running) return;

    const now = Date.now();
    const delay = clampNum(cfg.stepDelayMs, 40, 2000, DEFAULT_CONFIG.stepDelayMs);
    if (now - lastActionAt < delay) return;

    const modal = getOpenModal();
    if (modal) {
      const action = findModalAction(modal);
      if (!action) return;

      // Never click the final CONTINUE on the "YOUR BIG OPENING" summary screen.
      if (isBigOpeningSummary(modal)) {
        if (action.kind === 'quicksell') {
          lastActionAt = now;
          setStatus('Quick selling coins...');
          clickElement(action.el);
          return;
        }
        if (action.kind === 'continue') {
          stop(`Done! Opened ${opened}`);
          return;
        }
      }

      if (action.kind === 'continue') {
        if (isMultiPackOpening(modal)) {
          // Final pack of a batch (e.g. "Pack 5 of 5"): click CONTINUE to open YOUR BIG OPENING.
          lastActionAt = now;
          opened += 1;
          updateCounters();
          setStatus('Opening summary...');
          clickElement(action.el);
          return;
        }
        // Single-pack result screen: don't dismiss it so the user can view the outcome.
        if (modal.classList.contains('opening')) {
          opened += 1;
          updateCounters();
        }
        stop(`Done! Opened ${opened}`);
        return;
      }

      lastActionAt = now;
      if (action.kind === 'skip') {
        setStatus('Skipping animation...');
      } else if (action.kind === 'reveal') {
        setStatus('Revealing cards...');
      } else if (action.kind === 'next') {
        opened += 1;
        updateCounters();
        setStatus(`Next pack (#${opened})...`);
      } else if (action.kind === 'quicksell') {
        setStatus('Quick selling coins...');
      }
      clickElement(action.el);
      return;
    }

    if (!isOnPacksScreen()) {
      setStatus('Go to Store → My Packs');
      return;
    }

    const openBtn = findOpenPackButton();
    if (finishedSummary && !openBtn) {
      stop(`Done! Opened ${opened}`);
      return;
    }

    if (openBtn) {
      finishedSummary = false;
      lastActionAt = now;
      setStatus('Opening packs...');
      clickElement(openBtn);
      return;
    }

    stop(opened > 0 ? `Done! Opened ${opened}` : 'No packs found');
  }

  // ---- Control API ----

  function start() {
    if (running) return;
    running = true;
    finishedSummary = false;
    lastActionAt = 0;
    syncToggleButton();
    setStatus('Running...');
    tick();
  }

  function stop(reason = 'Stopped') {
    running = false;
    finishedSummary = false;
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
    const existing = document.getElementById(PANEL_ID);
    if (existing) existing.remove();
    delete window.__2mfPacksAuto;
  }

  // ---- Floating UI ----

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
      'width:108px',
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
      const next = onChange(input.value);
      if (next !== undefined) input.value = String(next);
      saveConfig();
    });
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
      'right:12px !important',
      'left:auto !important',
      'bottom:auto !important',
      'margin:0 !important',
      'display:block !important',
      'visibility:visible !important',
      'opacity:1 !important',
      'z-index:2147483647 !important',
      'pointer-events:auto !important',
      'box-sizing:border-box !important',
      'width:230px !important',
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
    title.textContent = '2MF Auto Packs';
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

    const openedWrap = document.createElement('div');
    openedWrap.style.cssText = 'font-size:11px;color:#9da7b3;white-space:nowrap;';
    openedWrap.appendChild(document.createTextNode('Opened: '));
    const openedVal = document.createElement('span');
    openedVal.textContent = '0';
    openedVal.style.cssText = 'color:#f0f6fc;font-weight:600;';
    openedWrap.appendChild(openedVal);
    ui.opened = openedVal;

    controlsRow.appendChild(toggleBtn);
    controlsRow.appendChild(openedWrap);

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
      makeField(
        'Pack Filter',
        cfg.packFilter,
        'text',
        (v) => {
          cfg.packFilter = String(v || '').trim();
          return cfg.packFilter;
        },
        { placeholder: 'All packs' }
      ).row
    );
    fieldsWrap.appendChild(
      makeField(
        'Step Delay (ms)',
        cfg.stepDelayMs,
        'number',
        (v) => {
          cfg.stepDelayMs = clampNum(v, 40, 2000, DEFAULT_CONFIG.stepDelayMs);
          return cfg.stepDelayMs;
        },
        { min: 40, max: 2000, step: 20 }
      ).row
    );

    const qsRow = document.createElement('label');
    qsRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:#d0d7de;cursor:pointer;';
    const qsSpan = document.createElement('span');
    qsSpan.textContent = 'Quick Sell Coins';
    const qsInput = document.createElement('input');
    qsInput.type = 'checkbox';
    qsInput.checked = Boolean(cfg.quickSell);
    qsInput.style.cssText = 'margin:0;cursor:pointer;';
    qsInput.addEventListener('change', () => {
      cfg.quickSell = qsInput.checked;
      saveConfig();
    });
    qsRow.appendChild(qsSpan);
    qsRow.appendChild(qsInput);
    fieldsWrap.appendChild(qsRow);

    const hint = document.createElement('div');
    hint.textContent = 'Press Esc to stop • blank = all packs';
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

  exposeApi('__2mfPacksAuto', {
    start,
    stop,
    destroy,
    getConfig: () => ({ ...cfg }),
  });

  console.log('[2MF Packs] Ready. Open Store → My Packs and click Start in the top-right panel. Press Esc to stop.');
})();
