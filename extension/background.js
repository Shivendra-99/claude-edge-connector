// Claude Connector service worker.
//
// Connects to the local Claude Connector MCP server over ws://127.0.0.1:<port>/extension
// and carries out its requests on tabs the user has shared, using the
// chrome.debugger (Chrome DevTools Protocol) API.

import * as actions from './cdp-actions.js';
import * as overlay from './overlay.js';
import {
  TabMonitor, PAGE_TYPES, bodyText, formatConsole, formatConsoleArgs, formatNetworkList, formatRequestDetail,
} from './monitor.js';

// idleSeconds: release the debugger this long after the AI's last action on a tab,
// so Edge's "started debugging this browser" bar only shows while the AI is working.
// showOverlay: glow + cursor + "<AI app> is working" pill on the page while working.
// groupTabs: put tabs the AI can use into an orange tab group named after the AI app.
// allowJavaScript: let the AI run its own JavaScript in pages (browser_evaluate). Off by default.
// Edge and Chrome default to different ports so both can run at once, each with its
// own MCP server (`claude-edge-connector --browser chrome` listens on 18766).
const IS_EDGE = /Edg\//.test(navigator.userAgent);
const DEFAULTS = {
  port: IS_EDGE ? 18765 : 18766, allowOpenTabs: true, blockedSites: [], idleSeconds: 30, showOverlay: true, groupTabs: true,
  allowJavaScript: false,
};
const UNKNOWN_AI = 'AI'; // shown until we know which AI app is using a tab
const SNAPSHOT_CHARS = 20000;

let settings = { ...DEFAULTS };
const shared = new Set(); // tab ids the AI may control
const attached = new Set(); // tab ids with our debugger attached
const busy = new Map(); // tab id -> number of requests in progress
const idleTimers = new Map(); // tab id -> pending idle-release timer
const lastCursor = new Map(); // tab id -> last on-page cursor position
const tabClient = new Map(); // tab id -> name of the AI app that last acted in it (e.g. "Gemini CLI")
const groupedByUs = new Set(); // tab ids we moved into our AI tab group
let ourGroups = {}; // window id -> id of our AI tab group
let lastTabId = null;
const monitors = new Map(); // tab id -> TabMonitor (console + network record)
const eventSubs = new Map(); // tab id -> Set of { method, fn } waiting for a CDP event
const actionStart = new Map(); // tab id -> when the current action began

let ws = null;
let connected = false;
let clients = [];
let serverVersion = null;
let reconnectDelay = 1000;
let reconnectTimer = null;
let pingTimer = null;

const ready = init();

// ---------------------------------------------------------------------------
// Startup and persistence
// ---------------------------------------------------------------------------

