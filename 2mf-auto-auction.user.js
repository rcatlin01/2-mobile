// ==UserScript==
// @name         2MF Auto Auction House
// @namespace    https://2mobilefootball.com/
// @version      1.4.0
// @description  Auto-refreshes and buys matching deals in the 2mobilefootball.com Auction House
// @match        https://2mobilefootball.com/*
// @match        https://*.2mobilefootball.com/*
// @updateURL    https://raw.githubusercontent.com/rcatlin01/2-mobile/main/2mf-auto-auction.user.js
// @downloadURL  https://raw.githubusercontent.com/rcatlin01/2-mobile/main/2mf-auto-auction.user.js
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  const PANEL_ID = 'tmf-ah-panel';
  const EVENT_PANEL_ID = 'tmf-auto-panel';
  const STORAGE_KEY = '2mf_ah_cfg_v3';
  const LEGACY_STORAGE_KEYS = ['2mf_ah_cfg_v2', '2mf_ah_cfg_v1'];
  const TICK_MS = 40;
  const HOT_BURST_DEBOUNCE_MS = 100;
  const HOT_BURST_DURATION_MS = 15000;
  const DROP_COOLDOWN_MS = 120000;
  const LOAD_FAILSAFE_MS = 3500;
  const FAILED_TTL_MS = 2000;
  const OPEN_TIMEOUT_MS = 1500;
  const BUY_STUCK_TIMEOUT_MS = 1800;
  const COIN_SETTLE_MS = 350;
  const CONFIRM_TIMEOUT_MS = 650;

  // Clean up any previous instance if re-pasted into DevTools Console.
  try {
    const prevLocal = window.__2mfAhAuto;
    if (prevLocal && typeof prevLocal.destroy === 'function') prevLocal.destroy();
  } catch {
    // Ignore cleanup errors.
  }
  try {
    const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : null;
    if (pageWin && pageWin !== window && pageWin.__2mfAhAuto && typeof pageWin.__2mfAhAuto.destroy === 'function') {
      pageWin.__2mfAhAuto.destroy();
    }
  } catch {
    // Ignore cross-compartment cleanup errors.
  }

  const DEFAULT_CONFIG = {
    maxBuyPrice: 500,
    maxBuys: 10,
    maxBuysPerDrop: 2,
    refreshMs: 450,
    clickDelayMs: 0,
    useDropWindow: true,
    dropWindowSec: 30,
  };

  function clampNum(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  function loadConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          maxBuyPrice: clampNum(parsed.maxBuyPrice, 0, 100000000, DEFAULT_CONFIG.maxBuyPrice),
          maxBuys: clampNum(parsed.maxBuys, 0, 10000, DEFAULT_CONFIG.maxBuys),
          maxBuysPerDrop: clampNum(parsed.maxBuysPerDrop, 0, 1000, DEFAULT_CONFIG.maxBuysPerDrop),
          refreshMs: clampNum(parsed.refreshMs, 250, 60000, DEFAULT_CONFIG.refreshMs),
          clickDelayMs: clampNum(parsed.clickDelayMs, 0, 3000, DEFAULT_CONFIG.clickDelayMs),
          useDropWindow:
            parsed.useDropWindow !== undefined
              ? Boolean(parsed.useDropWindow)
              : DEFAULT_CONFIG.useDropWindow,
          dropWindowSec: clampNum(parsed.dropWindowSec, 5, 145, DEFAULT_CONFIG.dropWindowSec),
        };
      }
      for (const legacyKey of LEGACY_STORAGE_KEYS) {
        const legacyRaw = localStorage.getItem(legacyKey);
        if (!legacyRaw) continue;
        const legacy = JSON.parse(legacyRaw);
        return {
          maxBuyPrice: clampNum(legacy.maxBuyPrice, 0, 100000000, DEFAULT_CONFIG.maxBuyPrice),
          maxBuys: clampNum(legacy.maxBuys, 0, 10000, DEFAULT_CONFIG.maxBuys),
          maxBuysPerDrop: DEFAULT_CONFIG.maxBuysPerDrop,
          refreshMs: DEFAULT_CONFIG.refreshMs,
          clickDelayMs: DEFAULT_CONFIG.clickDelayMs,
          useDropWindow:
            legacy.useDropWindow !== undefined
              ? Boolean(legacy.useDropWindow)
              : DEFAULT_CONFIG.useDropWindow,
          dropWindowSec: clampNum(legacy.dropWindowSec, 5, 145, DEFAULT_CONFIG.dropWindowSec),
        };
      }
      return { ...DEFAULT_CONFIG };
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
  let phase = 'idle'; // 'idle' | 'opening' | 'buying' | 'confirming'
  let buys = 0;
  let dropBuys = 0;
  let spent = 0;
  let refreshes = 0;
  let lastRefreshAt = 0;
  let hotBurstUntil = 0;
  let lastWinAt = 0;
  let lastWinWindowIndex = null;
  let cappedWindowIndex = null;
  let dropCooldownUntil = 0;
  let modalOpenedAt = 0;
  let modalClosedAt = 0;
  let buyClickedAt = 0;
  let preBuyCoins = null;
  let pendingCardKey = null;
  let pendingPrice = 0;
  let baselineToast = '';
  let preBuyToastNodes = new Set();
  let statusText = 'Idle';
  let intervalId = null;
  let domObserver = null;
  let observerScheduled = false;
  const failedCards = new Map();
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

  function updateCounters() {
    if (!ui.counters) return;
    if (cfg.maxBuysPerDrop > 0) {
      ui.counters.textContent = `Buys: ${buys} (${dropBuys}/${cfg.maxBuysPerDrop}) • ${spent.toLocaleString()}c • Ref: ${refreshes}`;
    } else {
      ui.counters.textContent = `Buys: ${buys} (${spent.toLocaleString()}c) • Ref: ${refreshes}`;
    }
  }

  function pruneFailedCards(now) {
    for (const [key, expiresAt] of failedCards.entries()) {
      if (now >= expiresAt) failedCards.delete(key);
    }
  }

  function markFailed(key, ttlMs = FAILED_TTL_MS) {
    if (!key) return;
    failedCards.set(key, Date.now() + ttlMs);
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
    if (el.closest('#' + EVENT_PANEL_ID)) return false;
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
    if (!cleaned || cleaned.includes('--')) return null;
    const match = cleaned.match(/([0-9][0-9,]*)/);
    if (!match) return null;
    const num = Number(match[1].replace(/,/g, ''));
    if (!Number.isInteger(num) || num <= 0) return null;
    return num;
  }

  function countOccurrences(haystack, needle) {
    if (!haystack || !needle) return 0;
    let count = 0;
    let idx = 0;
    while (true) {
      idx = haystack.indexOf(needle, idx);
      if (idx === -1) break;
      count += 1;
      idx += needle.length;
    }
    return count;
  }

  function clickElement(el) {
    if (!el) return;
    el.click();
  }

  function isOnAuctionBrowse() {
    const app = document.getElementById('app');
    if (!app) return false;

    const dataKey = (app.getAttribute('data-key') || '').toLowerCase();
    const isMarket = app.classList.contains('scr-market') || dataKey.startsWith('market');
    if (!isMarket) return false;

    const game = document.getElementById('game');
    if (game && !game.hasAttribute('hidden') && isVisible(game)) return false;

    if (dataKey.startsWith('market/') && dataKey !== 'market/buy') return false;

    const tabs = app.querySelectorAll('button, [role="tab"], [role="button"], a');
    for (const tab of tabs) {
      if (!isVisible(tab)) continue;
      if (normText(tab) === 'BROWSE' && tab.getAttribute('aria-selected') === 'false') {
        return false;
      }
    }

    return true;
  }

  function getOpenModal() {
    const modal = document.querySelector('dialog#modal[open]');
    return modal && isVisible(modal) ? modal : null;
  }

  function findModalBuyNowButton(modal) {
    if (!modal) return null;
    const buttons = modal.querySelectorAll('button, [role="button"]');
    for (const el of buttons) {
      if (!isVisible(el)) continue;
      const text = normText(el);
      if (!text.startsWith('BUY NOW')) continue;
      const pricePart = text.slice('BUY NOW'.length).trim();
      const price = parseCoins(pricePart);
      return { el, price, text };
    }
    return null;
  }

  function findModalCloseButton(modal) {
    if (!modal) return null;
    const buttons = modal.querySelectorAll('button, [role="button"]');
    for (const el of buttons) {
      if (!isVisible(el)) continue;
      const text = normText(el);
      const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`;
      if (text === '×' || text === '✕' || text === 'X' || text === 'CLOSE' || /close/i.test(label)) {
        return el;
      }
    }
    return null;
  }

  function findRefreshButton() {
    const app = document.getElementById('app') || document;

    // Primary: explicit refresh/reload metadata or label.
    const buttons = app.querySelectorAll('button, [role="button"]');
    for (const el of buttons) {
      if (!isVisible(el)) continue;
      if (el.closest('dialog#modal')) continue;
      const meta = [
        el.getAttribute('aria-label') || '',
        el.getAttribute('title') || '',
        el.getAttribute('data-action') || '',
        el.getAttribute('data-g') || '',
        normText(el),
      ].join(' ');
      if (/refresh|reload/i.test(meta)) return el;
    }

    // Fallback: rightmost visible button on the tab row to the right of "JUST SOLD".
    const candidates = app.querySelectorAll('button, [role="tab"], [role="button"], a, div, span');
    let anchor = null;
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      if (el.closest('dialog#modal')) continue;
      const text = normText(el);
      if (text === 'JUST SOLD' || text === 'MY BIDS') {
        if (text === 'JUST SOLD') {
          anchor = el;
          break;
        }
        if (!anchor) anchor = el;
      }
    }
    if (!anchor) return null;

    const anchorRect = anchor.getBoundingClientRect();
    let row = anchor.parentElement;
    while (row && row !== app && !normText(row).includes('BROWSE')) {
      row = row.parentElement;
    }
    if (!row || !normText(row).includes('BROWSE')) return null;

    const rowButtons = row.querySelectorAll('button, [role="button"]');
    let best = null;
    let bestRight = -Infinity;
    for (const btn of rowButtons) {
      if (!isVisible(btn)) continue;
      if (btn.closest('dialog#modal')) continue;
      const rect = btn.getBoundingClientRect();
      if (rect.left >= anchorRect.right - 20 && rect.right > bestRight) {
        best = btn;
        bestRight = rect.right;
      }
    }
    return best;
  }

  function extractBuyNowPriceFromCardText(text) {
    const match = text.match(/BUY NOW\s*[^0-9-]*([0-9][0-9,]*|--)/);
    if (!match) return null;
    return parseCoins(match[1]);
  }

  function computeEndTimeBucket(text) {
    const match = text.match(/(\d{2})\s*:\s*(\d{2})\s*:\s*(\d{2})/);
    if (!match) return '';
    const remSec = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    if (!Number.isFinite(remSec)) return '';
    return String(Math.round((Date.now() / 1000 + remSec) / 15));
  }

  function buildCardObject(el) {
    const text = normText(el);
    if (!text) return null;
    if (
      text.includes('SOLD') ||
      text.includes('EXPIRED') ||
      text.includes('ENDED') ||
      text.includes('00:00:00')
    ) {
      return null;
    }
    const price = extractBuyNowPriceFromCardText(text);
    if (price === null) return null;

    const label = text.slice(0, 60);
    const domId = (
      el.getAttribute('data-id') ||
      el.getAttribute('data-lot') ||
      el.getAttribute('data-auction') ||
      el.getAttribute('data-key') ||
      el.id ||
      ''
    ).trim();
    const key = domId
      ? `id:${domId}`
      : `${text.replace(/\d{2}\s*:\s*\d{2}\s*:\s*\d{2}/g, '').slice(0, 80)}::${computeEndTimeBucket(text)}::${price}`;
    return { el, price, key, label };
  }

  function findListingCards() {
    const app = document.getElementById('app');
    if (!app) return [];

    const skipContainer = (el) =>
      Boolean(el.closest('dialog#modal') || el.closest('#toasts') || el.closest('header') || el.closest('nav'));

    let rawElements = [];

    // Primary: explicit auction card classes/attributes.
    const explicit = app.querySelectorAll('.lot, [data-lot], [data-auction]');
    for (const el of explicit) {
      if (!isVisible(el) || skipContainer(el)) continue;
      if (normText(el).includes('BUY NOW')) {
        rawElements.push(el);
      }
    }

    // Fallback: locate elements containing "BUY NOW" and climb to the single-card container.
    if (rawElements.length === 0) {
      const seen = new Set();
      const all = app.querySelectorAll('button, article, li, div, span');
      for (const el of all) {
        if (!isVisible(el) || skipContainer(el)) continue;
        const text = normText(el);
        if (!text.includes('BUY NOW')) continue;
        if (countOccurrences(text, 'BUY NOW') !== 1) continue;

        let card = el;
        while (card && card !== app) {
          const ct = normText(card);
          if (ct.includes('START PRICE') && ct.includes('BUY NOW') && countOccurrences(ct, 'BUY NOW') === 1) {
            break;
          }
          if (countOccurrences(ct, 'BUY NOW') > 1) {
            card = null;
            break;
          }
          card = card.parentElement;
        }
        if (!card || card === app || skipContainer(card)) continue;
        if (!seen.has(card)) {
          seen.add(card);
          rawElements.push(card);
        }
      }
    }

    // Deduplicate ancestor/descendant overlaps by keeping the smallest element.
    const unique = rawElements.filter(
      (el) => !rawElements.some((other) => other !== el && el.contains(other))
    );

    const cards = [];
    for (const el of unique) {
      const obj = buildCardObject(el);
      if (obj) cards.push(obj);
    }

    return cards;
  }

  function isQualifyingCard(card) {
    if (!card) return false;
    if (failedCards.has(card.key)) return false;
    if (cfg.maxBuyPrice > 0 && card.price > cfg.maxBuyPrice) return false;
    return true;
  }

  function findFirstQualifyingCard() {
    const app = document.getElementById('app');
    if (!app) return null;

    const skipContainer = (el) =>
      Boolean(el.closest('dialog#modal') || el.closest('#toasts') || el.closest('header') || el.closest('nav'));

    // Fast path: check explicit auction cards in DOM order and return immediately on first match.
    const explicit = app.querySelectorAll('.lot, [data-lot], [data-auction]');
    for (const el of explicit) {
      if (!isVisible(el) || skipContainer(el)) continue;
      if (!normText(el).includes('BUY NOW')) continue;
      const card = buildCardObject(el);
      if (isQualifyingCard(card)) return card;
    }

    const cards = findListingCards();
    for (const card of cards) {
      if (isQualifyingCard(card)) return card;
    }
    return null;
  }

  function hasVisibleBrowseContent() {
    const app = document.getElementById('app');
    if (!app) return true;

    const skip = (el) =>
      Boolean(el.closest('dialog#modal') || el.closest('#toasts') || el.closest('header') || el.closest('nav'));

    // Check 1: any visible auction card (including ITEM SOLD cards).
    const lotEls = app.querySelectorAll('.lot, [data-lot], [data-auction]');
    for (const el of lotEls) {
      if (!isVisible(el) || skip(el)) continue;
      return true;
    }

    // Check 2: visible empty-state or card-state text element (not whole #app text).
    const loadedPhrases = [
      'NOBODY IS SELLING',
      'TRY A WIDER SEARCH',
      'NO AUCTIONS',
      'ITEM SOLD',
      'AUCTION COMPLETE',
      'START PRICE',
      'BUY NOW',
    ];
    const msgEls = app.querySelectorAll('p, div, span, h2, h3');
    for (const el of msgEls) {
      if (!isVisible(el) || skip(el)) continue;
      const text = normText(el);
      if (!text || text.length >= 140) continue;
      if (loadedPhrases.some((p) => text.includes(p))) return true;
    }

    // Check 3: fallback listing card check if cards don't use .lot attributes.
    if (findListingCards().length > 0) return true;

    return false;
  }

  function isBrowseLoading() {
    return !hasVisibleBrowseContent();
  }

  function isRefreshingSpinnerVisible() {
    return isBrowseLoading();
  }

  function getToastText() {
    const toasts = document.getElementById('toasts');
    return toasts ? normText(toasts) : '';
  }

  function getNewToastTexts() {
    const toasts = document.getElementById('toasts');
    if (!toasts) return [];
    const children = Array.from(toasts.children);
    if (children.length > 0) {
      const fresh = [];
      for (const child of children) {
        if (preBuyToastNodes.has(child)) continue;
        const t = normText(child);
        if (t) fresh.push(t);
      }
      return fresh;
    }
    const text = normText(toasts);
    if (text && text !== baselineToast) return [text];
    return [];
  }

  const TRANSIENT_LOSS_PHRASES = [
    'ALREADY SOLD',
    'SOMEONE ELSE',
    'TOO LATE',
    'NO LONGER',
    'OUTBID',
    'MISSED',
    'GONE',
    'ENDED',
    'EXPIRED',
    'UNAVAILABLE',
    'FAILED',
  ];

  function hasTransientLossToast() {
    const fresh = getNewToastTexts();
    for (const text of fresh) {
      for (const phrase of TRANSIENT_LOSS_PHRASES) {
        if (text.includes(phrase)) return phrase;
      }
    }
    return null;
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

      // Prefer exact "COINS <number>" and the smallest matching element.
      const score = exact ? text.length : text.length + 1000;
      if (score < bestLen || (bestEl && bestEl.contains(el))) {
        bestEl = el;
        bestCoins = num;
        bestLen = score;
      }
    }

    return bestCoins;
  }

  function hasPositiveWinToast() {
    const fresh = getNewToastTexts();
    const blocked = ['SOMEONE', 'ALREADY', 'TOO LATE', 'OUTBID', 'FAILED', 'MISSED'];
    for (const text of fresh) {
      if (blocked.some((w) => text.includes(w))) continue;
      if (/\b(BOUGHT|WON|PURCHASED|YOURS)\b/.test(text)) return true;
    }
    return false;
  }

  function readRecentToastError() {
    const text = getToastText();
    if (!text || text === baselineToast) return null;

    const fatalPhrases = [
      'NOT ENOUGH COINS',
      'INSUFFICIENT',
      'RATE LIMIT',
      'TOO MANY REQUESTS',
      'COOLDOWN',
      'BANNED',
      'BLOCKED',
    ];
    for (const phrase of fatalPhrases) {
      if (text.includes(phrase)) {
        return { kind: 'fatal', phrase };
      }
    }

    for (const phrase of TRANSIENT_LOSS_PHRASES) {
      if (text.includes(phrase)) {
        return { kind: 'transient', phrase };
      }
    }

    return null;
  }

  // ---- State machine ----

  function resetPending() {
    phase = 'idle';
    pendingCardKey = null;
    pendingPrice = 0;
    modalOpenedAt = 0;
    modalClosedAt = 0;
    buyClickedAt = 0;
    preBuyCoins = null;
    preBuyToastNodes = new Set();
  }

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

  function getDropWindowState(nowMs) {
    const nowSec = Math.floor(nowMs / 1000);
    const secIn5Min = ((nowSec % 300) + 300) % 300;
    const windowSec = clampNum(cfg.dropWindowSec, 5, 145, DEFAULT_CONFIG.dropWindowSec);
    const distToMark = Math.min(secIn5Min, 300 - secIn5Min);
    const windowIndex = Math.floor((nowSec + windowSec) / 300);
    const secUntilNextWindow = Math.max(0, (windowIndex + 1) * 300 - windowSec - nowSec);
    return {
      active: distToMark <= windowSec,
      secUntilStart: Math.max(0, 300 - windowSec - secIn5Min),
      windowIndex,
      secUntilNextWindow,
    };
  }

  function refreshDropBudget(now) {
    const win = getDropWindowState(now);
    if (cfg.useDropWindow) {
      if (cappedWindowIndex !== null && win.windowIndex !== cappedWindowIndex) {
        dropBuys = 0;
        cappedWindowIndex = null;
        dropCooldownUntil = 0;
        lastWinWindowIndex = null;
        updateCounters();
      } else if (dropBuys > 0 && lastWinWindowIndex !== null && win.windowIndex !== lastWinWindowIndex) {
        dropBuys = 0;
        lastWinWindowIndex = null;
        updateCounters();
      }
      return;
    }

    if (dropCooldownUntil > 0 && now >= dropCooldownUntil) {
      dropBuys = 0;
      dropCooldownUntil = 0;
      cappedWindowIndex = null;
      lastWinWindowIndex = null;
      updateCounters();
    } else if (dropBuys > 0 && dropCooldownUntil === 0 && lastWinAt > 0 && now - lastWinAt >= DROP_COOLDOWN_MS) {
      dropBuys = 0;
      lastWinWindowIndex = null;
      updateCounters();
    }
  }

  function formatCountdown(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const mins = Math.floor(s / 60);
    const secs = s % 60;
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }

  function findNewDropButton() {
    const app = document.getElementById('app');
    if (!app) return null;
    const buttons = app.querySelectorAll('button, [role="button"]');
    for (const el of buttons) {
      if (!isVisible(el) || el.closest('dialog#modal')) continue;
      const text = normText(el);
      if (text === 'NEW' || /^NEW\s+\d+$/.test(text)) return el;
    }
    return null;
  }

  function scheduleFastTick() {
    if (!running || observerScheduled) return;
    observerScheduled = true;
    queueMicrotask(() => {
      observerScheduled = false;
      if (running) tick();
    });
  }

  function attachDomObserver() {
    detachDomObserver();
    if (typeof MutationObserver !== 'function') return;

    domObserver = new MutationObserver((mutations) => {
      if (!running) return;
      for (const m of mutations) {
        const target = m.target;
        if (target && target.closest && target.closest('#' + PANEL_ID)) continue;
        scheduleFastTick();
        return;
      }
    });

    const app = document.getElementById('app');
    if (app) {
      domObserver.observe(app, { childList: true, subtree: true });
    }
    const modal = document.getElementById('modal');
    if (modal) {
      domObserver.observe(modal, {
        attributes: true,
        attributeFilter: ['open'],
        childList: true,
        subtree: true,
      });
    }
    const toasts = document.getElementById('toasts');
    if (toasts) {
      domObserver.observe(toasts, { childList: true, subtree: true });
    }
  }

  function detachDomObserver() {
    if (domObserver) {
      domObserver.disconnect();
      domObserver = null;
    }
    observerScheduled = false;
  }

  function isNewDropSignaled(refreshBtn) {
    if (findNewDropButton()) return true;
    if (refreshBtn && normText(refreshBtn).includes('NEW')) return true;
    const app = document.getElementById('app');
    if (app && normText(app).includes('NEW PLAYERS ARE COMING IN')) return true;
    return false;
  }

  function handleOpenModal(modal, now) {
    if (phase === 'buying' && buyClickedAt > 0) {
      if (now - buyClickedAt > BUY_STUCK_TIMEOUT_MS) {
        markFailed(pendingCardKey);
        const closeBtn = findModalCloseButton(modal);
        if (closeBtn) clickElement(closeBtn);
        resetPending();
        setStatus('Listing gone — resuming');
      }
      return;
    }

    const buyBtn = findModalBuyNowButton(modal);
    if (!buyBtn) {
      // User likely opened SEARCH filter modal or another dialog.
      setStatus('Paused (modal open)');
      return;
    }

    if (phase !== 'opening' && phase !== 'buying') {
      // User manually opened a card; don't unexpectedly buy it.
      setStatus('Paused (card open)');
      return;
    }

    const price = buyBtn.price;
    if (price === null || (cfg.maxBuyPrice > 0 && price > cfg.maxBuyPrice)) {
      markFailed(pendingCardKey);
      const closeBtn = findModalCloseButton(modal);
      if (closeBtn) clickElement(closeBtn);
      resetPending();
      setStatus('Skipped over max price');
      return;
    }

    if (phase === 'opening') {
      phase = 'buying';
      pendingPrice = price;
      buyClickedAt = 0;
      const delay = clampNum(cfg.clickDelayMs, 0, 3000, DEFAULT_CONFIG.clickDelayMs);

      const executeBuy = (openModal) => {
        if (!running || phase !== 'buying') return;
        if (!openModal) return;
        const currentBuy = findModalBuyNowButton(openModal);
        if (!currentBuy || currentBuy.price === null) {
          markFailed(pendingCardKey);
          resetPending();
          return;
        }
        if (cfg.maxBuyPrice > 0 && currentBuy.price > cfg.maxBuyPrice) {
          markFailed(pendingCardKey);
          const closeBtn = findModalCloseButton(openModal);
          if (closeBtn) clickElement(closeBtn);
          resetPending();
          setStatus('Skipped over max price');
          return;
        }
        pendingPrice = currentBuy.price;
        preBuyCoins = readHeaderCoins();
        baselineToast = getToastText();
        const toastsEl = document.getElementById('toasts');
        preBuyToastNodes = new Set(toastsEl ? Array.from(toastsEl.children) : []);
        buyClickedAt = Date.now();
        setStatus(`Buying for ${currentBuy.price.toLocaleString()}c...`);
        clickElement(currentBuy.el);
      };

      if (delay === 0) {
        executeBuy(modal);
      } else {
        setStatus(`Buying ${price.toLocaleString()}c in ${delay}ms`);
        trackTimeout(() => {
          executeBuy(getOpenModal());
        }, delay);
      }
      return;
    }

    if (phase === 'buying' && buyClickedAt > 0 && now - buyClickedAt > BUY_STUCK_TIMEOUT_MS) {
      markFailed(pendingCardKey);
      const closeBtn = findModalCloseButton(modal);
      if (closeBtn) clickElement(closeBtn);
      resetPending();
      setStatus('Listing gone — resuming');
    }
  }

  function tick() {
    ensurePanelMounted();
    if (!running) return;

    const now = Date.now();
    pruneFailedCards(now);

    if (!isOnAuctionBrowse()) {
      setStatus('Go to Auctions → Browse');
      return;
    }

    const toastErr = readRecentToastError();
    if (toastErr && toastErr.kind === 'fatal') {
      stop(`Stopped: ${toastErr.phrase}`);
      return;
    }

    const modal = getOpenModal();
    if (modal) {
      handleOpenModal(modal, now);
      return;
    }

    // Modal just closed after a buy click — enter confirmation phase before counting.
    if (phase === 'buying' && buyClickedAt > 0) {
      phase = 'confirming';
      modalClosedAt = now;
    }

    if (phase === 'confirming') {
      const curCoins = readHeaderCoins();
      const newToasts = getNewToastTexts();
      const lossPhrase = hasTransientLossToast() || (toastErr && toastErr.kind === 'transient' ? toastErr.phrase : null);
      if (lossPhrase) {
        console.log('[2MF AH] MISSED (toast)', {
          price: pendingPrice,
          coins: `${preBuyCoins} -> ${curCoins}`,
          lossPhrase,
          newToasts,
        });
        markFailed(pendingCardKey);
        baselineToast = getToastText();
        resetPending();
        setStatus('Missed listing — not counted');
      } else {
        const coinsDroppedExact =
          preBuyCoins !== null &&
          curCoins !== null &&
          preBuyCoins - curCoins >= pendingPrice;
        const winToast = hasPositiveWinToast();
        const coinsSettled = coinsDroppedExact && now - modalClosedAt >= COIN_SETTLE_MS;
        if (winToast || coinsSettled) {
          buys += 1;
          dropBuys += 1;
          lastWinAt = now;
          lastWinWindowIndex = getDropWindowState(now).windowIndex;
          spent += pendingPrice;
          updateCounters();
          const boughtPrice = pendingPrice;
          console.log('[2MF AH] WON', {
            price: boughtPrice,
            dropBuys,
            maxBuysPerDrop: cfg.maxBuysPerDrop,
            coins: `${preBuyCoins} -> ${curCoins}`,
            coinsDroppedExact,
            coinsSettled,
            winToast,
            newToasts,
          });
          baselineToast = getToastText();
          resetPending();
          if (cfg.maxBuys > 0 && buys >= cfg.maxBuys) {
            stop('Done: hit max buys');
            return;
          }
          if (cfg.maxBuysPerDrop > 0 && dropBuys >= cfg.maxBuysPerDrop) {
            hotBurstUntil = 0;
            if (cfg.useDropWindow) {
              cappedWindowIndex = getDropWindowState(now).windowIndex;
            } else {
              dropCooldownUntil = now + DROP_COOLDOWN_MS;
            }
            setStatus(`Drop cap (${dropBuys}/${cfg.maxBuysPerDrop}) reached`);
            return;
          }
          setStatus(`Won (${boughtPrice.toLocaleString()}c)!`);
        } else if (now - modalClosedAt < CONFIRM_TIMEOUT_MS) {
          return;
        } else {
          console.log('[2MF AH] MISSED (timeout)', {
            price: pendingPrice,
            coins: `${preBuyCoins} -> ${curCoins}`,
            newToasts,
          });
          markFailed(pendingCardKey);
          resetPending();
          setStatus('Missed listing — not counted');
        }
      }
      // Fall through so we immediately open the next deal or refresh on the same tick.
    }

    if (phase === 'opening' && modalOpenedAt > 0 && now - modalOpenedAt > OPEN_TIMEOUT_MS) {
      markFailed(pendingCardKey);
      resetPending();
      setStatus('Card failed to open');
      return;
    }

    if (phase !== 'idle') return;

    refreshDropBudget(now);
    if (cfg.maxBuysPerDrop > 0 && dropBuys >= cfg.maxBuysPerDrop) {
      hotBurstUntil = 0;
      if (cfg.useDropWindow) {
        const win = getDropWindowState(now);
        if (cappedWindowIndex === null) cappedWindowIndex = win.windowIndex;
        setStatus(`Drop cap (${dropBuys}/${cfg.maxBuysPerDrop}) • next ${formatCountdown(win.secUntilNextWindow)}`);
      } else {
        if (dropCooldownUntil === 0) dropCooldownUntil = now + DROP_COOLDOWN_MS;
        const remSec = Math.ceil((dropCooldownUntil - now) / 1000);
        setStatus(`Drop cap (${dropBuys}/${cfg.maxBuysPerDrop}) • wait ${formatCountdown(remSec)}`);
      }
      return;
    }

    // Look for the first qualifying deal in DOM order (left-to-right).
    const target = findFirstQualifyingCard();
    if (target) {
      phase = 'opening';
      pendingCardKey = target.key;
      pendingPrice = target.price;
      modalOpenedAt = now;
      buyClickedAt = 0;
      setStatus(`Opening ${target.price.toLocaleString()}c deal...`);
      clickElement(target.el);
      const immediateModal = getOpenModal();
      if (immediateModal) {
        handleOpenModal(immediateModal, Date.now());
      } else {
        trackTimeout(tick, 15);
      }
      return;
    }

    const newBtn = findNewDropButton();
    const refreshBtn = findRefreshButton();
    if (newBtn || isNewDropSignaled(refreshBtn)) {
      hotBurstUntil = now + HOT_BURST_DURATION_MS;
    }

    // Wait for an in-flight refresh to finish rendering before firing the next one.
    if (isBrowseLoading() && lastRefreshAt > 0 && now - lastRefreshAt < LOAD_FAILSAFE_MS) {
      setStatus(`Loading... (#${refreshes})`);
      return;
    }

    // Hot drop burst: stays fast during AND for 15s after the yellow "New" indicator disappears.
    if (now < hotBurstUntil) {
      const targetBtn = newBtn || refreshBtn;
      if (targetBtn && now - lastRefreshAt >= HOT_BURST_DEBOUNCE_MS) {
        lastRefreshAt = now;
        refreshes += 1;
        updateCounters();
        setStatus(`Hot drop burst... (#${refreshes})`);
        clickElement(targetBtn);
      }
      return;
    }

    // No deals on screen; only refresh inside the 5-minute drop window when enabled.
    if (cfg.useDropWindow) {
      const win = getDropWindowState(now);
      if (!win.active) {
        setStatus(`Waiting ${formatCountdown(win.secUntilStart)} for 5m drop...`);
        return;
      }
    }

    // Refresh if interval elapsed.
    const refreshWait = clampNum(cfg.refreshMs, 250, 60000, DEFAULT_CONFIG.refreshMs);
    if (now - lastRefreshAt >= refreshWait) {
      if (!refreshBtn) {
        lastRefreshAt = now;
        setStatus('Refresh button not found');
        return;
      }
      lastRefreshAt = now;
      refreshes += 1;
      updateCounters();
      setStatus(`Refreshing... (#${refreshes})`);
      clickElement(refreshBtn);
    }
  }

  // ---- Control API ----

  function start() {
    if (running) return;
    running = true;
    resetPending();
    lastRefreshAt = 0;
    hotBurstUntil = 0;
    dropBuys = 0;
    lastWinAt = 0;
    lastWinWindowIndex = null;
    cappedWindowIndex = null;
    dropCooldownUntil = 0;
    baselineToast = getToastText();
    attachDomObserver();
    updateCounters();
    syncToggleButton();
    setStatus('Running...');
    tick();
  }

  function stop(reason = 'Stopped') {
    running = false;
    detachDomObserver();
    hotBurstUntil = 0;
    dropBuys = 0;
    lastWinAt = 0;
    lastWinWindowIndex = null;
    cappedWindowIndex = null;
    dropCooldownUntil = 0;
    resetPending();
    clearAllTimers();
    updateCounters();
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
    delete window.__2mfAhAuto;
  }

  function debug() {
    const refreshBtn = findRefreshButton();
    const cards = findListingCards();
    const info = {
      onAuctionBrowse: isOnAuctionBrowse(),
      openModal: Boolean(getOpenModal()),
      headerCoins: readHeaderCoins(),
      browseLoading: isBrowseLoading(),
      hotBurstRemainingMs: Math.max(0, hotBurstUntil - Date.now()),
      dropBuys,
      maxBuysPerDrop: cfg.maxBuysPerDrop,
      dropWindow: getDropWindowState(Date.now()),
      refreshBtn,
      cardsCount: cards.length,
      cards: cards.map((c) => ({ key: c.key, price: c.price, label: c.label, el: c.el })),
      config: { ...cfg },
    };
    console.log('[2MF AH Debug]', info);
    return info;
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

  function makeField(labelText, value, onChange, extraAttrs = {}) {
    const row = document.createElement('label');
    row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:#d0d7de;';

    const span = document.createElement('span');
    span.textContent = labelText;
    span.style.cssText = 'white-space:nowrap;flex-shrink:0;';

    const input = document.createElement('input');
    input.type = 'number';
    input.value = String(value);
    Object.entries(extraAttrs).forEach(([k, v]) => input.setAttribute(k, String(v)));
    input.style.cssText = [
      'width:96px',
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
      input.value = String(next);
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
      'right:12px !important',
      'top:auto !important',
      'left:auto !important',
      'margin:0 !important',
      'display:block !important',
      'visibility:visible !important',
      'opacity:1 !important',
      'z-index:2147483647 !important',
      'pointer-events:auto !important',
      'box-sizing:border-box !important',
      'width:235px !important',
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
    title.textContent = '2MF AH Sniper';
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
        'Max Buy (0=any)',
        cfg.maxBuyPrice,
        (v) => {
          cfg.maxBuyPrice = clampNum(v, 0, 100000000, DEFAULT_CONFIG.maxBuyPrice);
          return cfg.maxBuyPrice;
        },
        { min: 0, step: 50 }
      ).row
    );
    fieldsWrap.appendChild(
      makeField(
        'Max Buys (0=∞)',
        cfg.maxBuys,
        (v) => {
          cfg.maxBuys = clampNum(v, 0, 10000, DEFAULT_CONFIG.maxBuys);
          return cfg.maxBuys;
        },
        { min: 0, step: 1 }
      ).row
    );
    fieldsWrap.appendChild(
      makeField(
        'Max / Drop (0=∞)',
        cfg.maxBuysPerDrop,
        (v) => {
          cfg.maxBuysPerDrop = clampNum(v, 0, 1000, DEFAULT_CONFIG.maxBuysPerDrop);
          if (cfg.maxBuysPerDrop === 0 || dropBuys < cfg.maxBuysPerDrop) {
            cappedWindowIndex = null;
            dropCooldownUntil = 0;
          }
          updateCounters();
          return cfg.maxBuysPerDrop;
        },
        { min: 0, step: 1 }
      ).row
    );
    fieldsWrap.appendChild(
      makeField(
        'Refresh (ms)',
        cfg.refreshMs,
        (v) => {
          cfg.refreshMs = clampNum(v, 250, 60000, DEFAULT_CONFIG.refreshMs);
          return cfg.refreshMs;
        },
        { min: 250, max: 60000, step: 50 }
      ).row
    );
    fieldsWrap.appendChild(
      makeField(
        'Buy Delay (ms)',
        cfg.clickDelayMs,
        (v) => {
          cfg.clickDelayMs = clampNum(v, 0, 3000, DEFAULT_CONFIG.clickDelayMs);
          return cfg.clickDelayMs;
        },
        { min: 0, max: 3000, step: 10 }
      ).row
    );

    const dropRow = document.createElement('label');
    dropRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:#d0d7de;cursor:pointer;';
    const dropSpan = document.createElement('span');
    dropSpan.textContent = '5m Drop Window';
    const dropInput = document.createElement('input');
    dropInput.type = 'checkbox';
    dropInput.checked = Boolean(cfg.useDropWindow);
    dropInput.style.cssText = 'margin:0;cursor:pointer;';
    dropInput.addEventListener('change', () => {
      cfg.useDropWindow = dropInput.checked;
      saveConfig();
    });
    dropRow.appendChild(dropSpan);
    dropRow.appendChild(dropInput);
    fieldsWrap.appendChild(dropRow);

    fieldsWrap.appendChild(
      makeField(
        'Window (±sec)',
        cfg.dropWindowSec,
        (v) => {
          cfg.dropWindowSec = clampNum(v, 5, 145, DEFAULT_CONFIG.dropWindowSec);
          return cfg.dropWindowSec;
        },
        { min: 5, max: 145, step: 5 }
      ).row
    );

    const hint = document.createElement('div');
    hint.textContent = 'Press Esc to stop • Set SEARCH filter first';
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

  exposeApi('__2mfAhAuto', {
    start,
    stop,
    destroy,
    getConfig: () => ({ ...cfg }),
    debug,
  });

  console.log('[2MF AH] Ready. Set your SEARCH filter on Auctions → Browse, configure Max Buy, and click Start.');
})();
