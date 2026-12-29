# web-feedback

A drop-in **visual feedback loop** between a running web app and Claude Code.

Hold **Shift** and click any spot on your app. Type what's wrong. The widget
screenshots the page, drops a numbered pin at the exact click point, and captures
the recent console logs and network requests. Everything is stored locally in SQLite,
where Claude reads each item — screenshot, the CSS selector you clicked, console errors,
failed requests — fixes it, and marks it resolved.

It's built for the inner loop of AI-assisted web development: you *see* a problem,
click it, and Claude has the pixel-accurate context to fix it.

![Shift+click any spot to leave feedback — the widget pins it and captures a screenshot](docs/demo.gif)

## Highlights

- **Shift+click anywhere** (disabled buttons and fields too) → comment box → annotated screenshot + pin.
- **Speak, draw, record, attach** — dictate instead of typing (live transcript, audio kept), draw on the page (pen/arrow/box/text, burned into the screenshot), record screen + webcam, or attach/paste/drop files.
- **Walkthroughs** — ⏺ records one continuous screen + mic + webcam session while you use the app; Shift+click drops pins, draw and attach as you go. Everything is timestamped against the video, and each pin becomes its own feedback item with its slice of transcript, screenshot, files and video frames.
- **Modern-CSS-proof screenshots** — captures with [snapdom](https://github.com/zumerlab/snapdom), which renders through the browser, so `oklch()` / Tailwind v4 colors just work (html2canvas throws on these).
- **Console + network capture** — recent `console.*`, uncaught errors, and `fetch`/XHR requests (with status codes) travel with each report, so Claude debugs with the exact runtime state.
- **Per-URL pins** that persist across reloads and SPA navigation; click a pin to edit, resolve, or delete.
- **Works over app modals/sidebars** — the widget stays clickable even when the app sets `body { pointer-events: none }` (the Radix/Vaul/Headless UI pattern).
- **Dev-only** — a single dev-gated `<script>` tag; never ships to production.

## Requirements

- [Claude Code](https://docs.claude.com/en/docs/claude-code), or [Codex CLI](https://learn.chatgpt.com/codex/plugins) (see [Codex](#codex))
- **Node.js 18+** (the local collector uses `better-sqlite3`)

## Install

### Claude Code

```bash
# add this marketplace, then install the plugin
claude plugin marketplace add 7th-Pillar-Infotech/web-feedback
claude plugin install web-feedback@seventh-pillar
```

That's it. The first time the skill runs it installs its own dependencies and starts a
local collector on `http://localhost:4765`.

### Codex

The same repo works as a Codex plugin marketplace:

```bash
codex plugin marketplace add 7th-Pillar-Infotech/web-feedback
codex plugin add web-feedback@seventh-pillar
```

Start a new Codex session and say *"add web-feedback to this app"* or *"work on the
feedback"*. To update later, run `codex plugin marketplace upgrade seventh-pillar`.
Coming from 1.3.1 or older? Read [Where data lives](#where-data-lives) first.

**Sandbox.** In Codex's default `workspace-write` sandbox the skill can read feedback,
but it can't install its dependencies, start the collector, or mark items resolved.
Either approve those commands when Codex asks, or allow them in `~/.codex/config.toml`:

```toml
[sandbox_workspace_write]
network_access = true
writable_roots = ["/Users/you/.codex/plugins/cache/seventh-pillar", "/Users/you/.web-feedback", "/Users/you/.npm"]
```

Use your own absolute paths (`~/.npm` is only needed for the first-run install).
`network_access` applies to every command Codex runs in that sandbox, not only this plugin.

### ChatGPT

The skill needs a machine where it can run Node, reach `localhost:4765`, and edit your
code. ChatGPT in the browser or on your phone can't do that for your local project, so
use Claude Code or Codex there. OpenAI's docs say the ChatGPT **desktop app** can load plugin
marketplaces in its Codex mode, but we haven't tested this plugin in it.

## Usage

1. When you build or run **any** web project, ask Claude to embed the feedback widget
   (the skill does this automatically for dev builds). It's a single dev-only tag:
   ```html
   <!-- DEV ONLY -->
   <script src="http://localhost:4765/feedback-widget.js" defer></script>
   ```
   Optionally group feedback by project:
   ```html
   <script>window.FEEDBACK_CONFIG = { project: 'my-app' };</script>
   ```

2. In the browser, **hold Shift and click** any spot to leave feedback.

3. Back in Claude Code, say *"work on the feedback"* — Claude lists open items, reads each
   screenshot + console/network context, fixes it, and marks it resolved.

The widget is **never** included in production builds — gate it behind a
`NODE_ENV !== 'production'` / `import.meta.env.DEV` check.

## Where data lives

The database, screenshots and attachments are stored in `~/.web-feedback/`, outside the
plugin, so they survive updates. Override with `FEEDBACK_HOME`, or `FEEDBACK_DB` /
`FEEDBACK_DIR` individually.

Versions 1.1.0 to 1.3.1 kept them inside the plugin folder. The first run of 1.3.2 copies
them over if that folder still exists. **On Codex, `marketplace upgrade` deletes the old
folder**, so copy `feedback.db*`, `screenshots/` and `attachments/` from the old version's
`skills/web-feedback/server/` to `~/.web-feedback/` before upgrading.

## License

[MIT](./LICENSE) © 7th Pillar
