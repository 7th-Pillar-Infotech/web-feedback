/**
 * web-feedback collector — Cloudflare Worker edition.
 *
 * Same HTTP API as server/feedback-server.js, so the same widget and the same
 * feedback-cli (in remote mode) talk to it unchanged:
 *
 *   GET    /health
 *   GET    /feedback-widget.js          the browser widget
 *   GET    /vendor/snapdom.js           bundled capture engine
 *   POST   /feedback                    create (with screenshot + debug logs)
 *   GET    /feedback?status&project     list
 *   GET    /feedback/:id                one item
 *   PATCH  /feedback/:id  {text}        edit
 *   DELETE /feedback/:id                delete (+ screenshot)
 *   POST   /feedback/:id/resolve {note} resolve
 *   POST   /feedback/:id/reopen         reopen
 *   GET    /screenshots/<key>           the annotated PNG
 *   POST   /feedback/:id/attachments    raw body upload (voice / video / image / file)
 *                                       meta in X-Attachment-Meta (URI-encoded JSON)
 *   GET    /attachments/<key>           the file, Range-aware (needs R2)
 *
 * Walkthroughs (one continuous recording, pins dropped along the way):
 *   GET    /walkthrough-recorder.js     the recorder tab's code (public)
 *   POST   /uploads/raw                 raw body (screenshots, files) → {path}
 *   POST   /uploads {project,kind,name,mime}      start an R2 multipart upload
 *   PUT    /uploads/:key/parts/:n?upload_id=      one part (all but the last the same size)
 *   POST   /uploads/:key/complete {upload_id, parts}
 *   POST   /uploads/:key/abort {upload_id}
 *   POST   /walkthroughs                save the walkthrough + one item per pin
 *
 * Storage: D1 for rows (binding DB), R2 for screenshots (binding SHOTS). If no
 * R2 bucket is bound, small screenshots are stored inline in D1 instead, so the
 * Worker still works on a D1-only setup.
 *
 * Auth: set the FEEDBACK_TOKEN secret (`wrangler secret put FEEDBACK_TOKEN`).
 * When set, every data route requires it via the X-Feedback-Token header or
 * ?token=. The widget/vendor/health routes stay public so the widget can load.
 */
import { WIDGET_JS, SNAPDOM_JS, RECORDER_JS } from './assets.gen.js';

// D1 has a ~1MB limit per bound value; keep well under it when there's no R2.
const MAX_INLINE_SHOT = 700 * 1024;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Feedback-Token, X-Attachment-Meta',
  'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
};

// Workers cap request bodies at 100MB (Free/Pro). Stay just under it.
const MAX_ATTACHMENT = 95 * 1024 * 1024;
const KINDS = new Set(['audio', 'video', 'image', 'file']);
const EXT_BY_MIME = {
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav',
  'video/webm': 'webm', 'video/mp4': 'mp4', 'video/quicktime': 'mov',
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'application/json': 'json',
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });

const js = (body, cache) =>
  new Response(body, {
    headers: {
      ...CORS,
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': cache || 'public, max-age=300',
    },
  });

const nowIso = () => new Date().toISOString();
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const int = (v) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : null);
const str = (v, max) => (v == null ? null : String(v).slice(0, max));

// Bound JSON blob for the console/network debug capture.
function packLogs(arr, maxItems) {
  if (!Array.isArray(arr) || !arr.length) return null;
  const trimmed = arr.slice(-maxItems);
  let out = JSON.stringify(trimmed);
  while (out.length > 256 * 1024 && trimmed.length > 1) {
    trimmed.shift();
    out = JSON.stringify(trimmed);
  }
  return out;
}

