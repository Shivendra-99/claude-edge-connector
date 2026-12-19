// Unit tests for the console/network record (extension/monitor.js), fed with
// hand-written CDP events.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TabMonitor, redactBody, redactHeaders, redactUrl, formatConsoleArgs, formatNetworkList, formatRequestDetail,
  formatConsole, toMatcher, PAGE_TYPES,
} from '../extension/monitor.js';

const str = (value) => ({ type: 'string', value });

test('console arguments are formatted like DevTools prints them', () => {
  assert.equal(formatConsoleArgs([str('a'), { type: 'number', value: 2, description: '2' }]), 'a 2');
  assert.equal(formatConsoleArgs([str('%cStyled %s!'), str('color: red'), str('hi')]), 'Styled hi!');
  assert.equal(formatConsoleArgs([str('n=%d'), { type: 'number', value: 4.7, description: '4.7' }]), 'n=4');
  const obj = {
    type: 'object', className: 'Object', description: 'Object',
    preview: { type: 'object', description: 'Object', overflow: false, properties: [
      { name: 'a', type: 'number', value: '1' }, { name: 'b', type: 'string', value: 'x' },
    ] },
  };
  assert.equal(formatConsoleArgs([str('obj'), obj]), 'obj {a: 1, b: "x"}');
  const arr = { type: 'object', subtype: 'array', description: 'Array(2)', preview: { type: 'object', subtype: 'array', properties: [
    { name: '0', type: 'number', value: '1' }, { name: '1', type: 'number', value: '2' },
  ] } };
  assert.equal(formatConsoleArgs([arr]), '[1, 2]');
  assert.equal(formatConsoleArgs([{ type: 'undefined' }, { type: 'object', subtype: 'null', value: null }]), 'undefined null');
});

test('passwords, tokens and auth headers never reach the AI', () => {
  assert.deepEqual(redactHeaders({ Authorization: 'Bearer x', Cookie: 'a=b', 'X-Api-Key': 'k', Accept: '*/*' }), {
    Authorization: '[redacted]', Cookie: '[redacted]', 'X-Api-Key': '[redacted]', Accept: '*/*',
  });
  assert.equal(
    redactBody('{"user":"shiv","password":"hunter2","nested":{"access_token":"t","n":1},"cards":[{"cvv":"123"}]}', 'application/json'),
    '{"user":"shiv","password":"[redacted]","nested":{"access_token":"[redacted]","n":1},"cards":[{"cvv":"[redacted]"}]}',
  );
  assert.equal(redactBody('user=shiv&pass=hunter2&otp=123456', 'application/x-www-form-urlencoded'), 'user=shiv&pass=[redacted]&otp=[redacted]');
  assert.match(redactBody('--b\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n--b--', 'multipart/form-data'), /\[redacted\]/);
  assert.doesNotMatch(redactBody('--b\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n--b--', 'multipart/form-data'), /hunter2/);
  assert.equal(redactBody('plain text body', 'text/plain'), 'plain text body');
  assert.equal(redactUrl('https://x.com/a?access_token=abc&page=2'), 'https://x.com/a?access_token=redacted&page=2');
  assert.equal(redactUrl('https://x.com/a?page=2'), 'https://x.com/a?page=2');
});

