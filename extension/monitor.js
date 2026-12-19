// Per-tab record of console messages and network requests, built from Chrome
// DevTools Protocol events while Claude Connector is attached to a tab.
//
// No chrome.* APIs in here, so the same code runs in the extension and in Node
// tests (fed by a Playwright CDP session).
//
// Network requests are recorded only while the debugger is attached (while the
// AI is working, plus the idle grace period). Console messages are replayed by
// Chrome when the Runtime domain is enabled, so they cover the whole current page.

const MAX_CONSOLE = 1000;
const MAX_REQUESTS = 500;
const MAX_TEXT = 2000;
export const BODY_CHARS = 4000;

const LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 };
// Requests that stay open by design; they never count against "network idle".
const LONG_LIVED = new Set(['EventSource', 'WebSocket']);
// What a page action usually waits on before its result is worth reading.
export const PAGE_TYPES = new Set(['Document', 'XHR', 'Fetch']);

// Never show credentials to the AI, even from the user's own pages.
const SENSITIVE_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie)$|token|secret|api[-_]?key|session|csrf|xsrf|auth/i;
const SENSITIVE_KEY =
  /pass(word|wd|code|phrase)?$|^pwd$|secret|token|otp|cvv|cvc|card.?(number|no)|^pan$|ssn|api[-_]?key|authorization|session|credential|private[-_]?key|^pin$/i;
const REDACTED = '[redacted]';

