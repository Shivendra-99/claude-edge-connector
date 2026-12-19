// Full end-to-end test: the real extension loaded into Chromium, the real MCP
// server, and an MCP client calling tools. Edge runs the same Chromium
// extension platform, so this exercises the same code paths.
//
// Runs the server as `--browser chrome` on port 18766, which is also the extension's
// default outside Edge, so this covers the Chrome setup. Skips if the port is busy.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startStaticServer, BROWSER_OPTS } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION = path.join(ROOT, 'extension');
const PORT = 18766;

const portFree = () =>
  new Promise((resolve) => {
    const s = net.createServer().once('error', () => resolve(false)).listen(PORT, '127.0.0.1', () => s.close(() => resolve(true)));
  });

let site, client, context, extPage, userDataDir;
const text = (res) => res.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const call = (name, args = {}) => client.callTool({ name, arguments: args });
const refFor = (output, pattern) => {
  const line = output.split('\n').find((l) => pattern.test(l));
  assert.ok(line, `no line matching ${pattern} in:\n${output}`);
  return Number(line.match(/^\[(\d+)\]/)[1]);
};
const popup = (msg) => extPage.evaluate((m) => chrome.runtime.sendMessage(m), msg);

const skip = !(await portFree()) && `port ${PORT} is busy`;

before(async () => {
  if (skip) return;
  site = await startStaticServer();
  client = new Client({ name: 'claude-code', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, 'server', 'src', 'index.js'), '--browser', 'chrome'],
      env: { ...process.env, EDGE_CONNECTOR_PORT: '', EDGE_CONNECTOR_CONNECT_WAIT_MS: '3000' },
      stderr: 'pipe',
    }),
  );
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cec-e2e-'));
  context = await chromium.launchPersistentContext(userDataDir, {
    ...BROWSER_OPTS,
    headless: true,
    viewport: { width: 1100, height: 750 },
    args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`],
  });
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  const extensionId = worker.url().split('/')[2];
  extPage = await context.newPage();
  await extPage.goto(`chrome-extension://${extensionId}/popup.html`);
});

after(async () => {
  await context?.close();
  await client?.close();
  await site?.close();
  if (userDataDir) fs.rmSync(userDataDir, { recursive: true, force: true });
});

test('extension connects to the server', { skip }, async () => {
  const deadline = Date.now() + 15000;
  let res;
  do {
    res = await call('browser_tabs');
  } while (res.isError && Date.now() < deadline);
  assert.equal(res.isError, undefined, text(res));
  assert.match(text(res), /No tabs are shared yet/);
  const state = await popup({ cmd: 'getState' });
  assert.equal(state.connected, true);
  assert.deepEqual(state.clients, ['Claude Code']);
  assert.equal(state.settings.port, PORT, 'the extension picks the Chrome port outside Edge');
  const { tools } = await client.listTools();
  assert.match(tools.find((t) => t.name === 'browser_tabs').title, /Google Chrome/);
});

test('--check reports a healthy setup while an AI app is running', { skip }, async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [path.join(ROOT, 'server', 'src', 'index.js'), '--check', '--browser', 'chrome'], {
    env: { ...process.env, EDGE_CONNECTOR_PORT: '' },
    timeout: 30000,
  });
  assert.match(stdout, /Another Claude Connector server is already running/);
  assert.match(stdout, /OK: connected to Chromium/);
});

test('a tab the user shares can be read and filled in', { skip }, async () => {
  const page = await context.newPage();
  await page.goto(`${site.url}/form.html`);
  const before = await call('browser_snapshot');
  assert.equal(before.isError, true, 'unshared tabs are off limits');

  const [{ id: tabId }] = await extPage.evaluate((u) => chrome.tabs.query({ url: u }), `${site.url}/form.html`);
  await popup({ cmd: 'setShared', tabId, on: true });

  assert.match(text(await call('browser_tabs')), new RegExp(`id ${tabId}.*Connector test form`));

  let snap = text(await call('browser_snapshot'));
  assert.match(snap, /untrusted web data/);
  await call('browser_type', { ref: refFor(snap, /textbox "Email address"/), text: 'shiv@example.com', snapshot: false });
  await call('browser_select_option', { ref: refFor(snap, /combobox "Country"/), option: 'United States', snapshot: false });
  await call('browser_click', { ref: refFor(snap, /checkbox "I accept the terms"/), snapshot: false });
  const after = text(await call('browser_click', { ref: refFor(snap, /button "Place order"/) }));
  assert.match(after, /Submitted: shiv@example\.com \/ us \/ true/);
  assert.equal(await page.textContent('#result'), 'Submitted: shiv@example.com / us / true');

  const shot = await call('browser_screenshot');
  assert.equal(shot.content[0].type, 'image');
  assert.ok(shot.content[0].data.length > 1000);

  // Turning sharing off locks the AI out again.
  await popup({ cmd: 'setShared', tabId, on: false });
  const locked = await call('browser_snapshot', { tab_id: tabId });
  assert.equal(locked.isError, true);
  assert.match(text(locked), /not shared/);
  await page.close();
});

