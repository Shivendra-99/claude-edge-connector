// The 0.2 page actions (hover, drag, upload, JavaScript, smart waits, screenshots)
// against a real Chromium through a Playwright CDP session.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import * as actions from '../extension/cdp-actions.js';
import { TabMonitor } from '../extension/monitor.js';
import { startStaticServer, BROWSER_OPTS } from './helpers.mjs';

let browser, page, cdp, send, site, events, monitor, tmp;

const refFor = (snap, pattern) => {
  const line = snap.text.split('\n').find((l) => pattern.test(l));
  assert.ok(line, `no snapshot line matching ${pattern}\n${snap.text}`);
  return Number(line.match(/^\[(\d+)\]/)[1]);
};
const out = () => page.textContent('#out');
const snap = () => actions.snapshot(send, {});

const MONITORED = [
  'Network.requestWillBeSent', 'Network.responseReceived', 'Network.loadingFinished', 'Network.loadingFailed',
  'Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Log.entryAdded', 'Runtime.executionContextsCleared',
];

before(async () => {
  site = await startStaticServer();
  browser = await chromium.launch(BROWSER_OPTS);
  page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  cdp = await page.context().newCDPSession(page);
  send = (method, params) => cdp.send(method, params);
  // What background.js does with chrome.debugger.onEvent.
  events = {
    on(method, fn) {
      cdp.on(method, fn);
      return () => cdp.off(method, fn);
    },
  };
  monitor = new TabMonitor();
  monitor.attached();
  for (const m of MONITORED) cdp.on(m, (p) => monitor.onEvent(m, p));
  await send('Network.enable', {});
  await page.goto(`${site.url}/lab.html`);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cec-files-'));
});

