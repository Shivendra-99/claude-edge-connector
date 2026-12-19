# claude-edge-connector

[![npm version](https://img.shields.io/npm/v/claude-edge-connector.svg?color=0f172a&label=npm)](https://www.npmjs.com/package/claude-edge-connector)
[![npm downloads](https://img.shields.io/npm/d18m/claude-edge-connector.svg?color=2563eb)](https://www.npmjs.com/package/claude-edge-connector)
[![CI](https://github.com/Shivendra-99/claude-edge-connector/actions/workflows/test.yml/badge.svg)](https://github.com/Shivendra-99/claude-edge-connector/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](https://opensource.org/licenses/MIT)

MCP server for [Claude Connector](https://github.com/Shivendra-99/claude-edge-connector). It lets Claude Desktop, Claude Code, Cursor and other MCP apps use the Microsoft Edge or Google Chrome tabs you share, in your real browser with your logins: read pages, fill in forms, click through sites and debug web apps.

This server can't reach your browser on its own. The **Claude Connector extension** is what reads and controls the tabs you share; without it, every tool reports that the extension is not connected.

> **Unofficial.** An independent open-source project, not made, endorsed or supported by Anthropic or Microsoft. Claude is a trademark of Anthropic, PBC.

## What your AI app can do

- **Act in your tabs:** click, type, pick from dropdowns, press keys, scroll, hover, drag and drop, and upload files, or run several of these in one call.
- **Wait for the page, not the clock:** until text appears or disappears, the URL changes or the network goes quiet.
- **Read pages:** a text outline with numbered refs for everything it can act on, the full page text, and screenshots of the view, the whole page or one element.
- **Debug web apps:** read the console and the network requests a page made, including the response body of a failed API call, and run JavaScript in the page if you allow it.

### Tools

| Tool | What it does |
| --- | --- |
| `browser_tabs` | List the tabs shared with the AI |
| `browser_open_tab` | Open a URL in a new tab |
| `browser_navigate` | Go to a URL, or back / forward / reload |
| `browser_snapshot` | Read the page as a text outline with `[n]` refs for every button, link and field |
| `browser_click` | Click an element by ref (right or double click too) |
| `browser_type` | Type into a field, optionally pressing Enter |
| `browser_select_option` | Pick an option in a dropdown |
| `browser_press_key` | Press a key or shortcut (`Enter`, `Escape`, `Ctrl+A`, …) |
| `browser_scroll` | Scroll the page, or scroll an element into view |
| `browser_hover` | Hover over an element to open a menu or tooltip |
| `browser_drag` | Drag one element onto another (HTML drag and drop and mouse-driven widgets) |
| `browser_upload_file` | Put files from your computer into an upload field |
| `browser_batch` | Run up to 25 actions in one call, with one snapshot at the end |
| `browser_wait` | Wait until text appears or disappears, the URL changes or the network goes quiet |
| `browser_get_text` | Full readable text of the page, in chunks |
| `browser_screenshot` | Screenshot of the visible page, the whole page, or one element |
| `browser_console_messages` | The page's console output and uncaught errors |
| `browser_network_requests` | Requests the page made, and one request's headers and bodies |
| `browser_evaluate` | Run JavaScript in the page (off until you allow it in the extension's Settings) |
| `browser_close_tab` | Close a shared tab |

Hover, drag, upload, batch, console, network and JavaScript, and the newer wait and screenshot options, need **extension 0.2.0 or newer**. With an older extension those tools say the extension needs updating, and everything else keeps working.

## Setup

You need Microsoft Edge (or Google Chrome) and Node.js 18.20 or newer.

### 1. Install the extension

**Edge, from the store (recommended):** open [**Claude Connector for Edge** on Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/claude-connector-for-edge/ljllimlbebgjmknelmbfddoejjbblkii), click **Get**, then **Add extension**. Edge keeps it updated.

**Manual install (Developer mode):** download `claude-edge-connector-<version>.zip` (Edge) or `claude-chrome-connector-<version>.zip` (Chrome) from the [latest release](https://github.com/Shivendra-99/claude-edge-connector/releases/latest), unzip it into its own folder, open `edge://extensions` or `chrome://extensions`, turn on **Developer mode** and click **Load unpacked**.

### 2. Add this server to your AI app

**Claude Desktop:** Settings → Developer → Edit Config, add this to `claude_desktop_config.json`, then quit and reopen Claude Desktop:

```json
{
  "mcpServers": {
    "edge": { "command": "npx", "args": ["-y", "claude-edge-connector"] }
  }
}
```

**Claude Code:**

```sh
claude mcp add edge -s user -- npx -y claude-edge-connector
```

**Cursor, VS Code and other MCP clients:** use the command `npx -y claude-edge-connector`.

On Windows, if `npx` isn't found, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "claude-edge-connector"]`.

**Google Chrome:** add a second server with `--browser chrome` (it uses port 18766, so Edge and Chrome can run side by side):

```json
"chrome": { "command": "npx", "args": ["-y", "claude-edge-connector", "--browser", "chrome"] }
```

### 3. Check it works

With the browser open:

```sh
npx claude-edge-connector --check            # Edge
npx claude-edge-connector --check --browser chrome
```

It should print `OK: connected to …`. The extension popup also shows a green **Connected** dot and the name of your AI app.

### 4. The skill: how the AI should use the tools

The package includes a guide (`SKILL.md`) that teaches the AI the snapshot-and-ref loop, batching, smart waits, debugging with console and network, and when to ask you first.

- **Automatic:** the server's MCP instructions point the AI to it, as the resource `claude-connector://skill` and the prompt `browser_guide`.
- **Claude Code skill:** `npx claude-edge-connector --install-skill` saves it to `~/.claude/skills/claude-connector/`. Add a folder path to save it somewhere else.
- **Any other AI app:** `npx claude-edge-connector --print-skill` prints it, to paste into custom instructions or rules.

## Using it

- **Share a tab:** click the Claude Connector icon and choose **Let AI use this tab**. Or just ask, e.g. "Open flipkart.com and find phone covers under ₹500"; the AI can open its own tabs unless you turn that off.
- **Debug a page:** "The Save button on this page does nothing. Find out why." The AI clicks it, then reads the console and network requests.
- **Stop at any time:** click **Stop** on the pill shown in the page, use the popup, or press **Cancel** on the browser's "started debugging this browser" bar.

## Safety

- **Opt-in per tab.** The AI only sees tabs you share, plus tabs it opened itself.
- **Blocked sites.** Sites on your blocked list (your bank, your work email) are never touched, even if shared.
- **Secrets stay hidden.** Passwords are masked in snapshots. In console and network output, cookies, `Authorization` headers, API keys and password, token and card fields show as `[redacted]`.
- **JavaScript is off by default.** `browser_evaluate` only works after you tick **Let AI run JavaScript on pages** in the extension's Settings.
- **Uploads are checked.** Files need a full path, and hidden files, SSH keys, `.env` files, certificates and browser-profile files are refused.
- **Local only, no telemetry.** The server listens on `127.0.0.1`, rejects connections from web pages, and sends nothing anywhere except to the AI app that started it.
- **Page content is untrusted.** Every page result is labelled as untrusted, and the AI is told to ask you before payments, messages, deletions, uploads or account changes. No AI is immune to prompt injection, so keep sensitive sites blocked.

## Configuration

| Option | Default | |
| --- | --- | --- |
| `--browser edge\|chrome` | `edge` | Which browser's extension to connect to. |
| `--check` | | Check the extension is connected, then exit. |
| `--install-skill [dir]` | `~/.claude/skills/claude-connector` | Save the skill file, then exit. |
| `--print-skill` | | Print the skill, then exit. |
| `--port <n>` or `EDGE_CONNECTOR_PORT` | `18765` (Edge), `18766` (Chrome) | Port the extension connects to. Change it in the extension's settings too. |
| `EDGE_CONNECTOR_EXTENSION_IDS` | *(any)* | Comma-separated extension ids allowed to connect, e.g. `ljllimlbebgjmknelmbfddoejjbblkii` for the Edge Add-ons build. |
| `EDGE_CONNECTOR_CONNECT_WAIT_MS` | `15000` | How long a tool call waits for the extension to (re)connect. |

Several MCP apps can use the browser at once (say Claude Desktop and Claude Code): the first server to start owns the port and the others relay through it.

## Troubleshooting

- **"The Claude Connector extension is not connected":** make sure the browser is open and the extension is enabled, then run `npx claude-edge-connector --check`.
- **"This tool needs a newer Claude Connector extension":** this server is newer than your extension. The store updates it within about a day; to update now, open `edge://extensions`, turn on **Developer mode** and click **Update**.
- **"Running JavaScript is turned off":** that's the default. Turn on **Let AI run JavaScript on pages** in the extension's Settings if you want it.

More in the [main README](https://github.com/Shivendra-99/claude-edge-connector#readme). What changed in each version: [CHANGELOG](https://github.com/Shivendra-99/claude-edge-connector/blob/main/CHANGELOG.md).

## License

MIT