const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}… [${t.length - n} more chars]` : t;
};

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

export function redactHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) out[k] = SENSITIVE_HEADER.test(k) ? REDACTED : v;
  return out;
}

function redactJson(v) {
  if (Array.isArray(v)) return v.map(redactJson);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = SENSITIVE_KEY.test(k) && val != null && typeof val !== 'object' ? REDACTED : redactJson(val);
    return out;
  }
  return v;
}

/** Hide password, token and card fields in a request or response body. */
export function redactBody(text, contentType = '') {
  if (text == null || text === '') return text;
  const t = String(text).trim();
  if (/json/i.test(contentType) || /^[{[]/.test(t)) {
    try {
      return JSON.stringify(redactJson(JSON.parse(t)));
    } catch {}
  }
  if (/x-www-form-urlencoded/i.test(contentType) || /^[^=&\s]+=[^&\s]*(&[^=&\s]+=[^&\s]*)*$/.test(t)) {
    return t
      .split('&')
      .map((pair) => {
        const [k, ...rest] = pair.split('=');
        const key = safeDecode(k);
        return `${key}=${SENSITIVE_KEY.test(key) ? REDACTED : safeDecode(rest.join('='))}`;
      })
      .join('&');
  }
  if (/multipart\/form-data/i.test(contentType) || /^--/.test(t)) {
    return String(text).replace(/(name="([^"]*)"\r?\n\r?\n)([^\r\n]*)/g, (m, head, name, value) =>
      SENSITIVE_KEY.test(name) ? `${head}${REDACTED}` : `${head}${value}`);
  }
  return String(text);
}

function safeDecode(s) {
  try {
    return decodeURIComponent(String(s).replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/** Hide secrets passed in a URL's query string (?access_token=…). */
export function redactUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'data:') return clip(url, 80);
    let changed = false;
    for (const k of [...u.searchParams.keys()]) {
      if (SENSITIVE_KEY.test(k)) {
        u.searchParams.set(k, 'redacted');
        changed = true;
      }
    }
    return changed ? u.href : url;
  } catch {
    return url;
  }
}

// ---------------------------------------------------------------------------
// Console message formatting
// ---------------------------------------------------------------------------

function previewToString(p) {
  if (!p) return '';
  const isArray = p.subtype === 'array' || p.subtype === 'typedarray';
  const fmt = (q) => (q.type === 'string' ? JSON.stringify(q.value) : q.value ?? q.subtype ?? q.type);
  let body;
  if (p.entries) {
    body = p.entries.map((e) => (e.key ? `${previewToString(e.key)} => ${previewToString(e.value)}` : previewToString(e.value))).join(', ');
  } else {
    body = (p.properties || []).map((q) => (isArray ? fmt(q) : `${q.name}: ${fmt(q)}`)).join(', ');
  }
  if (p.overflow) body += body ? ', …' : '…';
  if (isArray) return `[${body}]`;
  if (p.type !== 'object') return p.description ?? '';
  const name = p.description && p.description !== 'Object' ? `${p.description} ` : '';
  return `${name}{${body}}`;
}

/** A Runtime.RemoteObject as console text. */
export function remoteToString(o) {
  if (!o) return '';
  if (o.type === 'string') return o.value;
  if (o.type === 'undefined') return 'undefined';
  if (o.unserializableValue) return o.unserializableValue;
  if (o.subtype === 'null') return 'null';
  if ('value' in o && (o.type !== 'object' || o.value === null)) return String(o.value);
  if (o.subtype === 'error') return o.description || 'Error';
  if (o.subtype === 'node') return o.description || 'node';
  if (o.type === 'function') return o.description ? o.description.split('\n')[0] : 'function';
  if (o.preview) return previewToString(o.preview);
  if ('value' in o) {
    try {
      return JSON.stringify(o.value);
    } catch {}
  }
  return o.description || o.type;
}

/** console.log arguments as one line, honouring %s / %d / %o and dropping %c styles. */
export function formatConsoleArgs(args = []) {
  const rest = [...args];
  let out = '';
  if (rest[0]?.type === 'string' && /%[sdifoOc]/.test(rest[0].value)) {
    const fmt = rest.shift().value;
    out = fmt.replace(/%([sdifoOc%])/g, (m, spec) => {
      if (spec === '%') return '%';
      if (!rest.length) return m;
      const arg = rest.shift();
      if (spec === 'c') return '';
      if (spec === 'd' || spec === 'i') return String(parseInt(remoteToString(arg), 10));
      if (spec === 'f') return String(parseFloat(remoteToString(arg)));
      return remoteToString(arg);
    });
  }
  const tail = rest.map(remoteToString).join(' ');
  return clip([out, tail].filter((s) => s !== '').join(' '), MAX_TEXT);
}

function frameLocation(url, line, col) {
  if (!url) return '';
  const short = url.length > 90 ? `…${url.slice(-89)}` : url;
  return line != null ? `${short}:${line + 1}${col != null ? `:${col + 1}` : ''}` : short;
}

const CONSOLE_LEVEL = { error: 'error', assert: 'error', warning: 'warn', debug: 'debug', trace: 'debug' };
const LOG_LEVEL = { verbose: 'debug', info: 'info', warning: 'warn', error: 'error' };

// ---------------------------------------------------------------------------
// The per-tab monitor
// ---------------------------------------------------------------------------

export class TabMonitor {
  constructor() {
    this.messages = [];
    this.requests = []; // oldest first, at most MAX_REQUESTS
    this.byRequestId = new Map(); // CDP requestId -> entry still being updated
    this.inflight = new Map(); // CDP requestId -> entry not finished yet
    this.seq = 0;
    this.lastActivity = 0;
    this.session = 0; // bumps on every debugger attach; response bodies only load within one
    this.coverage = []; // [{ from, to }] wall-clock spans while attached
    this.consoleActive = false; // Runtime/Log enabled in the current attach
    this.wantConsole = false; // the AI has asked for console messages in this tab
    this.dropped = { messages: 0, requests: 0 };
    this.consoleClearedAt = 0; // survives the replay Chrome does on every re-attach
    this.pending = new Set(); // object previews still being fetched (background.js)
  }

  /** The debugger (re)attached: a new session, nothing in flight that we can still see. */
  attached() {
    this.session++;
    this.consoleActive = false;
    this.inflight.clear();
    this.coverage.push({ from: Date.now(), to: null });
    if (this.coverage.length > 20) this.coverage.shift();
  }

  /** The debugger detached (idle release, user cancel, tab closed). */
  detached() {
    this.consoleActive = false;
    this.inflight.clear();
    const last = this.coverage.at(-1);
    if (last && last.to == null) last.to = Date.now();
    for (const e of this.byRequestId.values()) if (e.state === 'pending') e.state = 'unknown';
    this.byRequestId.clear();
  }

  /** Chrome is about to replay the page's console history: start from empty to avoid duplicates. */
  resetConsole() {
    this.messages = [];
    this.dropped.messages = 0;
  }

  clearConsole() {
    this.resetConsole();
    this.consoleClearedAt = Date.now();
  }

  clearNetwork() {
    this.requests = [];
    this.dropped.requests = 0;
    for (const [id, e] of this.byRequestId) if (e.state !== 'pending') this.byRequestId.delete(id);
  }

  #pushMessage(m) {
    this.messages.push(m);
    if (this.messages.length > MAX_CONSOLE) {
      this.messages.shift();
      this.dropped.messages++;
    }
  }

  #newRequest(params) {
    const { requestId, request, type, wallTime } = params;
    const e = {
      n: ++this.seq,
      requestId,
      session: this.session,
      method: request.method,
      url: request.url,
      type: type || 'Other',
      wall: wallTime ? wallTime * 1000 : Date.now(),
      start: params.timestamp,
      seenAt: Date.now(),
      requestHeaders: request.headers || {},
      postData: request.postData ? String(request.postData).slice(0, 16384) : undefined,
      hasPostData: !!request.hasPostData,
      state: 'pending',
    };
    this.requests.push(e);
    if (this.requests.length > MAX_REQUESTS) {
      const old = this.requests.shift();
      this.dropped.requests++;
      if (this.byRequestId.get(old.requestId) === old) this.byRequestId.delete(old.requestId);
      this.inflight.delete(old.requestId);
    }
    this.byRequestId.set(requestId, e);
    this.inflight.set(requestId, e);
    this.lastActivity = Date.now();
    return e;
  }

  #applyResponse(e, r) {
    e.status = r.status;
    e.statusText = r.statusText;
    e.mimeType = r.mimeType;
    e.responseHeaders = r.headers || {};
    if (r.fromDiskCache || r.fromServiceWorker || r.fromPrefetchCache) e.fromCache = true;
  }

  #done(requestId) {
    const e = this.inflight.get(requestId);
    if (e) e.doneAt = Date.now();
    this.inflight.delete(requestId);
    this.lastActivity = Date.now();
  }

  /**
   * Feed one CDP event. Returns the finished request entry when a response that
   * deserves its body kept (a failed XHR/fetch/document) just completed.
   */
  onEvent(method, params) {
    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const frame = params.stackTrace?.callFrames?.[0];
        this.#pushMessage({
          level: CONSOLE_LEVEL[params.type] || 'info',
          kind: params.type,
          text: params.type === 'assert' && !params.args?.length ? 'Assertion failed' : formatConsoleArgs(params.args),
          where: frame ? frameLocation(frame.url, frame.lineNumber, frame.columnNumber) : '',
          time: params.timestamp || Date.now(),
        });
        return null;
      }
      case 'Runtime.exceptionThrown': {
        const d = params.exceptionDetails || {};
        const desc = d.exception?.description || d.exception?.value || d.text || 'Uncaught error';
        const lines = String(desc).split('\n');
        const text = (/^Uncaught/.test(lines[0]) ? lines : [`Uncaught ${lines[0]}`, ...lines.slice(1)]).slice(0, 4).join('\n');
        const frame = d.stackTrace?.callFrames?.[0];
        this.#pushMessage({
          level: 'error',
          kind: 'exception',
          text: clip(text, MAX_TEXT),
          where: frame ? frameLocation(frame.url, frame.lineNumber, frame.columnNumber) : frameLocation(d.url, d.lineNumber, d.columnNumber),
          time: params.timestamp || Date.now(),
        });
        return null;
      }
      case 'Log.entryAdded': {
        const en = params.entry || {};
        this.#pushMessage({
          level: LOG_LEVEL[en.level] || 'info',
          kind: en.source || 'browser',
          text: clip(en.text, MAX_TEXT),
          where: frameLocation(en.url, en.lineNumber),
          time: en.timestamp || Date.now(),
        });
        return null;
      }
      case 'Runtime.executionContextsCleared':
        // The main frame navigated: like DevTools, the console starts over.
        this.resetConsole();
        this.consoleClearedAt = 0;
        return null;

      case 'Network.requestWillBeSent': {
        const prev = this.byRequestId.get(params.requestId);
        if (prev && params.redirectResponse) {
          this.#applyResponse(prev, params.redirectResponse);
          prev.state = 'done';
          prev.redirectedTo = params.request.url;
          prev.end = params.timestamp;
          prev.doneAt = Date.now();
          this.inflight.delete(params.requestId);
        }
        this.#newRequest(params);
        return null;
      }
      case 'Network.responseReceived': {
        const e = this.byRequestId.get(params.requestId);
        if (e) {
          this.#applyResponse(e, params.response);
          if (params.type) e.type = params.type;
        }
        return null;
      }
      case 'Network.requestServedFromCache': {
        const e = this.byRequestId.get(params.requestId);
        if (e) e.fromCache = true;
        return null;
      }
      case 'Network.loadingFinished': {
        const e = this.byRequestId.get(params.requestId);
        this.#done(params.requestId);
        if (!e) return null;
        e.state = 'done';
        e.end = params.timestamp;
        e.size = params.encodedDataLength;
        return e.status >= 400 && PAGE_TYPES.has(e.type) ? e : null;
      }
      case 'Network.loadingFailed': {
        const e = this.byRequestId.get(params.requestId);
        this.#done(params.requestId);
        if (!e) return null;
        e.state = 'failed';
        e.end = params.timestamp;
        e.errorText = params.canceled ? 'canceled' : params.blockedReason ? `blocked (${params.blockedReason})` : params.errorText;
        if (params.type) e.type = params.type;
        return null;
      }
      default:
        return null;
    }
  }

  /**
   * True when no counted request is in flight and none started or finished in
   * the last `quietMs`. `since` ignores requests seen before that time (e.g.
   * long polls that were already open before an action), `types` limits which
   * resource types count, and requests open longer than `maxAgeMs` are treated
   * as long-lived connections.
   */
  isQuiet({ quietMs = 500, since = 0, types = null, maxAgeMs = 10000 } = {}) {
    const now = Date.now();
    const counts = (e) => e.seenAt >= since && !LONG_LIVED.has(e.type) && (!types || types.has(e.type));
    for (const e of this.inflight.values()) {
      if (!counts(e) || now - e.seenAt > maxAgeMs) continue;
      return false;
    }
    if (!since && !types) return now - this.lastActivity >= quietMs;
    let last = 0;
    for (let i = this.requests.length - 1; i >= 0; i--) {
      const e = this.requests[i];
      if (e.seenAt < since) break;
      if (counts(e)) last = Math.max(last, e.seenAt, e.doneAt || 0);
    }
    return now - last >= quietMs;
  }

  // ---- reading ----------------------------------------------------------

  readConsole({ level = 'info', pattern, limit = 100 } = {}) {
    const min = LEVEL_RANK[level] ?? 1;
    const re = toMatcher(pattern);
    const live = this.messages.filter((m) => m.time > this.consoleClearedAt);
    const hits = live.filter((m) => LEVEL_RANK[m.level] >= min && (!re || re(`${m.text} ${m.where}`)));
    const shown = hits.slice(-Math.max(1, limit));
    const counts = { error: 0, warn: 0, info: 0, debug: 0 };
    for (const m of live) counts[m.level]++;
    return { shown, total: hits.length, counts };
  }

  findRequest(n) {
    return this.requests.find((e) => e.n === n) || null;
  }

  readNetwork({ urlPattern, onlyErrors = false, types, limit = 50 } = {}) {
    const re = toMatcher(urlPattern);
    const want = types?.length ? new Set(types.map((t) => t.toLowerCase())) : null;
    const hits = this.requests.filter(
      (e) =>
        (!re || re(e.url)) &&
        (!want || want.has(e.type.toLowerCase())) &&
        (!onlyErrors || e.state === 'failed' || e.status >= 400),
    );
    return { shown: hits.slice(-Math.max(1, limit)), total: hits.length };
  }
}

/** "text" matches as a case-insensitive substring, "/re/flags" as a regular expression. */
export function toMatcher(pattern) {
  if (!pattern) return null;
  // Only a real regex if what follows the last slash are regex flags: "/api/fail" is a path.
  const m = /^\/(.+)\/([gimsuy]*)$/.exec(pattern);
  if (m) {
    let re;
    try {
      re = new RegExp(m[1], m[2].includes('i') ? m[2] : `${m[2]}i`);
    } catch (e) {
      throw new Error(`Invalid regular expression ${pattern}: ${e.message}`);
    }
    return (s) => re.test(s);
  }
  const needle = pattern.toLowerCase();
  return (s) => String(s).toLowerCase().includes(needle);
}

// ---------------------------------------------------------------------------
// Text the AI reads
// ---------------------------------------------------------------------------

const clock = (ms) => new Date(ms).toTimeString().slice(0, 8);

function size(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function requestLine(e) {
  const status =
    e.state === 'failed' ? `FAILED (${e.errorText || 'error'})`
      : e.status != null ? `${e.status}${e.redirectedTo ? ' redirect' : ''}`
        : e.state === 'pending' ? 'pending' : 'no response seen';
  const extra = [];
  if (e.end != null && e.start != null) extra.push(`${Math.max(0, Math.round((e.end - e.start) * 1000))} ms`);
  if (e.size) extra.push(size(e.size));
  if (e.fromCache) extra.push('cache');
  return `#${e.n} ${e.method} ${status} ${e.type.toLowerCase()} ${clip(redactUrl(e.url), 300)}${extra.length ? ` (${extra.join(', ')})` : ''}`;
}

