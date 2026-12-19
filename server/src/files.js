// Checks on local files before the AI may put them into a web page's upload field.
// The AI might have been talked into it by a page, so keys, credentials and hidden
// files are refused outright; the user can still attach those by hand.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_BYTES = 200 * 1024 * 1024;
const SECRET_NAME =
  /^(id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.env(\..*)?|.*\.(pem|key|p12|pfx|ppk|kdbx|keychain|keystore|jks|ovpn)|credentials(\..*)?|known_hosts|authorized_keys|\.?(npmrc|pypirc|netrc|git-credentials|pgpass)|login data|cookies|web data|local state)$/i;
// Browser profiles hold saved passwords and cookies.
const BROWSER_PROFILE = /[\\/](google[\\/]chrome|microsoft[\\/]edge|bravesoftware|mozilla[\\/]firefox|chromium)[\\/]/i;

function looksSecret(p) {
  const segments = p.split(/[\\/]+/);
  return (
    segments.some((s) => s.startsWith('.') && s !== '.' && s !== '..') ||
    SECRET_NAME.test(path.basename(p)) ||
    BROWSER_PROFILE.test(p)
  );
}

/** Resolve and check paths for browser_upload_file. Returns absolute paths or throws. */
export function checkUploadPaths(paths) {
  if (!Array.isArray(paths) || !paths.length) throw new Error('Give at least one file path.');
  return paths.map((given) => {
    const raw = String(given || '').trim();
    if (!raw) throw new Error('A file path is empty.');
    const expanded = raw === '~' || /^~[\\/]/.test(raw) ? path.join(os.homedir(), raw.slice(1)) : raw;
    if (!path.isAbsolute(expanded)) throw new Error(`Use a full path, not "${raw}".`);
    const full = path.resolve(expanded);
    let real;
    try {
      real = fs.realpathSync(full);
    } catch {
      throw new Error(`File not found: ${full}`);
    }
    if (looksSecret(full) || looksSecret(real)) {
      throw new Error(
        `Refusing to upload ${full}: it looks like a hidden, key, password or browser-profile file. ` +
          'If the user really wants to send it, they can attach it in the page themselves.',
      );
    }
    const st = fs.statSync(real);
    if (!st.isFile()) throw new Error(`Not a file: ${full}`);
    if (st.size > MAX_BYTES) throw new Error(`${full} is larger than 200 MB.`);
    return real;
  });
}