async function init() {
  settings = { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
  const saved = await chrome.storage.session.get({ shared: [], lastTabId: null, groupedByUs: [], ourGroups: {}, tabClient: {} });
  const alive = new Set((await chrome.tabs.query({})).map((t) => t.id));
  for (const id of saved.shared) if (alive.has(id)) shared.add(id);
  for (const id of saved.groupedByUs) if (alive.has(id)) groupedByUs.add(id);
  for (const [id, name] of Object.entries(saved.tabClient)) if (alive.has(Number(id))) tabClient.set(Number(id), name);
  ourGroups = saved.ourGroups || {};
  lastTabId = alive.has(saved.lastTabId) ? saved.lastTabId : null;
  for (const id of shared) {
    updateBadge(id);
    // Drop any debugger session left over from before the service worker restarted;
    // the next action re-attaches.
    chrome.debugger.detach({ tabId: id }).catch(() => {});
  }
  chrome.alarms.create('cec-reconnect', { periodInMinutes: 0.5 });
  connect();
}

async function persist() {
  await chrome.storage.session.set({
    shared: [...shared], lastTabId, groupedByUs: [...groupedByUs], ourGroups, tabClient: Object.fromEntries(tabClient),
  });
}

/** Remember which AI app is acting in a tab, so the page and tab group can name it. */
function setTabClient(tabId, name) {
  if (!name || tabClient.get(tabId) === name) return;
  tabClient.set(tabId, name);
  persist();
  updateGroupTitles();
}

function browserName() {
  const ua = navigator.userAgent;
  const edge = ua.match(/Edg\/([\d.]+)/);
  if (edge) return `Microsoft Edge ${edge[1]}`;
  const chrome = ua.match(/Chrome\/([\d.]+)/);
  if (!chrome) return 'Unknown browser';
  const isGoogleChrome = navigator.userAgentData?.brands?.some((b) => b.brand === 'Google Chrome');
  return `${isGoogleChrome ? 'Google Chrome' : 'Chromium'} ${chrome[1]}`;
}

// ---------------------------------------------------------------------------
// Connection to the MCP server
// ---------------------------------------------------------------------------

function connect() {
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  clearTimeout(reconnectTimer);
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${settings.port}/extension`);
  } catch {
    scheduleReconnect();
    return;
  }
  ws = sock;
  sock.onopen = () => {
    connected = true;
    reconnectDelay = 1000;
    sendToServer({ type: 'hello', version: chrome.runtime.getManifest().version, browser: browserName() });
    // Regular traffic keeps the service worker alive while connected.
    pingTimer = setInterval(() => sendToServer({ type: 'ping' }), 20000);
    broadcastState();
  };
  sock.onmessage = (ev) => onServerMessage(ev.data);
  sock.onerror = () => {};
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    connected = false;
    clients = [];
    clearInterval(pingTimer);
    broadcastState();
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 10000);
}

function sendToServer(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

async function onServerMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (msg.type === 'welcome' || msg.type === 'clients') {
    if (msg.serverVersion) serverVersion = msg.serverVersion;
    if (Array.isArray(msg.clients)) clients = msg.clients;
    broadcastState();
    return;
  }
  if (msg.type !== 'request') return;
  try {
    await ready;
    const handler = handlers[msg.method];
    if (!handler) throw new Error(`Unknown method: ${msg.method}`);
    const result = await handler({ ...msg.params, client: msg.client });
    sendToServer({ type: 'response', id: msg.id, result });
  } catch (e) {
    sendToServer({ type: 'response', id: msg.id, error: { message: e?.message || String(e) } });
  }
}

// ---------------------------------------------------------------------------
// Tab access rules
// ---------------------------------------------------------------------------

const NO_TABS =
  'No tabs are shared with Claude Connector yet. Open one with browser_open_tab, or ask the user to click the ' +
  `Claude Connector icon in ${IS_EDGE ? 'Edge' : 'Chrome'} and choose "Let AI use this tab".`;

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function checkAllowed(url) {
  if (!url) return;
  if (/^(edge|chrome|about|devtools|chrome-extension|extension|view-source):/i.test(url) && url !== 'about:blank') {
    throw new Error(`Browser-internal pages (like ${IS_EDGE ? 'edge' : 'chrome'}://settings) and extension pages cannot be controlled.`);
  }
  const host = hostOf(url);
  const hit = settings.blockedSites.find((d) => host === d || host.endsWith(`.${d}`));
  if (hit) {
    throw new Error(`The user has blocked Claude Connector on ${hit}. Do not try to work around this; ask the user to do this part themselves.`);
  }
}

async function resolveTab(tabId) {
  let id = tabId ?? null;
  if (id == null) {
    if (lastTabId != null && shared.has(lastTabId)) id = lastTabId;
    else if (shared.size === 1) [id] = shared;
    else {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (active && shared.has(active.id)) id = active.id;
    }
  }
  if (id == null) {
    if (shared.size === 0) throw new Error(NO_TABS);
    throw new Error(`Several tabs are shared; pass tab_id. Shared tab ids: ${[...shared].join(', ')}.`);
  }
  if (!shared.has(id)) {
    throw new Error(`Tab ${id} is not shared with Claude Connector. ${NO_TABS}`);
  }
  const tab = await chrome.tabs.get(id).catch(() => null);
  if (!tab) {
    await setShared(id, false);
    throw new Error(`Tab ${id} was closed.`);
  }
  checkAllowed(tab.pendingUrl || tab.url);
  if (lastTabId !== id) {
    lastTabId = id;
    await persist();
  }
  return tab;
}

async function ensureAttached(tabId) {
  if (!shared.has(tabId)) throw new Error('The user stopped the AI using this tab.');
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    const m = e?.message || String(e);
    if (/another debugger/i.test(m)) {
      throw new Error('Another extension or tool is already debugging this tab. Close it (or DevTools remote debugging) and try again.');
    }
    if (!/already attached/i.test(m)) throw new Error(`Could not control this tab: ${m}`);
  }
  attached.add(tabId);
  monitorFor(tabId).attached();
  broadcastState();
  updateGroupTitles();
  // Lets the page behave as focused even when it is a background tab.
  await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  // Record requests while we are attached (browser_network_requests, network-idle waits).
  // The Runtime domain, which pages can notice, is only enabled when the AI asks for the console.
  await chrome.debugger
    .sendCommand({ tabId }, 'Network.enable', { maxPostDataSize: 16384, maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 2_000_000 })
    .catch(() => {});
}

