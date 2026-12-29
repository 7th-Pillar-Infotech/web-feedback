/*
 * web-feedback-widget
 * ---------------------
 * Drop-in, DEV-ONLY visual feedback tool for Claude-generated web apps.
 *
 * Usage (served by the collector so the URL doubles as the server origin):
 *   <script src="http://localhost:4765/feedback-widget.js" defer></script>
 *
 * How it works for the user:
 *   - Hold SHIFT and click anywhere on the page.
 *   - A comment box opens at that spot. Type feedback — or 🎤 speak it (live
 *     transcript + the audio is kept), ✏️ draw on the page (pen/arrow/box/text,
 *     burned into the screenshot), 🎥 record screen + webcam while talking, or
 *     📎 attach / paste / drop files. Submit (or Ctrl/Cmd+Enter).
 *   - The widget screenshots the page (html2canvas), draws a numbered pin at the
 *     click point, and POSTs everything to the local collector, which writes a
 *     SQLite row + saves the annotated PNG.
 *   - A numbered marker stays pinned on the page; a floating badge shows the count.
 *   - ⏺ on the badge starts a WALKTHROUGH: a recorder tab (same origin, so the
 *     app stays logged in) shows the app in a frame and records the screen,
 *     mic and webcam continuously. Inside it, Shift+click drops pins without a
 *     popup, ✏️/📎 add drawings and files, and everything is timestamped against
 *     the video (see walkthrough-recorder.js). In that mode this script is the
 *     "child": it reports pins, drawings, pasted files and page changes to the
 *     recorder through window.parent.__WF_SHELL_API.
 *
 * Everything the widget adds is marked data-html2canvas-ignore so it never
 * appears inside its own screenshots.
 */