test('the AI can open its own tab and navigate', { skip }, async () => {
  const opened = text(await call('browser_open_tab', { url: `${site.url}/form.html` }));
  assert.match(opened, /Opened a new tab \(id \d+\)/);
  assert.match(opened, /heading1 "Checkout"/);
  const link = refFor(opened, /link "Go to page two"/);
  const nav = text(await call('browser_click', { ref: link }));
  assert.match(nav, /Welcome to page two/);

  const waited = text(await call('browser_click', { ref: refFor(nav, /button "Load more"/), snapshot: false }));
  assert.match(waited, /Clicked/);
  assert.match(text(await call('browser_wait', { text: 'Loaded later', seconds: 5 })), /Found "Loaded later"/);
  assert.match(text(await call('browser_navigate', { url: 'back' })), /form\.html/);
  const full = text(await call('browser_get_text'));
  assert.match(full, /Bottom of the page/);
});

test('blocked sites and the "open tabs" switch are enforced', { skip }, async () => {
  let state = await popup({ cmd: 'saveSettings', settings: { blockedSites: ['127.0.0.1'] } });
  assert.deepEqual(state.settings.blockedSites, ['127.0.0.1']);
  const blocked = await call('browser_snapshot');
  assert.equal(blocked.isError, true);
  assert.match(text(blocked), /blocked Claude Connector on 127\.0\.0\.1/);
  const blockedOpen = await call('browser_open_tab', { url: `${site.url}/page2.html` });
  assert.match(text(blockedOpen), /blocked Claude Connector/);

  state = await popup({ cmd: 'saveSettings', settings: { blockedSites: [], allowOpenTabs: false } });
  const noOpen = await call('browser_open_tab', { url: `${site.url}/page2.html` });
  assert.match(text(noOpen), /turned off "Let AI open new tabs"/);
  await popup({ cmd: 'saveSettings', settings: { allowOpenTabs: true } });
});