function monitorFor(tabId) {
  let m = monitors.get(tabId);
  if (!m) monitors.set(tabId, (m = new TabMonitor()));
  return m;
}

function forgetTab(tabId) {
  monitors.delete(tabId);
  eventSubs.delete(tabId);
  actionStart.delete(tabId);
}

/** Subscribe to CDP events from one tab: `on(method, fn)` returns an unsubscribe function. */
function tabEvents(tabId) {
  return {
    on(method, fn) {
      let subs = eventSubs.get(tabId);
      if (!subs) eventSubs.set(tabId, (subs = new Set()));
      const sub = { method, fn };
      subs.add(sub);
      return () => subs.delete(sub);
    },
  };
}

/** Keep the body of a failed request so the AI can see why it failed, even after the page moves on. */
async function loadBody(tabId, entry) {
  if (!attached.has(tabId)) return;
  try {
    const res = await chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', { requestId: entry.requestId });
    entry.body = bodyText(res, entry.mimeType);
  } catch {
    entry.bodyNote = 'not available (the page did not keep it)';
  }
}

const needsPreview = (a) => a?.type === 'object' && a.objectId && !a.preview && !['null', 'node', 'error'].includes(a.subtype);

/** Fill in object arguments that came without a preview (messages Chrome replayed). */
async function previewArgs(tabId, message, args) {
  for (const a of args) {
    if (!needsPreview(a)) continue;
    try {
      const r = await chrome.debugger.sendCommand({ tabId }, 'Runtime.callFunctionOn', {
        objectId: a.objectId, functionDeclaration: actions.consolePreviewInPage.toString(), returnByValue: true,
      });
      if (typeof r.result?.value === 'string') a.description = r.result.value;
    } catch {}
  }
  message.text = formatConsoleArgs(args);
}

/** Turn on the console record for this attach. Chrome replays the current page's earlier messages. */
async function enableConsole(tabId, send) {
  const mon = monitorFor(tabId);
  mon.wantConsole = true;
  if (mon.consoleActive) return;
  mon.resetConsole();
  await send('Runtime.enable', {}).catch(() => {});
  await send('Log.enable', {}).catch(() => {});
  mon.consoleActive = true;
  await new Promise((r) => setTimeout(r, 150)); // let the replayed messages arrive
}

/** Wait (briefly) for object previews still being fetched. */
async function previewsDone(mon) {
  if (!mon.pending.size) return;
  await Promise.race([Promise.allSettled([...mon.pending]), new Promise((r) => setTimeout(r, 1000))]);
}

