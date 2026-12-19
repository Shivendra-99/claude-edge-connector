import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

/** Serve test/fixtures over http://127.0.0.1:<random port>. */
export function startStaticServer(dir = FIXTURES) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://x').pathname;
      // Small fake API for the network tests.
      if (pathname === '/api/fail') {
        req.resume();
        res.writeHead(500, { 'content-type': 'application/json', 'set-cookie': 'sid=topsecret' });
        res.end(JSON.stringify({ error: 'database is down', token: 'tok-123' }));
        return;
      }
      if (pathname === '/api/slow') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
        }, 1200);
        return;
      }
      const name = decodeURIComponent(pathname).replace(/^\/+/, '') || 'form.html';
      const file = path.join(dir, path.normalize(name));
      if (!file.startsWith(dir) || !fs.existsSync(file)) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

/**
 * Playwright launch options. Set CHROMIUM_PATH to run the tests in another Chromium
 * build (for example Chrome for Testing) instead of Playwright's own.
 */
export const BROWSER_OPTS = process.env.CHROMIUM_PATH
  ? { executablePath: process.env.CHROMIUM_PATH }
  : { channel: 'chromium' };