after(async () => {
  await browser?.close();
  await site?.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

test('hover opens a tooltip', async () => {
  const s = await snap();
  assert.doesNotMatch(s.text, /Tooltip: shipping is free/);
  const msg = await actions.hover(send, { ref: refFor(s, /button "Hover for help"/) });
  assert.match(msg, /Hovering over button "Hover for help"/);
  assert.match((await snap()).text, /Tooltip: shipping is free/);
});

test('HTML5 drag and drop moves a card between columns', async () => {
  const s = await snap();
  const msg = await actions.drag(send, {
    fromRef: refFor(s, /"Card A"/), toRef: refFor(s, /"Done column"/), events,
  });
  assert.match(msg, /HTML drag and drop/);
  assert.equal(await out(), 'Dropped cardA in Done');
  assert.equal(await page.evaluate(() => document.getElementById('cardA').parentElement.id), 'done');
});

test('mouse-driven drag works too', async () => {
  const s = await snap();
  const msg = await actions.drag(send, { fromRef: refFor(s, /"Mouse handle"/), toRef: refFor(s, /"Mouse target"/), events });
  assert.doesNotMatch(msg, /HTML drag and drop/);
  assert.equal(await out(), 'Mouse drop OK');
});

test('upload into a file field, and through a custom button that opens a hidden input', async () => {
  const a = path.join(tmp, 'resume.pdf');
  const b = path.join(tmp, 'cover.txt');
  fs.writeFileSync(a, 'x'.repeat(10));
  fs.writeFileSync(b, 'hello');
  let s = await snap();
  assert.match(s.text, /\[\d+\] file-upload "Resume"/);
  assert.match(await actions.setInputFiles(send, { ref: refFor(s, /file-upload "Resume"/), files: [a, b], events }), /Attached resume\.pdf, cover\.txt\./);
  assert.equal(await page.textContent('#files'), 'resume: resume.pdf (10 bytes), cover.txt (5 bytes)');

  s = await snap();
  const msg = await actions.setInputFiles(send, { ref: refFor(s, /button "Choose photo"/), files: [b], events });
  assert.match(msg, /through the page's upload button/);
  assert.equal(await page.textContent('#files'), 'photo: cover.txt (5 bytes)');

  s = await snap();
  await assert.rejects(
    actions.setInputFiles(send, { ref: refFor(s, /button "Hover for help"/), files: [b], events }),
    /did not open a file chooser/,
  );
});

test('run JavaScript: expressions, statements, functions, await, objects and errors', async () => {
  assert.equal(await actions.runScript(send, { code: 'document.title' }), '"Connector lab"');
  assert.equal(await actions.runScript(send, { code: 'const n = 2; n * 21' }), '42');
  assert.equal(await actions.runScript(send, { code: '() => location.pathname' }), '"/lab.html"');
  assert.equal(await actions.runScript(send, { code: 'await new Promise((r) => setTimeout(() => r(7), 50))' }), '7');
  assert.equal(await actions.runScript(send, { code: 'async () => (await fetch("/api/slow")).status' }), '200');
  const obj = JSON.parse(await actions.runScript(send, { code: '({ a: 1, list: [1, 2], el: document.body, n: null })' }));
  assert.deepEqual(obj, { a: 1, list: [1, 2], el: '<body>', n: null });
  assert.match(await actions.runScript(send, { code: 'document.querySelector("#out")' }), /p#out/);
  assert.equal(await actions.runScript(send, { code: 'undefined' }), 'undefined');
  assert.equal(await actions.runScript(send, { code: '10n ** 20n' }), '100000000000000000000n');
  const long = await actions.runScript(send, { code: '"x".repeat(500)', maxChars: 100 });
  assert.match(long, /more characters/);
  await assert.rejects(actions.runScript(send, { code: 'nope.nothing' }), /The script threw: ReferenceError: nope is not defined/);
  await assert.rejects(actions.runScript(send, { code: 'while (true) {}', timeoutMs: 500 }), /stopped after 0s|stopped after 1s/);
  // The page still works after a terminated script.
  assert.equal(await actions.runScript(send, { code: '1 + 1' }), '2');
});

test('smart waits: text gone, URL change, network idle', async () => {
  let s = await snap();
  await actions.click(send, { ref: refFor(s, /button "Start job"/) });
  assert.equal(await out(), 'Loading…');
  assert.match(await actions.waitForConditions(send, { textGone: 'Loading…', timeoutMs: 5000 }), /"Loading…" is gone/);
  assert.equal(await out(), 'Job finished');

  s = await snap();
  await actions.click(send, { ref: refFor(s, /button "Go to step 2"/) });
  assert.match(await actions.waitForConditions(send, { urlContains: '#step2', timeoutMs: 5000 }), /URL contains "#step2"/);

  s = await snap();
  await actions.click(send, { ref: refFor(s, /button "Slow fetch"/) });
  assert.equal(await out(), 'Fetching');
  const t0 = Date.now();
  await actions.waitForConditions(send, { isNetworkQuiet: () => monitor.isQuiet({ quietMs: 500 }), timeoutMs: 8000 });
  assert.ok(Date.now() - t0 >= 700, 'waited for the slow request');
  assert.equal(await out(), 'Slow done');

  await assert.rejects(
    actions.waitForConditions(send, { text: 'never', textGone: 'Lab', timeoutMs: 400 }),
    /waiting for "never" to appear and "Lab" to disappear/,
  );
});

test('the network record sees the failing API call', async () => {
  const s = await snap();
  await actions.click(send, { ref: refFor(s, /button "Call the API"/) });
  await actions.waitForConditions(send, { text: 'API said 500', timeoutMs: 5000 });
  const { shown } = monitor.readNetwork({ onlyErrors: true, urlPattern: '/api/fail' });
  assert.equal(shown.length, 1);
  const e = shown[0];
  assert.equal(e.method, 'POST');
  assert.equal(e.status, 500);
  assert.equal(e.type, 'Fetch');
  assert.match(e.postData, /hunter2/, 'raw data is kept in memory…');
  const body = await send('Network.getResponseBody', { requestId: e.requestId });
  assert.match(body.body, /database is down/);
});

test('screenshots: viewport, full page and a single element', async () => {
  const dims = (shot) => {
    const buf = Buffer.from(shot.data, 'base64');
    const sof = buf.indexOf(Buffer.from([0xff, 0xc0]));
    return { h: buf.readUInt16BE(sof + 5), w: buf.readUInt16BE(sof + 7) };
  };
  await page.evaluate(() => window.scrollTo(0, 0));
  const view = await actions.screenshot(send, {});
  assert.deepEqual(dims(view), { w: 1000, h: 700 });

  const full = await actions.screenshot(send, { fullPage: true });
  assert.equal(full.note, 'full page');
  const d = dims(full);
  assert.equal(d.w, 1000);
  assert.ok(d.h > 2600, `full page height ${d.h}`);

  const s = await snap();
  const el = await actions.screenshot(send, { ref: refFor(s, /button "Hover for help"/) });
  assert.match(el.note, /element button "Hover for help"/);
  const ed = dims(el);
  assert.ok(ed.w < 300 && ed.h < 80, `element shot ${ed.w}x${ed.h}`);
});
