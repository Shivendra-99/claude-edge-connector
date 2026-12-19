# Changelog

## 0.2.1 (server only, unreleased)

- The skill now ships inside the npm package, so every AI app can get it:
  - the MCP instructions give the key rules and point to the full guide;
  - the guide is an MCP resource (`claude-connector://skill`) and prompt (`browser_guide`);
  - `--install-skill [dir]` saves it as a skill file (default `~/.claude/skills/claude-connector/`, for Claude Code);
  - `--print-skill` prints it, to paste into any AI app's instructions.

## 0.2.0 (server on npm 2026-12-19; extension pending store review)

Extension 0.2.0 and server 0.2.0.

### New tools

- `browser_console_messages`: the page's console output, uncaught errors and browser messages (failed loads, CSP), for the current page since it loaded. Filter by level or text; `clear` to see only new ones.
- `browser_network_requests`: requests the page made while the AI was working in the tab, with method, status, type, time and size. Filter by URL, type or errors only; `request_id` gives one request's headers and bodies. Response bodies of failed API calls are kept automatically.
- `browser_evaluate`: run JavaScript in the page. Off until the user ticks **Let AI run JavaScript on pages** in Settings.
- `browser_batch`: run up to 25 actions (click, type, select, key, scroll, hover, wait, navigate) in one call, with one snapshot at the end. Stops at the first failing step.
- `browser_hover`: hover to open menus and tooltips.
- `browser_drag`: drag one element onto another; works with HTML drag and drop and with mouse-driven widgets.
- `browser_upload_file`: put local files into an upload field, or through a page's own Upload button. Hidden files, keys, `.env` files, certificates and browser-profile files are refused.

### Changes

- `browser_wait`: new `text_gone`, `url_contains` and `network_idle` conditions; they can be combined. Waiting on a condition now times out after 10 s by default.
- `browser_screenshot`: `full_page` captures the whole scrollable page, `ref` captures one element.
- After an action that returns a snapshot (a click, typing, a key press…), the snapshot waits up to 1.5 s for the requests that action started (XHR, fetch, a new page).
- Snapshots give refs to draggable elements (`draggable="true"`, or a grab/move cursor), shown as `draggable`.
- Cookies, `Authorization` and API-key headers, and password, token, card and session fields in bodies and URLs are shown as `[redacted]`.
- Server: an older extension that doesn't know a new tool now gives an "update the extension" message.
- Server: a second AI app relaying through the first now keeps long timeouts (waits and batches were cut off at 60 s).
- The skill (`skills/claude-connector/SKILL.md`) covers all the new tools, debugging and batching.

### Compatibility

The new tools need both server 0.2.0 and extension 0.2.0. All 0.1.x tools keep working with any mix of versions.
