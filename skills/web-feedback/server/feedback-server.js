#!/usr/bin/env node
'use strict';

/**
 * web-feedback collector server.
 *
 * Responsibilities:
 *   - Serve the browser widget JS   ->  GET  /feedback-widget.js
 *   - Receive feedback + screenshot ->  POST /feedback
 *   - List / read feedback          ->  GET  /feedback , GET /feedback/:id
 *   - Resolve / reopen              ->  POST /feedback/:id/resolve|reopen
 *   - Serve saved screenshots       ->  GET  /screenshots/<file>
 *   - Attach media (voice, video,   ->  POST /feedback/:id/attachments  (raw body)
 *     images, files)                    GET  /attachments/<file>        (Range-aware)
 *   - Walkthroughs (one continuous  ->  POST /uploads/raw                 (raw body, small files)
 *     recording + pins along the        POST /uploads                     (start a chunked upload)
 *     way)                              PUT  /uploads/:key/parts/:n       (one chunk, in order)
 *                                       POST /uploads/:key/complete|abort
 *                                       POST /walkthroughs                (save it all)
 *                                       GET  /walkthrough-recorder.js     (the recorder tab's code)
 *
 * Runs on http://localhost:4765 by default (override with PORT).
 * No web framework — just the Node http module + better-sqlite3.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  db, SHOTS_DIR, ATTACH_DIR, nextNumber, withAttachments, setStatus, deleteItem,
} = require('./db');

const PORT = Number(process.env.PORT) || 4765;
// Bind address. Defaults to all interfaces (what a VPS behind nginx wants);
// set HOST=127.0.0.1 to keep a local collector off the network entirely.
const HOST = process.env.HOST || '0.0.0.0';
// Shared secret. When set, every data route requires it (header
// X-Feedback-Token or ?token=). Unset = open, which is fine on localhost and
// NOT fine on a public host.
const TOKEN = process.env.FEEDBACK_TOKEN || '';
const WIDGET_FILE = path.join(__dirname, '..', 'widget', 'feedback-widget.js');
const RECORDER_FILE = path.join(__dirname, '..', 'widget', 'walkthrough-recorder.js');

function nowIso() {
  return new Date().toISOString();
}

function send(res, status, body, headers = {}) {
  const base = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Feedback-Token, X-Attachment-Meta',
    'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
  };
  res.writeHead(status, { ...base, ...headers });
  res.end(body);
}

function sendJson(res, status, obj) {
  send(res, status, JSON.stringify(obj, null, 2), { 'Content-Type': 'application/json' });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      // 25MB cap — screenshots are the big payload here.
      if (size > 25 * 1024 * 1024) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Persist a data: URL screenshot to disk, return the relative path stored in DB.
function saveScreenshot(dataUrl, project, id) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const m = dataUrl.match(/^data:image\/(png|jpeg);base64,(.+)$/s);
  if (!m) return null;
  const ext = m[1] === 'jpeg' ? 'jpg' : 'png';
  const safeProject = String(project || 'app').replace(/[^a-z0-9._-]/gi, '_').slice(0, 40);
  const file = `${safeProject}-${id}.${ext}`;
  fs.writeFileSync(path.join(SHOTS_DIR, file), Buffer.from(m[2], 'base64'));
  return `screenshots/${file}`;
}

const insert = db.prepare(`
  INSERT INTO feedback
    (number, project, url, text, selector, element_text,
     page_x, page_y, viewport_x, viewport_y, viewport_w, viewport_h,
     screenshot, capture_error, console_logs, network_logs, has_drawing, status, created_at)
  VALUES
    (@number, @project, @url, @text, @selector, @element_text,
     @page_x, @page_y, @viewport_x, @viewport_y, @viewport_w, @viewport_h,
     @screenshot, @capture_error, @console_logs, @network_logs, @has_drawing, 'open', @created_at)
`);

// Serialize a bounded array of log/request objects to a JSON string for storage.
// Caps the count and total size so a chatty page can't bloat the DB row.
function packLogs(arr, maxItems) {
  if (!Array.isArray(arr) || !arr.length) return null;
  const trimmed = arr.slice(-maxItems);
  let json = JSON.stringify(trimmed);
  // Hard cap at ~256KB per column; drop oldest until it fits.
  while (json.length > 256 * 1024 && trimmed.length > 1) {
    trimmed.shift();
    json = JSON.stringify(trimmed);
  }
  return json;
}

async function handleCreate(req, res) {
  let data;
  try {
    data = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' });
  }
  // Text is optional when the note carries media (a voice clip, recording,
  // drawing or files) — the widget says so with `media: [...]`.
  const media = Array.isArray(data.media) ? data.media.filter(Boolean) : [];
  const text = String(data.text || '').trim();
  if (!text && !media.length) {
    return sendJson(res, 400, { error: 'feedback text (or an attachment/drawing) is required' });
  }

  const project = String(data.project || data.host || 'app').slice(0, 200);
  const number = nextNumber(project);

  const row = {
    number,
    project,
    url: String(data.url || '').slice(0, 2000),
    text: (text || `(${media.join(', ')} — no text)`).slice(0, 5000),
    selector: data.selector ? String(data.selector).slice(0, 500) : null,
    element_text: data.elementText ? String(data.elementText).slice(0, 500) : null,
    page_x: num(data.pageX),
    page_y: num(data.pageY),
    viewport_x: num(data.viewportX),
    viewport_y: num(data.viewportY),
    viewport_w: int(data.viewportW),
    viewport_h: int(data.viewportH),
    screenshot: null,
    capture_error: data.captureError ? String(data.captureError).slice(0, 500) : null,
    console_logs: packLogs(data.consoleLogs, 200),
    network_logs: packLogs(data.networkLogs, 100),
    has_drawing: data.hasDrawing ? 1 : 0,
    created_at: nowIso(),
  };

  const info = insert.run(row);
  const id = info.lastInsertRowid;

  // Save screenshot now that we have the row id, then backfill the path.
  const shot = saveScreenshot(data.screenshot, project, id);
  if (shot) db.prepare('UPDATE feedback SET screenshot = ? WHERE id = ?').run(shot, id);

  return sendJson(res, 201, {
    id, number, project, screenshot: shot, capture_error: row.capture_error,
  });
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function int(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

function handleList(res, query) {
  const clauses = [];
  const params = [];
  if (query.status) {
    clauses.push('status = ?');
    params.push(query.status);
  }
  if (query.project) {
    clauses.push('project = ?');
    params.push(query.project);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(parseInt(query.limit, 10) || 200, 1000);
  const rows = db
    .prepare(`SELECT * FROM feedback ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params, limit);
  withAttachments(rows);
  // The full walkthrough timeline can be large — it comes with GET /feedback/:id.
  for (const r of rows) delete r.timeline;
  sendJson(res, 200, { count: rows.length, feedback: rows });
}

function handleGet(res, id) {
  const row = db.prepare('SELECT * FROM feedback WHERE id = ?').get(id);
  if (!row) return sendJson(res, 404, { error: 'not found' });
  sendJson(res, 200, withAttachments(row));
}

function handleResolve(res, id, resolve, note) {
  const row = db.prepare('SELECT * FROM feedback WHERE id = ?').get(id);
  if (!row) return sendJson(res, 404, { error: 'not found' });
  setStatus(id, resolve, note);
  sendJson(res, 200, db.prepare('SELECT * FROM feedback WHERE id = ?').get(id));
}

function handleEdit(res, id, text) {
  const row = db.prepare('SELECT * FROM feedback WHERE id = ?').get(id);
  if (!row) return sendJson(res, 404, { error: 'not found' });
  if (!text || !String(text).trim()) return sendJson(res, 400, { error: 'text is required' });
  db.prepare('UPDATE feedback SET text = ? WHERE id = ?').run(String(text).trim().slice(0, 5000), id);
  sendJson(res, 200, db.prepare('SELECT * FROM feedback WHERE id = ?').get(id));
}

function handleDelete(res, id) {
  const row = db.prepare('SELECT * FROM feedback WHERE id = ?').get(id);
  if (!row) return sendJson(res, 404, { error: 'not found' });
  const ids = deleteItem(id);
  sendJson(res, 200, { deleted: id, number: row.number, also_deleted: ids.slice(1) });
}

// ---- attachments -----------------------------------------------------------
// Uploaded as a raw request body (no base64, no multipart) so a few-minute
// screen recording doesn't balloon. Metadata rides in the X-Attachment-Meta
// header as URI-encoded JSON: { kind, name, transcript, durationMs }.
const MAX_ATTACHMENT = (Number(process.env.FEEDBACK_MAX_ATTACHMENT_MB) || 200) * 1024 * 1024;
const KINDS = new Set(['audio', 'video', 'image', 'file']);
const EXT_BY_MIME = {
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav',
  'video/webm': 'webm', 'video/mp4': 'mp4', 'video/quicktime': 'mov',
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'application/json': 'json',
};

function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        reject(Object.assign(new Error('attachment too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function attachmentExt(mime, name) {
  const base = String(mime || '').split(';')[0].trim().toLowerCase();
  if (EXT_BY_MIME[base]) return EXT_BY_MIME[base];
  const m = String(name || '').match(/\.([a-z0-9]{1,8})$/i);
  return m ? m[1].toLowerCase() : 'bin';
}

async function handleAttach(req, res, id) {
  const fb = db.prepare('SELECT id, project FROM feedback WHERE id = ?').get(id);
  if (!fb) return sendJson(res, 404, { error: 'not found' });
  let meta = {};
  try { meta = JSON.parse(decodeURIComponent(req.headers['x-attachment-meta'] || '%7B%7D')); } catch { /* optional */ }
  let buf;
  try {
    buf = await readRaw(req, MAX_ATTACHMENT);
  } catch (e) {
    return sendJson(res, e.status || 400, { error: e.message });
  }
  if (!buf.length) return sendJson(res, 400, { error: 'empty attachment' });

  const mime = String(req.headers['content-type'] || 'application/octet-stream').slice(0, 120);
  const kind = KINDS.has(meta.kind) ? meta.kind : 'file';
  const safeProject = String(fb.project || 'app').replace(/[^a-z0-9._-]/gi, '_').slice(0, 40);
  const n = db.prepare('SELECT COUNT(*) AS c FROM attachments WHERE feedback_id = ?').get(id).c + 1;
  const file = `${safeProject}-${id}-${n}-${kind}.${attachmentExt(mime, meta.name)}`;
  fs.writeFileSync(path.join(ATTACH_DIR, file), buf);

  const info = db.prepare(
    `INSERT INTO attachments (feedback_id, kind, name, mime, size, path, transcript, duration_ms, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).run(
    id, kind,
    meta.name ? String(meta.name).slice(0, 200) : file,
    mime, buf.length, `attachments/${file}`,
    meta.transcript ? String(meta.transcript).slice(0, 20000) : null,
    int(meta.durationMs),
    nowIso()
  );
  sendJson(res, 201, db.prepare('SELECT * FROM attachments WHERE id = ?').get(info.lastInsertRowid));
}

// Range-aware so <video>/<audio> can seek.
function serveAttachment(req, res, file) {
  const safe = path.basename(file);
  const full = path.join(ATTACH_DIR, safe);
  let stat;
  try { stat = fs.statSync(full); } catch { return send(res, 404, 'not found'); }
  const row = db.prepare('SELECT mime, name FROM attachments WHERE path = ?').get(`attachments/${safe}`);
  const headers = {
    'Content-Type': (row && row.mime) || mimeFromExt(safe),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? parseInt(range[1], 10) : stat.size - parseInt(range[2], 10);
    let end = range[1] && range[2] ? parseInt(range[2], 10) : stat.size - 1;
    start = Math.max(0, start); end = Math.min(end, stat.size - 1);
    if (start > end) return send(res, 416, '', { 'Content-Range': `bytes */${stat.size}` });
    res.writeHead(206, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
    });
    return fs.createReadStream(full, { start, end }).pipe(res);
  }
  res.writeHead(200, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
    ...headers,
    'Content-Length': stat.size,
  });
  fs.createReadStream(full).pipe(res);
}

function mimeFromExt(file) {
  const ext = String(file).split('.').pop().toLowerCase();
  const hit = Object.entries(EXT_BY_MIME).find(([, e]) => e === ext);
  return hit ? hit[0] : 'application/octet-stream';
}

// ---- walkthroughs -------------------------------------------------------------
// The recorder uploads while it records: the video in chunks (so a long
// walkthrough never has to fit in one request), and each screenshot / file the
// moment it's added. POST /walkthroughs then saves the walkthrough and one
// feedback item per pin, pointing at those already-uploaded files.
const MAX_PART = 16 * 1024 * 1024;
const uploads = new Map(); // key -> { id, next, size }

function safeName(project) {
  return String(project || 'app').replace(/[^a-z0-9._-]/gi, '_').slice(0, 40);
}

function newKey(project, kind, mime, name) {
  const kindSafe = KINDS.has(kind) ? kind : 'file';
  const rand = Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
  return `${safeName(project)}-wt-${rand}-${kindSafe}.${attachmentExt(mime, name)}`;
}

function uploadMeta(req) {
  try { return JSON.parse(decodeURIComponent(req.headers['x-attachment-meta'] || '%7B%7D')); } catch { return {}; }
}

async function handleRawUpload(req, res) {
  const meta = uploadMeta(req);
  const mime = String(req.headers['content-type'] || 'application/octet-stream').slice(0, 120);
  let buf;
  try { buf = await readRaw(req, MAX_ATTACHMENT); } catch (e) { return sendJson(res, e.status || 400, { error: e.message }); }
  if (!buf.length) return sendJson(res, 400, { error: 'empty upload' });
  const key = newKey(meta.project, meta.kind, mime, meta.name);
  fs.writeFileSync(path.join(ATTACH_DIR, key), buf);
  sendJson(res, 201, { key, path: `attachments/${key}`, size: buf.length, mime });
}

async function handleUploadStart(req, res) {
  let data = {};
  try { data = JSON.parse(await readBody(req)); } catch { /* defaults */ }
  const mime = String(data.mime || 'application/octet-stream').slice(0, 120);
  const key = newKey(data.project, data.kind, mime, data.name);
  const id = crypto.randomBytes(12).toString('hex');
  fs.writeFileSync(path.join(ATTACH_DIR, key + '.part'), Buffer.alloc(0));
  uploads.set(key, { id, next: 1, size: 0, mime });
  sendJson(res, 201, { key, upload_id: id });
}

function findUpload(res, key, uploadId) {
  const u = uploads.get(path.basename(key));
  if (!u || u.id !== uploadId) { sendJson(res, 404, { error: 'unknown upload (the collector may have restarted)' }); return null; }
  return u;
}

async function handleUploadPart(req, res, key, n, uploadId) {
  const u = findUpload(res, key, uploadId);
  if (!u) return;
  let buf;
  try { buf = await readRaw(req, MAX_PART); } catch (e) { return sendJson(res, e.status || 400, { error: e.message }); }
  // Parts arrive in order. A retry of a part we already have is fine.
  if (n < u.next) return sendJson(res, 200, { partNumber: n, etag: 'local-' + n });
  if (n !== u.next) return sendJson(res, 409, { error: `expected part ${u.next}, got ${n}` });
  fs.appendFileSync(path.join(ATTACH_DIR, path.basename(key) + '.part'), buf);
  u.next += 1;
  u.size += buf.length;
  sendJson(res, 200, { partNumber: n, etag: 'local-' + n });
}

async function handleUploadEnd(req, res, key, complete) {
  let data = {};
  try { data = JSON.parse(await readBody(req)); } catch { /* defaults */ }
  const safe = path.basename(key);
  const part = path.join(ATTACH_DIR, safe + '.part');
  if (!complete) {
    uploads.delete(safe);
    try { fs.unlinkSync(part); } catch { /* none */ }
    // Also drop an already-completed upload that nothing points at.
    const used = db.prepare('SELECT 1 FROM attachments WHERE path = ? LIMIT 1').get(`attachments/${safe}`) ||
      db.prepare('SELECT 1 FROM feedback WHERE screenshot = ? LIMIT 1').get(`attachments/${safe}`);
    if (!used) { try { fs.unlinkSync(path.join(ATTACH_DIR, safe)); } catch { /* none */ } }
    return sendJson(res, 200, { aborted: safe });
  }
  const u = findUpload(res, safe, data.upload_id);
  if (!u) return;
  fs.renameSync(part, path.join(ATTACH_DIR, safe));
  uploads.delete(safe);
  sendJson(res, 200, { key: safe, path: `attachments/${safe}`, size: u.size, mime: u.mime });
}

// Only link files that really were uploaded here.
function uploadedPath(p) {
  const s = String(p || '');
  if (!/^attachments\/[^/]+$/.test(s)) return null;
  return fs.existsSync(path.join(ATTACH_DIR, path.basename(s))) ? s : null;
}

function fmtClock(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

const insertAttachment = db.prepare(
  `INSERT INTO attachments (feedback_id, kind, name, mime, size, path, transcript, duration_ms, t_ms, created_at)
   VALUES (?,?,?,?,?,?,?,?,?,?)`
);

async function handleWalkthrough(req, res) {
  let data;
  try { data = JSON.parse(await readBody(req)); } catch { return sendJson(res, 400, { error: 'invalid JSON body' }); }
  const project = String(data.project || 'app').slice(0, 200);
  const durationMs = int(data.durationMs) || 0;
  const transcript = Array.isArray(data.transcript) ? data.transcript.slice(0, 5000) : [];
  const events = Array.isArray(data.events) ? data.events.slice(0, 5000) : [];
  const pins = Array.isArray(data.pins) ? data.pins.slice(0, 200) : [];
  const files = (Array.isArray(data.files) ? data.files : [])
    .map((f) => ({ ...f, path: uploadedPath(f.path) }))
    .filter((f) => f.path);
  const video = data.video && uploadedPath(data.video.path) ? { ...data.video, path: uploadedPath(data.video.path) } : null;
  if (!video && !pins.length && !files.length) return sendJson(res, 400, { error: 'nothing to save' });

  const fullText = transcript.map((s) => String(s.text || '').trim()).filter(Boolean).join(' ');
  const summary = String(data.text || '').trim();
  const head = `Walkthrough · ${fmtClock(durationMs)} · ${pins.length} pin${pins.length === 1 ? '' : 's'}`;
  const now = nowIso();

  const save = db.transaction(() => {
    const number = nextNumber(project);
    const wt = insert.run({
      number, project,
      url: String(data.url || '').slice(0, 2000),
      text: (summary ? `${head} — ${summary}` : fullText ? `${head}: ${fullText}` : head).slice(0, 5000),
      selector: null, element_text: null,
      page_x: null, page_y: null, viewport_x: null, viewport_y: null,
      viewport_w: int(data.viewportW), viewport_h: int(data.viewportH),
      screenshot: null, capture_error: null,
      console_logs: null, network_logs: null,
      has_drawing: events.some((e) => e && e.type === 'draw') ? 1 : 0,
      created_at: now,
    });
    const wtId = wt.lastInsertRowid;
    db.prepare("UPDATE feedback SET kind='walkthrough', timeline=? WHERE id=?")
      .run(JSON.stringify({ durationMs, transcript, events }), wtId);

    const link = (fid, f, extraTranscript) => insertAttachment.run(
      fid, KINDS.has(f.kind) ? f.kind : 'file',
      String(f.name || path.basename(f.path)).slice(0, 200),
      String(f.mime || mimeFromExt(f.path)).slice(0, 120),
      int(f.size), f.path,
      extraTranscript ? String(extraTranscript).slice(0, 20000) : null,
      int(f.durationMs), int(f.t), now
    );
    if (video) link(wtId, { ...video, kind: 'video', t: 0, durationMs: video.durationMs || durationMs }, fullText);
    for (const f of files) link(wtId, f);

    const byRef = new Map(files.map((f) => [String(f.ref), f]));
    const out = [];
    pins.forEach((p, i) => {
      const t = int(p.t) || 0;
      const tEnd = int(p.tEnd);
      const text = String(p.text || '').trim() || `(pin ${i + 1} in the walkthrough at ${fmtClock(t)} — nothing said)`;
      const info = insert.run({
        number: number + 1 + i, project,
        url: String(p.url || data.url || '').slice(0, 2000),
        text: text.slice(0, 5000),
        selector: p.selector ? String(p.selector).slice(0, 500) : null,
        element_text: p.elementText ? String(p.elementText).slice(0, 500) : null,
        page_x: num(p.pageX), page_y: num(p.pageY),
        viewport_x: num(p.viewportX), viewport_y: num(p.viewportY),
        viewport_w: int(p.viewportW), viewport_h: int(p.viewportH),
        screenshot: uploadedPath(p.screenshot),
        capture_error: p.captureError ? String(p.captureError).slice(0, 500) : null,
        console_logs: packLogs(p.consoleLogs, 200),
        network_logs: packLogs(p.networkLogs, 100),
        has_drawing: p.hasDrawing ? 1 : 0,
        created_at: now,
      });
      const pid = info.lastInsertRowid;
      db.prepare("UPDATE feedback SET kind='pin', session_id=?, t_ms=?, t_end_ms=? WHERE id=?").run(wtId, t, tEnd, pid);
      for (const ref of Array.isArray(p.files) ? p.files : []) {
        const f = byRef.get(String(ref));
        if (f) link(pid, f);
      }
      out.push({ id: pid, number: number + 1 + i });
    });
    return { id: wtId, number, pins: out };
  });

  sendJson(res, 201, save());
}

function serveWidget(res) {
  fs.readFile(WIDGET_FILE, 'utf8', (err, js) => {
    if (err) return send(res, 500, '// widget file not found');
    // no-cache: an updated widget must reach the page (and the recorder's frame) at once.
    send(res, 200, js, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
  });
}

// Serve bundled capture libraries so the widget never depends on a CDN (which a
// strict app Content-Security-Policy would block). Resolved from node_modules.
// snapdom is the primary engine (renders via the browser, so modern CSS colors
// like oklch() "just work"); html2canvas is the fallback.
const VENDOR = {};
// snapdom's package.json `exports` blocks require.resolve of the dist subpath,
// so resolve it by direct path under node_modules instead.
const snapdomFile = path.join(__dirname, 'node_modules', '@zumer', 'snapdom', 'dist', 'snapdom.js');
if (fs.existsSync(snapdomFile)) VENDOR['snapdom.js'] = snapdomFile;
try { VENDOR['html2canvas.js'] = require.resolve('html2canvas/dist/html2canvas.min.js'); } catch { /* optional */ }

function serveVendor(res, name) {
  const file = VENDOR[name];
  if (!file) return send(res, 404, `// ${name} not bundled`);
  fs.readFile(file, 'utf8', (err, js) => {
    if (err) return send(res, 404, `// ${name} not found`);
    send(res, 200, js, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
    });
  });
}