function decodeDataUrl(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const m = dataUrl.match(/^data:image\/(png|jpeg);base64,(.+)$/s);
  if (!m) return null;
  const binary = atob(m[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { ext: m[1] === 'jpeg' ? 'jpg' : 'png', bytes, base64: m[2] };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);
    const method = request.method;

    if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    // Public routes: the widget bundle, the capture engine, health.
    const isPublic =
      url.pathname === '/health' || url.pathname === '/feedback-widget.js' ||
      url.pathname === '/walkthrough-recorder.js' || parts[0] === 'vendor';
    if (env.FEEDBACK_TOKEN && !isPublic) {
      const given = request.headers.get('X-Feedback-Token') || url.searchParams.get('token') || '';
      if (given !== env.FEEDBACK_TOKEN) return json({ error: 'unauthorized' }, 401);
    }

    try {
      // no-cache: the widget and the recorder talk to each other, so after a
      // deploy both must be the new version at once.
      if (method === 'GET' && url.pathname === '/feedback-widget.js') return js(WIDGET_JS, 'no-cache');
      if (method === 'GET' && url.pathname === '/walkthrough-recorder.js') return js(RECORDER_JS, 'no-cache');

      if (parts[0] === 'uploads') {
        if (!env.SHOTS) return json({ error: 'walkthroughs need an R2 bucket bound as SHOTS' }, 501);
        if (method === 'POST' && parts[1] === 'raw' && !parts[2]) return rawUpload(request, env);
        if (method === 'POST' && !parts[1]) return uploadStart(request, env);
        const key = decodeURIComponent(parts[1] || '');
        if (method === 'PUT' && parts[2] === 'parts' && parts[3]) {
          return uploadPart(request, env, key, parseInt(parts[3], 10), url.searchParams.get('upload_id'));
        }
        if (method === 'POST' && parts[2] === 'complete') return uploadEnd(request, env, key, true);
        if (method === 'POST' && parts[2] === 'abort') return uploadEnd(request, env, key, false);
      }
      if (method === 'POST' && url.pathname === '/walkthroughs') return walkthrough(request, env);

      if (method === 'GET' && parts[0] === 'vendor') {
        if (parts[1] === 'snapdom.js' && SNAPDOM_JS) return js(SNAPDOM_JS);
        return new Response('// not bundled', { status: 404, headers: CORS });
      }

      if (method === 'GET' && url.pathname === '/health') {
        const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM feedback').first();
        return json({ ok: true, total: row ? row.c : 0, storage: env.SHOTS ? 'r2' : 'd1-inline' });
      }

      if (method === 'GET' && parts[0] === 'screenshots' && parts[1]) {
        return serveShot(env, decodeURIComponent(parts[1]));
      }

      if (method === 'GET' && parts[0] === 'attachments' && parts[1]) {
        return serveAttachment(request, env, decodeURIComponent(parts[1]));
      }

      if (url.pathname === '/feedback' && method === 'POST') return create(request, env);
      if (url.pathname === '/feedback' && method === 'GET') return list(env, url);

      if (parts[0] === 'feedback' && parts[1]) {
        const id = parseInt(parts[1], 10);
        if (!Number.isFinite(id)) return json({ error: 'bad id' }, 400);

        if (method === 'GET' && !parts[2]) {
          const row = await env.DB.prepare('SELECT * FROM feedback WHERE id = ?').bind(id).first();
          if (!row) return json({ error: 'not found' }, 404);
          delete row.screenshot_data;
          await withAttachments(env, [row]);
          return json(row);
        }

        if (method === 'POST' && parts[2] === 'attachments') return attach(request, env, id);

        if ((method === 'DELETE' && !parts[2]) || (method === 'POST' && parts[2] === 'delete')) {
          return remove(env, id);
        }

        if ((method === 'PATCH' && !parts[2]) || (method === 'POST' && parts[2] === 'edit')) {
          const body = await request.json().catch(() => ({}));
          const text = (body.text || '').trim();
          if (!text) return json({ error: 'text is required' }, 400);
          const res = await env.DB.prepare('UPDATE feedback SET text = ? WHERE id = ?')
            .bind(text.slice(0, 5000), id)
            .run();
          if (!res.meta.changes) return json({ error: 'not found' }, 404);
          return json(await env.DB.prepare('SELECT * FROM feedback WHERE id = ?').bind(id).first());
        }

        if (method === 'POST' && parts[2] === 'resolve') {
          const body = await request.json().catch(() => ({}));
          return setStatus(env, id, true, body.note || null);
        }
        if (method === 'POST' && parts[2] === 'reopen') return setStatus(env, id, false, null);
      }

      return json({ error: 'not found', path: url.pathname }, 404);
    } catch (err) {
      return json({ error: String((err && err.message) || err) }, 500);
    }
  },
};

