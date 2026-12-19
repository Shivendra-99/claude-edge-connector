# Claude Connector (for Edge and Chrome): privacy policy

*Last updated: December 2026*

Claude Connector is an open-source browser extension and local server that let AI apps you choose (for example Claude Desktop) read and control Microsoft Edge or Google Chrome tabs you share with them. This policy covers both Claude Connector for Edge and Claude Connector for Chrome.

## What Claude Connector accesses

When you share a tab, or allow the AI to open tabs, Claude Connector can read that tab's content (text, form fields, page structure and screenshots) and act in it (click, type, navigate). It does this only for tabs you've shared or tabs the AI opened, and never for sites on your blocked list.

While the AI is working in a shared tab, Claude Connector also records that tab's console messages and the network requests it makes, so the AI can help debug the page when asked. This record stays in the extension's memory and is cleared when the tab is closed or stops being shared.

Password fields are masked in the page outlines Claude Connector produces. Cookies, authorization headers, API keys and password, token and card fields are hidden from console and network output.

If you turn on "Let AI run JavaScript on pages" (off by default), the AI can run its own code in shared tabs. If the AI uploads a file into a page, the file is read from your computer by the browser and sent to that website, as if you had picked it yourself.

## Where data goes

- The extension sends page data only to the Claude Connector server running on your own computer (`127.0.0.1`).
- The server passes it only to the AI app that started it. That app sends it to its AI model under its own privacy policy (for Claude, Anthropic's).
- Claude Connector has no servers of its own. It collects no analytics, telemetry or personal data, and it does not sell or share data with anyone.

## What is stored

- Your settings (port, blocked sites, whether the AI may open tabs or run JavaScript) are saved in the browser's extension storage on your computer.
- The list of shared tabs is kept only until the browser closes.

## Contact

Questions or concerns: open an issue at <https://github.com/Shivendra-99/claude-edge-connector/issues>.
