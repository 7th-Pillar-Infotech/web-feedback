/*
 * web-feedback — walkthrough recorder
 * ------------------------------------
 * Loaded by the widget into a blank tab it opens (window.open('')), so this
 * tab has the app's own origin. The app is shown full-size in a same-origin
 * frame: logins keep working, and a full page load inside the frame doesn't
 * end the recording, because the recording belongs to this tab.
 *
 * While recording:
 *   - screen (this tab), mic and a draggable webcam bubble are recorded; the
 *     video is uploaded in fixed-size chunks as it goes (R2 multipart on the
 *     Worker), so a long walkthrough never has to fit in one request;
 *   - speech is transcribed live, each sentence stamped with its time;
 *   - Shift+click in the app drops a pin (the widget in the frame reports it
 *     and screenshots the page), ✏️ draws on the page, 📎 / paste / drop adds
 *     files, and page changes are logged — all against the same clock, which
 *     stops while paused, so times always match the video.
 * After ■ Finish: a review screen (video + timeline grouped by pin) where pins
 * and files can be removed and each pin's note edited, then Send saves one
 * walkthrough item plus one feedback item per pin (POST /walkthroughs).
 *
 * Config comes from window.__WF_SHELL_CONFIG, set by the widget.
 */
(function () {
  'use strict';

  const CFG = window.__WF_SHELL_CONFIG;
  if (!CFG || window.__WF_SHELL_API) return;

  const PART = 8 * 1024 * 1024; // R2 multipart: every part but the last the same size (≥5 MiB)
  const LEAD_MS = 3000;         // speech this long before a pin counts towards it
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition || null;

  // ---- state -----------------------------------------------------------------
  const S = {
    phase: 'idle',         // idle | starting | recording | paused | finishing | review | saving | saved
    useCam: true,
    display: null, cam: null, mic: null, mr: null, mime: '',
    clockBase: 0, runStart: 0,
    upload: null,          // { key, upload_id }
    partNo: 0, parts: [], pending: [], pendingSize: 0, queue: Promise.resolve(), uploadError: null,
    localChunks: [],
    video: null,           // { path, size, mime, name, durationMs } once complete
    durationMs: 0,
    transcript: [],        // { t, t1, text }
    events: [],            // { type, t, ... }
    pins: [],              // { ref, index, t, info, shot:{ path, error, promise } }
    files: [],             // { ref, t, kind, name, mime, size, blob, path, promise, error, drawing }
    seq: 0,
    lastNav: '',
    dict: null,
    tick: null,
  };

  const now = () => (S.phase === 'recording' ? S.clockBase + (performance.now() - S.runStart) : S.clockBase);
  const ref = (p) => p + (++S.seq);
  const live = () => S.phase === 'recording' || S.phase === 'paused';

  // ---- helpers ---------------------------------------------------------------
  function api(path, opts) {
    const o = Object.assign({}, opts);
    o.headers = Object.assign({}, o.headers);
    if (CFG.token) o.headers['X-Feedback-Token'] = CFG.token;
    return fetch(CFG.server + path, o);
  }
  async function apiJson(path, opts) {
    const r = await api(path, opts);
    let body = null;
    try { body = await r.json(); } catch { /* not JSON */ }
    if (!r.ok) throw new Error((body && body.error) || 'HTTP ' + r.status);
    return body;
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function retry(fn, tries) {
    let last;
    for (let i = 0; i < (tries || 4); i++) {
      try { return await fn(); } catch (e) { last = e; await sleep(800 * Math.pow(2, i)); }
    }
    throw last;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function clock(ms) {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }
  function shortUrl(u) {
    try { const x = new URL(u); return (x.pathname + x.search + x.hash) || '/'; } catch { return u || ''; }
  }
  function kindOf(mime) {
    const m = String(mime || '');
    if (m.startsWith('image/')) return 'image';
    if (m.startsWith('video/')) return 'video';
    if (m.startsWith('audio/')) return 'audio';
    return 'file';
  }
  function fmtSize(n) {
    if (!Number.isFinite(n)) return '';
    if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + ' kB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }
  function pickMime(list) {
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
    return list.find((m) => { try { return MediaRecorder.isTypeSupported(m); } catch { return false; } }) || '';
  }

  // Small files (screenshots, attachments) go up in one request.
  function rawUpload(blob, kind, name) {
    return retry(async () => {
      const r = await api('/uploads/raw', {
        method: 'POST',
        headers: {
          'Content-Type': blob.type || 'application/octet-stream',
          'X-Attachment-Meta': encodeURIComponent(JSON.stringify({ project: CFG.project, kind, name })),
        },
        body: blob,
      });
      let body = null;
      try { body = await r.json(); } catch { /* ignore */ }
      if (!r.ok) {
        const err = new Error((body && body.error) || 'HTTP ' + r.status);
        if (r.status === 413 || r.status === 401 || r.status === 501) { err.fatal = true; throw Object.assign(err, { stop: true }); }
        throw err;
      }
      return body;
    }, 3);
  }

  // ---- page ------------------------------------------------------------------
  const css = document.createElement('style');
  css.textContent = `
    html,body{margin:0;height:100%;overflow:hidden;background:#111}
    #wfw-app{position:fixed;inset:0;width:100%;height:100%;border:0;background:#fff}
    .wfw-bar{position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483646;
      display:flex;align-items:center;gap:8px;background:#18181b;color:#fff;border-radius:999px;
      padding:7px 8px 7px 14px;font:600 13px system-ui,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.35);
      max-width:calc(100vw - 24px);cursor:grab;user-select:none}
    .wfw-bar button{border:0;border-radius:999px;padding:7px 12px;font:700 12px system-ui,sans-serif;
      cursor:pointer;background:rgba(255,255,255,.14);color:#fff;white-space:nowrap}
    .wfw-bar button:hover{background:rgba(255,255,255,.26)}
    .wfw-bar button:disabled{opacity:.4;cursor:default}
    .wfw-bar .wfw-go{background:#ef4444}
    .wfw-bar .wfw-go:hover{background:#dc2626}
    .wfw-bar .wfw-finish{background:#fff;color:#18181b}
    .wfw-bar label{display:flex;align-items:center;gap:5px;font-weight:500;opacity:.9;cursor:pointer;white-space:nowrap}
    .wfw-dot{width:10px;height:10px;border-radius:50%;background:#ef4444;flex:none;animation:wfw-blink 1s steps(2,start) infinite}
    .wfw-paused .wfw-dot{animation:none;background:#f59e0b}
    @keyframes wfw-blink{to{visibility:hidden}}
    .wfw-time{font-variant-numeric:tabular-nums;min-width:38px}
    .wfw-live{font-weight:400;opacity:.85;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
      width:260px;max-width:30vw}
    .wfw-count{font-weight:500;opacity:.75;white-space:nowrap}
    .wfw-sep{width:1px;height:20px;background:rgba(255,255,255,.2);flex:none}
    .wfw-cam{position:fixed;left:20px;bottom:20px;width:168px;height:168px;border-radius:50%;overflow:hidden;
      z-index:2147483645;border:4px solid #fff;box-shadow:0 8px 24px rgba(0,0,0,.35);cursor:grab;background:#111;touch-action:none}
    .wfw-cam video{width:100%;height:100%;object-fit:cover;transform:scaleX(-1);pointer-events:none}
    .wfw-toast{position:fixed;left:50%;top:70px;transform:translateX(-50%);z-index:2147483647;background:#18181b;color:#fff;
      padding:9px 14px;border-radius:10px;font:13px system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.3);
      opacity:0;transition:opacity .2s;pointer-events:none;max-width:80vw;text-align:center}
    .wfw-toast.show{opacity:1}
    .wfw-drop{outline:3px dashed #7c3aed;outline-offset:-6px}
    .wfw-review{position:fixed;inset:0;z-index:2147483647;background:rgba(15,15,20,.72);display:flex;
      align-items:center;justify-content:center;font:14px/1.45 system-ui,sans-serif;color:#18181b}
    .wfw-card{background:#fff;border-radius:14px;width:min(1180px,calc(100vw - 32px));height:min(780px,calc(100vh - 32px));
      display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.4)}
    .wfw-card header{display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid #eee;font-weight:700;font-size:16px}
    .wfw-card header small{font-weight:500;color:#71717a;font-size:13px}
    .wfw-main{flex:1;display:flex;min-height:0}
    .wfw-left{flex:1.25;padding:16px;display:flex;flex-direction:column;gap:12px;min-width:0;border-right:1px solid #eee}
    .wfw-left video{width:100%;flex:1;min-height:0;background:#000;border-radius:8px}
    .wfw-left textarea{width:100%;box-sizing:border-box;border:1px solid #d4d4d8;border-radius:8px;padding:9px 11px;font:inherit;resize:vertical;min-height:56px}
    .wfw-right{flex:1;overflow:auto;padding:10px 16px 16px}
    .wfw-group{border:1px solid #ececf0;border-radius:10px;margin:10px 0;overflow:hidden}
    .wfw-ghead{display:flex;align-items:center;gap:8px;padding:9px 11px;background:#faf9ff;font-weight:600}
    .wfw-ghead .wfw-pinno{background:#7c3aed;color:#fff;border-radius:50%;width:22px;height:22px;display:inline-flex;
      align-items:center;justify-content:center;font-size:12px;flex:none}
    .wfw-ghead .wfw-where{font-weight:400;color:#71717a;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
    .wfw-gbody{padding:8px 11px;display:flex;flex-direction:column;gap:6px}
    .wfw-gbody textarea{width:100%;box-sizing:border-box;border:1px solid #d4d4d8;border-radius:8px;padding:7px 9px;font:inherit;font-size:13px;resize:vertical;min-height:52px}
    .wfw-row{display:flex;gap:8px;align-items:flex-start;font-size:13px}
    .wfw-row .wfw-t{color:#7c3aed;font-weight:600;font-variant-numeric:tabular-nums;cursor:pointer;min-width:34px}
    .wfw-row .wfw-said{color:#52525b}
    .wfw-row img{max-width:120px;max-height:70px;border-radius:4px;border:1px solid #eee;display:block}
    .wfw-x{margin-left:auto;border:0;background:none;color:#a1a1aa;cursor:pointer;font-size:14px;padding:0 2px}
    .wfw-x:hover{color:#e11d48}
    .wfw-shot{max-width:100%;max-height:120px;border-radius:6px;border:1px solid #eee;cursor:zoom-in}
    .wfw-card footer{display:flex;align-items:center;gap:10px;padding:12px 18px;border-top:1px solid #eee}
    .wfw-card footer .wfw-status{color:#52525b;font-size:13px;flex:1}
    .wfw-btn{border:0;border-radius:8px;padding:9px 16px;font:600 14px system-ui,sans-serif;cursor:pointer;background:#f4f4f5;color:#18181b}
    .wfw-btn.primary{background:#4338ca;color:#fff}
    .wfw-btn.danger{background:#fee2e2;color:#b91c1c}
    .wfw-btn:disabled{opacity:.5;cursor:default}
    .wfw-empty{color:#71717a;font-size:13px;padding:6px 0}
    .wfw-banner{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483646;background:#fff7ed;color:#9a3412;
      border:1px solid #fdba74;border-radius:10px;padding:9px 14px;font:13px system-ui,sans-serif;max-width:80vw;box-shadow:0 6px 18px rgba(0,0,0,.15)}
  `;
  document.head.appendChild(css);

  const frame = document.createElement('iframe');
  frame.id = 'wfw-app';
  frame.allow = 'clipboard-read; clipboard-write; fullscreen; camera; microphone; display-capture';
  document.body.appendChild(frame);

  const bar = document.createElement('div');
  bar.className = 'wfw-bar';
  document.body.appendChild(bar);

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.multiple = true;
  fileInput.hidden = true;
  document.body.appendChild(fileInput);

  function toast(msg, ms) {
    const t = document.createElement('div');
    t.className = 'wfw-toast';
    t.textContent = msg;
    document.body.appendChild(t);
    requestAnimationFrame(() => t.classList.add('show'));
    setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 250); }, ms || 2600);
  }

  let banner = null;
  function setBanner(msg) {
    if (banner) { banner.remove(); banner = null; }
    if (!msg) return;
    banner = document.createElement('div');
    banner.className = 'wfw-banner';
    banner.textContent = msg;
    document.body.appendChild(banner);
  }

  // ---- bar -------------------------------------------------------------------
  function renderBar() {
    bar.classList.toggle('wfw-paused', S.phase === 'paused');
    if (S.phase === 'idle' || S.phase === 'starting') {
      bar.innerHTML = `
        <span>🎬 Walkthrough</span>
        <label title="Show your webcam in a bubble"><input type="checkbox" data-a="cam" ${S.useCam ? 'checked' : ''}> camera</label>
        <button type="button" class="wfw-go" data-a="start" ${S.phase === 'starting' ? 'disabled' : ''}>● ${S.phase === 'starting' ? 'Starting…' : 'Start recording'}</button>
        <button type="button" data-a="close" title="Close this tab">✕</button>`;
      return;
    }
    if (S.phase === 'recording' || S.phase === 'paused') {
      const paused = S.phase === 'paused';
      bar.innerHTML = `
        <span class="wfw-dot"></span><b class="wfw-time">${clock(now())}</b>
        <span class="wfw-live">${paused ? 'Paused' : SpeechRec ? 'Listening… Shift+click the app to drop a pin' : 'Recording — Shift+click the app to drop a pin'}</span>
        <span class="wfw-count"></span>
        <span class="wfw-sep"></span>
        <button type="button" data-a="draw" title="Draw on the page">✏️ Draw</button>
        <button type="button" data-a="attach" title="Attach files (or paste / drop them)">📎 Attach</button>
        <button type="button" data-a="pause">${paused ? '▶ Resume' : '⏸ Pause'}</button>
        <button type="button" class="wfw-finish" data-a="finish">■ Finish</button>`;
      renderCount();
      return;
    }
    bar.innerHTML = `<span>🎬 Walkthrough</span><span class="wfw-count">${S.phase === 'finishing' ? 'Finishing upload…' : ''}</span>`;
  }

  function renderCount() {
    const el = bar.querySelector('.wfw-count');
    if (!el) return;
    const p = S.pins.length;
    const f = S.files.filter((x) => !x.drawing).length;
    const d = S.files.filter((x) => x.drawing).length;
    el.textContent = [p && `${p} pin${p > 1 ? 's' : ''}`, d && `${d} drawing${d > 1 ? 's' : ''}`, f && `${f} file${f > 1 ? 's' : ''}`]
      .filter(Boolean).join(' · ');
  }

  function setLive(text) {
    const el = bar.querySelector('.wfw-live');
    if (el && text) el.textContent = text.length > 80 ? '…' + text.slice(-80) : text;
  }

  bar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    const a = b.dataset.a;
    if (a === 'cam') { S.useCam = b.checked; return; }
    if (a === 'start') start();
    if (a === 'close') window.close();
    if (a === 'draw') draw();
    if (a === 'attach') fileInput.click();
    if (a === 'pause') (S.phase === 'paused' ? resume() : pause());
    if (a === 'finish') finish();
  });
  fileInput.addEventListener('change', () => { addFiles(Array.from(fileInput.files || [])); fileInput.value = ''; });

  makeDraggable(bar, true);

  function makeDraggable(el, centered) {
    let sx = 0, sy = 0, ox = 0, oy = 0, on = false;
    el.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button,input,label')) return;
      on = true;
      const r = el.getBoundingClientRect();
      ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
      el.style.left = ox + 'px'; el.style.top = oy + 'px';
      el.style.right = 'auto'; el.style.bottom = 'auto';
      if (centered) el.style.transform = 'none';
      try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      e.preventDefault();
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

  // Drop files onto the bar (the frame swallows drops on the app itself).
  bar.addEventListener('dragover', (e) => { if (live()) { e.preventDefault(); bar.classList.add('wfw-drop'); } });
  bar.addEventListener('dragleave', () => bar.classList.remove('wfw-drop'));
  bar.addEventListener('drop', (e) => {
    e.preventDefault();
    bar.classList.remove('wfw-drop');
    addFiles(Array.from((e.dataTransfer && e.dataTransfer.files) || []));
  });
  document.addEventListener('paste', (e) => {
    const files = e.clipboardData && e.clipboardData.files;
    if (files && files.length && live()) { e.preventDefault(); addFiles(Array.from(files)); }
  });

  // ---- the app frame -----------------------------------------------------------
  // The widget inside the frame calls these (it finds them on window.parent).
  window.__WF_SHELL_API = {
    childReady() { /* the widget also sets window.__wfChild in the frame; we look it up there */ },
    nav(url, title) {
      if (!url || url === S.lastNav) return;
      S.lastNav = url;
      document.title = (S.phase === 'recording' ? '● ' : '') + 'Walkthrough · ' + (title || shortUrl(url));
      if (live()) S.events.push({ type: 'nav', t: Math.round(now()), url, title: title || '' });
    },
    pinsFor(url) {
      const here = String(url).split('#')[0];
      return S.pins.filter((p) => String(p.info.url).split('#')[0] === here)
        .map((p) => ({ index: p.index, pageX: p.info.pageX, pageY: p.info.pageY }));
    },
    pinStart(info) {
      if (!live()) { toast('Start recording first — then Shift+click to drop pins'); return null; }
      const pin = { ref: ref('pin'), index: S.pins.length + 1, t: Math.round(now()), info, shot: {} };
      let resolveShot;
      pin.shot.promise = new Promise((r) => { resolveShot = r; });
      pin.shot.resolve = resolveShot;
      S.pins.push(pin);
      S.events.push({
        type: 'pin', t: pin.t, ref: pin.ref, index: pin.index, url: info.url,
        selector: info.selector, elementText: info.elementText,
      });
      renderCount();
      return { ref: pin.ref, index: pin.index };
    },
    pinShot(pinRef, blob, error) {
      const pin = S.pins.find((p) => p.ref === pinRef);
      if (!pin) return;
      if (!blob) { pin.shot.error = error || 'no screenshot'; pin.shot.resolve(); return; }
      rawUpload(blob, 'image', `pin-${pin.index}.png`)
        .then((r) => { pin.shot.path = r.path; pin.shot.blob = blob; })
        .catch((e) => { pin.shot.error = 'screenshot upload failed: ' + e.message; })
        .finally(() => pin.shot.resolve());
    },
    addFiles(files) { addFiles(files); },
  };

  // The widget in the frame exposes { draw, showPins } as window.__wfChild.
  function child() {
    try { return frame.contentWindow.__wfChild || null; } catch { return null; }
  }

  frame.addEventListener('load', () => {
    let win = null;
    let href = '';
    try { win = frame.contentWindow; href = win.location.href; } catch { win = null; }
    if (!win || !href || href === 'about:blank') {
      setBanner('This page can’t be annotated here (another site, or it refuses to be framed). The recording carries on.');
      if (live()) S.events.push({ type: 'nav', t: Math.round(now()), url: '(another site)', title: '' });
      return;
    }
    setBanner('');
    window.__WF_SHELL_API.nav(href, (win.document && win.document.title) || '');
    // Pages that don't include the widget still get one, so pins work everywhere.
    if (!win.__webFeedbackLoaded) {
      try {
        const sc = win.document.createElement('script');
        sc.src = CFG.widgetSrc;
        (win.document.head || win.document.documentElement).appendChild(sc);
      } catch { /* ignore */ }
    }
  });
  frame.src = CFG.startUrl;

  // ---- recording ---------------------------------------------------------------
  async function start() {
    if (S.phase !== 'idle') return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia || !window.MediaRecorder) {
      toast('Screen recording isn’t supported in this browser — use Chrome or Edge.', 5000);
      return;
    }
    S.phase = 'starting';
    renderBar();
    try {
      // getDisplayMedia must be the first await, inside the click.
      S.display = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 30 },
        audio: false,
        preferCurrentTab: true,
        selfBrowserSurface: 'include',
        surfaceSwitching: 'exclude',
        systemAudio: 'exclude',
      });
    } catch (err) {
      S.phase = 'idle';
      renderBar();
      toast(err && err.name === 'NotAllowedError' ? 'Recording cancelled' : 'Could not start: ' + (err && err.message));
      return;
    }
    try {
      if (S.useCam) {
        S.cam = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
          video: { width: { ideal: 480 }, height: { ideal: 480 }, facingMode: 'user' },
        });
      }
    } catch { S.cam = null; }
    if (!S.cam) {
      try { S.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); } catch { S.mic = null; }
    }
    if (!S.cam && !S.mic) toast('No microphone — recording the screen without sound', 4000);

    S.mime = pickMime(['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']);
    const baseMime = (S.mime || 'video/webm').split(';')[0];
    try {
      S.upload = await retry(() => apiJson('/uploads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: CFG.project, kind: 'video', name: 'walkthrough.' + (baseMime.includes('mp4') ? 'mp4' : 'webm'), mime: baseMime }),
      }), 2);
    } catch (err) {
      stopTracks();
      S.phase = 'idle';
      renderBar();
      toast('Can’t reach the feedback collector (' + CFG.server + '): ' + err.message, 6000);
      return;
    }

    const audio = (S.cam || S.mic) ? (S.cam || S.mic).getAudioTracks() : [];
    const stream = new MediaStream([...S.display.getVideoTracks(), ...audio]);
    const opts = { videoBitsPerSecond: 1500000 };
    if (S.mime) opts.mimeType = S.mime;
    S.mr = new MediaRecorder(stream, opts);
    S.mr.ondataavailable = (e) => { if (e.data && e.data.size) onChunk(e.data); };
    S.display.getVideoTracks().forEach((t) => t.addEventListener('ended', () => { if (live()) finish(); }));

    if (S.cam && S.cam.getVideoTracks().length) showCam();

    S.clockBase = 0;
    S.runStart = performance.now();
    S.phase = 'recording';
    S.mr.start(1000);
    startDictation();
    renderBar();
    document.title = '● ' + document.title.replace(/^● /, '');
    if (S.lastNav) S.events.push({ type: 'nav', t: 0, url: S.lastNav, title: '' });
    S.tick = setInterval(() => {
      const t = bar.querySelector('.wfw-time');
      if (t) t.textContent = clock(now());
      if (now() >= (CFG.maxSeconds || 1800) * 1000 && S.phase === 'recording') {
        toast('That’s the maximum length — finishing', 4000);
        finish();
      }
    }, 250);
    toast('Recording. Talk it through — Shift+click the app to drop a pin.', 3500);
  }

  let camEl = null;
  function showCam() {
    camEl = document.createElement('div');
    camEl.className = 'wfw-cam';
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.autoplay = true;
    v.srcObject = new MediaStream(S.cam.getVideoTracks());
    camEl.appendChild(v);
    document.body.appendChild(camEl);
    v.play().catch(() => {});
    makeDraggable(camEl, false);
  }

  function stopTracks() {
    [S.display, S.cam, S.mic].forEach((s) => s && s.getTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } }));
    if (camEl) { camEl.remove(); camEl = null; }
  }

  // Cut the stream into equal-size parts as it arrives and upload them in order.
  function onChunk(blob) {
    S.localChunks.push(blob);
    S.pending.push(blob);
    S.pendingSize += blob.size;
    while (S.pendingSize >= PART) {
      const all = new Blob(S.pending);
      const part = all.slice(0, PART);
      const rest = all.slice(PART);
      S.pending = rest.size ? [rest] : [];
      S.pendingSize = rest.size;
      sendPart(part);
    }
  }

  function sendPart(blob) {
    const n = ++S.partNo;
    S.queue = S.queue.then(async () => {
      if (S.uploadError) return;
      try {
        const r = await retry(() => apiJson(
          `/uploads/${encodeURIComponent(S.upload.key)}/parts/${n}?upload_id=${encodeURIComponent(S.upload.upload_id)}`,
          { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: blob }
        ), 5);
        S.parts.push({ partNumber: r.partNumber, etag: r.etag });
      } catch (err) {
        S.uploadError = err.message;
        toast('Video upload failed: ' + err.message + ' — the recording is kept in this tab', 6000);
      }
    });
    return S.queue;
  }

  function pause() {
    if (S.phase !== 'recording') return;
    S.clockBase = now();
    S.phase = 'paused';
    try { S.mr.pause(); } catch { /* ignore */ }
    stopDictation();
    S.events.push({ type: 'pause', t: Math.round(S.clockBase) });
    renderBar();
  }

  function resume() {
    if (S.phase !== 'paused') return;
    S.runStart = performance.now();
    S.phase = 'recording';
    try { S.mr.resume(); } catch { /* ignore */ }
    startDictation();
    S.events.push({ type: 'resume', t: Math.round(S.clockBase) });
    renderBar();
  }

  // ---- speech -------------------------------------------------------------------
  // Each finished sentence is stamped with when it started and ended.
  function startDictation() {
    if (!SpeechRec || S.dict) return;
    const d = { active: true, rec: null, starts: {} };
    S.dict = d;
    const boot = () => {
      const rec = new SpeechRec();
      d.rec = rec;
      d.starts = {};
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = CFG.lang || navigator.language || 'en-US';
      rec.onresult = (e) => {
        let interim = '';
        let lastFinal = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          const text = ((r[0] && r[0].transcript) || '').trim();
          if (d.starts[i] == null) d.starts[i] = Math.max(0, Math.round(now()) - 1200);
          if (r.isFinal) {
            if (text) S.transcript.push({ t: d.starts[i], t1: Math.round(now()), text });
            lastFinal = text;
          } else interim += ' ' + text;
        }
        setLive((lastFinal || (S.transcript.length ? S.transcript[S.transcript.length - 1].text : '')) + interim);
      };
      rec.onerror = (e) => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'audio-capture') {
          d.active = false;
          setLive('Recording (no live transcript: ' + e.error + ')');
        }
      };
      rec.onend = () => { if (d.active) setTimeout(() => d.active && boot(), 150); };
      try { rec.start(); } catch { /* retried on end */ }
    };
    boot();
  }

  function stopDictation() {
    const d = S.dict;
    if (!d) return Promise.resolve();
    S.dict = null;
    d.active = false;
    return new Promise((resolve) => {
      if (!d.rec) return resolve();
      const done = () => resolve();
      d.rec.onend = done;
      setTimeout(done, 1500);
      try { d.rec.stop(); } catch { done(); }
    });
  }

  // ---- draw + files -------------------------------------------------------------
  async function draw() {
    if (!live()) return;
    const c = child();
    if (!c || !c.draw) { toast('This page can’t be drawn on (no widget in the frame)'); return; }
    const t = Math.round(now());
    const btn = bar.querySelector('[data-a="draw"]');
    if (btn) btn.disabled = true;
    let res = null;
    try { res = await c.draw(); } catch (err) { console.warn('[walkthrough] draw failed', err); }
    if (btn && btn.isConnected) btn.disabled = false;
    if (!res) return;
    const n = S.files.filter((f) => f.drawing).length + 1;
    const f = {
      ref: ref('file'), t, kind: 'image', name: `drawing-${n}.png`, mime: 'image/png',
      size: res.blob ? res.blob.size : 0, blob: res.blob, drawing: true, url: res.url, shapes: res.shapes,
    };
    S.events.push({ type: 'draw', t, t1: Math.round(now()), ref: f.ref, shapes: res.shapes, url: res.url, name: f.name });
    if (res.blob) queueFile(f);
    else toast('Drawing saved without a screenshot: ' + (res.error || 'capture failed'));
    renderCount();
  }

  function addFiles(files) {
    if (!live()) { toast('Start recording first'); return; }
    for (const file of files) {
      if (!file) continue;
      if (file.size > 95 * 1024 * 1024) { toast(`${file.name} is over 95 MB — skipped`, 4000); continue; }
      const f = {
        ref: ref('file'), t: Math.round(now()), kind: kindOf(file.type), name: file.name || 'pasted-file',
        mime: file.type || 'application/octet-stream', size: file.size, blob: file,
      };
      S.events.push({ type: 'file', t: f.t, ref: f.ref, name: f.name });
      queueFile(f);
      toast('📎 ' + f.name + ' added at ' + clock(f.t));
    }
    renderCount();
  }

  function queueFile(f) {
    S.files.push(f);
    f.promise = rawUpload(f.blob, f.kind, f.name)
      .then((r) => { f.path = r.path; f.size = r.size; })
      .catch((e) => { f.error = e.message; });
  }

  // ---- finish → review ------------------------------------------------------------
  async function finish() {
    if (!live()) return;
    if (S.phase === 'recording') S.clockBase = now();
    S.durationMs = Math.round(S.clockBase);
    S.phase = 'finishing';
    clearInterval(S.tick);
    renderBar();
    await stopDictation();
    await new Promise((resolve) => {
      if (!S.mr || S.mr.state === 'inactive') return resolve();
      S.mr.onstop = resolve;
      try { S.mr.stop(); } catch { resolve(); }
    });
    stopTracks();
    // The rest becomes the last (smaller) part.
    if (S.pendingSize || !S.partNo) sendPart(new Blob(S.pending));
    S.pending = [];
    S.pendingSize = 0;
    S.mime = ((S.mr && S.mr.mimeType) || S.mime || 'video/webm').split(';')[0];
    S.phase = 'review';
    document.title = document.title.replace(/^● /, '');
    renderBar();
    openReview();
    completeVideo(); // in the background while the review is open
  }

  let videoDone = null;
  function completeVideo() {
    if (videoDone) return videoDone;
    videoDone = (async () => {
      await S.queue;
      if (S.uploadError) throw new Error(S.uploadError);
      const r = await retry(() => apiJson(`/uploads/${encodeURIComponent(S.upload.key)}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upload_id: S.upload.upload_id, parts: S.parts }),
      }), 3);
      S.video = {
        path: r.path, size: r.size, mime: S.mime,
        name: S.upload.key.replace(/^.*-video\./, 'walkthrough.'), durationMs: S.durationMs,
      };
      return S.video;
    })();
    videoDone.catch(() => {});
    return videoDone;
  }

  // Group everything under the pin it belongs to: the latest pin dropped at or
  // shortly after the moment (speech often starts just before the click).
  function grouped() {
    const pins = S.pins.slice().sort((a, b) => a.t - b.t);
    const groups = [{ pin: null, items: [] }, ...pins.map((p) => ({ pin: p, items: [] }))];
    const owner = (t) => {
      let g = groups[0];
      for (let i = 1; i < groups.length; i++) if (groups[i].pin.t <= t + LEAD_MS) g = groups[i];
      return g;
    };
    S.transcript.forEach((s) => owner(s.t).items.push({ type: 'say', t: s.t, s }));
    S.files.forEach((f) => owner(f.t).items.push({ type: f.drawing ? 'draw' : 'file', t: f.t, f }));
    S.events.filter((e) => e.type === 'nav').forEach((e) => owner(e.t).items.push({ type: 'nav', t: e.t, e }));
    groups.forEach((g) => g.items.sort((a, b) => a.t - b.t));
    pins.forEach((p, i) => {
      const next = pins[i + 1];
      p.tEnd = Math.max(p.t + 1000, next ? next.t - LEAD_MS : S.durationMs);
      const g = groups[i + 1];
      if (p.text == null) p.text = g.items.filter((x) => x.type === 'say').map((x) => x.s.text).join(' ');
    });
    return groups;
  }

  let reviewEl = null;
  let reviewVideo = null;
  function openReview() {
    reviewEl = document.createElement('div');
    reviewEl.className = 'wfw-review';
    const blob = new Blob(S.localChunks, { type: S.mime });
    reviewEl.innerHTML = `
      <div class="wfw-card">
        <header>🎬 Review your walkthrough <small>${clock(S.durationMs)} · Check it, tidy the notes, then send.</small></header>
        <div class="wfw-main">
          <div class="wfw-left">
            <video controls playsinline></video>
            <textarea data-r="summary" placeholder="Overall note (optional) — anything that applies to the whole walkthrough"></textarea>
          </div>
          <div class="wfw-right"></div>
        </div>
        <footer>
          <span class="wfw-status"></span>
          <button type="button" class="wfw-btn danger" data-r="discard">Discard</button>
          <button type="button" class="wfw-btn primary" data-r="send">Send walkthrough</button>
        </footer>
      </div>`;
    document.body.appendChild(reviewEl);
    reviewVideo = reviewEl.querySelector('video');
    reviewVideo.src = URL.createObjectURL(blob);
    seekable(reviewVideo);
    renderReview();
    reviewEl.addEventListener('click', onReviewClick);
    reviewEl.addEventListener('input', (e) => {
      const ta = e.target.closest('textarea[data-pin]');
      if (ta) { const p = S.pins.find((x) => x.ref === ta.dataset.pin); if (p) p.text = ta.value; }
    });
  }

  // MediaRecorder webm has no duration header; reading to the end fixes seeking.
  function seekable(video) {
    let fixed = false;
    video.addEventListener('loadedmetadata', function once() {
      video.removeEventListener('loadedmetadata', once);
      if (Number.isFinite(video.duration)) return;
      video.currentTime = 1e101;
      video.addEventListener('timeupdate', function back() {
        if (fixed) return;
        fixed = true;
        video.removeEventListener('timeupdate', back);
        video.currentTime = 0;
      });
    });
  }

  function seek(ms) {
    if (!reviewVideo) return;
    reviewVideo.currentTime = Math.max(0, ms / 1000 - 1);
    reviewVideo.play().catch(() => {});
  }

  function itemHtml(x) {
    const t = `<span class="wfw-t" data-seek="${x.t}">${clock(x.t)}</span>`;
    if (x.type === 'say') return `<div class="wfw-row">${t}<span class="wfw-said">“${esc(x.s.text)}”</span></div>`;
    if (x.type === 'nav') return `<div class="wfw-row">${t}<span class="wfw-said">🧭 ${esc(shortUrl(x.e.url))}</span></div>`;
    const f = x.f;
    const thumb = f.kind === 'image' && f.blob ? `<img src="${(f._url = f._url || URL.createObjectURL(f.blob))}" alt="">` : '';
    const label = f.drawing ? `✏️ Drawing (${f.shapes || 0} marks)` : `📎 ${esc(f.name)} <small>${fmtSize(f.size)}</small>`;
    const err = f.error ? ` <small style="color:#b91c1c">upload failed: ${esc(f.error)}</small>` : '';
    return `<div class="wfw-row">${t}<span>${label}${err}${thumb}</span><button type="button" class="wfw-x" data-del-file="${f.ref}" title="Remove">✕</button></div>`;
  }

  function renderReview() {
    const right = reviewEl.querySelector('.wfw-right');
    const groups = grouped();
    const html = groups.map((g) => {
      if (!g.pin) {
        if (!g.items.length) return '';
        return `<div class="wfw-group"><div class="wfw-ghead">General <span class="wfw-where">before the first pin</span></div>
          <div class="wfw-gbody">${g.items.map(itemHtml).join('')}</div></div>`;
      }
      const p = g.pin;
      const shotUrl = p.shot.blob ? (p.shot._url = p.shot._url || URL.createObjectURL(p.shot.blob)) : '';
      return `<div class="wfw-group">
        <div class="wfw-ghead"><span class="wfw-pinno">${p.index}</span>
          <span class="wfw-t" data-seek="${p.t}" style="color:#7c3aed;cursor:pointer">${clock(p.t)}</span>
          <span class="wfw-where" title="${esc(p.info.url)}">${esc(shortUrl(p.info.url))}${p.info.elementText ? ' · “' + esc(p.info.elementText.slice(0, 50)) + '”' : ''}</span>
          <button type="button" class="wfw-x" data-del-pin="${p.ref}" title="Remove this pin">✕</button></div>
        <div class="wfw-gbody">
          <textarea data-pin="${p.ref}" placeholder="What should change here? (filled in from what you said)">${esc(p.text || '')}</textarea>
          ${shotUrl ? `<img class="wfw-shot" src="${shotUrl}" data-open="${shotUrl}" alt="">` : p.shot.error ? `<div class="wfw-empty">No screenshot: ${esc(p.shot.error)}</div>` : ''}
          ${g.items.map(itemHtml).join('')}
        </div></div>`;
    }).join('');
    right.innerHTML = html || '<div class="wfw-empty">Nothing was pinned or said — the video is saved as one note.</div>';
    const st = reviewEl.querySelector('.wfw-status');
    st.textContent = `${S.pins.length} pin${S.pins.length === 1 ? '' : 's'} → ${S.pins.length} feedback item${S.pins.length === 1 ? '' : 's'}, plus the walkthrough itself.`;
  }

  async function onReviewClick(e) {
    const t = e.target;
    const sk = t.closest('[data-seek]');
    if (sk) { seek(Number(sk.dataset.seek)); return; }
    const op = t.closest('[data-open]');
    if (op) { window.open(op.dataset.open, '_blank'); return; }
    const dp = t.closest('[data-del-pin]');
    if (dp) {
      const i = S.pins.findIndex((p) => p.ref === dp.dataset.delPin);
      if (i >= 0) {
        const [gone] = S.pins.splice(i, 1);
        S.events = S.events.filter((ev) => ev.ref !== gone.ref);
        if (gone.shot.path) abortUpload(gone.shot.path);
        S.pins.forEach((p, k) => { p.index = k + 1; });
        S.events.filter((ev) => ev.type === 'pin').forEach((ev) => {
          const p = S.pins.find((x) => x.ref === ev.ref);
          if (p) ev.index = p.index;
        });
        renderReview();
      }
      return;
    }
    const df = t.closest('[data-del-file]');
    if (df) {
      const i = S.files.findIndex((f) => f.ref === df.dataset.delFile);
      if (i >= 0) {
        const [gone] = S.files.splice(i, 1);
        S.events = S.events.filter((ev) => ev.ref !== gone.ref);
        Promise.resolve(gone.promise).then(() => gone.path && abortUpload(gone.path));
        renderReview();
      }
      return;
    }
    const r = t.closest('[data-r]');
    if (!r) return;
    if (r.dataset.r === 'send') send(r);
    if (r.dataset.r === 'discard') {
      if (!r.dataset.sure) { r.dataset.sure = '1'; r.textContent = 'Yes, discard it'; setTimeout(() => { if (r.isConnected) { delete r.dataset.sure; r.textContent = 'Discard'; } }, 4000); return; }
      discard();
    }
  }

  function abortUpload(pathOrKey, uploadId) {
    const key = String(pathOrKey).replace(/^attachments\//, '');
    return api(`/uploads/${encodeURIComponent(key)}/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ upload_id: uploadId || null }),
    }).catch(() => {});
  }

  async function discard() {
    const status = reviewEl.querySelector('.wfw-status');
    status.textContent = 'Deleting the uploaded video and files…';
    try { await S.queue; } catch { /* ignore */ }
    await abortUpload(S.upload.key, S.upload.upload_id);
    await Promise.all(S.files.map((f) => Promise.resolve(f.promise).then(() => f.path && abortUpload(f.path))));
    await Promise.all(S.pins.map((p) => p.shot.promise.then(() => p.shot.path && abortUpload(p.shot.path))));
    closeReview();
    reset();
    toast('Walkthrough discarded');
  }

  async function send(btn) {
    const status = reviewEl.querySelector('.wfw-status');
    btn.disabled = true;
    reviewEl.querySelector('[data-r="discard"]').disabled = true;
    S.phase = 'saving';
    try {
      status.textContent = `Finishing the video upload (${S.parts.length}/${S.partNo} parts)…`;
      const prog = setInterval(() => { if (!S.video) status.textContent = `Finishing the video upload (${S.parts.length}/${S.partNo} parts)…`; }, 500);
      try { await completeVideo(); } finally { clearInterval(prog); }
      status.textContent = 'Finishing screenshots and files…';
      await Promise.all(S.files.map((f) => f.promise));
      await Promise.all(S.pins.map((p) => p.shot.promise));

      const groups = grouped();
      const files = S.files.filter((f) => f.path).map((f) => ({
        ref: f.ref, path: f.path, kind: f.kind, name: f.name, mime: f.mime, size: f.size, t: f.t,
      }));
      const pins = groups.slice(1).map((g) => {
        const p = g.pin;
        const mine = g.items.filter((x) => x.f && x.f.path).map((x) => x.f.ref);
        return {
          ref: p.ref, t: p.t, tEnd: p.tEnd, text: (p.text || '').trim(),
          ...p.info,
          screenshot: p.shot.path || null,
          captureError: p.shot.error || null,
          hasDrawing: g.items.some((x) => x.type === 'draw'),
          files: mine,
        };
      });
      status.textContent = 'Saving…';
      const summary = reviewEl.querySelector('[data-r="summary"]').value.trim();
      const saved = await retry(() => apiJson('/walkthroughs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project: CFG.project,
          url: CFG.startUrl,
          text: summary,
          durationMs: S.durationMs,
          viewportW: window.innerWidth,
          viewportH: window.innerHeight,
          video: S.video,
          transcript: S.transcript,
          events: S.events,
          files,
          pins,
        }),
      }), 3);
      S.phase = 'saved';
      try { if (window.opener) window.opener.postMessage({ wf: 'walkthrough-saved', id: saved.id }, location.origin); } catch { /* closed */ }
      showSaved(saved);
    } catch (err) {
      S.phase = 'review';
      btn.disabled = false;
      btn.textContent = 'Retry';
      reviewEl.querySelector('[data-r="discard"]').disabled = false;
      status.textContent = 'Could not save: ' + err.message;
    }
  }

  function showSaved(saved) {
    const card = reviewEl.querySelector('.wfw-card');
    card.innerHTML = `
      <header>✅ Walkthrough #${saved.number} saved</header>
      <div class="wfw-right" style="flex:1">
        <p>${saved.pins.length ? `Each pin is now its own feedback item:` : 'Saved as one feedback item.'}</p>
        ${saved.pins.map((p, i) => `<div class="wfw-row"><span class="wfw-pinno" style="background:#7c3aed;color:#fff;border-radius:50%;width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;font-size:12px">${i + 1}</span><span>→ feedback #${p.number}</span></div>`).join('')}
        <p class="wfw-empty">Ask Claude to “check the feedback” — it gets each pin’s words, screenshot, files and the matching part of the video.</p>
      </div>
      <footer><span class="wfw-status"></span>
        <button type="button" class="wfw-btn" data-r="again">Record another</button>
        <button type="button" class="wfw-btn primary" data-r="close">Close tab</button></footer>`;
    card.querySelector('[data-r="again"]').onclick = () => { closeReview(); reset(); };
    card.querySelector('[data-r="close"]').onclick = () => window.close();
  }

  function closeReview() {
    if (reviewVideo) { try { reviewVideo.pause(); URL.revokeObjectURL(reviewVideo.src); } catch { /* ignore */ } }
    if (reviewEl) reviewEl.remove();
    reviewEl = null;
    reviewVideo = null;
  }

  function reset() {
    Object.assign(S, {
      phase: 'idle', display: null, cam: null, mic: null, mr: null, clockBase: 0, upload: null,
      partNo: 0, parts: [], pending: [], pendingSize: 0, queue: Promise.resolve(), uploadError: null,
      localChunks: [], video: null, durationMs: 0, transcript: [], events: [], pins: [], files: [],
    });
    videoDone = null;
    renderBar();
    try { const c = child(); if (c && c.showPins) c.showPins(); } catch { /* ignore */ }
  }

  window.addEventListener('beforeunload', (e) => {
    if (S.phase !== 'idle' && S.phase !== 'saved') { e.preventDefault(); e.returnValue = ''; }
  });

  // Test hook: lets an automated check read the recorder's state.
  window.__WF_SHELL_STATE = S;

  renderBar();
})();