export function describeCoverage(coverage) {
  if (!coverage.length) return 'nothing recorded yet';
  return coverage
    .slice(-3)
    .map((c) => `${clock(c.from)}–${c.to ? clock(c.to) : 'now'}`)
    .join(', ');
}

export function formatNetworkList(monitor, result) {
  const lines = [
    `Network requests recorded while Claude Connector was attached to this tab (${describeCoverage(monitor.coverage)}).`,
    `${result.total} ${result.total === 1 ? 'match' : 'matches'}${result.shown.length < result.total ? `, showing the last ${result.shown.length}` : ''}.` +
      (monitor.dropped.requests ? ` (${monitor.dropped.requests} older requests were dropped.)` : ''),
  ];
  if (!result.total) {
    lines.push('Nothing matched. Requests made while the AI was idle are not recorded: to see what a page loads, call browser_navigate with "reload" (or repeat the action) and ask again.');
  }
  for (const e of result.shown) lines.push(requestLine(e));
  if (result.total) lines.push('', 'Pass request_id (the #number) for headers and body.');
  return lines.join('\n');
}

function headerBlock(title, headers) {
  const entries = Object.entries(redactHeaders(headers || {}));
  if (!entries.length) return [];
  return [title, ...entries.slice(0, 60).map(([k, v]) => `  ${k}: ${clip(v, 300)}`)];
}