test('a request is tracked from start to finish, including redirects and failures', () => {
  const m = new TabMonitor();
  m.attached();
  m.onEvent('Network.requestWillBeSent', {
    requestId: '1', type: 'Fetch', timestamp: 10, wallTime: 1_700_000_000,
    request: { method: 'POST', url: 'https://api.x.com/orders?token=zzz', headers: { Authorization: 'Bearer q', 'Content-Type': 'application/json' }, postData: '{"password":"p","qty":2}' },
  });
  assert.equal(m.isQuiet({ quietMs: 0 }), false, 'in flight');
  m.onEvent('Network.responseReceived', { requestId: '1', type: 'Fetch', response: { status: 500, statusText: 'Internal Server Error', mimeType: 'application/json', headers: { 'set-cookie': 'sid=1', 'x-id': '9' } } });
  const finished = m.onEvent('Network.loadingFinished', { requestId: '1', timestamp: 10.25, encodedDataLength: 2048 });
  assert.equal(finished?.n, 1, 'a failed API call asks for its body to be kept');
  assert.equal(m.isQuiet({ quietMs: 0 }), true);

  // Redirect chain: one requestId, two entries.
  m.onEvent('Network.requestWillBeSent', { requestId: '2', type: 'Document', timestamp: 11, request: { method: 'GET', url: 'http://x.com/', headers: {} } });
  m.onEvent('Network.requestWillBeSent', {
    requestId: '2', type: 'Document', timestamp: 11.1, request: { method: 'GET', url: 'https://x.com/home', headers: {} },
    redirectResponse: { status: 301, statusText: 'Moved', headers: {}, mimeType: 'text/html' },
  });
  m.onEvent('Network.responseReceived', { requestId: '2', type: 'Document', response: { status: 200, headers: {}, mimeType: 'text/html' } });
  m.onEvent('Network.loadingFinished', { requestId: '2', timestamp: 11.3, encodedDataLength: 10 });
  // A failure.
  m.onEvent('Network.requestWillBeSent', { requestId: '3', type: 'Script', timestamp: 12, request: { method: 'GET', url: 'https://cdn.x.com/a.js', headers: {} } });
  m.onEvent('Network.loadingFailed', { requestId: '3', timestamp: 12.1, errorText: 'net::ERR_NAME_NOT_RESOLVED', type: 'Script' });

  const all = m.readNetwork({});
  assert.equal(all.total, 4);
  const list = formatNetworkList(m, all);
  assert.match(list, /#1 POST 500 fetch https:\/\/api\.x\.com\/orders\?token=redacted \(250 ms, 2\.0 kB\)/);
  assert.match(list, /#2 GET 301 redirect document http:\/\/x\.com\//);
  assert.match(list, /#3 GET 200 document https:\/\/x\.com\/home/);
  assert.match(list, /#4 GET FAILED \(net::ERR_NAME_NOT_RESOLVED\) script/);

  assert.equal(m.readNetwork({ onlyErrors: true }).total, 2);
  assert.equal(m.readNetwork({ types: ['fetch', 'xhr'] }).total, 1);
  assert.equal(m.readNetwork({ urlPattern: '/home$/' }).total, 1);
  assert.equal(m.readNetwork({ limit: 1 }).shown[0].n, 4);

  const e = m.findRequest(1);
  e.body = '{"error":"db"}';
  const detail = formatRequestDetail(e);
  assert.match(detail, /Authorization: \[redacted\]/);
  assert.match(detail, /set-cookie: \[redacted\]/);
  assert.match(detail, /x-id: 9/);
  assert.match(detail, /"password":"\[redacted\]","qty":2/);
  assert.match(detail, /Response body:\n\{"error":"db"\}/);

  m.clearNetwork();
  assert.equal(m.readNetwork({}).total, 0);
  assert.match(formatNetworkList(m, m.readNetwork({})), /browser_navigate with "reload"/);
});

test('network idle ignores long-lived connections and requests from before an action', async () => {
  const m = new TabMonitor();
  m.attached();
  m.onEvent('Network.requestWillBeSent', { requestId: 'es', type: 'EventSource', timestamp: 1, request: { method: 'GET', url: 'https://x/stream', headers: {} } });
  m.onEvent('Network.requestWillBeSent', { requestId: 'poll', type: 'XHR', timestamp: 1, request: { method: 'GET', url: 'https://x/poll', headers: {} } });
  await new Promise((r) => setTimeout(r, 30));
  const since = Date.now();
  assert.equal(m.isQuiet({ quietMs: 0 }), false, 'the poll is still open');
  assert.equal(m.isQuiet({ quietMs: 0, since, types: PAGE_TYPES }), true, 'but it started before the action');
  m.onEvent('Network.requestWillBeSent', { requestId: 'img', type: 'Image', timestamp: 2, request: { method: 'GET', url: 'https://x/a.png', headers: {} } });
  assert.equal(m.isQuiet({ quietMs: 0, since, types: PAGE_TYPES }), true, 'images do not hold up an action');
  m.onEvent('Network.requestWillBeSent', { requestId: 'api', type: 'Fetch', timestamp: 2, request: { method: 'GET', url: 'https://x/api', headers: {} } });
  assert.equal(m.isQuiet({ quietMs: 0, since, types: PAGE_TYPES }), false);
  m.onEvent('Network.loadingFinished', { requestId: 'api', timestamp: 2.1 });
  assert.equal(m.isQuiet({ quietMs: 0, since, types: PAGE_TYPES }), true);
  assert.equal(m.isQuiet({ quietMs: 200, since, types: PAGE_TYPES }), false, 'quiet period not over yet');
  m.detached();
  assert.equal(m.isQuiet({ quietMs: 0 }), true, 'nothing is in flight once detached');
});

test('console record: levels, filters, exceptions, clearing and navigation', () => {
  const m = new TabMonitor();
  const t = Date.now();
  m.onEvent('Runtime.consoleAPICalled', { type: 'log', args: [str('hello')], timestamp: t, stackTrace: { callFrames: [{ url: 'https://x.com/app.js', lineNumber: 9, columnNumber: 2 }] } });
  m.onEvent('Runtime.consoleAPICalled', { type: 'warning', args: [str('careful')], timestamp: t + 1 });
  m.onEvent('Runtime.consoleAPICalled', { type: 'debug', args: [str('noise')], timestamp: t + 2 });
  m.onEvent('Runtime.exceptionThrown', { timestamp: t + 3, exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: cart is undefined\n    at buy (https://x.com/app.js:20:5)' }, url: 'https://x.com/app.js', lineNumber: 19 } });
  m.onEvent('Log.entryAdded', { entry: { source: 'network', level: 'error', text: 'Failed to load resource: 404', url: 'https://x.com/missing.png', timestamp: t + 4 } });

  let r = m.readConsole({});
  assert.equal(r.total, 4, 'debug hidden by default');
  const text = formatConsole(m, r, 'info');
  assert.match(text, /errors 2, warnings 1, info 1, debug 1/);
  assert.match(text, /\[info\] \d\d:\d\d:\d\d hello  \(https:\/\/x\.com\/app\.js:10:3\)/);
  assert.match(text, /\[error\] .* Uncaught TypeError: cart is undefined\n    at buy/);
  assert.match(text, /\[error\] .*Failed to load resource: 404/);
  assert.equal(m.readConsole({ level: 'error' }).total, 2);
  assert.equal(m.readConsole({ level: 'debug' }).total, 5);
  assert.equal(m.readConsole({ pattern: 'CART' }).total, 1);
  assert.equal(m.readConsole({ pattern: '/^care/' }).total, 1);
  assert.throws(() => toMatcher('/(/'), /Invalid regular expression/);

  // Clearing survives the replay Chrome does when the debugger re-attaches.
  m.clearConsole();
  m.onEvent('Runtime.consoleAPICalled', { type: 'log', args: [str('hello')], timestamp: t }); // replayed old message
  assert.equal(m.readConsole({}).total, 0);
  m.onEvent('Runtime.consoleAPICalled', { type: 'log', args: [str('fresh')], timestamp: Date.now() + 5 });
  assert.equal(m.readConsole({}).total, 1);

  // A navigation starts the console over.
  m.onEvent('Runtime.executionContextsCleared', {});
  assert.equal(m.readConsole({ level: 'debug' }).total, 0);
  m.onEvent('Runtime.consoleAPICalled', { type: 'log', args: [str('new page')], timestamp: t });
  assert.equal(m.readConsole({}).total, 1, 'old timestamps are fine on a new page');
});
