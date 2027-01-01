// ==UserScript==
// @name         2MF Auto Buy Packs
// @namespace    https://2mobilefootball.com/
// @version      1.0.0
// @description  Buys packs in Store → Player Packs and saves them for later on 2mobilefootball.com
// @match        https://2mobilefootball.com/*
// @match        https://*.2mobilefootball.com/*
// @updateURL    https://raw.githubusercontent.com/rcatlin01/2-mobile/main/2mf-auto-buy-packs.user.js
// @downloadURL  https://raw.githubusercontent.com/rcatlin01/2-mobile/main/2mf-auto-buy-packs.user.js
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  const PANEL_ID = 'tmf-buy-packs-panel';
  const OTHER_PANEL_IDS = ['tmf-auto-panel', 'tmf-ah-panel', 'tmf-packs-panel'];
  const STORAGE_KEY = '2mf_buy_packs_cfg_v1';
  const TICK_MS = 50;

  // Clean up any previous instance if re-pasted into DevTools Console.
  try {
    const prevLocal = window.__2mfBuyPacksAuto;
    if (prevLocal && typeof prevLocal.destroy === 'function') prevLocal.destroy();
  } catch {
    // Ignore cleanup errors.
  }
  try {
    const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : null;
    if (pageWin && pageWin !== window && pageWin.__2mfBuyPacksAuto && typeof pageWin.__2mfBuyPacksAuto.destroy === 'function') {
      pageWin.__2mfBuyPacksAuto.destroy();
    }
  } catch {
    // Ignore cross-compartment cleanup errors.
  }

  const DEFAULT_CONFIG = {
    packName: 'PRO PACK',
    buyCount: 10,
    minCoins: 0,
    stepDelayMs: 140,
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
        packName: String(parsed.packName ?? DEFAULT_CONFIG.packName).trim() || DEFAULT_CONFIG.packName,
        buyCount: clampNum(parsed.buyCount, 0, 10000, DEFAULT_CONFIG.buyCount),
        minCoins: clampNum(parsed.minCoins, 0, 1000000000, DEFAULT_CONFIG.minCoins),
        stepDelayMs: clampNum(parsed.stepDelayMs, 50, 2000, DEFAULT_CONFIG.stepDelayMs),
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
  let saved = 0;
  let spent = 0;
  let lastPackPrice = 0;
  let lastActionAt = 0;
  let waitingModalClose = false;
  let baselineToast = '';
  let statusText = 'Idle';
  let intervalId = null;

  function setStatus(text) {
    statusText = text;
    if (ui.status) ui.status.textContent = text;
  }

  function updateCounters() {
    if (ui.counters) {
      ui.counters.textContent = `Saved: ${saved} (${spent.toLocaleString()}c)`;
    }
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

  function parseCoins(str) {
    if (str == null) return null;
    const cleaned = String(str).trim();
    if (!cleaned || !/^[0-9][0-9,]*$/.test(cleaned)) return null;
    const num = Number(cleaned.replace(/,/g, ''));
    if (!Number.isInteger(num) || num <= 0) return null;
    return num;
  }

  function getOpenModal() {
    const modal = document.querySelector('dialog#modal[open]');
    return modal && isVisible(modal) ? modal : null;
  }

  function isOnStorePacksScreen() {
    const app = document.getElementById('app');
    if (!app) return false;

    const game = document.getElementById('game');
    if (game && !game.hasAttribute('hidden') && isVisible(game)) return false;

    const dataKey = (app.getAttribute('data-key') || '').toLowerCase();
    if (dataKey === 'packs/packs') return true;
    if (dataKey === 'packs/own') return false;

    if (!app.classList.contains('scr-packs')) return false;
    const tabs = app.querySelectorAll('button, [role="tab"], [role="button"], a');
    for (const tab of tabs) {
      if (!isVisible(tab)) continue;
      if (normText(tab) === 'PLAYER PACKS' && tab.getAttribute('aria-selected') === 'false') {
        return false;
      }
    }
    return true;
  }

  function readHeaderCoins() {
    const app = document.getElementById('app');
    if (!app) return null;

    const candidates = app.querySelectorAll('div, span, button, a, p, strong');
    let bestEl = null;
    let bestCoins = null;
    let bestLen = Infinity;

    for (const el of candidates) {
      if (!isVisible(el)) continue;
      if (el.closest('dialog#modal') || el.closest('#toasts')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top < 0 || rect.top >= 110) continue;

      const text = normText(el);
      if (!text || !text.includes('COINS')) continue;

      const exact = text.match(/^COINS\s+([0-9][0-9,]*)$/);
      const match = exact || text.match(/COINS\s*[^0-9]*([0-9][0-9,]*)/);
      if (!match) continue;

      const num = Number(match[1].replace(/,/g, ''));
      if (!Number.isInteger(num) || num < 0) continue;

      const score = exact ? text.length : text.length + 1000;
      if (score < bestLen || (bestEl && bestEl.contains(el))) {
        bestEl = el;
        bestCoins = num;
        bestLen = score;
      }
    }

    return bestCoins;
  }

  function findSavePackButton(modal) {
    if (!modal) return null;
    const buttons = modal.querySelectorAll('button, [role="button"]');
    for (const el of buttons) {
      if (!isVisible(el)) continue;
      // Explicitly ONLY click SAVE PACK — never OPEN PACK.
      if (normText(el) === 'SAVE PACK') return el;
    }
    return null;
  }

  function findPriceButtonInCard(card) {
    const buttons = card.querySelectorAll('button, [role="button"]');
    for (const btn of buttons) {
      if (!isVisible(btn) || btn.closest('dialog#modal')) continue;
      const text = normText(btn);
      if (!text || text === 'I' || text === 'INFO') continue;
      const price = parseCoins(text);
      if (price !== null) return { el: btn, price };
    }
    return null;
  }

  function findStorePackBuyButton(packName) {
    const app = document.getElementById('app');
    if (!app) return null;

    const target = String(packName || '').trim().toUpperCase();
    if (!target) return null;

    // Primary: explicit Store pack cards (section.deal).
    const deals = app.querySelectorAll('section.deal');
    for (const card of deals) {
      if (!isVisible(card) || card.closest('dialog#modal')) continue;
      if (!normText(card).includes(target)) continue;
      const found = findPriceButtonInCard(card);
      if (found) return found;
    }

    // Fallback: smallest visible container holding target name and a numeric price button.
    const candidates = app.querySelectorAll('section, article, li, div');
    const matches = [];
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      if (el.closest('dialog#modal') || el.closest('#toasts') || el.closest('header') || el.closest('nav')) continue;
      if (!normText(el).includes(target)) continue;
      const found = findPriceButtonInCard(el);
      if (!found) continue;
      matches.push({ el, found });
    }

    const leafMatches = matches.filter(
      (m) => !matches.some((other) => other !== m && m.el.contains(other.el))
    );
    return leafMatches.length > 0 ? leafMatches[0].found : null;
  }

  function getToastText() {
    const toasts = document.getElementById('toasts');
    return toasts ? normText(toasts) : '';
  }

  function readFatalToast() {
    const text = getToastText();
    if (!text || text === baselineToast) return null;
    const fatalPhrases = [
      'NOT ENOUGH COINS',
      'INSUFFICIENT',
      'LIMIT',
      'SOLD OUT',
      'UNAVAILABLE',
      'RATE LIMIT',
      'TOO MANY REQUESTS',
    ];
    for (const phrase of fatalPhrases) {
      if (text.includes(phrase)) return phrase;
    }
    return null;
  }

  function clickElement(el) {
    if (!el) return;
    el.click();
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
    // Mount inside dialog#modal when open so showModal() doesn't make Stop inert.
    const targetParent = modal || document.documentElement;
    if (targetParent && (!ui.panel.isConnected || ui.panel.parentElement !== targetParent)) {
      targetParent.appendChild(ui.panel);
    }
    promotePanel(ui.panel);
  }

  // ---- State machine ----

  function tick() {
    ensurePanelMounted();
    if (!running) return;

    const fatal = readFatalToast();
    if (fatal) {
      stop(`Stopped: ${fatal}`);
      return;
    }

    const now = Date.now();
    const delay = clampNum(cfg.stepDelayMs, 50, 2000, DEFAULT_CONFIG.stepDelayMs);
    if (now - lastActionAt < delay) return;

    const modal = getOpenModal();
    if (modal) {
      if (waitingModalClose) return;
      const saveBtn = findSavePackButton(modal);
      if (!saveBtn) {
        setStatus('Paused (modal open)');
        return;
      }

      lastActionAt = now;
      waitingModalClose = true;
      saved += 1;
      spent += lastPackPrice;
      updateCounters();
      setStatus(`Saving pack (#${saved})...`);
      clickElement(saveBtn);
      return;
    }

    waitingModalClose = false;

    if (cfg.buyCount > 0 && saved >= cfg.buyCount) {
      stop(`Done! Saved ${saved}`);
      return;
    }

    if (!isOnStorePacksScreen()) {
      setStatus('Go to Store → Player Packs');
      return;
    }

    const buy = findStorePackBuyButton(cfg.packName);
    if (!buy) {
      stop('Pack not found / unavailable');
      return;
    }

    const coins = readHeaderCoins();
    if (coins !== null && coins < buy.price) {
      stop('Stopped: not enough coins');
      return;
    }
    if (coins !== null && cfg.minCoins > 0 && coins - buy.price < cfg.minCoins) {
      stop('Stopped: coin reserve reached');
      return;
    }

    lastActionAt = now;
    lastPackPrice = buy.price;
    setStatus(`Buying ${cfg.packName.toUpperCase()}...`);
    clickElement(buy.el);
  }

  // ---- Control API ----

  function start() {
    if (running) return;
    running = true;
    waitingModalClose = false;
    lastActionAt = 0;
    baselineToast = getToastText();
    syncToggleButton();
    setStatus('Running...');
    tick();
  }

  function stop(reason = 'Stopped') {
    running = false;
    waitingModalClose = false;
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
    delete window.__2mfBuyPacksAuto;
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
      'bottom:36px !important',
      'left:12px !important',
      'right:auto !important',
      'top:auto !important',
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
    title.textContent = '2MF Buy Packs';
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

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.style.cssText = [
      'width:100%',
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

    const countersEl = document.createElement('div');
    countersEl.style.cssText = 'font-size:11px;color:#9da7b3;text-align:center;';
    ui.counters = countersEl;
    updateCounters();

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
        'Pack Name',
        cfg.packName,
        'text',
        (v) => {
          cfg.packName = String(v || '').trim() || DEFAULT_CONFIG.packName;
          return cfg.packName;
        },
        { placeholder: 'PRO PACK' }
      ).row
    );
    fieldsWrap.appendChild(
      makeField(
        'Count (0=∞)',
        cfg.buyCount,
        'number',
        (v) => {
          cfg.buyCount = clampNum(v, 0, 10000, DEFAULT_CONFIG.buyCount);
          return cfg.buyCount;
        },
        { min: 0, step: 1 }
      ).row
    );
    fieldsWrap.appendChild(
      makeField(
        'Min Coins',
        cfg.minCoins,
        'number',
        (v) => {
          cfg.minCoins = clampNum(v, 0, 1000000000, DEFAULT_CONFIG.minCoins);
          return cfg.minCoins;
        },
        { min: 0, step: 10000 }
      ).row
    );
    fieldsWrap.appendChild(
      makeField(
        'Delay (ms)',
        cfg.stepDelayMs,
        'number',
        (v) => {
          cfg.stepDelayMs = clampNum(v, 50, 2000, DEFAULT_CONFIG.stepDelayMs);
          return cfg.stepDelayMs;
        },
        { min: 50, max: 2000, step: 20 }
      ).row
    );

    const hint = document.createElement('div');
    hint.textContent = 'Press Esc to stop • Saves every pack';
    hint.style.cssText = 'font-size:10px;color:#8b949e;text-align:center;';

    let collapsed = false;
    collapseBtn.addEventListener('click', () => {
      collapsed = !collapsed;
      body.style.display = collapsed ? 'none' : 'flex';
      collapseBtn.textContent = collapsed ? '+' : '–';
      header.style.marginBottom = collapsed ? '0' : '6px';
    });

    body.appendChild(toggleBtn);
    body.appendChild(countersEl);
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

  exposeApi('__2mfBuyPacksAuto', {
    start,
    stop,
    destroy,
    getConfig: () => ({ ...cfg }),
  });

  console.log('[2MF Buy Packs] Ready. Open Store → Player Packs and click Start in the bottom-left panel. Press Esc to stop.');
})();
