// The Claude Connector skill (skills/claude-connector/SKILL.md): how an AI should use
// these tools. Shipped inside the npm package so every MCP app can get it, as an MCP
// resource and prompt, or installed as a skill file with --install-skill.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// Packaged copy (made by `npm pack`/`npm publish`), then the repo's own copy.
const CANDIDATES = [path.join(here, '..', 'skill', 'SKILL.md'), path.join(here, '..', '..', 'skills', 'claude-connector', 'SKILL.md')];

export const SKILL_URI = 'claude-connector://skill';

export function readSkill() {
  for (const p of CANDIDATES) {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {}
  }
  return null;
}

/** Where Claude Code looks for a personal skill. */
export const DEFAULT_SKILL_DIR = path.join(os.homedir(), '.claude', 'skills', 'claude-connector');

/** Write SKILL.md into `dir` (created if needed). Returns the file path. */
export function installSkill(dir = DEFAULT_SKILL_DIR) {
  const text = readSkill();
  if (!text) throw new Error('SKILL.md is missing from this install.');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, text);
  return file;
}

/** Register the skill as an MCP resource and prompt. */
export function registerSkill(server) {
  const text = readSkill();
  if (!text) return;
  const body = text.replace(/^---[\s\S]*?---\s*/, ''); // drop the YAML front matter
  server.registerResource(
    'claude-connector-guide',
    SKILL_URI,
    {
      title: 'Claude Connector: how to use the browser tools',
      description: 'The full guide (SKILL.md): the snapshot-and-ref loop, batching, smart waits, debugging, safety rules.',
      mimeType: 'text/markdown',
    },
    async () => ({ contents: [{ uri: SKILL_URI, mimeType: 'text/markdown', text }] }),
  );
  server.registerPrompt(
    'browser_guide',
    {
      title: 'Browser guide',
      description: 'Load the Claude Connector guide before working in the browser.',
    },
    async () => ({
      messages: [{ role: 'user', content: { type: 'text', text: `Follow this guide when you use the browser_* tools.\n\n${body}` } }],
    }),
  );
}