/** After an action, give requests it started (XHR, fetch, a new page) a moment to finish. */
async function settleNetwork(tabId, maxMs = 1500) {
  const mon = monitors.get(tabId);
  if (!mon) return;
  const since = actionStart.get(tabId) || Date.now();
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline && !mon.isQuiet({ quietMs: 200, since, types: PAGE_TYPES })) {
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function releaseTab(tabId) {
  clearTimeout(idleTimers.get(tabId));
  idleTimers.delete(tabId);
  if (!attached.has(tabId)) return;
  attached.delete(tabId);
  monitors.get(tabId)?.detached();
  // Take the glow/cursor off the page while we can still reach it.
  await overlay.removeOverlay((method, params) => chrome.debugger.sendCommand({ tabId }, method, params));
  await chrome.debugger.detach({ tabId }).catch(() => {});
  broadcastState();
  updateGroupTitles();
}

// ---- on-page overlay ------------------------------------------------------

function overlayOpts(tabId) {
  const idle = Math.max(1, Number(settings.idleSeconds) || DEFAULTS.idleSeconds);
  return { ttlMs: (idle + 5) * 1000, cursor: lastCursor.get(tabId), label: `${tabClient.get(tabId) || UNKNOWN_AI} is working in this tab` };
}

async function refreshOverlay(tabId, send, op = 'show') {
  if (!settings.showOverlay) return;
  await (op === 'ping' ? overlay.pingOverlay : overlay.showOverlay)(send, overlayOpts(tabId));
}

/** Hook for actions.click/type: glide the on-page cursor to the target first. */
function cursorHook(tabId, send) {
  if (!settings.showOverlay) return undefined;
  return async (x, y) => {
    lastCursor.set(tabId, { x, y });
    await overlay.moveCursor(send, x, y, overlayOpts(tabId));
  };
}

// ---- AI tab group (titled with the AI app's name) ---------------------------

async function groupTab(tabId) {
  if (!settings.groupTabs || !chrome.tabGroups) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    let groupId = ourGroups[tab.windowId];
    if (groupId != null) groupId = await chrome.tabGroups.get(groupId).then((g) => g.id, () => null);
    if (tab.groupId !== -1) {
      // Leave tabs in the user's own groups where they are.
      if (tab.groupId === groupId) groupedByUs.add(tabId);
      return;
    }
    if (groupId != null) {
      await chrome.tabs.group({ groupId, tabIds: [tabId] });
    } else {
      groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
      ourGroups[tab.windowId] = groupId;
      await chrome.tabGroups.update(groupId, { title: tabClient.get(tabId) || UNKNOWN_AI, color: 'orange' });
    }
    groupedByUs.add(tabId);
  } catch {
    // Tab closed, dragged, or groups unsupported: not important.
  } finally {
    await persist();
    updateGroupTitles();
  }
}

async function ungroupTab(tabId) {
  if (!groupedByUs.delete(tabId)) return;
  await persist();
  try {
    const tab = await chrome.tabs.get(tabId);
    if (Object.values(ourGroups).includes(tab.groupId)) await chrome.tabs.ungroup(tabId);
  } catch {}
}

let groupTitleTimer = null;
function updateGroupTitles() {
  if (!chrome.tabGroups) return;
  clearTimeout(groupTitleTimer);
  groupTitleTimer = setTimeout(async () => {
    for (const [windowId, groupId] of Object.entries(ourGroups)) {
      try {
        const tabs = await chrome.tabs.query({ groupId });
        const working = tabs.filter((t) => attached.has(t.id));
        // Name whoever is working right now; when idle, whoever used these tabs last.
        const names = [...new Set((working.length ? working : tabs).map((t) => tabClient.get(t.id)).filter(Boolean))];
        const who = names.join(' + ') || UNKNOWN_AI;
        const title = working.length ? `${who} · working` : who;
        const group = await chrome.tabGroups.get(groupId);
        if (group.title !== title) await chrome.tabGroups.update(groupId, { title });
      } catch {
        delete ourGroups[windowId]; // the group is gone (all its tabs closed or ungrouped)
      }
    }
  }, 100);
}

function markBusy(tabId) {
  clearTimeout(idleTimers.get(tabId));
  idleTimers.delete(tabId);
  busy.set(tabId, (busy.get(tabId) || 0) + 1);
}

function markIdle(tabId) {
  const left = (busy.get(tabId) || 1) - 1;
  if (left > 0) {
    busy.set(tabId, left);
    return;
  }
  busy.delete(tabId);
  clearTimeout(idleTimers.get(tabId));
  const ms = Math.max(1, Number(settings.idleSeconds) || DEFAULTS.idleSeconds) * 1000;
  idleTimers.set(tabId, setTimeout(() => {
    idleTimers.delete(tabId);
    if (!busy.get(tabId)) releaseTab(tabId);
  }, ms));
}

function sender(tabId) {
  return async (method, params) => {
    try {
      return await chrome.debugger.sendCommand({ tabId }, method, params);
    } catch (e) {
      if (/not attached/i.test(e?.message || '')) {
        attached.delete(tabId);
        monitors.get(tabId)?.detached();
        await ensureAttached(tabId);
        return chrome.debugger.sendCommand({ tabId }, method, params);
      }
      throw e;
    }
  };
}

/**
 * Run `fn` with the debugger attached to a tab. The tab is released again
 * after `settings.idleSeconds` without any further requests.
 */
async function useAttached(tab, fn, client) {
  setTabClient(tab.id, client);
  markBusy(tab.id);
  actionStart.set(tab.id, Date.now());
  let keepAlive = null;
  try {
    await ensureAttached(tab.id);
    const send = sender(tab.id);
    await refreshOverlay(tab.id, send);
    // Keep the overlay up during long actions (it removes itself if not refreshed).
    keepAlive = setInterval(() => refreshOverlay(tab.id, send, 'ping'), 5000);
    return await fn({ tab, send });
  } finally {
    clearInterval(keepAlive);
    markIdle(tab.id);
  }
}