async function create(request, env) {
  const data = await request.json().catch(() => null);
  if (!data) return json({ error: 'invalid JSON body' }, 400);
  // Text is optional when the note carries media (voice, recording, drawing,
  // files) — the widget says so with `media: [...]`.
  const media = Array.isArray(data.media) ? data.media.filter(Boolean).map(String) : [];
  const text = String(data.text || '').trim();
  if (!text && !media.length) {
    return json({ error: 'feedback text (or an attachment/drawing) is required' }, 400);
  }

  const project = String(data.project || data.host || 'app').slice(0, 200);
  const seq = await env.DB.prepare(
    'SELECT COALESCE(MAX(number), 0) AS n FROM feedback WHERE project = ?'
  )
    .bind(project)
    .first();
  const number = (seq ? seq.n : 0) + 1;

  const insert = await env.DB.prepare(
    `INSERT INTO feedback
       (number, project, url, text, selector, element_text,
        page_x, page_y, viewport_x, viewport_y, viewport_w, viewport_h,
        screenshot, capture_error, console_logs, network_logs, has_drawing, status, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'open',?)`
  )
    .bind(
      number,
      project,
      str(data.url, 2000) || '',
      (text || `(${media.join(', ')} — no text)`).slice(0, 5000),
      str(data.selector, 500),
      str(data.elementText, 500),
      num(data.pageX),
      num(data.pageY),
      num(data.viewportX),
      num(data.viewportY),
      int(data.viewportW),
      int(data.viewportH),
      null,
      str(data.captureError, 500),
      packLogs(data.consoleLogs, 200),
      packLogs(data.networkLogs, 100),
      data.hasDrawing ? 1 : 0,
      nowIso()
    )
    .run();

  const id = insert.meta.last_row_id;
  const stored = await saveShot(env, data.screenshot, project, id);
  if (stored.path) {
    await env.DB.prepare('UPDATE feedback SET screenshot = ? WHERE id = ?').bind(stored.path, id).run();
  } else if (stored.error) {
    await env.DB.prepare(
      'UPDATE feedback SET capture_error = COALESCE(capture_error, ?) WHERE id = ?'
    )
      .bind(stored.error, id)
      .run();
  }

  return json({ id, number, project, screenshot: stored.path, capture_error: stored.error }, 201);
}

// R2 when bound; otherwise inline base64 in D1 for anything small enough.
async function saveShot(env, dataUrl, project, id) {
  const decoded = decodeDataUrl(dataUrl);
  if (!decoded) return { path: null, error: null };
  const safeProject = String(project || 'app').replace(/[^a-z0-9._-]/gi, '_').slice(0, 40);
  const key = `${safeProject}-${id}.${decoded.ext}`;

  if (env.SHOTS) {
    await env.SHOTS.put(key, decoded.bytes, {
      httpMetadata: { contentType: decoded.ext === 'jpg' ? 'image/jpeg' : 'image/png' },
    });
    return { path: `screenshots/${key}`, error: null };
  }

  if (decoded.base64.length > MAX_INLINE_SHOT) {
    return {
      path: null,
      error: `screenshot dropped: ${Math.round(decoded.base64.length / 1024)}kB exceeds the D1 inline limit — bind an R2 bucket (SHOTS) to keep full-page captures.`,
    };
  }
  await env.DB.prepare('UPDATE feedback SET screenshot_data = ? WHERE id = ?')
    .bind(decoded.base64, id)
    .run();
  return { path: `screenshots/${key}`, error: null };
}

