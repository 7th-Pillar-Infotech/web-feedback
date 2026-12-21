#!/usr/bin/env node
'use strict';

/**
 * feedback-cli — the interface Claude uses to work through feedback.
 *
 * Two backends, same commands:
 *   local  (default)  talks straight to the SQLite DB — works whether or not the
 *                     collector process is running.
 *   remote            talks HTTP to a hosted collector (VPS or Cloudflare Worker).
 *                     Enabled by FEEDBACK_SERVER=https://… (or --server URL).
 *                     Auth with FEEDBACK_TOKEN=… (or --token …) when the
 *                     collector requires one.
 *
 * Commands:
 *   list [--status open|resolved|all] [--project NAME]   list feedback (default: open)
 *   show <id>                                            full detail for one item (+ screenshot path)
 *   next [--project NAME]                                the oldest open item, as JSON
 *   resolve <id> [note...]                               mark an item resolved
 *   reopen <id>                                          move a resolved item back to open
 *   edit <id> <new text...>                              replace an item's feedback text
 *   delete <id>                                          permanently remove an item (+ its screenshot)
 *   clear [--project NAME] [--status ...] --yes          bulk-delete items (guarded by --yes)
 *   stats [--project NAME]                               counts of open/resolved
 *
 * Screenshot paths are absolute so Claude can Read them directly. In remote mode
 * screenshots are downloaded to a local cache first, so `screenshot_abs` is
 * always a real file on disk.
 *
 * Attachments (voice notes, screen recordings, images, files) come back on
 * `show`/`next` as `attachments[]`, each with `file_abs` (a local file — remote
 * ones are downloaded) and the live `transcript`. For videos, if ffmpeg is on
 * PATH, a contact sheet of frames is made (`frames_abs`, a JPG Claude can Read)
 * so what was shown on screen is visible, not just what was said.
 *
 * Walkthroughs (one continuous screen recording with pins dropped along the way)
 * are stored as a `walkthrough` item plus one ordinary item per pin. `show` on a
 * pin adds `walkthrough`: what was said around that pin, the events in its part
 * of the video, the video itself and a contact sheet of just that part. `show`
 * on the walkthrough gives the whole timeline in order.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const argv = process.argv.slice(2);
const cmd = argv[0];

function flag(name, def) {
  const i = argv.indexOf('--' + name);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : def;
}

const SERVER = (flag('server', process.env.FEEDBACK_SERVER || '') || '').replace(/\/+$/, '');
const TOKEN = flag('token', process.env.FEEDBACK_TOKEN || '');
const REMOTE = Boolean(SERVER);

function parseJson(s) {
  if (!s || typeof s !== 'string') return s || null;
  try { return JSON.parse(s); } catch { return s; }
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function die(msg) {
  process.stderr.write(msg + '\n');
  process.exit(1);
}

function fmtRow(r) {
  const mark = r.status === 'resolved' ? '✓' : '○';
  const where = r.selector ? ` @ ${r.selector}` : '';
  const tag = r.kind === 'walkthrough' ? '🎬 ' : '';
  return `${mark} #${r.number} [id ${r.id}] ${tag}${String(r.text).replace(/\s+/g, ' ').slice(0, 80)}${where}`;
}

function clock(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

// ---------------------------------------------------------------------------
// Backends. Both expose the same async surface so the commands below don't care
// where the feedback actually lives.
// ---------------------------------------------------------------------------

function localStore() {
  const { db, ATTACH_DIR, withAttachments, setStatus, deleteItem, filePath } = require('./db');

  const shotPath = (row) => (row.screenshot ? filePath(row.screenshot) : null);

  const where = (project, status) => {
    const clauses = [];
    const params = [];
    if (status && status !== 'all') { clauses.push('status = ?'); params.push(status); }
    if (project) { clauses.push('project = ?'); params.push(project); }
    return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
  };

  return {
    label: 'local SQLite',
    async list(project, status) {
      const w = where(project, status);
      return withAttachments(db.prepare(`SELECT * FROM feedback ${w.sql} ORDER BY number ASC`).all(...w.params));
    },
    async get(id) {
      const row = db.prepare('SELECT * FROM feedback WHERE id = ?').get(id);
      return row ? withAttachments(row) : null;
    },
    async setStatus(id, resolve, note) {
      setStatus(id, resolve, note);
    },
    async edit(id, text) {
      db.prepare('UPDATE feedback SET text = ? WHERE id = ?').run(text.slice(0, 5000), id);
    },
    async remove(row) {
      deleteItem(row.id);
    },
    // Screenshots are already local files.
    async localShot(row) {
      return shotPath(row);
    },
    async localAttachment(a) {
      return path.join(ATTACH_DIR, path.basename(a.path));
    },
  };
}

function remoteStore() {
  // Cache remote screenshots next to the local ones so Claude can Read them.
  const CACHE = path.join(__dirname, 'screenshots', 'remote');
  const ATT_CACHE = path.join(__dirname, 'attachments', 'remote');

  async function call(pathname, opts = {}) {
    const headers = Object.assign({}, opts.headers);
    if (TOKEN) headers['X-Feedback-Token'] = TOKEN;
    const res = await fetch(SERVER + pathname, { ...opts, headers });
    if (res.status === 401) die(`401 unauthorized from ${SERVER} — set FEEDBACK_TOKEN (or --token).`);
    if (!res.ok) die(`HTTP ${res.status} from ${SERVER}${pathname}`);
    return res;
  }

  return {
    label: `remote ${SERVER}`,
    async list(project, status) {
      const q = new URLSearchParams({ limit: '1000' });
      if (project) q.set('project', project);
      if (status && status !== 'all') q.set('status', status);
      const data = await (await call('/feedback?' + q)).json();
      return (data.feedback || []).sort((a, b) => (a.number || 0) - (b.number || 0));
    },
    async get(id) {
      const res = await fetch(SERVER + '/feedback/' + id, {
        headers: TOKEN ? { 'X-Feedback-Token': TOKEN } : {},
      });
      if (res.status === 404) return null;
      if (!res.ok) die(`HTTP ${res.status} fetching item ${id}`);
      return res.json();
    },
    async setStatus(id, resolve, note) {
      await call(`/feedback/${id}/${resolve ? 'resolve' : 'reopen'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: note || null }),
      });
    },
    async edit(id, text) {
      await call('/feedback/' + id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
    },
    async remove(row) {
      await call('/feedback/' + row.id, { method: 'DELETE' });
    },
    // Download the PNG once so `screenshot_abs` points at a real local file.
    async localShot(row) {
      if (!row.screenshot) return null;
      fs.mkdirSync(CACHE, { recursive: true });
      const file = path.join(CACHE, path.basename(row.screenshot));
      if (!fs.existsSync(file)) {
        const res = await fetch(SERVER + '/' + String(row.screenshot).replace(/^\/+/, ''), {
          headers: TOKEN ? { 'X-Feedback-Token': TOKEN } : {},
        });
        if (!res.ok) return null;
        fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      }
      return file;
    },
    async localAttachment(a) {
      fs.mkdirSync(ATT_CACHE, { recursive: true });
      const file = path.join(ATT_CACHE, path.basename(a.path));
      if (!fs.existsSync(file)) {
        const res = await fetch(SERVER + '/' + String(a.path).replace(/^\/+/, ''), {
          headers: TOKEN ? { 'X-Feedback-Token': TOKEN } : {},
        });
        if (!res.ok) return null;
        fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      }
      return file;
    },
  };
}

const store = REMOTE ? remoteStore() : localStore();

// A grid of frames from a screen recording, so Claude can SEE the video.
// Cached next to the file. Needs ffmpeg on PATH; returns null without it.
function contactSheet(videoFile, durationMs) {
  const out = videoFile + '.frames.jpg';
  if (fs.existsSync(out)) return out;
  const probe = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  if (probe.error || probe.status !== 0) return null;
  // ~12 frames across the clip (MediaRecorder webm often lacks a duration header,
  // so use the duration the widget measured).
  const secs = Math.max(1, (durationMs || 30000) / 1000);
  const every = Math.max(0.5, secs / 12);
  const r = spawnSync('ffmpeg', [
    '-y', '-loglevel', 'error', '-i', videoFile,
    '-vf', `fps=1/${every.toFixed(2)},scale=640:-2,tile=3x4:padding=6:color=white`,
    '-frames:v', '1', '-q:v', '4', out,
  ]);
  return r.status === 0 && fs.existsSync(out) ? out : null;
}

// Frames from one stretch of a video, for a single pin's part of a walkthrough.
function sliceSheet(videoFile, fromMs, toMs) {
  const from = Math.max(0, (fromMs || 0) / 1000);
  const dur = Math.max(1, ((toMs || fromMs + 10000) - (fromMs || 0)) / 1000);
  const out = `${videoFile}.${Math.round(from * 1000)}-${Math.round((from + dur) * 1000)}.jpg`;
  if (fs.existsSync(out)) return out;
  const probe = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  if (probe.error || probe.status !== 0) return null;
  const n = dur <= 6 ? 3 : 6;
  const every = Math.max(0.5, dur / n);
  const r = spawnSync('ffmpeg', [
    '-y', '-loglevel', 'error', '-ss', from.toFixed(2), '-i', videoFile, '-t', dur.toFixed(2),
    '-vf', `fps=1/${every.toFixed(2)},scale=640:-2,tile=3x${n === 3 ? 1 : 2}:padding=6:color=white`,
    '-frames:v', '1', '-q:v', '4', out,
  ]);
  return r.status === 0 && fs.existsSync(out) ? out : null;
}

// Human-readable walkthrough timeline: speech and events in time order.
function timelineLines(tl, pinsById) {
  const rows = [];
  for (const s of tl.transcript || []) rows.push({ t: s.t || 0, line: `“${String(s.text || '').trim()}”` });
  for (const e of tl.events || []) {
    let line = null;
    if (e.type === 'pin') {
      const p = pinsById && pinsById.get(e.ref);
      line = `📍 pin ${e.index || ''}${p ? ` → item #${p.number} [id ${p.id}]` : ''}${e.selector ? ` on ${e.selector}` : ''}${e.elementText ? ` (“${String(e.elementText).slice(0, 60)}”)` : ''}`;
    } else if (e.type === 'draw') line = `✏️ drew on the page (${e.shapes || 0} marks)${e.name ? ' — ' + e.name : ''}`;
    else if (e.type === 'file') line = `📎 added ${e.name || 'a file'}`;
    else if (e.type === 'nav') line = `🧭 page: ${e.url}`;
    else if (e.type === 'pause') line = '⏸ paused';
    else if (e.type === 'resume') line = '▶ resumed';
    if (line) rows.push({ t: e.t || 0, line, ev: 1 });
  }
  rows.sort((a, b) => a.t - b.t || (b.ev || 0) - (a.ev || 0));
  return rows.map((r) => `${clock(r.t)}  ${r.line}`);
}

async function walkthroughContext(r) {
  if (r.kind === 'walkthrough') {
    const tl = parseJson(r.timeline) || {};
    const pins = (await store.list(r.project, 'all')).filter((x) => x.session_id === r.id);
    const byRef = new Map();
    for (const e of tl.events || []) {
      if (e.type === 'pin') {
        const p = pins.find((x) => x.t_ms === e.t);
        if (p) byRef.set(e.ref, p);
      }
    }
    return {
      timeline: undefined,
      walkthrough: {
        duration: clock(tl.durationMs),
        pins: pins.map((p) => ({ id: p.id, number: p.number, at: clock(p.t_ms), status: p.status, text: p.text })),
        timeline_text: timelineLines(tl, byRef).join('\n'),
        note: 'Each pin is its own item — `show <pin id>` for its part of the video. Resolve the pins; the walkthrough resolves itself when they are all done.',
      },
    };
  }
  if (!r.session_id) return {};
  const wt = await store.get(r.session_id);
  if (!wt) return { walkthrough: { id: r.session_id, missing: true } };
  const tl = parseJson(wt.timeline) || {};
  const from = Math.max(0, (r.t_ms || 0) - 3000);
  const to = r.t_end_ms || tl.durationMs || (r.t_ms || 0) + 15000;
  const inRange = (t) => t >= from && t < to;
  const video = (wt.attachments || []).find((a) => a.kind === 'video');
  const videoFile = video ? await store.localAttachment(video) : null;
  return {
    walkthrough: {
      id: wt.id,
      number: wt.number,
      from: clock(r.t_ms),
      to: clock(to),
      said: (tl.transcript || []).filter((s) => inRange(s.t || 0)).map((s) => String(s.text || '').trim()).join(' '),
      timeline_text: timelineLines({
        transcript: (tl.transcript || []).filter((s) => inRange(s.t || 0)),
        events: (tl.events || []).filter((e) => inRange(e.t || 0)),
      }).join('\n'),
      video_abs: videoFile,
      video_from_seconds: Math.round((r.t_ms || 0) / 1000),
      frames_abs: videoFile ? sliceSheet(videoFile, from, to) : null,
      note: `This pin is part of walkthrough #${wt.number} (id ${wt.id}); \`show ${wt.id}\` for the whole recording.`,
    },
  };
}

async function expandAttachments(r) {
  const list = [];
  for (const a of r.attachments || []) {
    const file = await store.localAttachment(a);
    const item = { ...a, file_abs: file };
    if (a.kind === 'video' && file) {
      item.frames_abs = contactSheet(file, a.duration_ms);
      if (!item.frames_abs) item.frames_note = 'install ffmpeg to get a frame contact sheet';
    }
    list.push(item);
  }
  return list;
}

function mediaSummary(r) {
  const c = {};
  for (const a of r.attachments || []) c[a.kind] = (c[a.kind] || 0) + 1;
  const bits = Object.entries(c).map(([k, n]) => `${n} ${k}`);
  if (r.has_drawing) bits.push('drawing on screenshot');
  return bits.join(', ');
}

async function detail(r) {
  const wt = await walkthroughContext(r);
  const outRow = {
    ...r,
    ...wt,
    attachments: await expandAttachments(r),
    screenshot_abs: await store.localShot(r),
    console_logs: parseJson(r.console_logs),
    network_logs: parseJson(r.network_logs),
  };
  if (r.kind === 'walkthrough') delete outRow.timeline;
  return outRow;
}

async function main() {
  switch (cmd) {
    case 'list': {
      const status = flag('status', 'open');
      const project = flag('project', null);
      const rows = await store.list(project, status);
      if (!rows.length) { process.stdout.write(`No ${status} feedback.\n`); break; }
      for (const r of rows) {
        process.stdout.write(fmtRow(r) + '\n');
        process.stdout.write(`    url: ${r.url}\n`);
        if (r.screenshot) process.stdout.write(`    shot: ${await store.localShot(r)}\n`);
        else if (r.capture_error) process.stdout.write(`    ⚠ no screenshot: ${r.capture_error}\n`);
        const nlogs = parseJson(r.network_logs);
        const clogs = parseJson(r.console_logs);
        const errs = Array.isArray(clogs) ? clogs.filter((l) => l.level === 'error').length : 0;
        const bits = [];
        if (Array.isArray(clogs)) bits.push(`${clogs.length} console${errs ? ` (${errs} err)` : ''}`);
        if (Array.isArray(nlogs)) bits.push(`${nlogs.length} network`);
        if (bits.length) process.stdout.write(`    debug: ${bits.join(', ')} — see \`show ${r.id}\`\n`);
        const media = mediaSummary(r);
        if (media) process.stdout.write(`    media: ${media} — see \`show ${r.id}\`\n`);
        if (r.session_id) {
          const wt = rows.find((x) => x.id === r.session_id);
          process.stdout.write(`    🎬 pin from walkthrough${wt ? ' #' + wt.number : ''} at ${clock(r.t_ms)} — \`show ${r.id}\` for that part of the video\n`);
        }
      }
      break;
    }

    case 'show': {
      const id = parseInt(argv[1], 10);
      const r = await store.get(id);
      if (!r) die('not found');
      // Expand the stored JSON log columns so Claude sees them structured, not
      // as an escaped string blob.
      out(await detail(r));
      break;
    }

    case 'next': {
      const project = flag('project', null);
      const rows = await store.list(project, 'open');
      // A walkthrough with pins is worked through via its pins.
      const all = await store.list(project, 'all');
      const pick = rows.find((r) => r.kind !== 'walkthrough' || !all.some((p) => p.session_id === r.id));
      if (!pick) { process.stdout.write('No open feedback.\n'); break; }
      out(await detail(pick));
      break;
    }

    case 'resolve': {
      const id = parseInt(argv[1], 10);
      const note = argv.slice(2).filter((a) => !a.startsWith('--')).join(' ') || null;
      const r = await store.get(id);
      if (!r) die('not found');
      await store.setStatus(id, true, note);
      process.stdout.write(`Resolved #${r.number} (id ${id})${note ? ': ' + note : ''}\n`);
      break;
    }

    case 'reopen': {
      const id = parseInt(argv[1], 10);
      const r = await store.get(id);
      if (!r) die('not found');
      await store.setStatus(id, false);
      process.stdout.write(`Reopened #${r.number} (id ${id})\n`);
      break;
    }

    case 'edit': {
      const id = parseInt(argv[1], 10);
      const text = argv.slice(2).join(' ').trim();
      const r = await store.get(id);
      if (!r) die('not found');
      if (!text) die('usage: edit <id> <new text...>');
      await store.edit(id, text);
      process.stdout.write(`Edited #${r.number} (id ${id})\n  was: ${r.text}\n  now: ${text}\n`);
      break;
    }

    case 'delete': {
      const id = parseInt(argv[1], 10);
      const r = await store.get(id);
      if (!r) die('not found');
      await store.remove(r);
      process.stdout.write(`Deleted #${r.number} (id ${id}): ${String(r.text).replace(/\s+/g, ' ').slice(0, 80)}\n`);
      break;
    }

    case 'clear': {
      // Bulk delete — requires --yes so it can't fire by accident.
      if (!argv.includes('--yes')) die('refusing to bulk-delete without --yes');
      const project = flag('project', null);
      const status = flag('status', null);
      const rows = await store.list(project, status);
      for (const r of rows) await store.remove(r);
      process.stdout.write(
        `Deleted ${rows.length} item(s)${project ? ` for project ${project}` : ''}` +
          `${status && status !== 'all' ? ` (status ${status})` : ''}.\n`
      );
      break;
    }

    case 'stats': {
      const project = flag('project', null);
      const rows = await store.list(project, 'all');
      const stats = { open: 0, resolved: 0 };
      for (const r of rows) stats[r.status] = (stats[r.status] || 0) + 1;
      out({ ...stats, source: store.label });
      break;
    }

    default:
      process.stdout.write(
        `feedback-cli commands:
  list [--status open|resolved|all] [--project NAME]
  show <id>
  next [--project NAME]
  resolve <id> [note...]
  reopen <id>
  edit <id> <new text...>
  delete <id>
  clear [--project NAME] [--status open|resolved] --yes
  stats [--project NAME]

Backend: ${store.label}
  Remote:  FEEDBACK_SERVER=https://feedback.example.com (or --server URL)
           FEEDBACK_TOKEN=…                            (or --token …)
`
      );
  }
}

main().catch((err) => die(String((err && err.stack) || err)));