async function useTab(params, fn) {
  return useAttached(await resolveTab(params.tabId), fn, params.client);
}

/** Common result: what happened, where we are now, and (optionally) a fresh snapshot. */
async function finish(tabId, send, message, withSnapshot) {
  const info = await actions.pageInfo(send).catch(() => ({}));
  const out = { tabId, message, title: info.title, url: info.url };
  try {
    checkAllowed(info.url);
  } catch (e) {
    out.message += ` ${e.message}`;
    return out;
  }
  await refreshOverlay(tabId, send, 'ping'); // the action may have loaded a new page
  if (withSnapshot) {
    await settleNetwork(tabId);
    out.snapshot = (await actions.snapshot(send, { maxChars: SNAPSHOT_CHARS })).text;
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const JS_OFF =
  'Running JavaScript is turned off. The user can allow it in the Claude Connector popup: Settings → ' +
  '"Let AI run JavaScript on pages". Until then, use the other browser_* tools.';

/** browser_wait: conditions (text, text gone, URL, network idle), or a plain pause. */
async function waitInTab(tabId, send, p) {
  const hasCondition = p.text != null || p.textGone != null || p.urlContains != null || !!p.networkIdle;
  if (!hasCondition) {
    const ms = Math.min(Math.max(p.seconds ?? 5, 0), 60) * 1000;
    await sleep(ms);
    return `Waited ${ms / 1000}s.`;
  }
  const timeoutMs = Math.min(Math.max(p.seconds ?? 10, 0), 60) * 1000;
  const mon = monitors.get(tabId);
  return actions.waitForConditions(send, {
    text: p.text,
    textGone: p.textGone,
    urlContains: p.urlContains,
    isNetworkQuiet: p.networkIdle ? () => !mon || mon.isQuiet({ quietMs: 500 }) : undefined,
    timeoutMs,
  });
}

/** One step of browser_batch. */
function runStep(tab, send, step) {
  const onPoint = cursorHook(tab.id, send);
  switch (step.action) {
    case 'click':
      return actions.click(send, { ref: step.ref, button: step.button || 'left', doubleClick: !!step.doubleClick, onPoint });
    case 'type':
      return actions.type(send, { ref: step.ref, text: step.text ?? '', clear: step.clear ?? true, submit: !!step.submit, onPoint });
    case 'select_option':
      return actions.selectOption(send, { ref: step.ref, option: step.option });
    case 'press_key':
      return actions.pressKey(send, { key: step.key });
    case 'scroll':
      return actions.scroll(send, { direction: step.direction, amount: step.amount, ref: step.ref });
    case 'hover':
      return actions.hover(send, { ref: step.ref, onPoint });
    case 'wait':
      return waitInTab(tab.id, send, step);
    case 'navigate':
      if (!['back', 'forward', 'reload'].includes(String(step.url).trim().toLowerCase())) {
        checkAllowed(actions.normalizeUrl(step.url));
      }
      return actions.navigate(send, { url: step.url });
    default:
      throw new Error(`Unknown batch action "${step.action}".`);
  }
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), ms)),
  ]);
}

// ---------------------------------------------------------------------------
// Request handlers (method names match the server's bridge calls)
// ---------------------------------------------------------------------------

