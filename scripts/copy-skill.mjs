// Copies skills/claude-connector/SKILL.md into server/skill/ so the npm package
// carries it. Runs automatically before `npm pack` / `npm publish` in server/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const from = path.join(root, 'skills', 'claude-connector', 'SKILL.md');
const toDir = path.join(root, 'server', 'skill');
fs.mkdirSync(toDir, { recursive: true });
fs.copyFileSync(from, path.join(toDir, 'SKILL.md'));
console.log('Copied SKILL.md into server/skill/');