export function formatRequestDetail(e) {
  const lines = [requestLine(e), `Time: ${clock(e.wall)}`];
  if (e.status != null) lines.push(`Status: ${e.status} ${e.statusText || ''}`.trim());
  if (e.mimeType) lines.push(`Content type: ${e.mimeType}`);
  if (e.redirectedTo) lines.push(`Redirected to: ${redactUrl(e.redirectedTo)}`);
  lines.push(...headerBlock('Request headers:', e.requestHeaders));
  if (e.postData) {
    const ct = Object.entries(e.requestHeaders || {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] || '';
    lines.push('Request body:', clip(redactBody(e.postData, ct), BODY_CHARS));
  } else if (e.hasPostData) {
    lines.push('Request body: (too large to record)');
  }
  lines.push(...headerBlock('Response headers:', e.responseHeaders));
  if (e.body != null) lines.push('Response body:', e.body);
  else if (e.bodyNote) lines.push(`Response body: ${e.bodyNote}`);
  return lines.join('\n');
}

export function formatConsole(monitor, result, level) {
  const c = result.counts;
  const lines = [
    `Console messages from the current page (errors ${c.error}, warnings ${c.warn}, info ${c.info}, debug ${c.debug}).`,
    `${result.total} at level ${level} or above${result.shown.length < result.total ? `, showing the last ${result.shown.length}` : ''}.` +
      (monitor.dropped.messages ? ` (${monitor.dropped.messages} older messages were dropped.)` : ''),
  ];
  for (const m of result.shown) {
    lines.push(`[${m.level}] ${clock(m.time)} ${m.text}${m.where ? `  (${m.where})` : ''}`);
  }
  return lines.join('\n');
}

/** A response body as text for the AI: redacted, clipped, binary summarised. */
export function bodyText(res, mimeType) {
  if (!res) return null;
  if (res.base64Encoded) {
    const bytes = Math.floor((res.body || '').length * 0.75);
    if (!/json|text|xml|javascript|html/i.test(mimeType || '')) return `(binary, about ${size(bytes)})`;
    try {
      const raw = atob(res.body);
      return clip(redactBody(new TextDecoder().decode(Uint8Array.from(raw, (ch) => ch.charCodeAt(0))), mimeType), BODY_CHARS);
    } catch {
      return `(binary, about ${size(bytes)})`;
    }
  }
  return clip(redactBody(res.body, mimeType), BODY_CHARS);
}