const handlers = {
  async list_tabs() {
    const tabs = await chrome.tabs.query({});
    return {
      browser: browserName(),
      allowOpenTabs: settings.allowOpenTabs,
      tabs: tabs
        .filter((t) => shared.has(t.id))
        .map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.active, current: t.id === lastTabId })),
    };
  },

  async open_tab({ url, background = false, snapshot = true, client }) {
    if (!settings.allowOpenTabs) {
      throw new Error('The user turned off "Let AI open new tabs" in Claude Connector. Ask them to share a tab instead.');
    }
    const href = actions.normalizeUrl(url);
    checkAllowed(href);
    const created = await chrome.tabs.create({ url: 'about:blank', active: !background });
    setTabClient(created.id, client); // before grouping, so a new group gets the right title
    await setShared(created.id, true);
    lastTabId = created.id;
    await persist();
    return useAttached(created, async ({ tab, send }) => {
      const message = await actions.navigate(send, { url: href });
      return finish(tab.id, send, `Opened a new tab (id ${tab.id}). ${message}`, snapshot);
    }, client);
  },

  navigate: (params) =>
    useTab(params, async ({ tab, send }) => {
      if (!['back', 'forward', 'reload'].includes(String(params.url).trim().toLowerCase())) {
        checkAllowed(actions.normalizeUrl(params.url));
      }
      const message = await actions.navigate(send, { url: params.url });
      return finish(tab.id, send, message, params.snapshot ?? true);
    }),

  snapshot: (params) =>
    useTab(params, async ({ tab, send }) => {
      const snap = await actions.snapshot(send, { maxChars: params.maxChars || SNAPSHOT_CHARS });
      return { tabId: tab.id, snapshot: snap.text };
    }),

  click: (params) =>
    useTab(params, async ({ tab, send }) => {
      const message = await actions.click(send, {
        ref: params.ref, button: params.button || 'left', doubleClick: !!params.doubleClick,
        onPoint: cursorHook(tab.id, send),
      });
      return finish(tab.id, send, message, params.snapshot ?? true);
    }),

  type: (params) =>
    useTab(params, async ({ tab, send }) => {
      const message = await actions.type(send, {
        ref: params.ref, text: params.text ?? '', clear: params.clear ?? true, submit: !!params.submit,
        onPoint: cursorHook(tab.id, send),
      });
      return finish(tab.id, send, message, params.snapshot ?? true);
    }),

  press_key: (params) =>
    useTab(params, async ({ tab, send }) => {
      const message = await actions.pressKey(send, { key: params.key });
      return finish(tab.id, send, message, params.snapshot ?? true);
    }),

  select_option: (params) =>
    useTab(params, async ({ tab, send }) => {
      const message = await actions.selectOption(send, { ref: params.ref, option: params.option });
      return finish(tab.id, send, message, params.snapshot ?? true);
    }),

  scroll: (params) =>
    useTab(params, async ({ tab, send }) => {
      const message = await actions.scroll(send, { direction: params.direction, amount: params.amount, ref: params.ref });
      return finish(tab.id, send, message, params.snapshot ?? true);
    }),

  screenshot: (params) =>
    useTab(params, async ({ tab, send }) => {
      let shot;
      const opts = { fullPage: !!params.fullPage, ref: params.ref };
      const limit = opts.fullPage ? 20000 : 8000;
      // The AI should see the page, not our glow and cursor.
      await overlay.hideOverlay(send);
      try {
        try {
          shot = await withTimeout(actions.screenshot(send, opts), limit, 'Screenshot');
        } catch (e) {
          if (!/timed out/.test(e.message)) throw e;
          // Background tabs may not paint; bring the tab forward and retry once.
          await chrome.tabs.update(tab.id, { active: true });
          await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
          await new Promise((r) => setTimeout(r, 300));
          shot = await withTimeout(actions.screenshot(send, opts), limit, 'Screenshot');
        }
      } finally {
        await overlay.unhideOverlay(send);
      }
      const info = await actions.pageInfo(send).catch(() => ({}));
      return { tabId: tab.id, title: info.title, url: info.url, ...shot };
    }),

  get_text: (params) =>
    useTab(params, async ({ tab, send }) => {
      const res = await actions.getText(send, { offset: params.offset || 0, maxChars: params.maxChars || 20000 });
      return { tabId: tab.id, ...res };
    }),

  wait: (params) =>
    useTab(params, async ({ tab, send }) => {
      const message = await waitInTab(tab.id, send, params);
      return finish(tab.id, send, message, params.snapshot ?? false);
    }),

  hover: (params) =>
    useTab(params, async ({ tab, send }) => {
      const message = await actions.hover(send, { ref: params.ref, onPoint: cursorHook(tab.id, send) });
      return finish(tab.id, send, message, params.snapshot ?? true);
    }),

  drag: (params) =>
    useTab(params, async ({ tab, send }) => {
      const message = await actions.drag(send, {
        fromRef: params.fromRef, toRef: params.toRef, onPoint: cursorHook(tab.id, send), events: tabEvents(tab.id),
      });
      return finish(tab.id, send, message, params.snapshot ?? true);
    }),

  upload_file: (params) =>
    useTab(params, async ({ tab, send }) => {
      if (!Array.isArray(params.paths) || !params.paths.length) throw new Error('paths is empty.');
      const message = await actions.setInputFiles(send, {
        ref: params.ref, files: params.paths, events: tabEvents(tab.id), onPoint: cursorHook(tab.id, send),
      });
      return finish(tab.id, send, message, params.snapshot ?? true);
    }),

  evaluate: async (params) => {
    if (!settings.allowJavaScript) throw new Error(JS_OFF);
    return useTab(params, async ({ tab, send }) => {
      const timeoutMs = Math.min(Math.max(params.timeoutSeconds ?? 10, 1), 60) * 1000;
      const result = await withTimeout(
        actions.runScript(send, { code: params.code, maxChars: params.maxChars || 10000, timeoutMs }),
        timeoutMs + 2000,
        'The script',
      );
      const out = await finish(tab.id, send, 'Ran the script.', false);
      return { ...out, result };
    });
  },

  console_messages: (params) =>
    useTab(params, async ({ tab, send }) => {
      await enableConsole(tab.id, send);
      const mon = monitorFor(tab.id);
      await previewsDone(mon);
      const level = params.level || 'info';
      const res = mon.readConsole({ level, pattern: params.pattern, limit: params.limit || 100 });
      const text = formatConsole(mon, res, level);
      if (params.clear) mon.clearConsole();
      const info = await actions.pageInfo(send).catch(() => ({}));
      return { tabId: tab.id, title: info.title, url: info.url, text };
    }),

  network_requests: (params) =>
    useTab(params, async ({ tab, send }) => {
      const mon = monitorFor(tab.id);
      const info = await actions.pageInfo(send).catch(() => ({}));
      if (params.requestId != null) {
        const e = mon.findRequest(params.requestId);
        if (!e) throw new Error(`No request #${params.requestId} in the record. List requests again; old ones are dropped after 500.`);
        if (e.body == null && e.state === 'done' && e.session === mon.session) await loadBody(tab.id, e);
        if (e.body == null && !e.bodyNote) {
          e.bodyNote = e.state === 'failed'
            ? 'none (the request failed)'
            : 'not kept. Chrome only keeps bodies while the AI is attached to the tab; repeat the request and ask for it straight away.';
        }
        return { tabId: tab.id, title: info.title, url: info.url, text: formatRequestDetail(e) };
      }
      const res = mon.readNetwork({
        urlPattern: params.urlPattern, onlyErrors: !!params.onlyErrors, types: params.types, limit: params.limit || 50,
      });
      const text = formatNetworkList(mon, res);
      if (params.clear) mon.clearNetwork();
      return { tabId: tab.id, title: info.title, url: info.url, text };
    }),

  batch: (params) =>
    useTab(params, async ({ tab, send }) => {
      const steps = params.actions || [];
      if (!steps.length) throw new Error('actions is empty.');
      const stopOnError = params.stopOnError ?? true;
      const lines = [];
      let failed = 0;
      for (let i = 0; i < steps.length; i++) {
        try {
          lines.push(`${i + 1}. ${await runStep(tab, send, steps[i])}`);
          const now = await actions.pageInfo(send).catch(() => ({}));
          checkAllowed(now.url); // a step may have led to a blocked site
        } catch (e) {
          failed++;
          lines.push(`${i + 1}. FAILED (${steps[i].action}): ${e.message}`);
          if (stopOnError || /blocked Claude Connector/.test(e.message)) {
            if (i + 1 < steps.length) lines.push(`Stopped. Steps ${i + 2}–${steps.length} were not run.`);
            break;
          }
        }
      }
      const head = failed ? `Batch finished with ${failed} failed step${failed > 1 ? 's' : ''}:` : `Ran ${steps.length} steps:`;
      return finish(tab.id, send, [head, ...lines].join('\n'), params.snapshot ?? true);
    }),

  async close_tab(params) {
    const tab = await resolveTab(params.tabId);
    await setShared(tab.id, false);
    await chrome.tabs.remove(tab.id);
    return { tabId: tab.id, message: `Closed tab ${tab.id}.` };
  },
};