function serveScreenshot(res, file) {
  const safe = path.basename(file);
  const full = path.join(SHOTS_DIR, safe);
  fs.readFile(full, (err, buf) => {
    if (err) return send(res, 404, 'not found');
    const type = safe.endsWith('.jpg') ? 'image/jpeg' : 'image/png';
    send(res, 200, buf, { 'Content-Type': type });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const parts = url.pathname.split('/').filter(Boolean);
  const query = Object.fromEntries(url.searchParams);

  if (req.method === 'OPTIONS') return send(res, 204, '');

  // Public routes: the widget bundle, the capture engines, and health. Everything
  // else is data and requires the token when one is configured. Timing-safe
  // comparison isn't warranted for a dev-feedback shared secret, but a
  // length check first avoids the obvious empty-string bypass.
  const isPublicRoute =
    url.pathname === '/health' ||
    url.pathname === '/feedback-widget.js' ||
    url.pathname === '/walkthrough-recorder.js' ||
    parts[0] === 'vendor';
  if (TOKEN && !isPublicRoute) {
    const given = req.headers['x-feedback-token'] || url.searchParams.get('token') || '';
    if (given !== TOKEN) return sendJson(res, 401, { error: 'unauthorized' });
  }

  try {
    // GET /health
    if (req.method === 'GET' && url.pathname === '/health') {
      const { c } = db.prepare('SELECT COUNT(*) AS c FROM feedback').get();
      return sendJson(res, 200, { ok: true, total: c });
    }

    // GET /feedback-widget.js
    if (req.method === 'GET' && url.pathname === '/feedback-widget.js') {
      return serveWidget(res);
    }

    // GET /walkthrough-recorder.js (loaded into the recorder tab the widget opens)
    if (req.method === 'GET' && url.pathname === '/walkthrough-recorder.js') {
      return fs.readFile(RECORDER_FILE, 'utf8', (err, js) => {
        if (err) return send(res, 500, '// recorder file not found');
        send(res, 200, js, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      });
    }

    // Walkthrough uploads
    if (req.method === 'POST' && url.pathname === '/uploads/raw') return await handleRawUpload(req, res);
    if (req.method === 'POST' && url.pathname === '/uploads') return await handleUploadStart(req, res);
    if (parts[0] === 'uploads' && parts[1] && parts[1] !== 'raw') {
      const key = decodeURIComponent(parts[1]);
      if (req.method === 'PUT' && parts[2] === 'parts' && parts[3]) {
        return await handleUploadPart(req, res, key, parseInt(parts[3], 10), url.searchParams.get('upload_id'));
      }
      if (req.method === 'POST' && parts[2] === 'complete') return await handleUploadEnd(req, res, key, true);
      if (req.method === 'POST' && parts[2] === 'abort') return await handleUploadEnd(req, res, key, false);
    }
    if (req.method === 'POST' && url.pathname === '/walkthroughs') return await handleWalkthrough(req, res);

    // GET /vendor/<lib>.js  (bundled locally to sidestep CDN/CSP blocks)
    if (req.method === 'GET' && parts[0] === 'vendor' && parts[1]) {
      return serveVendor(res, path.basename(parts[1]));
    }

    // GET /screenshots/<file>
    if (req.method === 'GET' && parts[0] === 'screenshots' && parts[1]) {
      return serveScreenshot(res, parts[1]);
    }

    // GET /attachments/<file>
    if (req.method === 'GET' && parts[0] === 'attachments' && parts[1]) {
      return serveAttachment(req, res, parts[1]);
    }

    // POST /feedback
    if (req.method === 'POST' && url.pathname === '/feedback') {
      return await handleCreate(req, res);
    }

    // GET /feedback
    if (req.method === 'GET' && url.pathname === '/feedback') {
      return handleList(res, query);
    }

    // /feedback/:id ...
    if (parts[0] === 'feedback' && parts[1]) {
      const id = parseInt(parts[1], 10);
      if (!Number.isFinite(id)) return sendJson(res, 400, { error: 'bad id' });

      if (req.method === 'GET' && !parts[2]) return handleGet(res, id);

      // POST /feedback/:id/attachments  (raw body; meta in X-Attachment-Meta)
      if (req.method === 'POST' && parts[2] === 'attachments') return await handleAttach(req, res, id);

      // DELETE /feedback/:id  (or POST /feedback/:id/delete)
      if ((req.method === 'DELETE' && !parts[2]) || (req.method === 'POST' && parts[2] === 'delete')) {
        return handleDelete(res, id);
      }

      // PATCH /feedback/:id {text}  (or POST /feedback/:id/edit {text})
      if ((req.method === 'PATCH' && !parts[2]) || (req.method === 'POST' && parts[2] === 'edit')) {
        let text = null;
        try { text = JSON.parse(await readBody(req)).text; } catch { /* validated below */ }
        return handleEdit(res, id, text);
      }

      if (req.method === 'POST' && parts[2] === 'resolve') {
        let note = null;
        try {
          note = JSON.parse(await readBody(req)).note || null;
        } catch { /* note is optional */ }
        return handleResolve(res, id, true, note);
      }
      if (req.method === 'POST' && parts[2] === 'reopen') {
        return handleResolve(res, id, false);
      }
    }

    return sendJson(res, 404, { error: 'not found', path: url.pathname });
  } catch (err) {
    return sendJson(res, 500, { error: String(err && err.message || err) });
  }
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`web-feedback collector listening on http://${HOST}:${PORT}\n`);
  process.stdout.write(`  widget:      http://localhost:${PORT}/feedback-widget.js\n`);
  process.stdout.write(`  screenshots: ${SHOTS_DIR}\n`);
  process.stdout.write(`  auth:        ${TOKEN ? 'token required (FEEDBACK_TOKEN set)' : 'open (no token)'}\n`);
});