test('the debugger is released when the AI goes idle and re-attached on its next action', { skip }, async () => {
  await popup({ cmd: 'saveSettings', settings: { idleSeconds: 1 } });
  const opened = text(await call('browser_open_tab', { url: `${site.url}/form.html`, snapshot: false }));
  const tabId = Number(opened.match(/tab \(id (\d+)\)/)[1]);
  const inUse = async () => (await popup({ cmd: 'getState' })).shared.find((t) => t.id === tabId)?.inUse;
  const debuggerState = () =>
    extPage.evaluate(
      (id) => chrome.debugger.sendCommand({ tabId: id }, 'Runtime.evaluate', { expression: '1' }).then(() => 'attached', (e) => e.message),
      tabId,
    );

  assert.equal(await inUse(), true, 'attached while the AI is working');
  assert.equal(await debuggerState(), 'attached');

  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(await inUse(), false, 'released after going idle');
  assert.match(await debuggerState(), /not attached/i, 'Edge would hide its debugging bar now');
  assert.ok((await popup({ cmd: 'getState' })).shared.some((t) => t.id === tabId), 'the tab stays shared');

  // The next action re-attaches without the AI noticing.
  assert.match(text(await call('browser_snapshot', { tab_id: tabId })), /heading1 "Checkout"/);
  assert.equal(await inUse(), true);

  // A long action is never cut off by the idle timer.
  const waited = await call('browser_wait', { tab_id: tabId, seconds: 2 });
  assert.equal(waited.isError, undefined, text(waited));
  assert.equal(await inUse(), true);

  await popup({ cmd: 'saveSettings', settings: { idleSeconds: 30 } });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pageFor = async (fragment) => {
  for (let i = 0; i < 50; i++) {
    const p = context.pages().find((pg) => pg.url().includes(fragment));
    if (p) return p;
    await sleep(100);
  }
  throw new Error(`no page with ${fragment}`);
};
const overlayOn = (page) =>
  page.evaluate(() => {
    const h = document.querySelector('cec-overlay[data-cec-overlay]');
    return h ? { x: Number(h.dataset.x), y: Number(h.dataset.y), visibility: h.style.visibility } : null;
  });
const tabInfo = (tabId) =>
  extPage.evaluate(async (id) => {
    const tab = await chrome.tabs.get(id);
    const group = tab.groupId === -1 ? null : await chrome.tabGroups.get(tab.groupId);
    return { groupId: tab.groupId, title: group?.title, color: group?.color };
  }, tabId);
const openedId = (out) => Number(out.match(/tab \(id (\d+)\)/)[1]);

test('AI tabs go into an orange group named after the AI app, showing when it is working', { skip }, async () => {
  await popup({ cmd: 'stopAll' }); // tabs from earlier tests would share the group
  await popup({ cmd: 'saveSettings', settings: { idleSeconds: 2 } });
  const tabId = openedId(text(await call('browser_open_tab', { url: `${site.url}/form.html?t=group`, snapshot: false })));
  await sleep(300);
  let info = await tabInfo(tabId);
  assert.notEqual(info.groupId, -1, 'grouped');
  assert.equal(info.color, 'orange');
  assert.equal(info.title, 'Claude Code · working');

  await sleep(3000);
  info = await tabInfo(tabId);
  assert.equal(info.title, 'Claude Code', 'back to just the app name once idle');

  // A second AI tab joins the same group.
  const second = openedId(text(await call('browser_open_tab', { url: `${site.url}/page2.html?t=group2`, snapshot: false })));
  assert.equal((await tabInfo(second)).groupId, info.groupId);

  await popup({ cmd: 'setShared', tabId, on: false });
  await popup({ cmd: 'setShared', tabId: second, on: false });
  assert.equal((await tabInfo(tabId)).groupId, -1, 'ungrouped when no longer shared');
  await popup({ cmd: 'saveSettings', settings: { idleSeconds: 30 } });
});

test('tabs already in the user\'s own group are left where they are', { skip }, async () => {
  const page = await context.newPage();
  await page.goto(`${site.url}/form.html?t=usergroup`);
  const [{ id: tabId }] = await extPage.evaluate((u) => chrome.tabs.query({ url: u }), `${site.url}/form.html?t=usergroup`);
  const userGroup = await extPage.evaluate((id) => chrome.tabs.group({ tabIds: [id] }), tabId);
  await popup({ cmd: 'setShared', tabId, on: true });
  assert.equal((await tabInfo(tabId)).groupId, userGroup);
  await popup({ cmd: 'setShared', tabId, on: false });
  assert.equal((await tabInfo(tabId)).groupId, userGroup);
  await page.close();
});

test('the page shows a glow, a cursor that follows clicks, and hides them from the AI', { skip }, async () => {
  await popup({ cmd: 'saveSettings', settings: { idleSeconds: 2 } });
  const opened = text(await call('browser_open_tab', { url: `${site.url}/form.html?t=overlay` }));
  const tabId = openedId(opened);
  const page = await pageFor('t=overlay');
  assert.ok(await overlayOn(page), 'overlay shown while working');
  assert.doesNotMatch(opened, /is working in this tab/, 'overlay is not in the snapshot');
  assert.doesNotMatch(text(await call('browser_get_text', { tab_id: tabId })), /is working in this tab/);

  const ref = refFor(opened, /button "Place order"/);
  await call('browser_click', { tab_id: tabId, ref, snapshot: false });
  const box = await page.evaluate(() => {
    const r = document.querySelector('button[type=submit]').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  const o = await overlayOn(page);
  assert.ok(Math.abs(o.x - box.x) <= 2 && Math.abs(o.y - box.y) <= 2, `cursor at ${o.x},${o.y}, button at ${box.x},${box.y}`);
  assert.match(await page.textContent('#result'), /Submitted/, 'the click still reached the page');

  const shot = await call('browser_screenshot', { tab_id: tabId });
  assert.equal(shot.content[0].type, 'image');
  assert.equal((await overlayOn(page)).visibility, 'visible', 'overlay comes back after the screenshot');

  // Navigating keeps the overlay (re-created on the new page).
  const nav = text(await call('browser_navigate', { tab_id: tabId, url: `${site.url}/page2.html?t=overlay` }));
  assert.match(nav, /Welcome to page two/);
  assert.ok(await overlayOn(await pageFor('page2.html?t=overlay')));

  await sleep(3000);
  assert.equal(await overlayOn(await pageFor('page2.html?t=overlay')), null, 'removed once the AI goes idle');
  await popup({ cmd: 'setShared', tabId, on: false });
  await popup({ cmd: 'saveSettings', settings: { idleSeconds: 30 } });
});

test('the Stop button on the page takes the tab away from the AI', { skip }, async () => {
  const tabId = openedId(text(await call('browser_open_tab', { url: `${site.url}/form.html?t=stop`, snapshot: false })));
  const page = await pageFor('t=stop');
  assert.ok(await overlayOn(page));
  await page.evaluate(() => window.__cecStop('stop')); // what the pill's Stop button calls
  await sleep(500);
  const state = await popup({ cmd: 'getState' });
  assert.ok(!state.shared.some((t) => t.id === tabId), 'no longer shared');
  assert.equal(await overlayOn(page), null, 'overlay removed');
  assert.equal((await tabInfo(tabId)).groupId, -1, 'ungrouped');
  const res = await call('browser_snapshot', { tab_id: tabId });
  assert.equal(res.isError, true);
  assert.match(text(res), /not shared/);
});

test('the overlay and tab group can be switched off', { skip }, async () => {
  await popup({ cmd: 'saveSettings', settings: { showOverlay: false, groupTabs: false } });
  const tabId = openedId(text(await call('browser_open_tab', { url: `${site.url}/form.html?t=off`, snapshot: false })));
  assert.equal(await overlayOn(await pageFor('t=off')), null);
  assert.equal((await tabInfo(tabId)).groupId, -1);
  await popup({ cmd: 'setShared', tabId, on: false });
  await popup({ cmd: 'saveSettings', settings: { showOverlay: true, groupTabs: true } });
});

// ---------------------------------------------------------------------------
// 0.2 tools, through the real extension (chrome.debugger) and server
// ---------------------------------------------------------------------------

const labTab = async (q) => openedId(text(await call('browser_open_tab', { url: `${site.url}/lab.html?t=${q}`, snapshot: false })));

test('console messages: logged before the AI looked, uncaught errors, levels, and no duplicates after re-attaching', { skip }, async () => {
  await popup({ cmd: 'saveSettings', settings: { idleSeconds: 1 } });
  const tabId = await labTab('console');
  let out = text(await call('browser_console_messages', { tab_id: tabId }));
  assert.match(out, /untrusted web data/);
  assert.match(out, /\[info\] .*lab loaded \{"a":1,"list":\[1,2\]\}/, 'objects logged before the AI looked still show their contents');
  assert.match(out, /\[warn\] .*careful: oldApi is deprecated/);
  assert.match(out, /\[error\] .*boom on load/);
  assert.doesNotMatch(out, /debug detail/, 'debug is hidden by default');
  assert.match(text(await call('browser_console_messages', { tab_id: tabId, level: 'debug' })), /debug detail/);

  const snap = text(await call('browser_snapshot', { tab_id: tabId }));
  await call('browser_click', { tab_id: tabId, ref: refFor(snap, /button "Throw an error"/), snapshot: false });
  out = text(await call('browser_console_messages', { tab_id: tabId, level: 'error' }));
  assert.match(out, /Uncaught TypeError: cart is undefined/);
  assert.doesNotMatch(out, /lab loaded/);

  // The debugger is released when idle; reading again re-attaches and Chrome replays the console.
  await sleep(2500);
  out = text(await call('browser_console_messages', { tab_id: tabId, pattern: 'boom' }));
  assert.equal(out.match(/boom on load/g)?.length, 1, `exactly once:\n${out}`);

  await call('browser_console_messages', { tab_id: tabId, clear: true });
  await sleep(2500); // re-attach again: cleared messages must not come back
  out = text(await call('browser_console_messages', { tab_id: tabId, level: 'debug' }));
  assert.doesNotMatch(out, /boom on load/);
  await popup({ cmd: 'setShared', tabId, on: false });
  await popup({ cmd: 'saveSettings', settings: { idleSeconds: 30 } });
});

test('network requests: a failing API call with its body, and secrets hidden', { skip }, async () => {
  const tabId = await labTab('network');
  const snap = text(await call('browser_snapshot', { tab_id: tabId }));
  const after = text(await call('browser_click', { tab_id: tabId, ref: refFor(snap, /button "Call the API"/) }));
  assert.match(after, /API said 500/, 'the snapshot after a click waits for the API call it started');

  const list = text(await call('browser_network_requests', { tab_id: tabId, only_errors: true }));
  const line = list.split('\n').find((l) => /\/api\/fail/.test(l));
  assert.ok(line, list);
  assert.match(line, /^#\d+ POST 500 fetch http:\/\/127\.0\.0\.1:\d+\/api\/fail\?session=redacted&page=2/);
  const id = Number(line.match(/^#(\d+)/)[1]);

  const detail = text(await call('browser_network_requests', { tab_id: tabId, request_id: id }));
  assert.match(detail, /authorization: \[redacted\]/i);
  assert.match(detail, /x-trace: t-1/);
  assert.match(detail, /"user":"shiv","password":"\[redacted\]","qty":2/);
  assert.match(detail, /Response body:\n\{"error":"database is down","token":"\[redacted\]"\}/);
  for (const secret of ['hunter2', 'abc.def', 's3cr3t', 'topsecret', 'tok-123']) assert.doesNotMatch(detail + list, new RegExp(secret));

  const docs = text(await call('browser_network_requests', { tab_id: tabId, types: ['document'] }));
  assert.match(docs, /GET 200 document .*lab\.html\?t=network/, 'the page load itself is recorded');
  await popup({ cmd: 'setShared', tabId, on: false });
});

test('running JavaScript needs the user to allow it', { skip }, async () => {
  const tabId = await labTab('js');
  const off = await call('browser_evaluate', { tab_id: tabId, code: 'document.title' });
  assert.equal(off.isError, true);
  assert.match(text(off), /turned off.*Let AI run JavaScript on pages/s);
  assert.equal((await popup({ cmd: 'getState' })).settings.allowJavaScript, false, 'off by default');

  await popup({ cmd: 'saveSettings', settings: { allowJavaScript: true } });
  const on = text(await call('browser_evaluate', { tab_id: tabId, code: 'async () => (await fetch("/api/slow")).status + document.title' }));
  assert.match(on, /Result:\n"200Connector lab"/);
  const err = await call('browser_evaluate', { tab_id: tabId, code: 'missing()' });
  assert.equal(err.isError, true);
  assert.match(text(err), /missing is not defined/);

  await popup({ cmd: 'saveSettings', settings: { allowJavaScript: false } });
  await popup({ cmd: 'setShared', tabId, on: false });
});

test('batch: fill and submit a form in one call, and stop at a failing step', { skip }, async () => {
  const opened = text(await call('browser_open_tab', { url: `${site.url}/form.html?t=batch` }));
  const tabId = openedId(opened);
  const res = text(await call('browser_batch', {
    tab_id: tabId,
    actions: [
      { action: 'type', ref: refFor(opened, /textbox "Email address"/), text: 'batch@example.com' },
      { action: 'select_option', ref: refFor(opened, /combobox "Country"/), option: 'India' },
      { action: 'click', ref: refFor(opened, /checkbox "I accept the terms"/) },
      { action: 'click', ref: refFor(opened, /button "Place order"/) },
      { action: 'wait', text: 'Submitted' },
    ],
  }));
  assert.match(res, /Ran 5 steps:\n1\. Typed 17 characters.*\n2\. Selected "India".*\n3\. Clicked.*\n4\. Clicked.*\n5\. Found "Submitted" on the page/);
  assert.match(res, /Submitted: batch@example\.com \/ in \/ true/, 'one snapshot at the end');

  const stopped = text(await call('browser_batch', {
    tab_id: tabId,
    actions: [{ action: 'press_key', key: 'Escape' }, { action: 'click', ref: 9999 }, { action: 'press_key', key: 'Tab' }],
  }));
  assert.match(stopped, /Batch finished with 1 failed step:\n1\. Pressed Escape\.\n2\. FAILED \(click\): No element with ref 9999.*\nStopped\. Steps 3–3 were not run\./);

  await popup({ cmd: 'saveSettings', settings: { blockedSites: ['127.0.0.1'] } });
  const blocked = await call('browser_batch', { tab_id: tabId, actions: [{ action: 'press_key', key: 'Tab' }] });
  assert.equal(blocked.isError, true);
  assert.match(text(blocked), /blocked Claude Connector/);
  await popup({ cmd: 'saveSettings', settings: { blockedSites: [] } });
  await popup({ cmd: 'setShared', tabId, on: false });
});

test('hover, drag and drop, and file upload', { skip }, async () => {
  const tabId = await labTab('input');
  let snap = text(await call('browser_snapshot', { tab_id: tabId }));
  const hovered = text(await call('browser_hover', { tab_id: tabId, ref: refFor(snap, /button "Hover for help"/) }));
  assert.match(hovered, /Hovering over/);
  assert.match(hovered, /Tooltip: shipping is free/);

  snap = text(await call('browser_snapshot', { tab_id: tabId }));
  const dragged = text(await call('browser_drag', { tab_id: tabId, from_ref: refFor(snap, /draggable "Card A"/), to_ref: refFor(snap, /"Done column"/) }));
  assert.match(dragged, /\(HTML drag and drop\)/);
  assert.match(dragged, /Dropped cardA in Done/);

  snap = text(await call('browser_snapshot', { tab_id: tabId }));
  const mouse = text(await call('browser_drag', { tab_id: tabId, from_ref: refFor(snap, /"Mouse handle"/), to_ref: refFor(snap, /"Mouse target"/) }));
  assert.match(mouse, /Mouse drop OK/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cec-e2e-up-'));
  try {
    const file = path.join(dir, 'resume.txt');
    fs.writeFileSync(file, 'my resume');
    snap = text(await call('browser_snapshot', { tab_id: tabId }));
    const up = text(await call('browser_upload_file', { tab_id: tabId, ref: refFor(snap, /file-upload "Resume"/), paths: [file] }));
    assert.match(up, /Attached resume\.txt\./);
    assert.match(up, /resume: resume\.txt \(9 bytes\)/);
    // A custom button that opens a hidden file input elsewhere on the page.
    const viaButton = text(await call('browser_upload_file', { tab_id: tabId, ref: refFor(up, /button "Choose photo"/), paths: [file] }));
    assert.match(viaButton, /through the page's upload button/);
    assert.match(viaButton, /photo: resume\.txt \(9 bytes\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  await popup({ cmd: 'setShared', tabId, on: false });
});

test('smart waits and full-page screenshots', { skip }, async () => {
  const tabId = await labTab('wait');
  let snap = text(await call('browser_snapshot', { tab_id: tabId }));
  await call('browser_click', { tab_id: tabId, ref: refFor(snap, /button "Start job"/), snapshot: false });
  const gone = text(await call('browser_wait', { tab_id: tabId, text_gone: 'Loading…', snapshot: true }));
  assert.match(gone, /"Loading…" is gone/);
  assert.match(gone, /Job finished/);

  snap = text(await call('browser_snapshot', { tab_id: tabId }));
  await call('browser_click', { tab_id: tabId, ref: refFor(snap, /button "Go to step 2"/), snapshot: false });
  assert.match(text(await call('browser_wait', { tab_id: tabId, url_contains: '#step2' })), /URL contains "#step2"/);

  await call('browser_click', { tab_id: tabId, ref: refFor(snap, /button "Slow fetch"/), snapshot: false });
  const idle = text(await call('browser_wait', { tab_id: tabId, network_idle: true, snapshot: true }));
  assert.match(idle, /network is quiet/);
  assert.match(idle, /Slow done/);

  const timeout = await call('browser_wait', { tab_id: tabId, text: 'never here', seconds: 1 });
  assert.equal(timeout.isError, true);
  assert.match(text(timeout), /Timed out after 1s waiting for "never here" to appear/);

  const full = await call('browser_screenshot', { tab_id: tabId, full_page: true });
  assert.equal(full.content[0].type, 'image');
  const [, w, h] = text(full).match(/\((\d+)x(\d+), full page\)/);
  assert.ok(Number(h) > 2600 && Number(w) <= 1280, `${w}x${h}`);
  const el = await call('browser_screenshot', { tab_id: tabId, ref: refFor(snap, /button "Hover for help"/) });
  assert.match(text(el), /element button "Hover for help"/);
  await popup({ cmd: 'setShared', tabId, on: false });
});

test('stop all un-shares every tab', { skip }, async () => {
  const state = await popup({ cmd: 'stopAll' });
  assert.equal(state.shared.length, 0);
  assert.match(text(await call('browser_tabs')), /No tabs are shared yet/);
});