// ---------------------------------------------------------------------------
// Sharing state, badge and popup
// ---------------------------------------------------------------------------

async function setShared(tabId, on) {
  if (on) {
    shared.add(tabId);
    await groupTab(tabId);
  } else {
    shared.delete(tabId);
    await releaseTab(tabId);
    forgetTab(tabId);
    await ungroupTab(tabId);
    lastCursor.delete(tabId);
    tabClient.delete(tabId);
    if (lastTabId === tabId) lastTabId = null;
  }
  await persist();
  updateBadge(tabId);
  broadcastState();
}

function updateBadge(tabId) {
  const on = shared.has(tabId);
  chrome.action.setBadgeText({ tabId, text: on ? 'AI' : '' }).catch(() => {});
  if (on) chrome.action.setBadgeBackgroundColor({ tabId, color: '#0f766e' }).catch(() => {});
  chrome.action
    .setTitle({ tabId, title: on ? 'Claude Connector: AI can use this tab' : 'Claude Connector' })
    .catch(() => {});
}

async function getState() {
  const tabs = await chrome.tabs.query({});
  return {
    connected,
    clients,
    serverVersion,
    browser: browserName(),
    settings,
    shared: tabs
      .filter((t) => shared.has(t.id))
      .map((t) => ({ id: t.id, title: t.title, url: t.url, favIconUrl: t.favIconUrl, inUse: attached.has(t.id) })),
  };
}