async function serveShot(env, key) {
  if (env.SHOTS) {
    const obj = await env.SHOTS.get(key);
    if (!obj) return new Response('not found', { status: 404, headers: CORS });
    return new Response(obj.body, {
      headers: {
        ...CORS,
        'Content-Type': obj.httpMetadata?.contentType || 'image/png',
        'Cache-Control': 'public, max-age=3600',
      },
    });
  }
  // Inline fallback: the key ends in -<id>.<ext>
  const m = key.match(/-(\d+)\.(png|jpg)$/);
  if (!m) return new Response('not found', { status: 404, headers: CORS });
  const row = await env.DB.prepare('SELECT screenshot_data FROM feedback WHERE id = ?')
    .bind(parseInt(m[1], 10))
    .first();
  if (!row || !row.screenshot_data) return new Response('not found', { status: 404, headers: CORS });
  const binary = atob(row.screenshot_data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Response(bytes, {
    headers: {
      ...CORS,
      'Content-Type': m[2] === 'jpg' ? 'image/jpeg' : 'image/png',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}

async function list(env, url) {
  const clauses = [];
  const params = [];
  const status = url.searchParams.get('status');
  const project = url.searchParams.get('project');
  if (status) { clauses.push('status = ?'); params.push(status); }
  if (project) { clauses.push('project = ?'); params.push(project); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(parseInt(url.searchParams.get('limit'), 10) || 200, 1000);
  // screenshot_data is deliberately excluded — it would bloat every list call.
  const stmt = env.DB.prepare(
    `SELECT id, number, project, url, text, selector, element_text, page_x, page_y,
            viewport_x, viewport_y, viewport_w, viewport_h, screenshot, capture_error,
            console_logs, network_logs, has_drawing, kind, session_id, t_ms, t_end_ms,
            status, created_at, resolved_at, resolution_note
       FROM feedback ${where} ORDER BY created_at DESC LIMIT ?`
  );
  const res = await stmt.bind(...params, limit).all();
  await withAttachments(env, res.results);
  return json({ count: res.results.length, feedback: res.results });
}

async function setStatus(env, id, resolve, note) {
  const sql = resolve
    ? "UPDATE feedback SET status='resolved', resolved_at=?, resolution_note=? WHERE id=?"
    : "UPDATE feedback SET status='open', resolved_at=NULL, resolution_note=NULL WHERE id=?";
  const stmt = resolve
    ? env.DB.prepare(sql).bind(nowIso(), note, id)
    : env.DB.prepare(sql).bind(id);
  const res = await stmt.run();
  if (!res.meta.changes) return json({ error: 'not found' }, 404);
  // A walkthrough resolves itself once all its pins are resolved, and reopens
  // when any of them is reopened.
  const row = await env.DB.prepare('SELECT session_id FROM feedback WHERE id = ?').bind(id).first();
  if (row && row.session_id) {
    const open = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM feedback WHERE session_id = ? AND status = 'open'"
    ).bind(row.session_id).first();
    if (resolve && !(open && open.c)) {
      await env.DB.prepare(
        "UPDATE feedback SET status='resolved', resolved_at=?, resolution_note=? WHERE id=? AND status='open'"
      ).bind(nowIso(), 'All pins resolved', row.session_id).run();
    } else if (!resolve) {
      await env.DB.prepare(
        "UPDATE feedback SET status='open', resolved_at=NULL, resolution_note=NULL WHERE id=?"
      ).bind(row.session_id).run();
    }
  }
  const out = await env.DB.prepare('SELECT * FROM feedback WHERE id = ?').bind(id).first();
  if (out) delete out.screenshot_data;
  return json(out);
}

// Deleting a walkthrough takes its pins with it. A walkthrough and its pins
// share uploaded files, so a file is removed only once nothing points at it.
async function remove(env, id) {
  const row = await env.DB.prepare('SELECT id, number FROM feedback WHERE id = ?').bind(id).first();
  if (!row) return json({ error: 'not found' }, 404);
  const kids = await env.DB.prepare('SELECT id FROM feedback WHERE session_id = ?').bind(id).all();
  const ids = [id, ...kids.results.map((r) => r.id)].slice(0, 90);
  const ph = ids.map(() => '?').join(',');
  const shots = await env.DB.prepare(`SELECT screenshot FROM feedback WHERE id IN (${ph})`).bind(...ids).all();
  const atts = await env.DB.prepare(`SELECT DISTINCT path FROM attachments WHERE feedback_id IN (${ph})`).bind(...ids).all();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM attachments WHERE feedback_id IN (${ph})`).bind(...ids),
    env.DB.prepare(`DELETE FROM feedback WHERE id IN (${ph})`).bind(...ids),
  ]);
  if (env.SHOTS) {
    const paths = new Set([
      ...shots.results.map((r) => r.screenshot).filter(Boolean),
      ...atts.results.map((r) => r.path),
    ]);
    const gone = [];
    for (const p of paths) {
      const a = await env.DB.prepare('SELECT 1 AS x FROM attachments WHERE path = ? LIMIT 1').bind(p).first();
      const f = await env.DB.prepare('SELECT 1 AS x FROM feedback WHERE screenshot = ? LIMIT 1').bind(p).first();
      if (!a && !f) gone.push(r2Key(p));
    }
    if (gone.length) await env.SHOTS.delete(gone);
  }
  return json({ deleted: id, number: row.number, also_deleted: ids.slice(1) });
}

// Stored path → R2 key. Screenshots sit at the bucket root, files under att/.
function r2Key(p) {
  const s = String(p);
  return s.startsWith('attachments/') ? 'att/' + s.slice('attachments/'.length) : s.replace(/^screenshots\//, '');
}

// ---- attachments -------------------------------------------------------------
// Bytes live in R2 under att/<key>; served at /attachments/<key>.

async function withAttachments(env, rows) {
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  const all = [];
  // D1 caps bound parameters per statement (100) — chunk the IN list.
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const res = await env.DB.prepare(
      `SELECT * FROM attachments WHERE feedback_id IN (${chunk.map(() => '?').join(',')}) ORDER BY id`
    )
      .bind(...chunk)
      .all();
    all.push(...res.results);
  }
  for (const r of rows) r.attachments = all.filter((a) => a.feedback_id === r.id);
  return rows;
}

function attachmentExt(mime, name) {
  const base = String(mime || '').split(';')[0].trim().toLowerCase();
  if (EXT_BY_MIME[base]) return EXT_BY_MIME[base];
  const m = String(name || '').match(/\.([a-z0-9]{1,8})$/i);
  return m ? m[1].toLowerCase() : 'bin';
}

async function attach(request, env, id) {
  if (!env.SHOTS) {
    return json({ error: 'attachments need an R2 bucket bound as SHOTS' }, 501);
  }
  const fb = await env.DB.prepare('SELECT id, project FROM feedback WHERE id = ?').bind(id).first();
  if (!fb) return json({ error: 'not found' }, 404);

  let meta = {};
  try { meta = JSON.parse(decodeURIComponent(request.headers.get('X-Attachment-Meta') || '%7B%7D')); } catch { /* optional */ }
  const len = parseInt(request.headers.get('Content-Length') || '0', 10);
  if (len > MAX_ATTACHMENT) return json({ error: 'attachment too large (max 95MB)' }, 413);

  // Stream straight into R2 when the length is known (it is for fetch() with a
  // Blob body) so a large recording never sits in the Worker's 128MB of memory.
  if (!len) return json({ error: 'empty attachment (or missing Content-Length)' }, 400);

  const mime = String(request.headers.get('Content-Type') || 'application/octet-stream').slice(0, 120);
  const kind = KINDS.has(meta.kind) ? meta.kind : 'file';
  const safeProject = String(fb.project || 'app').replace(/[^a-z0-9._-]/gi, '_').slice(0, 40);
  const count = await env.DB.prepare('SELECT COUNT(*) AS c FROM attachments WHERE feedback_id = ?').bind(id).first();
  const key = `${safeProject}-${id}-${(count ? count.c : 0) + 1}-${kind}.${attachmentExt(mime, meta.name)}`;

  const put = await env.SHOTS.put('att/' + key, request.body, { httpMetadata: { contentType: mime } });
  const size = put ? put.size : len;
  const ins = await env.DB.prepare(
    `INSERT INTO attachments (feedback_id, kind, name, mime, size, path, transcript, duration_ms, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`
  )
    .bind(
      id, kind,
      meta.name ? String(meta.name).slice(0, 200) : key,
      mime, size, `attachments/${key}`,
      meta.transcript ? String(meta.transcript).slice(0, 20000) : null,
      int(meta.durationMs),
      nowIso()
    )
    .run();
  const row = await env.DB.prepare('SELECT * FROM attachments WHERE id = ?').bind(ins.meta.last_row_id).first();
  return json(row, 201);
}

// Range-aware so <video>/<audio> can seek.
async function serveAttachment(request, env, key) {
  if (!env.SHOTS) return new Response('not found', { status: 404, headers: CORS });
  const rangeHeader = request.headers.get('Range');
  const obj = await env.SHOTS.get('att/' + key, rangeHeader ? { range: request.headers } : undefined);
  if (!obj) return new Response('not found', { status: 404, headers: CORS });
  const headers = {
    ...CORS,
    'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
  };
  if (rangeHeader && obj.range) {
    const r = obj.range;
    const offset = r.offset ?? (r.suffix != null ? obj.size - r.suffix : 0);
    const length = r.length ?? (r.suffix != null ? r.suffix : obj.size - offset);
    headers['Content-Range'] = `bytes ${offset}-${offset + length - 1}/${obj.size}`;
    headers['Content-Length'] = String(length);
    return new Response(obj.body, { status: 206, headers });
  }
  headers['Content-Length'] = String(obj.size);
  return new Response(obj.body, { headers });
}

// ---- walkthroughs ------------------------------------------------------------
// The recorder uploads while it records: the video as an R2 multipart upload
// (so a long walkthrough never has to fit in one 100 MB request), screenshots
// and files the moment they are added. POST /walkthroughs then saves the
// walkthrough row plus one ordinary feedback row per pin, all pointing at those
// already-uploaded files.

function newKey(project, kind, mime, name) {
  const k = KINDS.has(kind) ? kind : 'file';
  const rand = Date.now().toString(36) + crypto.randomUUID().slice(0, 8);
  const safeProject = String(project || 'app').replace(/[^a-z0-9._-]/gi, '_').slice(0, 40);
  return `${safeProject}-wt-${rand}-${k}.${attachmentExt(mime, name)}`;
}

function metaOf(request) {
  try { return JSON.parse(decodeURIComponent(request.headers.get('X-Attachment-Meta') || '%7B%7D')); } catch { return {}; }
}

async function rawUpload(request, env) {
  const meta = metaOf(request);
  const len = parseInt(request.headers.get('Content-Length') || '0', 10);
  if (!len) return json({ error: 'empty upload (or missing Content-Length)' }, 400);
  if (len > MAX_ATTACHMENT) return json({ error: 'file too large (max 95MB)' }, 413);
  const mime = String(request.headers.get('Content-Type') || 'application/octet-stream').slice(0, 120);
  const key = newKey(meta.project, meta.kind, mime, meta.name);
  const put = await env.SHOTS.put('att/' + key, request.body, { httpMetadata: { contentType: mime } });
  return json({ key, path: `attachments/${key}`, size: put ? put.size : len, mime }, 201);
}

async function uploadStart(request, env) {
  const data = await request.json().catch(() => ({}));
  const mime = String(data.mime || 'application/octet-stream').slice(0, 120);
  const key = newKey(data.project, data.kind, mime, data.name);
  const mpu = await env.SHOTS.createMultipartUpload('att/' + key, { httpMetadata: { contentType: mime } });
  return json({ key, upload_id: mpu.uploadId }, 201);
}

async function uploadPart(request, env, key, n, uploadId) {
  if (!uploadId || !Number.isFinite(n) || n < 1) return json({ error: 'bad part' }, 400);
  if (!parseInt(request.headers.get('Content-Length') || '0', 10)) return json({ error: 'empty part' }, 400);
  const mpu = env.SHOTS.resumeMultipartUpload('att/' + key, uploadId);
  const part = await mpu.uploadPart(n, request.body);
  return json({ partNumber: part.partNumber, etag: part.etag });
}

async function uploadEnd(request, env, key, complete) {
  const data = await request.json().catch(() => ({}));
  if (!complete) {
    if (data.upload_id) {
      try { await env.SHOTS.resumeMultipartUpload('att/' + key, data.upload_id).abort(); } catch { /* done already */ }
    }
    const used = await env.DB.prepare('SELECT 1 AS x FROM attachments WHERE path = ? LIMIT 1')
      .bind(`attachments/${key}`).first();
    const usedShot = await env.DB.prepare('SELECT 1 AS x FROM feedback WHERE screenshot = ? LIMIT 1')
      .bind(`attachments/${key}`).first();
    if (!used && !usedShot) await env.SHOTS.delete('att/' + key);
    return json({ aborted: key });
  }
  const parts = (Array.isArray(data.parts) ? data.parts : [])
    .map((p) => ({ partNumber: int(p.partNumber), etag: String(p.etag || '') }))
    .filter((p) => p.partNumber && p.etag)
    .sort((a, b) => a.partNumber - b.partNumber);
  if (!parts.length) return json({ error: 'no parts' }, 400);
  const obj = await env.SHOTS.resumeMultipartUpload('att/' + key, data.upload_id).complete(parts);
  return json({ key, path: `attachments/${key}`, size: obj.size, mime: obj.httpMetadata?.contentType || null });
}

async function uploadedPath(env, p) {
  const s = String(p || '');
  if (!/^attachments\/[^/]+$/.test(s)) return null;
  const head = await env.SHOTS.head(r2Key(s));
  return head ? s : null;
}

const clockOf = (ms) => {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
};

async function walkthrough(request, env) {
  if (!env.SHOTS) return json({ error: 'walkthroughs need an R2 bucket bound as SHOTS' }, 501);
  const data = await request.json().catch(() => null);
  if (!data) return json({ error: 'invalid JSON body' }, 400);
  const project = String(data.project || 'app').slice(0, 200);
  const durationMs = int(data.durationMs) || 0;
  const transcript = Array.isArray(data.transcript) ? data.transcript.slice(0, 5000) : [];
  const events = Array.isArray(data.events) ? data.events.slice(0, 5000) : [];
  const pins = Array.isArray(data.pins) ? data.pins.slice(0, 200) : [];
  const files = [];
  for (const f of Array.isArray(data.files) ? data.files.slice(0, 300) : []) {
    const p = await uploadedPath(env, f.path);
    if (p) files.push({ ...f, path: p });
  }
  const videoPath = data.video ? await uploadedPath(env, data.video.path) : null;
  const video = videoPath ? { ...data.video, path: videoPath } : null;
  if (!video && !pins.length && !files.length) return json({ error: 'nothing to save' }, 400);

  const fullText = transcript.map((s) => String(s.text || '').trim()).filter(Boolean).join(' ');
  const summary = String(data.text || '').trim();
  const head = `Walkthrough · ${clockOf(durationMs)} · ${pins.length} pin${pins.length === 1 ? '' : 's'}`;
  const now = nowIso();

  const seq = await env.DB.prepare('SELECT COALESCE(MAX(number), 0) AS n FROM feedback WHERE project = ?')
    .bind(project).first();
  const number = (seq ? seq.n : 0) + 1;

  const INSERT = `INSERT INTO feedback
       (number, project, url, text, selector, element_text,
        page_x, page_y, viewport_x, viewport_y, viewport_w, viewport_h,
        screenshot, capture_error, console_logs, network_logs, has_drawing,
        kind, session_id, t_ms, t_end_ms, timeline, status, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'open',?)`;
  const wt = await env.DB.prepare(INSERT).bind(
    number, project, str(data.url, 2000) || '',
    (summary ? `${head} — ${summary}` : fullText ? `${head}: ${fullText}` : head).slice(0, 5000),
    null, null, null, null, null, null, int(data.viewportW), int(data.viewportH),
    null, null, null, null, events.some((e) => e && e.type === 'draw') ? 1 : 0,
    'walkthrough', null, null, null, JSON.stringify({ durationMs, transcript, events }), now
  ).run();
  const wtId = wt.meta.last_row_id;

  const ATT = `INSERT INTO attachments (feedback_id, kind, name, mime, size, path, transcript, duration_ms, t_ms, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`;
  const linkStmt = (fid, f, tr) => env.DB.prepare(ATT).bind(
    fid, KINDS.has(f.kind) ? f.kind : 'file',
    String(f.name || f.path.split('/').pop()).slice(0, 200),
    String(f.mime || 'application/octet-stream').slice(0, 120),
    int(f.size), f.path, tr ? String(tr).slice(0, 20000) : null,
    int(f.durationMs), int(f.t), now
  );
  const links = [];
  if (video) links.push(linkStmt(wtId, { ...video, kind: 'video', t: 0, durationMs: video.durationMs || durationMs }, fullText));
  for (const f of files) links.push(linkStmt(wtId, f));

  const byRef = new Map(files.map((f) => [String(f.ref), f]));
  const out = [];
  for (let i = 0; i < pins.length; i++) {
    const p = pins[i];
    const t = int(p.t) || 0;
    const text = String(p.text || '').trim() || `(pin ${i + 1} in the walkthrough at ${clockOf(t)} — nothing said)`;
    const shot = await uploadedPath(env, p.screenshot);
    const ins = await env.DB.prepare(INSERT).bind(
      number + 1 + i, project, str(p.url || data.url, 2000) || '', text.slice(0, 5000),
      str(p.selector, 500), str(p.elementText, 500),
      num(p.pageX), num(p.pageY), num(p.viewportX), num(p.viewportY), int(p.viewportW), int(p.viewportH),
      shot, str(p.captureError, 500), packLogs(p.consoleLogs, 200), packLogs(p.networkLogs, 100),
      p.hasDrawing ? 1 : 0, 'pin', wtId, t, int(p.tEnd), null, now
    ).run();
    const pid = ins.meta.last_row_id;
    for (const ref of Array.isArray(p.files) ? p.files : []) {
      const f = byRef.get(String(ref));
      if (f) links.push(linkStmt(pid, f));
    }
    out.push({ id: pid, number: number + 1 + i });
  }
  for (let i = 0; i < links.length; i += 50) await env.DB.batch(links.slice(i, i + 50));
  return json({ id: wtId, number, pins: out }, 201);
}