(function () {
  'use strict';

  if (window.__webFeedbackLoaded) return;
  window.__webFeedbackLoaded = true;

  // ---- config -------------------------------------------------------------
  // Derive the collector origin from this <script>'s own src.
  const currentScript =
    document.currentScript ||
    Array.from(document.getElementsByTagName('script')).find((s) =>
      /feedback-widget\.js/.test(s.src)
    );
  const scriptUrl = currentScript ? new URL(currentScript.src, location.href) : null;
  const scriptOrigin = scriptUrl ? scriptUrl.origin : 'http://localhost:4765';
  // The collector may be mounted under a path (e.g. https://example.com/feedback/),
  // so derive the base from the script's own URL, not just its origin.
  const scriptBase = scriptUrl
    ? scriptUrl.href.replace(/\/feedback-widget\.js.*$/, '') || scriptOrigin
    : scriptOrigin;
  // Anything can also be set on the script tag itself, which is all a remote
  // (VPS / Cloudflare) deployment needs — no inline config script required:
  //   <script src="https://feedback.example.com/feedback-widget.js?project=admin-app&token=…">
  const scriptParams = scriptUrl ? scriptUrl.searchParams : new URLSearchParams();

  const serverBase = scriptParams.get('server') || scriptBase;

  const CONFIG = Object.assign(
    {
      server: serverBase, // collector base URL
      // Shared secret for a collector that isn't on localhost. Sent as the
      // X-Feedback-Token header; the collector only enforces it when it has one.
      token: scriptParams.get('token') || '',
      project: scriptParams.get('project') || location.host || 'app', // grouping key for the `project` column
      // Capture engines, all served by the collector (works even under a strict
      // app CSP that would block a CDN). snapdom is primary because it renders
      // via the browser, so modern CSS colors (oklch/oklab/lab/color()) — which
      // html2canvas 1.4.1 throws on — just work. html2canvas is the fallback.
      snapdom: serverBase + '/vendor/snapdom.js',
      snapdomFallback: 'https://cdn.jsdelivr.net/npm/@zumer/snapdom/dist/snapdom.min.js',
      html2canvas: serverBase + '/vendor/html2canvas.js',
      html2canvasFallback:
        'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js',
      maxConsoleLogs: 200, // ring-buffer caps for the debug capture
      maxNetworkLogs: 100,
      // Speech-to-text language (BCP-47, e.g. en-IN, ml-IN). ?lang= on the tag.
      lang: scriptParams.get('lang') || navigator.language || 'en-US',
      // Per-file cap. The Cloudflare Worker accepts ~95 MB a request.
      maxUploadMB: Number(scriptParams.get('maxUploadMB')) || 95,
      // Screen recordings stop themselves here (2 Mbps × 300 s ≈ 75 MB).
      maxRecordSeconds: Number(scriptParams.get('maxRecordSeconds')) || 300,
      // Walkthroughs upload while they record, so they can run much longer.
      maxWalkthroughSeconds: Number(scriptParams.get('maxWalkthroughSeconds')) || 1800,
    },
    window.FEEDBACK_CONFIG || {}
  );

  let count = 0; // markers placed this session
  // True while the draw overlay / a screen recording is active, so a stray
  // Shift+click can't open a second composer over the suspended one.
  let drawBusy = false;
  let recordBusy = false;

  // Inside a walkthrough recorder tab? Then this page is shown in its frame and
  // reports to it instead of opening the comment box. Same origin by design.
  let shell = null;
  try {
    if (window.parent !== window && window.parent.__WF_SHELL_API) shell = window.parent.__WF_SHELL_API;
  } catch { /* cross-origin parent: not ours */ }

  // ---- debug capture: console logs + network requests ---------------------
  // Two ring buffers filled continuously from page load. A recent slice of each
  // is attached to every feedback submission so Claude can debug with the exact
  // console output and network activity that was live when the note was left.
  const consoleBuf = [];
  const networkBuf = [];

  function pushCapped(buf, entry, max) {
    buf.push(entry);
    if (buf.length > max) buf.splice(0, buf.length - max);
  }

  // Stringify a console argument compactly and safely (handles Errors, DOM
  // nodes, and circular objects without throwing).
  function stringifyArg(a) {
    try {
      if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`;
      if (typeof a === 'string') return a;
      if (a instanceof Element) return `<${a.tagName.toLowerCase()}>`;
      if (typeof a === 'undefined') return 'undefined';
      if (typeof a === 'function') return `[function ${a.name || 'anonymous'}]`;
      const seen = new WeakSet();
      return JSON.stringify(a, (k, v) => {
        if (typeof v === 'object' && v !== null) {
          if (seen.has(v)) return '[Circular]';
          seen.add(v);
        }
        return typeof v === 'bigint' ? String(v) : v;
      });
    } catch {
      try { return String(a); } catch { return '[unserializable]'; }
    }
  }

  function nowMs() {
    try { return performance.now(); } catch { return 0; }
  }

  // Patch console methods, preserving the originals so the page still logs.
  ['log', 'info', 'warn', 'error', 'debug'].forEach((level) => {
    const orig = console[level] ? console[level].bind(console) : null;
    console[level] = function () {
      const args = Array.prototype.slice.call(arguments);
      pushCapped(
        consoleBuf,
        { level, time: new Date().toISOString(), message: args.map(stringifyArg).join(' ').slice(0, 2000) },
        CONFIG.maxConsoleLogs
      );
      if (orig) orig.apply(null, arguments);
    };
  });

  // Uncaught errors and unhandled promise rejections are the most useful signal.
  window.addEventListener('error', (e) => {
    pushCapped(
      consoleBuf,
      {
        level: 'error',
        time: new Date().toISOString(),
        message:
          (e.message || 'Uncaught error') +
          (e.filename ? ` (${e.filename}:${e.lineno || 0}:${e.colno || 0})` : '') +
          (e.error && e.error.stack ? `\n${e.error.stack}` : ''),
      },
      CONFIG.maxConsoleLogs
    );
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    pushCapped(
      consoleBuf,
      {
        level: 'error',
        time: new Date().toISOString(),
        message: 'Unhandled promise rejection: ' + stringifyArg(r && r.stack ? r.stack : r),
      },
      CONFIG.maxConsoleLogs
    );
  });

  function recordNetwork(entry) {
    pushCapped(networkBuf, entry, CONFIG.maxNetworkLogs);
  }

  // Patch fetch — records method, URL, status, duration, and errors. Requests to
  // our own collector are skipped so the widget's traffic never pollutes the log.
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || String(input);
      const method = (init && init.method) || (input && input.method) || 'GET';
      if (url.indexOf(CONFIG.server) === 0) return origFetch(input, init);
      const started = nowMs();
      const t = new Date().toISOString();
      return origFetch(input, init).then(
        (resp) => {
          recordNetwork({
            time: t, type: 'fetch', method: method.toUpperCase(), url: String(url).slice(0, 500),
            status: resp.status, ok: resp.ok, durationMs: Math.round(nowMs() - started),
          });
          return resp;
        },
        (err) => {
          recordNetwork({
            time: t, type: 'fetch', method: method.toUpperCase(), url: String(url).slice(0, 500),
            status: 0, ok: false, error: String((err && err.message) || err), durationMs: Math.round(nowMs() - started),
          });
          throw err;
        }
      );
    };
  }

  // Patch XMLHttpRequest for libraries (axios, older code) that don't use fetch.
  if (typeof window.XMLHttpRequest === 'function') {
    const XHR = window.XMLHttpRequest;
    const open = XHR.prototype.open;
    const sendXhr = XHR.prototype.send;
    XHR.prototype.open = function (method, url) {
      this.__wf = { method: String(method || 'GET').toUpperCase(), url: String(url || ''), started: 0, time: '' };
      return open.apply(this, arguments);
    };
    XHR.prototype.send = function () {
      const meta = this.__wf;
      if (meta && meta.url.indexOf(CONFIG.server) !== 0) {
        meta.started = nowMs();
        meta.time = new Date().toISOString();
        this.addEventListener('loadend', () => {
          recordNetwork({
            time: meta.time, type: 'xhr', method: meta.method, url: meta.url.slice(0, 500),
            status: this.status, ok: this.status >= 200 && this.status < 400,
            durationMs: Math.round(nowMs() - meta.started),
          });
        });
      }
      return sendXhr.apply(this, arguments);
    };
  }

  // ---- styles -------------------------------------------------------------
  const style = document.createElement('style');
  style.setAttribute('data-html2canvas-ignore', 'true');
  style.textContent = `
    /* pointer-events:auto on every interactive widget element so it stays
       clickable even when the app disables the page with body{pointer-events:none}
       while a modal is open (the Radix/Vaul/Headless UI pattern) — that value
       inherits, so without this our own Submit button would be dead. */
    /* Collapsed by default to a small chip so it barely intrudes on the page.
       Hover (or tap, for touch) expands it to reveal the hint and the controls. */
    .wf-badge{position:fixed;right:16px;bottom:16px;z-index:2147483000;
      background:#4338ca;color:#fff;font:600 13px/1 system-ui,sans-serif;
      padding:7px 9px;border-radius:999px;box-shadow:0 3px 10px rgba(0,0,0,.22);
      cursor:default;display:flex;align-items:center;gap:6px;user-select:none;
      pointer-events:auto;opacity:.85;
      transition:opacity .15s ease,padding .15s ease,box-shadow .15s ease}
    .wf-badge:hover,.wf-badge.wf-open{opacity:1;padding:8px 12px;
      box-shadow:0 4px 14px rgba(0,0,0,.28)}
    .wf-badge b{background:rgba(255,255,255,.22);border-radius:999px;padding:1px 6px;
      min-width:8px;text-align:center}
    /* The expanding half. max-width (not display) so it animates, and
       overflow:hidden keeps it from reserving space while collapsed. */
    .wf-badge .wf-extra{display:flex;align-items:center;gap:8px;overflow:hidden;
      max-width:0;opacity:0;transition:max-width .18s ease,opacity .14s ease}
    .wf-badge:hover .wf-extra,.wf-badge.wf-open .wf-extra{max-width:340px;opacity:1}
    .wf-badge small{opacity:.85;font-weight:500;white-space:nowrap}
    /* Badge controls: toggle marker visibility + open the issues panel. They live
       inside the draggable badge, so they stop the drag from starting (see
       makeDraggable) and keep pointer-events:auto to survive app modals. */
    .wf-badge .wf-badge-btn{background:rgba(255,255,255,.18);border:0;color:#fff;
      font:600 13px/1 system-ui,sans-serif;border-radius:7px;padding:5px 7px;cursor:pointer;
      pointer-events:auto;display:inline-flex;align-items:center;gap:4px}
    .wf-badge .wf-badge-btn:hover{background:rgba(255,255,255,.32)}
    .wf-badge .wf-badge-btn.off{opacity:.55}
    .wf-badge .wf-sep{width:1px;height:18px;background:rgba(255,255,255,.25)}
    .wf-marker{position:absolute;z-index:2147482000;width:26px;height:26px;
      margin:-13px 0 0 -13px;border-radius:50%;background:#e11d48;color:#fff;
      font:700 13px/26px system-ui,sans-serif;text-align:center;cursor:pointer;
      box-shadow:0 2px 6px rgba(0,0,0,.4);border:2px solid #fff;pointer-events:auto}
    /* Resolved feedback keeps its pin exactly where it was left — it just turns
       green — so a human can verify the fix in place before the item is retired. */
    .wf-marker.wf-done{background:#16a34a}
    /* Pins that came from a walkthrough, and the live pins drawn while recording. */
    .wf-marker.wf-wt{box-shadow:0 0 0 3px #7c3aed,0 2px 6px rgba(0,0,0,.4)}
    .wf-marker.wf-live-pin{background:#7c3aed;cursor:default;animation:wf-pop-in .25s ease-out}
    @keyframes wf-pop-in{from{transform:scale(.3);opacity:0}to{transform:scale(1);opacity:1}}
    .wf-wt-from{font-size:12px;color:#5b21b6;font-weight:600;margin-bottom:4px}
    dialog.wf-pop.wf-viewer{width:560px}
    .wf-viewer video{width:100%;max-height:52vh;background:#000;display:block;border-radius:6px}
    .wf-viewer .wf-wt-pins{max-height:30vh;overflow:auto;margin-top:8px;display:flex;flex-direction:column;gap:4px}
    .wf-viewer .wf-wt-pin{display:flex;gap:8px;align-items:flex-start;padding:6px;border-radius:6px;cursor:pointer;font-size:13px}
    .wf-viewer .wf-wt-pin:hover{background:#f3f0ff}
    .wf-viewer .wf-wt-pin b{color:#7c3aed;min-width:36px}
    .wf-viewer .wf-wt-pin.done span{text-decoration:line-through;opacity:.6}
    .wf-viewer .wf-body-pad{padding:10px 12px}
    .wf-marker.wf-flash{animation:wf-flash 1.2s ease-out 2}
    @keyframes wf-flash{0%{box-shadow:0 0 0 0 rgba(67,56,202,.9);transform:scale(1)}
      50%{box-shadow:0 0 0 14px rgba(67,56,202,0);transform:scale(1.35)}
      100%{box-shadow:0 0 0 0 rgba(67,56,202,0);transform:scale(1)}}
    /* Rendered as a native <dialog> opened with showModal() so it sits in the
       browser top layer — above any app modal/sidebar — and makes the rest of
       the page inert, which stops focus-trap libraries from stealing focus. */
    dialog.wf-pop{position:fixed;z-index:2147483647;width:280px;max-width:calc(100vw - 16px);
      padding:0;border:0;margin:0;background:#fff;
      border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.28);
      font:14px system-ui,sans-serif;color:#111;overflow:hidden;pointer-events:auto}
    dialog.wf-pop::backdrop{background:transparent}
    .wf-pop header{background:#4338ca;color:#fff;font-weight:600;font-size:13px;
      padding:8px 12px;display:flex;justify-content:space-between;align-items:center}
    .wf-pop textarea{width:100%;box-sizing:border-box;border:0;resize:vertical;
      min-height:84px;padding:10px 12px;font:14px system-ui,sans-serif;outline:none}
    .wf-pop footer{display:flex;gap:8px;justify-content:flex-end;padding:8px 12px;
      border-top:1px solid #eee}
    .wf-pop button{font:600 13px system-ui,sans-serif;border-radius:7px;padding:6px 12px;
      border:0;cursor:pointer}
    .wf-pop .wf-cancel{background:#f1f1f4;color:#333}
    .wf-pop .wf-submit{background:#4338ca;color:#fff}
    .wf-pop .wf-submit:disabled{opacity:.5;cursor:progress}
    .wf-pop .wf-delete{background:#fee2e2;color:#b91c1c}
    .wf-pop .wf-resolve{background:#065f46;color:#fff}
    .wf-pop .wf-spacer{flex:1}
    .wf-hint{position:fixed;left:50%;bottom:64px;transform:translateX(-50%);
      z-index:2147483000;background:rgba(17,17,17,.9);color:#fff;font:12px system-ui,sans-serif;
      padding:6px 12px;border-radius:6px;pointer-events:none;opacity:0;transition:opacity .2s}
    /* Issues side panel. A plain fixed element (not a modal <dialog>) so the app
       stays usable underneath while the list is open — you can scroll the page and
       click pins with the panel visible. */
    .wf-panel{position:fixed;top:0;right:0;bottom:0;width:360px;max-width:92vw;
      z-index:2147483500;background:#fff;color:#111;font:13px system-ui,sans-serif;
      box-shadow:-6px 0 24px rgba(0,0,0,.22);display:flex;flex-direction:column;
      pointer-events:auto;transform:translateX(100%);transition:transform .18s ease-out}
    .wf-panel.open{transform:translateX(0)}
    .wf-panel header{background:#4338ca;color:#fff;padding:10px 12px;display:flex;
      align-items:center;gap:8px;font-weight:600;flex:0 0 auto}
    .wf-panel header .wf-spacer{flex:1}
    .wf-panel header button{background:rgba(255,255,255,.18);border:0;color:#fff;
      font:600 13px system-ui,sans-serif;border-radius:6px;padding:4px 8px;cursor:pointer}
    .wf-panel header button:hover{background:rgba(255,255,255,.32)}
    .wf-filters{display:flex;gap:6px;padding:8px 12px;border-bottom:1px solid #eee;flex:0 0 auto}
    .wf-filters button{flex:1;background:#f1f1f4;border:0;color:#444;border-radius:7px;
      padding:6px 8px;font:600 12px system-ui,sans-serif;cursor:pointer}
    .wf-filters button.on{background:#4338ca;color:#fff}
    .wf-list{flex:1;overflow:auto;padding:6px 0}
    .wf-group{padding:10px 12px 4px;font:600 11px system-ui,sans-serif;color:#6b7280;
      text-transform:uppercase;letter-spacing:.04em;word-break:break-all}
    .wf-group .wf-here{color:#4338ca}
    .wf-item{display:flex;gap:9px;padding:8px 12px;cursor:pointer;align-items:flex-start;
      border-left:3px solid transparent}
    .wf-item:hover{background:#f6f6fb;border-left-color:#4338ca}
    .wf-item .wf-num{flex:0 0 auto;width:22px;height:22px;border-radius:50%;background:#e11d48;
      color:#fff;font:700 11px/22px system-ui,sans-serif;text-align:center}
    .wf-item.done .wf-num{background:#16a34a}
    .wf-item.done .wf-text{color:#6b7280;text-decoration:line-through}
    .wf-item .wf-body{flex:1;min-width:0}
    .wf-item .wf-text{white-space:pre-wrap;word-break:break-word;line-height:1.35}
    .wf-item .wf-meta{color:#8b8b96;font-size:11px;margin-top:3px;
      overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .wf-item .wf-act{flex:0 0 auto;background:#f1f1f4;border:0;border-radius:6px;
      padding:4px 7px;font-size:12px;cursor:pointer;color:#333}
    .wf-item .wf-act:hover{background:#e4e4ea}
    .wf-empty{padding:24px 16px;text-align:center;color:#8b8b96}
    .wf-toast{position:fixed;right:16px;bottom:64px;z-index:2147483600;
      background:#065f46;color:#fff;font:600 13px system-ui,sans-serif;padding:9px 14px;
      border-radius:8px;box-shadow:0 4px 14px rgba(0,0,0,.3);opacity:0;transform:translateY(6px);
      transition:opacity .2s,transform .2s}
    .wf-toast.show{opacity:1;transform:translateY(0)}
    /* ---- composer tools: speak / draw / record / attach ---- */
    dialog.wf-composer{width:340px}
    .wf-pop.wf-drop{outline:3px dashed #4338ca;outline-offset:-3px}
    .wf-tools{display:flex;gap:6px;padding:6px 10px 8px;flex-wrap:wrap}
    .wf-tools .wf-tool{flex:1 1 auto;background:#f1f1f4;color:#222;border:0;border-radius:8px;
      padding:7px 6px;font:600 12px system-ui,sans-serif;cursor:pointer;white-space:nowrap}
    .wf-tools .wf-tool:hover{background:#e4e4ea}
    .wf-tools .wf-tool.wf-live{background:#e11d48;color:#fff;animation:wf-pulse 1.2s ease-in-out infinite}
    @keyframes wf-pulse{50%{box-shadow:0 0 0 5px rgba(225,29,72,.25)}}
    .wf-pop textarea[readonly]{background:#fff7f8}
    .wf-atts{max-height:260px;overflow:auto;border-top:1px solid #eee}
    .wf-atts:empty{display:none}
    .wf-att{display:flex;align-items:center;gap:8px;padding:6px 12px;font-size:12.5px}
    .wf-att + .wf-att,.wf-preview + .wf-att{border-top:1px solid #f3f3f6}
    .wf-att .wf-att-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .wf-att small{color:#8b8b96;margin-left:4px}
    .wf-att button{background:#f1f1f4;color:#333;border:0;border-radius:6px;padding:3px 7px;
      font:600 12px system-ui,sans-serif;cursor:pointer}
    .wf-preview{padding:0 12px 8px}
    .wf-preview audio{width:100%}
    .wf-preview video,.wf-preview img{width:100%;max-height:200px;border-radius:6px;background:#000;object-fit:contain}
    .wf-pop footer .wf-status{font-size:12px;color:#b91c1c;align-self:center;white-space:nowrap;
      overflow:hidden;text-overflow:ellipsis;max-width:150px}
    /* media in the pin popup */
    .wf-medias{border-top:1px solid #eee;max-height:300px;overflow:auto;padding:4px 0}
    .wf-media{padding:6px 12px}
    .wf-media .wf-media-name{display:block;font-size:12.5px;color:#4338ca;text-decoration:none;
      overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .wf-media small{color:#8b8b96;margin-left:6px}
    .wf-media audio{width:100%;margin-top:4px}
    .wf-media video,.wf-media img{width:100%;max-height:220px;margin-top:4px;border-radius:6px;background:#000;object-fit:contain}
    .wf-transcript{font-size:12px;color:#555;font-style:italic;margin-top:3px;white-space:pre-wrap}
    .wf-item .wf-media-badges{margin-left:4px}
    /* draw mode */
    dialog.wf-draw{position:fixed;inset:0;width:100vw;height:100vh;max-width:none;max-height:none;
      margin:0;padding:0;border:0;background:rgba(17,17,40,.06);z-index:2147483647;overflow:hidden;
      pointer-events:auto}
    dialog.wf-draw::backdrop{background:transparent}
    .wf-draw canvas{position:absolute;inset:0;touch-action:none}
    .wf-draw-bar{position:absolute;top:12px;left:50%;transform:translateX(-50%);display:flex;
      align-items:center;gap:4px;background:#111827;color:#fff;padding:6px 8px;border-radius:12px;
      box-shadow:0 8px 24px rgba(0,0,0,.35);font:600 13px system-ui,sans-serif}
    .wf-draw-bar button{background:transparent;color:#fff;border:0;border-radius:7px;min-width:30px;
      height:30px;padding:0 8px;font:600 14px system-ui,sans-serif;cursor:pointer}
    .wf-draw-bar button:hover{background:rgba(255,255,255,.14)}
    .wf-draw-bar button.on{background:#4338ca}
    .wf-draw-bar .wf-swatch{min-width:22px;width:22px;height:22px;padding:0;border-radius:50%;
      background:var(--c);border:2px solid rgba(255,255,255,.35)}
    .wf-draw-bar .wf-swatch.on{border-color:#fff;box-shadow:0 0 0 2px #4338ca}
    .wf-draw-bar .wf-draw-done{background:#4338ca}
    .wf-draw-bar .wf-draw-cancel{color:#cbd5e1}
    .wf-draw-sep{width:1px;height:20px;background:rgba(255,255,255,.2);margin:0 4px}
    /* In the walkthrough recorder its own bar sits at the top, so ours moves down. */
    dialog.wf-draw.wf-in-shell .wf-draw-bar{top:auto;bottom:48px}
    .wf-draw-tip{position:absolute;bottom:14px;left:50%;transform:translateX(-50%);
      background:rgba(17,17,17,.8);color:#fff;font:12px system-ui,sans-serif;padding:5px 10px;
      border-radius:6px;pointer-events:none}
    .wf-draw-text{position:absolute;transform:translateY(-4px);font:700 20px system-ui,sans-serif;
      background:rgba(255,255,255,.92);border:1px dashed #4338ca;border-radius:4px;padding:2px 4px;
      outline:none;min-width:160px}
    /* recording */
    .wf-recbar{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:2147483647;
      display:flex;align-items:center;gap:10px;background:#111827;color:#fff;padding:8px 10px 8px 14px;
      border-radius:999px;box-shadow:0 8px 24px rgba(0,0,0,.35);font:600 13px system-ui,sans-serif;
      pointer-events:auto;max-width:min(640px,94vw)}
    .wf-recbar .wf-dot{width:10px;height:10px;border-radius:50%;background:#ef4444;flex:0 0 auto;
      animation:wf-blink 1s steps(2,start) infinite}
    @keyframes wf-blink{to{visibility:hidden}}
    .wf-recbar .wf-rec-live{font-weight:400;opacity:.85;white-space:nowrap;overflow:hidden;
      text-overflow:ellipsis;min-width:0;flex:1}
    .wf-recbar button{border:0;border-radius:999px;padding:6px 12px;font:700 12px system-ui,sans-serif;cursor:pointer}
    .wf-recbar .wf-rec-stop{background:#ef4444;color:#fff}
    .wf-recbar .wf-rec-discard{background:rgba(255,255,255,.15);color:#fff;padding:6px 9px}
    .wf-cam{position:fixed;left:20px;bottom:20px;width:168px;height:168px;border-radius:50%;
      overflow:hidden;z-index:2147483646;border:4px solid #fff;box-shadow:0 8px 24px rgba(0,0,0,.35);
      cursor:grab;pointer-events:auto;touch-action:none;background:#111}
    .wf-cam video{width:100%;height:100%;object-fit:cover;transform:scaleX(-1);pointer-events:none}
  `;

  const markerLayer = document.createElement('div');
  markerLayer.setAttribute('data-html2canvas-ignore', 'true');
  markerLayer.style.cssText = 'position:absolute;top:0;left:0;width:0;height:0;';
  // Live walkthrough pins (child mode). Declared up here because ready() runs
  // synchronously below and uses it.
  const liveLayer = document.createElement('div');
  liveLayer.setAttribute('data-html2canvas-ignore', 'true');
  liveLayer.style.cssText = 'position:absolute;top:0;left:0;width:0;height:0;';

  const badge = document.createElement('div');
  badge.className = 'wf-badge';
  badge.setAttribute('data-html2canvas-ignore', 'true');
  badge.title = 'Tap to expand · drag to move';
  badge.innerHTML =
    `💬 <b>0</b>` +
    `<span class="wf-extra">` +
    `<small>Shift+click to add feedback</small>` +
    `<span class="wf-sep"></span>` +
    `<button class="wf-badge-btn wf-walk" type="button" title="Record a walkthrough: talk through the app while it records; Shift+click to drop pins, draw and attach as you go">⏺</button>` +
    `<button class="wf-badge-btn wf-toggle" type="button" title="Hide/show markers on this page">👁</button>` +
    `<button class="wf-badge-btn wf-open-panel" type="button" title="Open the issues list">☰</button>` +
    `</span>`;

  // The badge sits over the bottom-right corner, which can cover app buttons.
  // Make it draggable (and remember where it was left) so it can be moved aside.
  // NOTE: declared before ready() runs — ready() is invoked synchronously below
  // and calls restoreBadgePosition(), which reads this key (avoids a TDZ error).
  const BADGE_POS_KEY = 'wf-badge-pos';
  const MARKERS_HIDDEN_KEY = 'wf-markers-hidden';
  const PANEL_FILTER_KEY = 'wf-panel-filter';
  const PANEL_OPEN_KEY = 'wf-panel-open';
  // Set by the panel before a cross-page jump; read back after the new page loads
  // so the target pin can be flashed once we're actually there.
  const FLASH_KEY = 'wf-flash-id';

  // All feedback for this project (both statuses), refreshed from the collector.
  // Drives the badge counts, the on-page pins, and the side panel list.
  let items = [];
  let markersHidden = false;
  let panelFilter = 'open';
  let panelOpen = false;
  // NOTE: both are read during ready(), which runs synchronously further down —
  // so they must be initialised here, not next to the panel code below.
  try {
    markersHidden = localStorage.getItem(MARKERS_HIDDEN_KEY) === '1';
    panelOpen = localStorage.getItem(PANEL_OPEN_KEY) === '1';
    const savedFilter = localStorage.getItem(PANEL_FILTER_KEY);
    if (savedFilter === 'open' || savedFilter === 'resolved' || savedFilter === 'all') {
      panelFilter = savedFilter;
    }
  } catch { /* ignore */ }

  const panel = document.createElement('div');
  panel.className = 'wf-panel';
  panel.setAttribute('data-html2canvas-ignore', 'true');

  function ready() {
    document.head.appendChild(style);
    document.body.appendChild(markerLayer);
    if (shell) return readyInShell();
    document.body.appendChild(badge);
    document.body.appendChild(panel);
    buildPanel();
    restoreBadgePosition();
    makeDraggable(badge);
    applyMarkerVisibility();
    badge.querySelector('.wf-walk').addEventListener('click', (e) => {
      e.stopPropagation();
      openWalkthrough();
    });
    badge.querySelector('.wf-toggle').addEventListener('click', (e) => {
      e.stopPropagation();
      setMarkersHidden(!markersHidden);
    });
    badge.querySelector('.wf-open-panel').addEventListener('click', (e) => {
      e.stopPropagation();
      togglePanel();
    });
    // Tapping anywhere else collapses the badge again (touch has no "mouse out").
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!(e.target.closest && e.target.closest('.wf-badge'))) badge.classList.remove('wf-open');
      },
      true
    );
    if (panelOpen) togglePanel(true); // restore the list across navigations
    refresh();
  }

  // Markers hide/show — the pins can cover the very UI you want to look at, so
  // this is a first-class toggle (and it is remembered across reloads).
  function applyMarkerVisibility() {
    markerLayer.style.display = markersHidden ? 'none' : '';
    const btn = badge.querySelector('.wf-toggle');
    if (btn) {
      btn.textContent = markersHidden ? '🙈' : '👁';
      btn.classList.toggle('off', markersHidden);
      btn.title = markersHidden ? 'Show markers on this page' : 'Hide markers on this page';
    }
  }

  function setMarkersHidden(hidden) {
    markersHidden = hidden;
    try { localStorage.setItem(MARKERS_HIDDEN_KEY, hidden ? '1' : '0'); } catch { /* ignore */ }
    applyMarkerVisibility();
    toast(hidden ? 'Markers hidden' : 'Markers shown');
  }
  if (document.body) ready();
  else document.addEventListener('DOMContentLoaded', ready);

  function clampBadge(x, y) {
    const w = badge.offsetWidth || 160;
    const h = badge.offsetHeight || 40;
    return {
      x: Math.max(4, Math.min(x, window.innerWidth - w - 4)),
      y: Math.max(4, Math.min(y, window.innerHeight - h - 4)),
    };
  }

  function restoreBadgePosition() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(BADGE_POS_KEY) || 'null'); } catch { /* ignore */ }
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      const { x, y } = clampBadge(saved.x, saved.y);
      badge.style.right = 'auto';
      badge.style.bottom = 'auto';
      badge.style.left = x + 'px';
      badge.style.top = y + 'px';
      anchorBadge();
    }
  }

  // The badge grows when it expands. On the right half of the screen, pin its
  // right edge instead of its left so it grows leftwards and stays on screen.
  function anchorBadge() {
    const r = badge.getBoundingClientRect();
    if (r.left + r.width / 2 > window.innerWidth / 2) {
      badge.style.right = Math.max(4, window.innerWidth - r.right) + 'px';
      badge.style.left = 'auto';
    } else {
      badge.style.left = Math.max(4, r.left) + 'px';
      badge.style.right = 'auto';
    }
  }

  function makeDraggable(el) {
    let dragging = false;
    let moved = false;
    let sx = 0, sy = 0, ox = 0, oy = 0;
    el.style.cursor = 'grab';
    el.style.touchAction = 'none';

    el.addEventListener('pointerdown', (e) => {
      // Don't start a drag from the badge's own buttons — preventDefault() here
      // would swallow their click.
      if (e.target.closest && e.target.closest('.wf-badge-btn')) return;
      dragging = true;
      moved = false;
      const r = el.getBoundingClientRect();
      // Switch from right/bottom anchoring to left/top so we can move freely.
      el.style.right = 'auto';
      el.style.bottom = 'auto';
      el.style.left = r.left + 'px';
      el.style.top = r.top + 'px';
      ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
      el.style.cursor = 'grabbing';
      try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      e.preventDefault();
    });

    el.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - sx;
      const dy = e.clientY - sy;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
      const { x, y } = clampBadge(ox + dx, oy + dy);
      el.style.left = x + 'px';
      el.style.top = y + 'px';
    });

    function end(e) {
      if (!dragging) return;
      dragging = false;
      el.style.cursor = 'grab';
      try { el.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      if (moved) {
        try {
          localStorage.setItem(
            BADGE_POS_KEY,
            JSON.stringify({ x: parseInt(el.style.left, 10), y: parseInt(el.style.top, 10) })
          );
        } catch { /* ignore */ }
        anchorBadge();
      } else {
        // A press that didn't drag is a tap: expand/collapse. Touch devices have
        // no hover, so this is the only way in for them.
        el.classList.toggle('wf-open');
      }
    }
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);

    // Keep the badge on-screen if the window is resized.
    window.addEventListener('resize', () => {
      if (badge.style.left) {
        const { x, y } = clampBadge(parseInt(badge.style.left, 10), parseInt(badge.style.top, 10));
        badge.style.left = x + 'px';
        badge.style.top = y + 'px';
      }
    });
  }

  // Pins belong to the URL they were left on. Match on the full href (minus any
  // trailing #hash) so a pin shows only on its own page and never leaks onto
  // another route — including SPA (client-side) navigations that don't reload.
  function normalizeUrl(u) {
    try { const x = new URL(u, location.href); x.hash = ''; return x.href; } catch { return u; }
  }

  let lastUrl = normalizeUrl(location.href);

  // Fetch project feedback: seed `count` for numbering, cache every item for the
  // side panel, AND (re)draw the pins that belong to the current URL. Resolved
  // items keep their pin — it just turns green — so a human can verify the fix
  // where it was reported instead of hunting for a vanished marker.
  function refresh() {
    return api('/feedback?project=' + encodeURIComponent(CONFIG.project) + '&limit=1000')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data || !data.feedback) return;
        items = data.feedback.slice().sort((a, b) => (a.number || 0) - (b.number || 0));
        count = items.reduce((m, f) => Math.max(m, f.number || 0), 0);
        renderMarkers();
        renderPanel();
      })
      .catch(() => {});
  }

  // (Re)draw pins for the current URL from the cached `items`.
  function renderMarkers() {
    markerLayer.replaceChildren(); // drop pins from the page we may have left
    const here = normalizeUrl(location.href);
    items
      .filter((f) => normalizeUrl(f.url) === here && f.kind !== 'walkthrough' && f.page_x != null)
      .forEach((f) =>
        placeMarker({
          id: f.id,
          number: f.number,
          text: f.text,
          x: f.page_x,
          y: f.page_y,
          status: f.status,
          note: f.resolution_note,
          attachments: f.attachments || [],
          has_drawing: f.has_drawing,
          screenshot: f.screenshot,
          session_id: f.session_id,
          t_ms: f.t_ms,
          t_end_ms: f.t_end_ms,
        })
      );
    updateBadgeCount();
    flashPending();
  }

  function updateBadgeCount() {
    const open = items.filter((f) => f.status === 'open').length;
    badge.querySelector('b').textContent = open;
    badge.querySelector('small').textContent =
      items.length ? `${open} open · ${items.length} total` : 'Shift+click to add feedback';
  }

  // A cross-page jump from the panel stores the target id; once that page has
  // rendered its pins, flash the one we came for.
  function flashPending() {
    let id = null;
    try { id = sessionStorage.getItem(FLASH_KEY); } catch { /* ignore */ }
    if (!id) return;
    try { sessionStorage.removeItem(FLASH_KEY); } catch { /* ignore */ }
    focusMarker(Number(id));
  }

  // Scroll a pin into view and flash it. Unhides markers first — a pin you asked
  // to be taken to should never be invisible on arrival.
  function focusMarker(id) {
    const el = markerLayer.querySelector(`.wf-marker[data-wf-id="${id}"]`);
    if (!el) return false;
    if (markersHidden) setMarkersHidden(false);
    const top = parseFloat(el.style.top) || 0;
    const left = parseFloat(el.style.left) || 0;
    window.scrollTo({
      top: Math.max(0, top - window.innerHeight / 2),
      left: Math.max(0, left - window.innerWidth / 2),
      behavior: 'smooth',
    });
    el.classList.remove('wf-flash');
    // reflow so the animation restarts even if it was just applied
    void el.offsetWidth;
    el.classList.add('wf-flash');
    setTimeout(() => el.classList.remove('wf-flash'), 2600);
    return true;
  }

  // Re-render when the URL changes without a full reload (SPA routing). We patch
  // pushState/replaceState and listen for popstate + hashchange.
  function onUrlMaybeChanged() {
    const now = normalizeUrl(location.href);
    if (now === lastUrl) return;
    lastUrl = now;
    if (shell) { shellNav(); return; }
    markerLayer.replaceChildren(); // drop the old route's pins immediately
    refresh();
  }
  ['pushState', 'replaceState'].forEach((m) => {
    const orig = history[m];
    if (typeof orig === 'function') {
      history[m] = function () {
        const ret = orig.apply(this, arguments);
        window.dispatchEvent(new Event('wf-locationchange'));
        return ret;
      };
    }
  });
  window.addEventListener('wf-locationchange', onUrlMaybeChanged);
  window.addEventListener('popstate', onUrlMaybeChanged);
  window.addEventListener('hashchange', onUrlMaybeChanged);

  // ---- helpers ------------------------------------------------------------
  // Every collector call goes through here so the shared token (if any) is
  // attached consistently. Uses the page's original fetch — our own patched
  // fetch skips collector URLs anyway, but this keeps it explicit.
  function api(path, opts) {
    const o = Object.assign({}, opts);
    o.headers = Object.assign({}, o.headers);
    if (CONFIG.token) o.headers['X-Feedback-Token'] = CONFIG.token;
    return fetch(CONFIG.server + path, o);
  }

  function cssSelector(el) {
    if (!(el instanceof Element)) return '';
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 5) {
      let sel = node.nodeName.toLowerCase();
      if (node.id) {
        sel += '#' + CSS.escape(node.id);
        parts.unshift(sel);
        break;
      }
      const cls = (node.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean);
      if (cls.length) sel += '.' + cls.slice(0, 2).map((c) => CSS.escape(c)).join('.');
      const parent = node.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((c) => c.nodeName === node.nodeName);
        if (sameTag.length > 1) sel += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
      }
      parts.unshift(sel);
      node = node.parentElement;
    }
    return parts.join(' > ');
  }

  function loadScript(src, isReady) {
    return new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = src;
      s.setAttribute('data-html2canvas-ignore', 'true');
      s.onload = () => resolve(isReady() || null);
      s.onerror = () => resolve(null);
      document.head.appendChild(s);
    });
  }

  // Load the capture engine. snapdom (bundled, served by the collector) is the
  // primary: it renders through the browser, so modern CSS colors just work.
  // html2canvas (local, then CDN) is the fallback for the rare case snapdom
  // can't load. Returns { engine: 'snapdom'|'html2canvas', lib } or null.
  let captureLoadError = null;
  async function loadCapturer() {
    if (window.snapdom) return { engine: 'snapdom', lib: window.snapdom };
    let snap = await loadScript(CONFIG.snapdom, () => window.snapdom);
    // A remote collector may not bundle the vendor libs (the Cloudflare build
    // does, but a slimmed-down deployment might not) — fall back to the CDN.
    if (!snap && CONFIG.snapdomFallback) {
      snap = await loadScript(CONFIG.snapdomFallback, () => window.snapdom);
    }
    if (snap) return { engine: 'snapdom', lib: snap };

    if (window.html2canvas) return { engine: 'html2canvas', lib: window.html2canvas };
    let h2c = await loadScript(CONFIG.html2canvas, () => window.html2canvas);
    if (!h2c) h2c = await loadScript(CONFIG.html2canvasFallback, () => window.html2canvas);
    if (h2c) return { engine: 'html2canvas', lib: h2c };

    captureLoadError =
      'No capture engine could load from the collector (' + CONFIG.server +
      ') or the CDN — a Content-Security-Policy may be blocking it.';
    return null;
  }

  // Find the nearest opaque background color so the screenshot isn't transparent
  // (which renders as black). Falls back to white.
  function opaqueBackground() {
    for (const el of [document.body, document.documentElement]) {
      if (!el) continue;
      const bg = getComputedStyle(el).backgroundColor;
      if (bg && !/rgba?\([^)]*,\s*0\s*\)$/.test(bg) && bg !== 'transparent') return bg;
    }
    return '#ffffff';
  }

  // Draw the numbered pin onto a captured canvas at the click point (given in
  // CSS px). Engines differ in how their canvas maps to CSS px:
  //   - html2canvas (scale:1): canvas is 1:1 with CSS px, identity transform.
  //   - snapdom: canvas is devicePixelRatio-sized AND its 2D context already has
  //     a matching scale transform, so you draw in CSS px.
  // To stay correct for both, we convert the CSS point to the *device* pixel we
  // want, then divide by the context's current scale to get the coordinate to
  // pass into the (possibly pre-scaled) context.
  function drawPin(canvas, pageX, pageY, number, cssW, cssH) {
    const ctx = canvas.getContext('2d');
    const m = typeof ctx.getTransform === 'function' ? ctx.getTransform() : { a: 1, d: 1 };
    const sx = (cssW ? canvas.width / cssW : 1) / (m.a || 1);
    const sy = (cssH ? canvas.height / cssH : 1) / (m.d || 1);
    const cx = pageX * sx;
    const cy = pageY * sy;
    const r = 15 * sx;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = '#e11d48';
    ctx.fill();
    ctx.lineWidth = 3 * sx;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.font = `700 ${18 * sx}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(number), cx, cy);
  }

  // Burn the user's drawing (page-coordinate shapes) into the captured canvas,
  // using the same CSS-px → canvas mapping as drawPin.
  function drawShapesOnShot(canvas, shapes, cssW, cssH) {
    const ctx = canvas.getContext('2d');
    const m = typeof ctx.getTransform === 'function' ? ctx.getTransform() : { a: 1, d: 1 };
    const sx = (cssW ? canvas.width / cssW : 1) / (m.a || 1);
    const sy = (cssH ? canvas.height / cssH : 1) / (m.d || 1);
    ctx.save();
    ctx.scale(sx, sy);
    drawShapes(ctx, shapes, 0, 0);
    ctx.restore();
  }

  // Run fn() with every widget-owned node hidden, then restore them exactly as
  // they were (even if fn throws). Everything the widget adds carries
  // data-html2canvas-ignore, so that attribute is the selector.
  async function withWidgetHidden(fn) {
    const nodes = Array.from(document.querySelectorAll('[data-html2canvas-ignore]'));
    const prev = nodes.map((n) => n.style.display);
    nodes.forEach((n) => { n.style.display = 'none'; });
    try {
      return await fn();
    } finally {
      nodes.forEach((n, i) => { n.style.display = prev[i]; });
    }
  }

  // Screenshot the full page and draw a numbered pin at the click point.
  // Returns { dataUrl, error } — error is a human-readable reason on failure so
  // the miss is never silent (the feedback still records without a screenshot).
  async function capture(pageX, pageY, number, shapes) {
    const cap = await loadCapturer();
    if (!cap) return { dataUrl: null, error: captureLoadError || 'capture engine failed to load.' };

    const de = document.documentElement;
    try {
      let canvas;
      if (cap.engine === 'snapdom') {
        // snapdom renders via the browser (oklch/oklab/lab/color() all work).
        //
        // The widget's own DOM is kept out of the shot by hiding it for the
        // duration of the capture, NOT via snapdom's `filter`/`exclude` options:
        // passing either of those produces an entirely blank canvas (verified on
        // a real app — content present without them, zero content with them).
        // Hiding is also engine-agnostic, so it can't rot with a snapdom upgrade.
        // A scrolled page comes out shifted up by the scroll offset (its top cut
        // off, drawings and pins misplaced), so capture from the top and put the
        // scroll back straight after — a blink, not a jump.
        const sx = window.scrollX, sy = window.scrollY;
        const html = document.documentElement;
        const prevBehavior = html.style.scrollBehavior;
        html.style.scrollBehavior = 'auto';
        if (sx || sy) window.scrollTo(0, 0);
        try {
          canvas = await withWidgetHidden(() =>
            cap.lib.toCanvas(de, { backgroundColor: opaqueBackground() })
          );
        } finally {
          if (sx || sy) window.scrollTo(sx, sy);
          html.style.scrollBehavior = prevBehavior;
        }
      } else {
        canvas = await cap.lib(de, {
          useCORS: true,
          logging: false,
          scale: 1,
          backgroundColor: opaqueBackground(),
          width: de.scrollWidth,
          height: de.scrollHeight,
          windowWidth: de.scrollWidth,
          windowHeight: de.scrollHeight,
        });
      }
      if (shapes && shapes.length) drawShapesOnShot(canvas, shapes, de.scrollWidth, de.scrollHeight);
      if (number != null) drawPin(canvas, pageX, pageY, number, de.scrollWidth, de.scrollHeight);
      return { dataUrl: canvas.toDataURL('image/png'), error: null };
    } catch (e) {
      const msg = String((e && e.message) || e);
      return {
        dataUrl: null,
        error: '[' + cap.engine + '] screenshot failed: ' + msg,
      };
    }
  }

  // pin: { id, number, text, x, y, status, note }  (x/y are page coordinates)
  function placeMarker(pin) {
    const done = pin.status === 'resolved';
    const m = document.createElement('div');
    m.className = 'wf-marker' + (done ? ' wf-done' : '') + (pin.session_id ? ' wf-wt' : '');
    m.setAttribute('data-html2canvas-ignore', 'true');
    m.dataset.wfId = pin.id;
    m.style.left = pin.x + 'px';
    m.style.top = pin.y + 'px';
    m.textContent = pin.number;
    m.title = markerTitle(pin);
    // Keep pin interactions from reaching the host app's document handlers
    // (e.g. click-outside-to-close), same as the dialogs.
    ['pointerdown', 'mousedown', 'touchstart'].forEach((t) =>
      m.addEventListener(t, (e) => e.stopPropagation())
    );
    m.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openMarkerDetail(pin, m);
    });
    markerLayer.appendChild(m);
  }

  function markerTitle(pin) {
    const done = pin.status === 'resolved';
    return (
      `#${pin.number}: ${pin.text}` +
      (done ? `\n✔ Resolved${pin.note ? ' — ' + pin.note : ''}` : '') +
      `\n(click to edit, ${done ? 'reopen' : 'resolve'}, or delete)`
    );
  }

  // Change an item's status. Resolved items stay on the page (green pin) so they
  // can be verified before being retired, so this repaints rather than removes.
  async function setStatus(id, resolve, note) {
    // /reopen takes no body — the collector doesn't read one on that route.
    const r = await api(
      '/feedback/' + id + (resolve ? '/resolve' : '/reopen'),
      resolve
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ note: note || 'Resolved from widget' }),
          }
        : { method: 'POST' }
    );
    if (!r.ok) throw new Error('HTTP ' + r.status);
    await refresh();
  }

  // Click an existing pin to view its text and edit / resolve / reopen / delete it.
  function openMarkerDetail(pin, markerEl) {
    closePop();
    const done = pin.status === 'resolved';
    const pop = document.createElement('dialog');
    pop.className = 'wf-pop';
    pop.setAttribute('data-html2canvas-ignore', 'true');
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const vx = pin.x - window.scrollX;
    const vy = pin.y - window.scrollY;
    pop.style.left = Math.max(8, Math.min(vx, vw - 288)) + 'px';
    const rich = (pin.attachments && pin.attachments.length) || pin.screenshot || pin.session_id;
    if (rich) pop.style.width = '340px';
    pop.style.top = Math.max(8, Math.min(vy + 8, vh - 240)) + 'px';
    pop.innerHTML = `
      <header><span>Feedback #${pin.number}${done ? ' ✔ resolved' : ''}</span><span style="cursor:pointer" data-wf-x>✕</span></header>
      <textarea autofocus></textarea>
      ${walkthroughClipHtml(pin)}
      ${mediaListHtml(pin)}
      <footer>
        <button class="wf-delete" type="button">Delete</button>
        <span class="wf-spacer"></span>
        <button class="wf-resolve" type="button">${done ? 'Reopen' : 'Resolve'}</button>
        <button class="wf-submit wf-save" type="button">Save</button>
      </footer>`;
    showDialog(pop);
    // Re-clamp now that the media list has a height.
    const h = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(vx, vw - pop.offsetWidth - 8)) + 'px';
    pop.style.top = Math.max(8, Math.min(vy + 8, vh - h - 8)) + 'px';
    pop._cleanup = [() => pop.querySelectorAll('audio,video').forEach((m) => { try { m.pause(); } catch { /* ignore */ } })];
    pop.querySelectorAll('video[data-wf-start]').forEach((v) => seekable(v, Number(v.dataset.wfStart) / 1000));

    const textarea = pop.querySelector('textarea');
    textarea.value = pin.text;
    requestAnimationFrame(() => textarea.focus());
    pop.querySelector('[data-wf-x]').onclick = closePop;

    pop.querySelector('.wf-save').onclick = async () => {
      const text = textarea.value.trim();
      if (!text) { textarea.focus(); return; }
      try {
        const r = await api('/feedback/' + pin.id, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        pin.text = text;
        markerEl.title = markerTitle(pin);
        toast(`Feedback #${pin.number} updated`);
        closePop();
        refresh();
      } catch (err) {
        toast('Update failed — is the collector running?');
        console.warn('[web-feedback] edit failed:', err);
      }
    };

    pop.querySelector('.wf-delete').onclick = async () => {
      try {
        const r = await api('/feedback/' + pin.id, { method: 'DELETE' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        markerEl.remove();
        toast(`Feedback #${pin.number} deleted`);
        closePop();
        refresh();
      } catch (err) {
        toast('Delete failed — is the collector running?');
        console.warn('[web-feedback] delete failed:', err);
      }
    };

    pop.querySelector('.wf-resolve').onclick = async () => {
      try {
        await setStatus(pin.id, !done);
        toast(`Feedback #${pin.number} ${done ? 'reopened' : 'resolved — pin stays green for verification'}`);
        closePop();
      } catch (err) {
        toast((done ? 'Reopen' : 'Resolve') + ' failed — is the collector running?');
        console.warn('[web-feedback] status change failed:', err);
      }
    };
  }

  function toast(msg) {
    const t = document.createElement('div');
    t.className = 'wf-toast';
    t.setAttribute('data-html2canvas-ignore', 'true');
    t.textContent = msg;
    document.body.appendChild(t);
    requestAnimationFrame(() => t.classList.add('show'));
    setTimeout(() => {
      t.classList.remove('show');
      setTimeout(() => t.remove(), 250);
    }, 2600);
  }

  // ---- issues side panel --------------------------------------------------
  // Lists every item for the project, grouped by the page it was left on.
  // Clicking one takes you to it: same page → scroll to the pin and flash it;
  // another page → navigate there, then flash the pin once it renders.
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
    );
  }

  function shortPath(u) {
    try { const x = new URL(u, location.href); return (x.pathname + x.search) || '/'; } catch { return u; }
  }

  function timeAgo(iso) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 60) return 'just now';
    const m = Math.round(s / 60);
    if (m < 60) return m + 'm ago';
    const h = Math.round(m / 60);
    if (h < 24) return h + 'h ago';
    return Math.round(h / 24) + 'd ago';
  }

  function buildPanel() {
    panel.innerHTML = `
      <header>
        <span>Feedback</span>
        <span class="wf-spacer"></span>
        <button type="button" data-wf-refresh title="Reload from the collector">⟳</button>
        <button type="button" data-wf-close title="Close">✕</button>
      </header>
      <div class="wf-filters">
        <button type="button" data-f="open">Open</button>
        <button type="button" data-f="resolved">Resolved</button>
        <button type="button" data-f="all">All</button>
      </div>
      <div class="wf-list"></div>`;
    isolate(panel); // keep app-level click-outside handlers from eating our clicks
    panel.querySelector('[data-wf-close]').addEventListener('click', () => togglePanel(false));
    panel.querySelector('[data-wf-refresh]').addEventListener('click', () => refresh());
    panel.querySelectorAll('.wf-filters button').forEach((b) =>
      b.addEventListener('click', () => {
        panelFilter = b.dataset.f;
        try { localStorage.setItem(PANEL_FILTER_KEY, panelFilter); } catch { /* ignore */ }
        renderPanel();
      })
    );
  }

  // The open state is remembered so that jumping to another page from the list
  // (a full navigation) doesn't drop you out of the list you were working through.
  function togglePanel(force) {
    panelOpen = typeof force === 'boolean' ? force : !panel.classList.contains('open');
    panel.classList.toggle('open', panelOpen);
    badge.querySelector('.wf-open-panel').classList.toggle('off', !panelOpen);
    try { localStorage.setItem(PANEL_OPEN_KEY, panelOpen ? '1' : '0'); } catch { /* ignore */ }
    if (panelOpen) { renderPanel(); refresh(); }
  }

  function renderPanel() {
    const list = panel.querySelector('.wf-list');
    if (!list) return;
    panel.querySelectorAll('.wf-filters button').forEach((b) =>
      b.classList.toggle('on', b.dataset.f === panelFilter)
    );

    const here = normalizeUrl(location.href);
    const shown = items.filter((f) => panelFilter === 'all' || f.status === panelFilter);
    if (!shown.length) {
      list.innerHTML = `<div class="wf-empty">No ${panelFilter === 'all' ? '' : panelFilter + ' '}feedback yet.<br>Shift+click the page to add some.</div>`;
      return;
    }

    // Group by page, current page first so "what's wrong here" is at the top.
    const groups = new Map();
    shown.forEach((f) => {
      const key = normalizeUrl(f.url);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    });
    const keys = Array.from(groups.keys()).sort((a, b) =>
      a === here ? -1 : b === here ? 1 : a.localeCompare(b)
    );

    list.innerHTML = keys
      .map((key) => {
        const rows = groups
          .get(key)
          .map((f) => {
            const done = f.status === 'resolved';
            return `
              <div class="wf-item${done ? ' done' : ''}" data-id="${f.id}" data-url="${escapeHtml(f.url)}"
                   title="${escapeHtml(f.text)}">
                <span class="wf-num">${f.kind === 'walkthrough' ? '🎬' : f.number}</span>
                <div class="wf-body">
                  <div class="wf-text">${f.kind === 'walkthrough' ? '<b>#' + f.number + '</b> ' : ''}${escapeHtml(f.text)}</div>
                  <div class="wf-meta">${escapeHtml(timeAgo(f.created_at))}${
                    mediaBadges(f) ? ' · <span class="wf-media-badges">' + mediaBadges(f) + '</span>' : ''
                  }${
                    done && f.resolution_note ? ' · ' + escapeHtml(f.resolution_note) : ''
                  }</div>
                </div>
                <button class="wf-act" type="button" data-act="${done ? 'reopen' : 'resolve'}"
                        title="${done ? 'Reopen' : 'Resolve (pin stays, turns green)'}">${done ? '↺' : '✓'}</button>
              </div>`;
          })
          .join('');
        const label =
          key === here
            ? `<span class="wf-here">● This page</span> — ${escapeHtml(shortPath(key))}`
            : escapeHtml(shortPath(key));
        return `<div class="wf-group">${label}</div>${rows}`;
      })
      .join('');

    list.querySelectorAll('.wf-item').forEach((row) => {
      const id = Number(row.dataset.id);
      row.addEventListener('click', (e) => {
        if (e.target.closest('.wf-act')) return;
        const f = items.find((x) => x.id === id);
        if (f && f.kind === 'walkthrough') { openWalkthroughViewer(f); return; }
        goToItem(id, row.dataset.url);
      });
      const act = row.querySelector('.wf-act');
      act.addEventListener('click', async (e) => {
        e.stopPropagation();
        const resolve = act.dataset.act === 'resolve';
        try {
          await setStatus(id, resolve);
          toast(resolve ? 'Resolved — pin stays green for verification' : 'Reopened');
        } catch (err) {
          toast('Update failed — is the collector running?');
          console.warn('[web-feedback] status change failed:', err);
        }
      });
    });
  }

  // Take the user to an item: scroll+flash if it's on this page, otherwise
  // navigate to the page it was left on and flash it after load.
  function goToItem(id, url) {
    if (normalizeUrl(url) === normalizeUrl(location.href)) {
      if (!focusMarker(id)) toast('That pin has no position on this page');
      return;
    }
    try { sessionStorage.setItem(FLASH_KEY, String(id)); } catch { /* ignore */ }
    location.href = url;
  }

  // ---- media: voice, drawing, screen recording, attachments ----------------
  // The composer can carry more than text. Everything here produces either
  // `shapes` (a drawing, burned into the screenshot) or `atts` (files uploaded
  // to the collector after the feedback row exists).

  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  const hasMedia = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  const hasDisplay = !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia && window.MediaRecorder);

  function pickMime(list) {
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
    return list.find((m) => { try { return MediaRecorder.isTypeSupported(m); } catch { return false; } }) || '';
  }

  function fmtDur(ms) {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  function fmtSize(n) {
    if (!Number.isFinite(n)) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return Math.round(n / 1024) + ' kB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function kindOf(mime) {
    const m = String(mime || '');
    if (m.startsWith('image/')) return 'image';
    if (m.startsWith('video/')) return 'video';
    if (m.startsWith('audio/')) return 'audio';
    return 'file';
  }

  const KIND_ICON = { audio: '🎤', video: '🎥', image: '🖼', file: '📎' };

  // Live speech-to-text via the browser's built-in recognizer (Chrome, Edge,
  // Safari). onUpdate(finalText, interimText) fires as words arrive. Chrome ends
  // a "continuous" session on its own after a pause, so we restart it until
  // stop() is called. Returns null where the API doesn't exist (Firefox).
  function createDictation(onUpdate, onFatal) {
    if (!SpeechRec) return null;
    let active = false;
    let finals = '';
    let rec = null;
    let endWaiter = null;

    function boot() {
      rec = new SpeechRec();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = CONFIG.lang;
      rec.onresult = (e) => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          const t = (r[0] && r[0].transcript) || '';
          if (r.isFinal) finals = (finals ? finals.replace(/\s*$/, ' ') : '') + t.trim();
          else interim += t;
        }
        onUpdate(finals, interim.trim());
      };
      rec.onerror = (e) => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'audio-capture') {
          active = false;
          if (onFatal) onFatal(e.error);
        }
      };
      rec.onend = () => {
        if (active) {
          try { rec.start(); } catch { setTimeout(() => active && boot(), 250); }
          return;
        }
        if (endWaiter) { endWaiter(); endWaiter = null; }
      };
      try { rec.start(); } catch (err) { if (onFatal) onFatal(String(err && err.message || err)); }
    }

    return {
      start() { active = true; boot(); },
      // Resolves once the recognizer has flushed its last final result.
      stop() {
        active = false;
        return new Promise((resolve) => {
          const done = () => { onUpdate(finals, ''); resolve(finals); };
          if (!rec) return done();
          endWaiter = done;
          setTimeout(() => { if (endWaiter) { endWaiter = null; done(); } }, 1500);
          try { rec.stop(); } catch { endWaiter = null; done(); }
        });
      },
      get text() { return finals; },
    };
  }

  // Record a MediaStream to a Blob. stop() resolves { blob, durationMs, mime }.
  function recordStream(stream, mimeList, bitrate) {
    const mime = pickMime(mimeList);
    const opts = {};
    if (mime) opts.mimeType = mime;
    if (bitrate) opts.videoBitsPerSecond = bitrate;
    const mr = new MediaRecorder(stream, opts);
    const chunks = [];
    mr.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    const started = Date.now();
    mr.start(1000);
    return {
      started,
      stop() {
        return new Promise((resolve) => {
          const finish = () => {
            const type = (mr.mimeType || mime || '').split(';')[0] || 'application/octet-stream';
            resolve({ blob: new Blob(chunks, { type }), durationMs: Date.now() - started, mime: type });
          };
          if (mr.state === 'inactive') return finish();
          mr.onstop = finish;
          try { mr.stop(); } catch { finish(); }
        });
      },
    };
  }

  function stopTracks(...streams) {
    streams.forEach((s) => s && s.getTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } }));
  }

  // ---- drawing --------------------------------------------------------------
  // Shapes are stored in PAGE coordinates (CSS px) so they line up with the
  // full-page screenshot no matter where the page was scrolled while drawing.
  const DRAW_COLORS = ['#e11d48', '#f59e0b', '#2563eb', '#16a34a', '#111111'];

  function drawShapes(ctx, shapes, ox, oy) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of shapes) {
      ctx.strokeStyle = s.color;
      ctx.fillStyle = s.color;
      ctx.lineWidth = s.width || 4;
      if (s.type === 'pen') {
        const pts = s.points || [];
        if (!pts.length) continue;
        ctx.beginPath();
        ctx.moveTo(pts[0][0] - ox, pts[0][1] - oy);
        if (pts.length === 1) ctx.lineTo(pts[0][0] - ox + 0.1, pts[0][1] - oy + 0.1);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0] - ox, pts[i][1] - oy);
        ctx.stroke();
      } else if (s.type === 'rect') {
        ctx.strokeRect(
          Math.min(s.x1, s.x2) - ox, Math.min(s.y1, s.y2) - oy,
          Math.abs(s.x2 - s.x1), Math.abs(s.y2 - s.y1)
        );
      } else if (s.type === 'arrow') {
        const x1 = s.x1 - ox, y1 = s.y1 - oy, x2 = s.x2 - ox, y2 = s.y2 - oy;
        const a = Math.atan2(y2 - y1, x2 - x1);
        const head = 14 + ctx.lineWidth * 2;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - head * Math.cos(a - 0.45), y2 - head * Math.sin(a - 0.45));
        ctx.lineTo(x2 - head * Math.cos(a + 0.45), y2 - head * Math.sin(a + 0.45));
        ctx.closePath();
        ctx.fill();
      } else if (s.type === 'text') {
        ctx.font = `700 ${s.size || 20}px system-ui, sans-serif`;
        ctx.textBaseline = 'top';
        ctx.lineWidth = 4;
        ctx.strokeStyle = '#fff';
        ctx.strokeText(s.text, s.x - ox, s.y - oy);
        ctx.fillText(s.text, s.x - ox, s.y - oy);
      }
    }
    ctx.restore();
  }

  // Full-screen draw mode. Resolves with the new shapes array (Done) or null
  // (Cancel / Esc). Rendered as a modal <dialog> so it sits above everything,
  // app modals included. The wheel still scrolls the page underneath, and
  // shapes stay glued to the content because they're kept in page coordinates.
  function openDrawMode(initial, pin) {
    return new Promise((resolve) => {
      const shapes = initial.slice();
      let tool = 'pen';
      let color = DRAW_COLORS[0];
      let current = null;

      const dlg = document.createElement('dialog');
      dlg.className = 'wf-draw' + (shell ? ' wf-in-shell' : '');
      dlg.setAttribute('data-html2canvas-ignore', 'true');
      dlg.innerHTML = `
        <canvas></canvas>
        <div class="wf-draw-bar">
          <button type="button" data-tool="pen" title="Pen (P)">✏️</button>
          <button type="button" data-tool="arrow" title="Arrow (A)">↗</button>
          <button type="button" data-tool="rect" title="Box (B)">▭</button>
          <button type="button" data-tool="text" title="Text (T)">T</button>
          <span class="wf-draw-sep"></span>
          ${DRAW_COLORS.map((c) => `<button type="button" class="wf-swatch" data-color="${c}" style="--c:${c}" title="${c}"></button>`).join('')}
          <span class="wf-draw-sep"></span>
          <button type="button" data-act="undo" title="Undo (⌘Z)">↶</button>
          <button type="button" data-act="clear" title="Clear all">🗑</button>
          <span class="wf-draw-sep"></span>
          <button type="button" data-act="cancel" class="wf-draw-cancel">Cancel</button>
          <button type="button" data-act="done" class="wf-draw-done">Done</button>
        </div>
        <div class="wf-draw-tip">Draw on the page · scroll works · Esc to cancel</div>`;
      document.body.appendChild(dlg);
      isolate(dlg);
      try { dlg.showModal(); } catch { dlg.show && dlg.show(); }

      const canvas = dlg.querySelector('canvas');
      const ctx = canvas.getContext('2d');
      const dpr = window.devicePixelRatio || 1;

      function size() {
        canvas.width = Math.round(window.innerWidth * dpr);
        canvas.height = Math.round(window.innerHeight * dpr);
        canvas.style.width = window.innerWidth + 'px';
        canvas.style.height = window.innerHeight + 'px';
        redraw();
      }

      function redraw() {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
        const all = current ? shapes.concat([current]) : shapes;
        drawShapes(ctx, all, window.scrollX, window.scrollY);
        if (pin) {
          // Ghost of the feedback pin so you can see which spot you're annotating.
          const x = pin.x - window.scrollX, y = pin.y - window.scrollY;
          ctx.beginPath();
          ctx.arc(x, y, 13, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(225,29,72,.85)';
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = '#fff';
          ctx.stroke();
          ctx.fillStyle = '#fff';
          ctx.font = '700 13px system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(pin.number), x, y);
          ctx.textAlign = 'start';
        }
      }

      function syncBar() {
        dlg.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
        dlg.querySelectorAll('[data-color]').forEach((b) => b.classList.toggle('on', b.dataset.color === color));
        canvas.style.cursor = tool === 'text' ? 'text' : 'crosshair';
      }

      const pageXY = (e) => [e.clientX + window.scrollX, e.clientY + window.scrollY];

      function placeText(e) {
        const input = document.createElement('input');
        input.className = 'wf-draw-text';
        input.placeholder = 'Type, then Enter';
        input.style.left = e.clientX + 'px';
        input.style.top = e.clientY + 'px';
        input.style.color = color;
        const [px, py] = pageXY(e);
        dlg.appendChild(input);
        requestAnimationFrame(() => input.focus());
        let committed = false;
        const commit = () => {
          if (committed) return;
          committed = true;
          const t = input.value.trim();
          if (t) shapes.push({ type: 'text', color, x: px, y: py, text: t, size: 20 });
          input.remove();
          redraw();
        };
        input.addEventListener('keydown', (k) => {
          k.stopPropagation();
          if (k.key === 'Enter') { k.preventDefault(); commit(); }
          if (k.key === 'Escape') { k.preventDefault(); committed = true; input.remove(); }
        });
        input.addEventListener('blur', commit);
      }

      canvas.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        if (tool === 'text') { e.preventDefault(); placeText(e); return; }
        const [x, y] = pageXY(e);
        current =
          tool === 'pen'
            ? { type: 'pen', color, width: 4, points: [[x, y]] }
            : { type: tool, color, width: 4, x1: x, y1: y, x2: x, y2: y };
        try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        redraw();
      });
      canvas.addEventListener('pointermove', (e) => {
        if (!current) return;
        const [x, y] = pageXY(e);
        if (current.type === 'pen') current.points.push([x, y]);
        else { current.x2 = x; current.y2 = y; }
        redraw();
      });
      const endStroke = () => {
        if (!current) return;
        const tiny = current.type !== 'pen' && Math.hypot(current.x2 - current.x1, current.y2 - current.y1) < 4;
        if (!tiny) shapes.push(current);
        current = null;
        redraw();
      };
      canvas.addEventListener('pointerup', endStroke);
      canvas.addEventListener('pointercancel', endStroke);

      // The page under a modal dialog is inert, so scroll it ourselves.
      dlg.addEventListener('wheel', (e) => { e.preventDefault(); window.scrollBy(e.deltaX, e.deltaY); }, { passive: false });
      const onScroll = () => redraw();
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', size);

      function finish(result) {
        window.removeEventListener('scroll', onScroll, true);
        window.removeEventListener('resize', size);
        try { dlg.close(); } catch { /* ignore */ }
        dlg.remove();
        drawBusy = false;
        resolve(result);
      }

      dlg.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        if (b.dataset.tool) tool = b.dataset.tool;
        if (b.dataset.color) color = b.dataset.color;
        if (b.dataset.act === 'undo') shapes.pop();
        if (b.dataset.act === 'clear') shapes.length = 0;
        if (b.dataset.act === 'cancel') return finish(null);
        if (b.dataset.act === 'done') return finish(shapes);
        syncBar();
        redraw();
      });
      dlg.addEventListener('keydown', (e) => {
        if (e.target.tagName === 'INPUT') return;
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); shapes.pop(); redraw(); }
        const map = { p: 'pen', a: 'arrow', b: 'rect', t: 'text' };
        if (!e.metaKey && !e.ctrlKey && map[e.key.toLowerCase()]) { tool = map[e.key.toLowerCase()]; syncBar(); }
        if (e.key === 'Enter') finish(shapes);
      });
      dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); });

      drawBusy = true;
      syncBar();
      size();
    });
  }

  // ---- screen + webcam recording ---------------------------------------------
  // Loom-style: the tab (or any screen the user picks) is recorded with the
  // microphone, and a live webcam bubble floats on the page — so when the
  // current tab is shared (the default we ask for) the bubble is in the video.
  // The bubble is draggable. Speech is transcribed live into the composer.
  async function startScreenRecording(onTranscript) {
    // getDisplayMedia must be the FIRST await so it runs inside the click's
    // user activation.
    const display = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 30 },
      audio: false,
      preferCurrentTab: true,
      selfBrowserSurface: 'include',
      surfaceSwitching: 'exclude',
      systemAudio: 'exclude',
    });

    let cam = null;
    let mic = null;
    try {
      cam = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: { width: { ideal: 480 }, height: { ideal: 480 }, facingMode: 'user' },
      });
    } catch {
      try { mic = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { /* silent video */ }
    }
    const audioTracks = (cam || mic) ? (cam || mic).getAudioTracks() : [];
    const mixed = new MediaStream([...display.getVideoTracks(), ...audioTracks]);
    const rec = recordStream(
      mixed,
      ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'],
      2000000
    );

    // Webcam bubble (on the page, so tab capture records it).
    let bubble = null;
    if (cam && cam.getVideoTracks().length) {
      bubble = document.createElement('div');
      bubble.className = 'wf-cam';
      bubble.setAttribute('data-html2canvas-ignore', 'true');
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.autoplay = true;
      v.srcObject = new MediaStream(cam.getVideoTracks());
      bubble.appendChild(v);
      document.body.appendChild(bubble);
      v.play().catch(() => {});
      makeFloatingDraggable(bubble);
    }

    // Floating control bar.
    const bar = document.createElement('div');
    bar.className = 'wf-recbar';
    bar.setAttribute('data-html2canvas-ignore', 'true');
    bar.innerHTML = `<span class="wf-dot"></span><b class="wf-rec-time">0:00</b>
      <span class="wf-rec-live">${SpeechRec ? 'Listening…' : 'Recording'}</span>
      <button type="button" class="wf-rec-stop">■ Stop</button>
      <button type="button" class="wf-rec-discard" title="Discard recording">✕</button>`;
    document.body.appendChild(bar);
    isolate(bar);
    const live = bar.querySelector('.wf-rec-live');

    const dict = createDictation((fin, interim) => {
      const t = (fin + (interim ? ' ' + interim : '')).trim();
      if (t) live.textContent = t.length > 70 ? '…' + t.slice(-70) : t;
      onTranscript(fin, interim);
    });
    if (dict) dict.start();

    const timeEl = bar.querySelector('.wf-rec-time');
    const stopBtn = bar.querySelector('.wf-rec-stop');
    const tick = setInterval(() => {
      const ms = Date.now() - rec.started;
      timeEl.textContent = fmtDur(ms);
      if (ms >= CONFIG.maxRecordSeconds * 1000) stopBtn.click();
    }, 250);

    return new Promise((resolve) => {
      let ended = false;
      async function end(keep) {
        if (ended) return;
        ended = true;
        clearInterval(tick);
        const transcript = dict ? await dict.stop() : '';
        const out = await rec.stop();
        stopTracks(display, cam, mic);
        bar.remove();
        if (bubble) bubble.remove();
        resolve(keep ? { ...out, transcript } : null);
      }
      stopBtn.addEventListener('click', () => end(true));
      bar.querySelector('.wf-rec-discard').addEventListener('click', () => end(false));
      // The browser's own "Stop sharing" button ends the display track.
      display.getVideoTracks().forEach((t) => t.addEventListener('ended', () => end(true)));
    });
  }

  function makeFloatingDraggable(el) {
    let sx = 0, sy = 0, ox = 0, oy = 0, on = false;
    el.addEventListener('pointerdown', (e) => {
      on = true;
      const r = el.getBoundingClientRect();
      ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
      el.style.left = ox + 'px'; el.style.top = oy + 'px';
      el.style.right = 'auto'; el.style.bottom = 'auto';
      try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      e.preventDefault();
      e.stopPropagation();
    });
    el.addEventListener('pointermove', (e) => {
      if (!on) return;
      el.style.left = Math.max(0, Math.min(window.innerWidth - el.offsetWidth, ox + e.clientX - sx)) + 'px';
      el.style.top = Math.max(0, Math.min(window.innerHeight - el.offsetHeight, oy + e.clientY - sy)) + 'px';
    });
    const up = () => { on = false; };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  // ---- uploads --------------------------------------------------------------
  // Raw body (no base64), metadata in a header. XHR rather than fetch so large
  // recordings can report upload progress.
  function uploadAttachment(feedbackId, att, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', CONFIG.server + '/feedback/' + feedbackId + '/attachments');
      if (CONFIG.token) xhr.setRequestHeader('X-Feedback-Token', CONFIG.token);
      xhr.setRequestHeader('Content-Type', att.blob.type || 'application/octet-stream');
      // Headers have size limits (nginx: 8kB a line) — keep the meta small. The
      // full transcript is in the feedback text anyway.
      let transcript = att.transcript || '';
      let meta = '';
      for (;;) {
        meta = encodeURIComponent(JSON.stringify({
          kind: att.kind, name: att.name, transcript, durationMs: att.durationMs || null,
        }));
        if (meta.length <= 6000 || !transcript) break;
        transcript = transcript.slice(0, Math.floor(transcript.length * 0.7)) + '…';
      }
      xhr.setRequestHeader('X-Attachment-Meta', meta);
      xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
      xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error('HTTP ' + xhr.status)));
      xhr.onerror = () => reject(new Error('network error'));
      xhr.send(att.blob);
    });
  }

  // Served URL for a stored attachment/screenshot. <audio>/<video>/<img> can't
  // send our header, so the token (if any) goes on the query string.
  function mediaUrl(relPath) {
    return CONFIG.server + '/' + String(relPath).replace(/^\/+/, '') +
      (CONFIG.token ? '?token=' + encodeURIComponent(CONFIG.token) : '');
  }

  // Read-only list of an item's media, for the pin popup.
  function mediaListHtml(f) {
    const bits = [];
    (f.attachments || []).forEach((a) => {
      const url = escapeHtml(mediaUrl(a.path));
      const label = `${KIND_ICON[a.kind] || '📎'} ${escapeHtml(a.name || a.kind)}` +
        `<small>${[a.duration_ms ? fmtDur(a.duration_ms) : '', fmtSize(a.size)].filter(Boolean).join(' · ')}</small>`;
      let player = '';
      if (a.kind === 'audio') player = `<audio controls preload="metadata" src="${url}"></audio>`;
      else if (a.kind === 'video') player = `<video controls preload="metadata" src="${url}"></video>`;
      else if (a.kind === 'image') player = `<a href="${url}" target="_blank" rel="noopener"><img src="${url}" alt=""></a>`;
      bits.push(`<div class="wf-media"><a class="wf-media-name" href="${url}" target="_blank" rel="noopener">${label}</a>${player}${
        a.transcript && a.kind !== 'image' ? `<div class="wf-transcript">“${escapeHtml(a.transcript)}”</div>` : ''
      }</div>`);
    });
    if (f.screenshot) {
      bits.push(`<div class="wf-media"><a class="wf-media-name" href="${escapeHtml(mediaUrl(f.screenshot))}" target="_blank" rel="noopener">📷 Screenshot${f.has_drawing ? ' (with drawing)' : ''}</a></div>`);
    }
    return bits.length ? `<div class="wf-medias">${bits.join('')}</div>` : '';
  }

  function mediaBadges(f) {
    const counts = {};
    (f.attachments || []).forEach((a) => { counts[a.kind] = (counts[a.kind] || 0) + 1; });
    const out = Object.keys(counts).map((k) => (KIND_ICON[k] || '📎') + (counts[k] > 1 ? counts[k] : ''));
    if (f.has_drawing) out.push('✏️');
    return out.join(' ');
  }


  // ---- comment popover ----------------------------------------------------
  let openPop = null;

  function closePop() {
    if (openPop) {
      (openPop._cleanup || []).forEach((fn) => { try { fn(); } catch { /* ignore */ } });
      openPop._suspended = false;
      try {
        if (openPop.open && typeof openPop.close === 'function') openPop.close();
      } catch { /* not a dialog / already closed */ }
      openPop.remove();
      openPop = null;
    }
  }

  // Stop interactions inside our dialog from reaching the host app's
  // document-level handlers (click-outside-to-close, focus guards, etc.). Without
  // this, an app modal/sidebar can swallow clicks on our Submit/Save buttons.
  function isolate(el) {
    ['pointerdown', 'mousedown', 'click', 'touchstart', 'keydown', 'keyup'].forEach((t) =>
      el.addEventListener(t, (e) => e.stopPropagation())
    );
  }

  // Append a <dialog>, put it in the top layer (above any app modal/sidebar),
  // isolate its events, and wire native close cleanup.
  function showDialog(pop) {
    document.body.appendChild(pop);
    openPop = pop;
    if (typeof pop.showModal === 'function') {
      try { pop.showModal(); } catch { pop.show && pop.show(); }
    } else if (typeof pop.show === 'function') {
      pop.show();
    }
    isolate(pop);
    pop.addEventListener('close', () => {
      // A composer hidden while drawing/recording is closed on purpose — keep it.
      if (pop._suspended) return;
      if (openPop === pop) {
        (pop._cleanup || []).forEach((fn) => { try { fn(); } catch { /* ignore */ } });
        pop.remove();
        openPop = null;
      }
    });
  }

  function openComment(ev) {
    closePop();
    const pageX = ev.pageX;
    const pageY = ev.pageY;
    const targetEl = ev.target;
    const selector = cssSelector(targetEl);
    const elementText = (targetEl.textContent || '').trim().slice(0, 120);
    const number = count + 1;

    // Everything beyond the text: a drawing (shapes, burned into the screenshot)
    // and files to upload once the feedback row exists.
    const draft = { shapes: [], atts: [] };
    let voice = null; // { dict, rec, stream, base } while the mic is live

    // A native <dialog> opened with showModal() sits in the browser top layer, so
    // it renders above any app modal/sidebar and makes the rest of the page inert —
    // which is what stops a focus-trap library from stealing focus from our input.
    const pop = document.createElement('dialog');
    pop.className = 'wf-pop wf-composer';
    pop.setAttribute('data-html2canvas-ignore', 'true');
    pop.innerHTML = `
      <header><span>Feedback #${number}</span><span style="cursor:pointer" data-wf-x>✕</span></header>
      <textarea placeholder="Type here — or tap 🎤 Speak and just talk." autofocus></textarea>
      <div class="wf-tools">
        <button type="button" class="wf-tool" data-t="voice" title="Speak — your words are typed for you">🎤 <span>Speak</span></button>
        <button type="button" class="wf-tool" data-t="draw" title="Draw on the page">✏️ <span>Draw</span></button>
        <button type="button" class="wf-tool" data-t="record" title="Record your screen + webcam while you talk">🎥 <span>Record</span></button>
        <button type="button" class="wf-tool" data-t="attach" title="Attach images or files (you can also paste or drop them here)">📎 <span>Attach</span></button>
        <input type="file" multiple hidden>
      </div>
      <div class="wf-atts"></div>
      <footer>
        <span class="wf-status"></span>
        <span class="wf-spacer"></span>
        <button class="wf-cancel" type="button">Cancel</button>
        <button class="wf-submit" type="button">Submit</button>
      </footer>`;
    showDialog(pop);
    const clientX = ev.clientX;
    const clientY = ev.clientY;
    function place() {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const w = pop.offsetWidth || 340;
      const h = pop.offsetHeight || 260;
      pop.style.left = Math.max(8, Math.min(clientX, vw - w - 8)) + 'px';
      pop.style.top = Math.max(8, Math.min(clientY + 8, vh - h - 8)) + 'px';
    }
    place();

    const textarea = pop.querySelector('textarea');
    const submitBtn = pop.querySelector('.wf-submit');
    const statusEl = pop.querySelector('.wf-status');
    const voiceBtn = pop.querySelector('[data-t="voice"]');
    const fileInput = pop.querySelector('input[type=file]');
    const attsEl = pop.querySelector('.wf-atts');
    const objectUrls = [];
    pop._cleanup = [
      () => objectUrls.forEach((u) => URL.revokeObjectURL(u)),
      () => { if (voice) { stopTracks(voice.stream); try { voice.dict && voice.dict.stop(); } catch { /* ignore */ } } },
    ];
    // Focus after the dialog is in the top layer (next frame, so autofocus + inert
    // have settled and no app handler can pull focus back out).
    requestAnimationFrame(() => textarea.focus());

    pop.querySelector('[data-wf-x]').onclick = closePop;
    pop.querySelector('.wf-cancel').onclick = closePop;

    // Hide the composer while drawing/recording without destroying it.
    function suspend() {
      pop._suspended = true;
      try { pop.close(); } catch { /* ignore */ }
    }
    function resume() {
      try { pop.showModal(); } catch { pop.show && pop.show(); }
      pop._suspended = false;
      place();
      requestAnimationFrame(() => textarea.focus());
    }

    function say(msg) { statusEl.textContent = msg || ''; }

    // Write dictated words after whatever was already typed.
    function writeDictation(base, fin, interim) {
      const spoken = (fin + (interim ? ' ' + interim : '')).trim();
      textarea.value = base ? (spoken ? base.replace(/\s*$/, ' ') + spoken : base) : spoken;
      textarea.scrollTop = textarea.scrollHeight;
    }

    function addAtt(att) {
      const limit = CONFIG.maxUploadMB * 1024 * 1024;
      if (att.blob.size > limit) {
        toast(`${att.name} is ${fmtSize(att.blob.size)} — over the ${CONFIG.maxUploadMB} MB limit`);
        return;
      }
      att.url = URL.createObjectURL(att.blob);
      objectUrls.push(att.url);
      draft.atts.push(att);
      renderDraft();
    }

    function addFiles(files) {
      Array.from(files || []).forEach((f) =>
        addAtt({ kind: kindOf(f.type), name: f.name || 'pasted-image.png', blob: f })
      );
    }

    function renderDraft() {
      const rows = [];
      if (draft.shapes.length) {
        rows.push(`<div class="wf-att" data-i="draw"><span class="wf-att-ic">✏️</span>
          <span class="wf-att-name">Drawing <small>${draft.shapes.length} mark${draft.shapes.length > 1 ? 's' : ''} · goes on the screenshot</small></span>
          <button type="button" data-a="edit-draw" title="Edit drawing">✎</button>
          <button type="button" data-a="rm-draw" title="Remove drawing">✕</button></div>`);
      }
      draft.atts.forEach((a, i) => {
        const sub = [a.durationMs ? fmtDur(a.durationMs) : '', fmtSize(a.blob.size)].filter(Boolean).join(' · ');
        const canPreview = a.kind === 'audio' || a.kind === 'video' || a.kind === 'image';
        rows.push(`<div class="wf-att" data-i="${i}"><span class="wf-att-ic">${KIND_ICON[a.kind] || '📎'}</span>
          <span class="wf-att-name">${escapeHtml(a.name)} <small>${sub}</small></span>
          ${canPreview ? `<button type="button" data-a="preview" title="Preview">▶</button>` : ''}
          <button type="button" data-a="rm" title="Remove">✕</button></div>
          <div class="wf-preview" data-p="${i}" hidden></div>`);
      });
      attsEl.innerHTML = rows.join('');
      place();
    }

    attsEl.addEventListener('click', async (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const row = b.closest('.wf-att');
      const i = row.dataset.i;
      if (b.dataset.a === 'rm-draw') { draft.shapes = []; renderDraft(); }
      if (b.dataset.a === 'edit-draw') await doDraw();
      if (b.dataset.a === 'rm') { draft.atts.splice(Number(i), 1); renderDraft(); }
      if (b.dataset.a === 'preview') {
        const a = draft.atts[Number(i)];
        const box = attsEl.querySelector(`[data-p="${i}"]`);
        if (!box.hidden) { box.hidden = true; box.innerHTML = ''; place(); return; }
        box.innerHTML =
          a.kind === 'audio' ? `<audio controls src="${a.url}"></audio>`
          : a.kind === 'video' ? `<video controls src="${a.url}"></video>`
          : `<img src="${a.url}" alt="">`;
        box.hidden = false;
        place();
        const m = box.querySelector('audio,video');
        if (m) m.play().catch(() => {});
      }
    });

    // ---- 🎤 Speak: live transcript into the textbox + keep the audio ----
    async function startVoice() {
      if (!hasMedia && !SpeechRec) { toast('This browser can’t record audio'); return; }
      const base = textarea.value;
      let stream = null;
      let rec = null;
      try {
        if (hasMedia) {
          stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
          rec = recordStream(stream, ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg']);
        }
      } catch (err) {
        toast('Microphone blocked — allow mic access for this site');
        console.warn('[web-feedback] mic failed:', err);
        return;
      }
      const dict = createDictation(
        (fin, interim) => writeDictation(base, fin, interim),
        (why) => say(why === 'not-allowed' ? 'Speech-to-text blocked — audio still recording' : 'Speech-to-text unavailable — audio still recording')
      );
      if (dict) dict.start();
      else say('No live transcript in this browser — audio is saved');
      voice = { dict, rec, stream, base };
      textarea.readOnly = !!dict;
      voiceBtn.classList.add('wf-live');
      voiceBtn.innerHTML = '■ <span>Stop</span>';
      const t0 = Date.now();
      voice.timer = setInterval(() => say('● Listening ' + fmtDur(Date.now() - t0)), 250);
    }

    async function stopVoice() {
      if (!voice) return;
      const v = voice;
      voice = null;
      clearInterval(v.timer);
      say('Finishing…');
      const transcript = v.dict ? await v.dict.stop() : '';
      const out = v.rec ? await v.rec.stop() : null;
      stopTracks(v.stream);
      textarea.readOnly = false;
      voiceBtn.classList.remove('wf-live');
      voiceBtn.innerHTML = '🎤 <span>Speak</span>';
      say('');
      if (out && out.blob.size) {
        const ext = out.mime.includes('mp4') ? 'm4a' : out.mime.includes('ogg') ? 'ogg' : 'webm';
        addAtt({ kind: 'audio', name: `voice-note-${draft.atts.length + 1}.${ext}`, blob: out.blob, durationMs: out.durationMs, transcript });
      }
      textarea.focus();
    }

    voiceBtn.onclick = () => (voice ? stopVoice() : startVoice());

    // ---- ✏️ Draw ----
    async function doDraw() {
      if (voice) await stopVoice();
      suspend();
      const shapes = await openDrawMode(draft.shapes, { x: pageX, y: pageY, number });
      if (shapes) draft.shapes = shapes;
      resume();
      renderDraft();
    }
    pop.querySelector('[data-t="draw"]').onclick = doDraw;

    // ---- 🎥 Record (screen + webcam bubble + live transcript) ----
    pop.querySelector('[data-t="record"]').onclick = async () => {
      if (!hasDisplay) { toast('Screen recording isn’t supported in this browser'); return; }
      if (voice) { toast('Stop the voice note first'); return; }
      const base = textarea.value;
      recordBusy = true;
      suspend();
      let result = null;
      try {
        result = await startScreenRecording((fin, interim) => writeDictation(base, fin, interim));
      } catch (err) {
        // Cancelled the share picker, or permission denied.
        if (!(err && err.name === 'NotAllowedError')) console.warn('[web-feedback] recording failed:', err);
        toast(err && err.name === 'NotAllowedError' ? 'Recording cancelled' : 'Could not start recording');
      }
      recordBusy = false;
      resume();
      if (result && result.blob.size) {
        const ext = result.mime.includes('mp4') ? 'mp4' : 'webm';
        addAtt({ kind: 'video', name: `screen-recording-${draft.atts.length + 1}.${ext}`, blob: result.blob, durationMs: result.durationMs, transcript: result.transcript });
      }
    };

    // ---- 📎 Attach / paste / drop ----
    pop.querySelector('[data-t="attach"]').onclick = () => fileInput.click();
    fileInput.addEventListener('change', () => { addFiles(fileInput.files); fileInput.value = ''; });
    pop.addEventListener('paste', (e) => {
      const files = e.clipboardData && e.clipboardData.files;
      if (files && files.length) { e.preventDefault(); addFiles(files); }
    });
    pop.addEventListener('dragover', (e) => { e.preventDefault(); pop.classList.add('wf-drop'); });
    pop.addEventListener('dragleave', () => pop.classList.remove('wf-drop'));
    pop.addEventListener('drop', (e) => {
      e.preventDefault();
      pop.classList.remove('wf-drop');
      addFiles(e.dataTransfer && e.dataTransfer.files);
    });

    const MEDIA_LABEL = { audio: 'voice note', video: 'screen recording', image: 'image', file: 'file' };

    async function submit() {
      if (voice) await stopVoice();
      const text = textarea.value.trim();
      const hasDrawing = draft.shapes.length > 0;
      if (!text && !draft.atts.length && !hasDrawing) {
        say('Type, speak, draw or attach something');
        textarea.focus();
        return;
      }
      const media = Array.from(new Set(draft.atts.map((a) => MEDIA_LABEL[a.kind] || a.kind)));
      if (hasDrawing) media.push('drawing');

      submitBtn.disabled = true;
      submitBtn.textContent = 'Saving…';

      // Hide the popover before capture so it isn't in the screenshot.
      pop.style.visibility = 'hidden';
      const shot = await capture(pageX, pageY, number, draft.shapes);
      pop.style.visibility = 'visible';
      if (shot.error) {
        console.warn('[web-feedback] screenshot capture failed:', shot.error);
        // Don't lose the drawing just because the page capture failed.
        if (hasDrawing) {
          const blob = await drawingOnlyPng(draft.shapes);
          if (blob) draft.atts.push({ kind: 'image', name: 'drawing.png', blob });
        }
      }

      let saved;
      try {
        const res = await api('/feedback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            project: CONFIG.project,
            url: location.href,
            text,
            media,
            hasDrawing,
            selector,
            elementText,
            pageX,
            pageY,
            viewportX: pageX - window.scrollX,
            viewportY: pageY - window.scrollY,
            viewportW: window.innerWidth,
            viewportH: window.innerHeight,
            screenshot: shot.dataUrl,
            captureError: shot.error,
            consoleLogs: consoleBuf.slice(),
            networkLogs: networkBuf.slice(),
          }),
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        saved = await res.json();
      } catch (err) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Retry';
        toast('Could not reach collector on ' + CONFIG.server);
        console.warn('[web-feedback] submit failed:', err);
        return;
      }

      // The row exists — now the files. A failed upload doesn't undo the note.
      let failed = 0;
      for (let i = 0; i < draft.atts.length; i++) {
        const a = draft.atts[i];
        const label = `Uploading ${i + 1}/${draft.atts.length}`;
        submitBtn.textContent = label + '…';
        try {
          await uploadAttachment(saved.id, a, (p) => { submitBtn.textContent = `${label} · ${Math.round(p * 100)}%`; });
        } catch (err) {
          failed++;
          console.warn('[web-feedback] attachment upload failed:', a.name, err);
        }
      }

      count = saved.number;
      placeMarker({ id: saved.id, number: saved.number, text: text || '(' + media.join(', ') + ')', x: pageX, y: pageY, status: 'open' });
      refresh(); // re-sync the counts and the panel list with the new item
      toast(
        failed
          ? `Feedback #${saved.number} saved, but ${failed} attachment(s) failed to upload`
          : shot.error
            ? `Feedback #${saved.number} saved (no screenshot — see console)`
            : `Feedback #${saved.number} saved`
      );
      closePop();
    }

    submitBtn.onclick = submit;
    textarea.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') submit();
      if (e.key === 'Escape') closePop();
    });
  }

  // Fallback when the page capture fails: the drawing alone, viewport-sized,
  // on white, so the annotation isn't lost.
  function drawingOnlyPng(shapes) {
    try {
      const c = document.createElement('canvas');
      c.width = window.innerWidth;
      c.height = window.innerHeight;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
      drawShapes(ctx, shapes, window.scrollX, window.scrollY);
      return new Promise((r) => c.toBlob((b) => r(b), 'image/png'));
    } catch { return Promise.resolve(null); }
  }

  // ---- walkthroughs ----------------------------------------------------------
  // The recorder runs in its own tab. It is opened as a blank window from this
  // page, so it has this page's origin: the app inside its frame is same-origin
  // and first-party, which keeps logins (cookies, localStorage) working. The
  // recorder's code is loaded from the collector into that window.
  function openWalkthrough() {
    const w = window.open('', '_blank');
    if (!w) { toast('Allow pop-ups for this site to start a walkthrough'); return; }
    try {
      const d = w.document;
      d.open();
      d.write('<!DOCTYPE html><html><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>Walkthrough · ' + escapeHtml(CONFIG.project) + '</title></head><body></body></html>');
      d.close();
      w.__WF_SHELL_CONFIG = {
        server: CONFIG.server,
        token: CONFIG.token,
        project: CONFIG.project,
        lang: CONFIG.lang,
        startUrl: location.href,
        widgetSrc: currentScript ? currentScript.src : CONFIG.server + '/feedback-widget.js',
        maxSeconds: CONFIG.maxWalkthroughSeconds,
      };
      const sc = d.createElement('script');
      sc.src = CONFIG.server + '/walkthrough-recorder.js';
      sc.onerror = () => { try { d.body.textContent = 'Could not load the recorder from ' + CONFIG.server; } catch { /* closed */ } };
      d.head.appendChild(sc);
    } catch (err) {
      console.warn('[web-feedback] could not open the walkthrough recorder:', err);
      toast('Could not open the walkthrough recorder');
    }
  }

  // The recorder tells the page that opened it when a walkthrough is saved.
  window.addEventListener('message', (e) => {
    if (e.origin === location.origin && e.data && e.data.wf === 'walkthrough-saved') refresh();
  });

  // --- child mode (this page is inside the recorder's frame) ---

  function readyInShell() {
    document.body.appendChild(liveLayer);
    // The recorder looks this up on our window whenever it needs us, so a full
    // page load inside its frame just means a fresh one.
    window.__wfChild = { draw: shellDraw, showPins: renderLivePins };
    try { shell.childReady(window.__wfChild); } catch { /* recorder gone */ }
    shellNav();
    // Pasting files anywhere (outside a text field) adds them to the walkthrough.
    document.addEventListener('paste', (e) => {
      const files = e.clipboardData && e.clipboardData.files;
      if (!files || !files.length) return;
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA)$/.test(t.tagName))) return;
      e.preventDefault();
      shell.addFiles(Array.from(files));
    }, true);
  }

  function shellNav() {
    try { shell.nav(location.href, document.title); } catch { /* recorder gone */ }
    renderLivePins();
  }

  function renderLivePins() {
    liveLayer.replaceChildren();
    let pins = [];
    try { pins = shell.pinsFor(location.href) || []; } catch { /* recorder gone */ }
    for (const p of pins) {
      const m = document.createElement('div');
      m.className = 'wf-marker wf-live-pin';
      m.style.left = p.pageX + 'px';
      m.style.top = p.pageY + 'px';
      m.textContent = p.index;
      m.title = 'Walkthrough pin ' + p.index;
      liveLayer.appendChild(m);
    }
  }

  function dataUrlToBlob(dataUrl) {
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl || '');
    if (!m) return null;
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: m[1] });
  }

  // Shift+click while recording: no popup — log the spot, show a pin (it's in
  // the video), then screenshot the page in the background.
  async function shellPin(ev) {
    const targetEl = ev.target;
    const info = {
      url: location.href,
      selector: cssSelector(targetEl),
      elementText: (targetEl.textContent || '').trim().slice(0, 120),
      pageX: ev.pageX,
      pageY: ev.pageY,
      viewportX: ev.clientX,
      viewportY: ev.clientY,
      viewportW: window.innerWidth,
      viewportH: window.innerHeight,
      consoleLogs: consoleBuf.slice(),
      networkLogs: networkBuf.slice(),
    };
    let pin = null;
    try { pin = shell.pinStart(info); } catch { /* recorder gone */ }
    if (!pin) return; // not recording — the recorder says so itself
    renderLivePins();
    const shot = await capture(info.pageX, info.pageY, pin.index, null);
    try { shell.pinShot(pin.ref, shot.dataUrl ? dataUrlToBlob(shot.dataUrl) : null, shot.error); } catch { /* gone */ }
  }

  // ✏️ from the recorder's bar: draw on this page, then screenshot it with the
  // drawing burned in.
  async function shellDraw() {
    if (drawBusy) return null;
    const shapes = await openDrawMode([], null);
    if (!shapes || !shapes.length) return null;
    const de = document.documentElement;
    const shot = await capture(0, 0, null, shapes);
    return {
      shapes: shapes.length,
      url: location.href,
      blob: shot.dataUrl ? dataUrlToBlob(shot.dataUrl) : null,
      error: shot.error,
      pageW: de.scrollWidth,
    };
  }

  // --- viewing saved walkthroughs ---
  // A webm from MediaRecorder has no duration in its header, so the browser
  // can't seek it until it has read to the end. Jumping far ahead forces that.
  function seekable(video, startSec) {
    let fixed = false;
    video.addEventListener('loadedmetadata', function once() {
      video.removeEventListener('loadedmetadata', once);
      if (Number.isFinite(video.duration)) { video.currentTime = startSec || 0; fixed = true; return; }
      video.currentTime = 1e101;
      video.addEventListener('timeupdate', function back() {
        if (fixed) return;
        fixed = true;
        video.removeEventListener('timeupdate', back);
        video.currentTime = startSec || 0;
      });
    });
  }

  function sessionVideo(sessionId) {
    const wt = items.find((x) => x.id === sessionId);
    const v = wt && (wt.attachments || []).find((a) => a.kind === 'video');
    return { wt, v };
  }

  function walkthroughClipHtml(pin) {
    if (!pin.session_id) return '';
    const { wt, v } = sessionVideo(pin.session_id);
    const at = fmtDur(pin.t_ms);
    return `<div class="wf-medias"><div class="wf-media"><div class="wf-wt-from">🎬 From walkthrough${wt ? ' #' + wt.number : ''} at ${at}</div>${
      v ? `<video controls preload="metadata" data-wf-start="${Math.max(0, (pin.t_ms || 0) - 2000)}" src="${escapeHtml(mediaUrl(v.path))}"></video>` : ''
    }</div></div>`;
  }

  function openWalkthroughViewer(f) {
    closePop();
    const pins = items.filter((x) => x.session_id === f.id).sort((a, b) => (a.t_ms || 0) - (b.t_ms || 0));
    const v = (f.attachments || []).find((a) => a.kind === 'video');
    const pop = document.createElement('dialog');
    pop.className = 'wf-pop wf-viewer';
    pop.setAttribute('data-html2canvas-ignore', 'true');
    pop.innerHTML = `
      <header><span>🎬 Walkthrough #${f.number}</span><span style="cursor:pointer" data-wf-x>✕</span></header>
      <div class="wf-body-pad">
        ${v ? `<video controls preload="metadata" src="${escapeHtml(mediaUrl(v.path))}"></video>` : '<div class="wf-empty">No video was saved.</div>'}
        <div class="wf-wt-pins">${pins.map((p) => `
          <div class="wf-wt-pin${p.status === 'resolved' ? ' done' : ''}" data-t="${p.t_ms || 0}" data-id="${p.id}" data-url="${escapeHtml(p.url)}">
            <b>${fmtDur(p.t_ms)}</b><span>#${p.number} — ${escapeHtml(p.text)}</span>
          </div>`).join('') || '<div class="wf-empty">No pins — the whole recording is one note.</div>'}
        </div>
      </div>
      <footer><span class="wf-status">${escapeHtml(f.text)}</span><span class="wf-spacer"></span>
        <button class="wf-resolve" type="button">${f.status === 'resolved' ? 'Reopen' : 'Resolve all'}</button></footer>`;
    showDialog(pop);
    pop.style.left = Math.max(8, (window.innerWidth - pop.offsetWidth) / 2) + 'px';
    pop.style.top = Math.max(8, (window.innerHeight - pop.offsetHeight) / 2) + 'px';
    const video = pop.querySelector('video');
    if (video) seekable(video, 0);
    pop._cleanup = [() => { if (video) video.pause(); }];
    pop.querySelector('[data-wf-x]').onclick = closePop;
    pop.querySelectorAll('.wf-wt-pin').forEach((row) => {
      row.addEventListener('click', () => {
        if (video) { video.currentTime = Math.max(0, Number(row.dataset.t) / 1000 - 2); video.play().catch(() => {}); }
      });
      row.addEventListener('dblclick', () => { closePop(); goToItem(Number(row.dataset.id), row.dataset.url); });
    });
    pop.querySelector('.wf-resolve').onclick = async () => {
      const resolve = f.status !== 'resolved';
      try {
        // Resolving every pin resolves the walkthrough too.
        for (const p of pins) if ((p.status === 'resolved') !== resolve) await setStatus(p.id, resolve);
        if (!pins.length || f.status === (resolve ? 'open' : 'resolved')) await setStatus(f.id, resolve);
        toast(resolve ? 'Walkthrough resolved' : 'Walkthrough reopened');
        closePop();
      } catch (err) {
        toast('Update failed — is the collector running?');
        console.warn('[web-feedback] walkthrough status change failed:', err);
      }
    };
  }

  // ---- interaction --------------------------------------------------------
  const WF_UI = '.wf-pop, .wf-badge, .wf-marker, .wf-panel, .wf-draw, .wf-recbar, .wf-cam';

  function leaveFeedback(ev) {
    if (drawBusy || recordBusy) return;
    if (ev.target.closest(WF_UI)) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (shell) shellPin(ev);
    else openComment(ev);
  }

  // Browsers never fire `click` on a disabled button/input/select/textarea (or
  // anything inside one), only pointer events. So a Shift+click there is taken
  // from pointerdown + pointerup on the same control.
  function disabledControl(el) {
    const c = el && el.closest && el.closest('button, input, select, textarea');
    return c && c.matches(':disabled') ? c : null;
  }
  let disabledDown = null;
  let disabledUp = null;
  document.addEventListener('pointerdown', (ev) => {
    disabledDown = ev.shiftKey && ev.isPrimary && ev.button === 0 ? disabledControl(ev.target) : null;
  }, true);
  document.addEventListener('pointerup', (ev) => {
    const down = disabledDown;
    disabledDown = null;
    if (!down || !ev.shiftKey || disabledControl(ev.target) !== down) return;
    disabledUp = { x: ev.clientX, y: ev.clientY, at: ev.timeStamp };
    leaveFeedback(ev);
  }, true);

  document.addEventListener(
    'click',
    (ev) => {
      // Should a browser send the click after all, don't count it twice.
      const up = disabledUp;
      disabledUp = null;
      if (!ev.shiftKey) return;
      if (up && ev.timeStamp - up.at < 500 && Math.abs(ev.clientX - up.x) < 2 && Math.abs(ev.clientY - up.y) < 2) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      leaveFeedback(ev);
    },
    true
  );

  // Visual hint while Shift is held.
  const hint = document.createElement('div');
  hint.className = 'wf-hint';
  hint.setAttribute('data-html2canvas-ignore', 'true');
  hint.textContent = shell ? 'Click to drop a pin here' : 'Click anywhere to leave feedback';
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Shift' && document.body && !hint.parentNode) {
      document.body.appendChild(hint);
      requestAnimationFrame(() => (hint.style.opacity = '1'));
    }
  });
  document.addEventListener('keyup', (e) => {
    if (e.key === 'Shift') {
      hint.style.opacity = '0';
      setTimeout(() => hint.remove(), 200);
    }
  });

  console.info(
    shell
      ? `%c[web-feedback]%c inside a walkthrough recorder — Shift+click drops a pin.`
      : `%c[web-feedback]%c active — Shift+click to leave feedback (type, speak, draw, record or attach), ⏺ on the badge for a walkthrough. Collector: ${CONFIG.server}`,
    'background:#4338ca;color:#fff;padding:1px 5px;border-radius:3px',
    'color:inherit'
  );
})();