function broadcastState() {
  getState()
    .then((state) => chrome.runtime.sendMessage({ cmd: 'state', state }))
    .catch(() => {}); // popup not open
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    await ready;
    switch (msg.cmd) {
      case 'getState':
        return getState();
      case 'setShared':
        await setShared(msg.tabId, !!msg.on);
        return getState();
      case 'stopAll':
        for (const id of [...shared]) await setShared(id, false);
        return getState();
      case 'saveSettings': {
        const portChanged = msg.settings.port && msg.settings.port !== settings.port;
        const before = settings;
        settings = { ...settings, ...msg.settings };
        await chrome.storage.local.set(settings);
        if (before.groupTabs !== settings.groupTabs) {
          for (const id of shared) await (settings.groupTabs ? groupTab(id) : ungroupTab(id));
        }
        if (before.showOverlay && !settings.showOverlay) {
          for (const id of attached) {
            await overlay.removeOverlay((m, p) => chrome.debugger.sendCommand({ tabId: id }, m, p));
          }
        }
        if (portChanged && ws) ws.close();
        if (portChanged) {
          reconnectDelay = 1000;
          setTimeout(connect, 100);
        }
        return getState();
      }
      case 'reconnect':
        reconnectDelay = 1000;
        connect();
        return getState();
      default:
        throw new Error(`Unknown command ${msg.cmd}`);
    }
  })().then(sendResponse, (e) => sendResponse({ error: e.message }));
  return true;
});

// ---------------------------------------------------------------------------
// Browser events
// ---------------------------------------------------------------------------

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'cec-reconnect') ready.then(connect);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attached.delete(tabId);
  forgetTab(tabId);
  busy.delete(tabId);
  lastCursor.delete(tabId);
  tabClient.delete(tabId);
  if (groupedByUs.delete(tabId)) persist();
  clearTimeout(idleTimers.get(tabId));
  idleTimers.delete(tabId);
  if (shared.delete(tabId)) {
    if (lastTabId === tabId) lastTabId = null;
    persist();
    broadcastState();
  }
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'complete' && shared.has(tabId)) updateBadge(tabId);
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId == null) return;
  attached.delete(source.tabId);
  monitors.get(source.tabId)?.detached();
  // The user pressed "Cancel" on Edge's "started debugging this browser" bar:
  // treat that as "stop everything".
  if (reason === 'canceled_by_user') {
    for (const id of [...shared]) setShared(id, false);
  }
});

// The "Stop" button in the on-page pill calls this page binding (overlay.js).
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId == null) return;
  if (method === 'Runtime.bindingCalled' && params?.name === overlay.STOP_BINDING) {
    ready.then(() => setShared(tabId, false));
    return;
  }
  const mon = monitors.get(tabId);
  const failedResponse = mon?.onEvent(method, params);
  if (failedResponse) loadBody(tabId, failedResponse);
  if (mon && method === 'Runtime.consoleAPICalled') {
    const message = mon.messages.at(-1);
    if (message && params.args?.some(needsPreview)) {
      const p = previewArgs(tabId, message, params.args).finally(() => mon.pending.delete(p));
      mon.pending.add(p);
    }
  }
  for (const sub of eventSubs.get(tabId) || []) {
    if (sub.method === method) {
      try {
        sub.fn(params);
      } catch {}
    }
  }
});
