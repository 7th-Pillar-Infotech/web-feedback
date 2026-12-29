'use strict';

/**
 * Shared SQLite access for the web-feedback collector.
 * Used by both feedback-server.js (HTTP) and feedback-cli.js (Claude's CLI).
 *
 * Data lives in ~/.web-feedback, outside the plugin folder, because plugin
 * updates replace that folder. Relocate it with env vars:
 *   FEEDBACK_HOME directory for everything        (default: ~/.web-feedback)
 *   FEEDBACK_DB   absolute path to the .db file   (default: <home>/feedback.db)
 *   FEEDBACK_DIR  directory for saved screenshots (default: <home>/screenshots)
 */

const os = require('os');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const HOME = process.env.FEEDBACK_HOME
  ? path.resolve(process.env.FEEDBACK_HOME)
  : path.join(os.homedir(), '.web-feedback');

const DB_PATH = process.env.FEEDBACK_DB
  ? path.resolve(process.env.FEEDBACK_DB)
  : path.join(HOME, 'feedback.db');

const SHOTS_DIR = process.env.FEEDBACK_DIR
  ? path.resolve(process.env.FEEDBACK_DIR)
  : path.join(HOME, 'screenshots');

// Voice clips, screen recordings and uploaded files. Sits beside the
// screenshots unless FEEDBACK_ATTACH_DIR says otherwise.
const ATTACH_DIR = process.env.FEEDBACK_ATTACH_DIR
  ? path.resolve(process.env.FEEDBACK_ATTACH_DIR)
  : path.join(path.dirname(SHOTS_DIR), 'attachments');

// Versions 1.1.0 to 1.3.1 kept data in the plugin's own server/ folder. On first
// run, copy it from here or from the most recently used sibling version. The old
// files are left alone, and the DB goes last so a failed copy is retried.
function importOldData() {
  if (process.env.FEEDBACK_DB || process.env.FEEDBACK_DIR || process.env.FEEDBACK_ATTACH_DIR) return;
  if (fs.existsSync(DB_PATH)) return;
  const dirs = [__dirname];
  const tail = path.join('skills', 'web-feedback', 'server');
  if (__dirname.endsWith(path.sep + tail)) {
    const versions = path.resolve(__dirname, '..', '..', '..', '..');
    if (path.basename(versions) === 'web-feedback') {
      for (const v of fs.readdirSync(versions)) dirs.push(path.join(versions, v, tail));
    }
  }
  const usedAt = (d) => Math.max(...['feedback.db', 'feedback.db-wal'].map((f) => {
    try { return fs.statSync(path.join(d, f)).mtimeMs; } catch { return 0; }
  }));
  const from = dirs.filter((d) => fs.existsSync(path.join(d, 'feedback.db')))
    .sort((a, b) => usedAt(b) - usedAt(a))[0];
  if (!from) return;
  for (const d of ['screenshots', 'attachments']) {
    const src = path.join(from, d);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(HOME, d), { recursive: true });
  }
  const tmp = `${DB_PATH}.import-${process.pid}`;
  const old = new Database(from + path.sep + 'feedback.db');
  try { old.prepare('VACUUM INTO ?').run(tmp); } finally { old.close(); }
  fs.renameSync(tmp, DB_PATH);
  process.stderr.write(`[web-feedback] copied existing feedback from ${from} to ${HOME}\n`);
}

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
importOldData();
fs.mkdirSync(SHOTS_DIR, { recursive: true });
fs.mkdirSync(ATTACH_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS feedback (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    number         INTEGER NOT NULL,          -- per-project sequential feedback count
    project        TEXT    NOT NULL,          -- host or explicit project name
    url            TEXT    NOT NULL,          -- full page URL the feedback was left on
    text           TEXT    NOT NULL,          -- the user's feedback message
    selector       TEXT,                      -- CSS selector of the clicked element
    element_text   TEXT,                      -- trimmed text content of that element
    page_x         REAL,                      -- click X in page coordinates
    page_y         REAL,                      -- click Y in page coordinates
    viewport_x     REAL,                      -- click X in viewport coordinates
    viewport_y     REAL,                      -- click Y in viewport coordinates
    viewport_w     INTEGER,
    viewport_h     INTEGER,
    screenshot     TEXT,                      -- relative path of the annotated PNG
    status         TEXT    NOT NULL DEFAULT 'open',   -- 'open' | 'resolved'
    created_at     TEXT    NOT NULL,
    resolved_at    TEXT,
    resolution_note TEXT
  );
`);

// --- lightweight migrations -------------------------------------------------
// Add columns introduced after the first release. SQLite has no
// "ADD COLUMN IF NOT EXISTS", so we check the current schema first. Each of
// these is a nullable TEXT column, so adding it to an existing DB is safe.
const existingCols = new Set(db.prepare('PRAGMA table_info(feedback)').all().map((c) => c.name));
const LATER_COLUMNS = {
  capture_error: 'TEXT', // why the screenshot failed (null when it succeeded)
  console_logs: 'TEXT',  // JSON array of recent console entries at submit time
  network_logs: 'TEXT',  // JSON array of recent network requests at submit time
  has_drawing: 'INTEGER', // 1 when the user drew on the page (burned into the screenshot)
  // Walkthroughs (one continuous recording with pins dropped along the way):
  kind: 'TEXT',           // null/'note' = ordinary feedback, 'walkthrough' = the recording itself
  session_id: 'INTEGER',  // on a pin: the id of the walkthrough it came from
  t_ms: 'INTEGER',        // on a pin: where in the walkthrough video it starts
  t_end_ms: 'INTEGER',    // on a pin: where its part of the video ends
  timeline: 'TEXT',       // on a walkthrough: JSON { durationMs, transcript[], events[] }
};
for (const [name, type] of Object.entries(LATER_COLUMNS)) {
  if (!existingCols.has(name)) db.exec(`ALTER TABLE feedback ADD COLUMN ${name} ${type}`);
}

// Media attached to a feedback item: voice notes, screen recordings, uploaded
// images/files. One row per file; the bytes live in ATTACH_DIR (or R2 on the
// Cloudflare Worker), `path` is the served path ("attachments/<file>").
db.exec(`
  CREATE TABLE IF NOT EXISTS attachments (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    feedback_id  INTEGER NOT NULL,
    kind         TEXT    NOT NULL,   -- 'audio' | 'video' | 'image' | 'file'
    name         TEXT,               -- original / generated filename
    mime         TEXT,
    size         INTEGER,
    path         TEXT    NOT NULL,   -- "attachments/<file>"
    transcript   TEXT,               -- live speech transcript (audio/video)
    duration_ms  INTEGER,
    created_at   TEXT    NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_attachments_feedback ON attachments (feedback_id);
`);
// t_ms: when in a walkthrough the file was added (null for ordinary notes).
if (!db.prepare('PRAGMA table_info(attachments)').all().some((c) => c.name === 't_ms')) {
  db.exec('ALTER TABLE attachments ADD COLUMN t_ms INTEGER');
}
db.exec('CREATE INDEX IF NOT EXISTS idx_feedback_session ON feedback (session_id)');

// Attach each row's attachments as row.attachments (one query for the lot).
function withAttachments(rows) {
  const list = Array.isArray(rows) ? rows : [rows];
  const ids = list.filter(Boolean).map((r) => r.id);
  if (!ids.length) return rows;
  const all = db
    .prepare(`SELECT * FROM attachments WHERE feedback_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`)
    .all(...ids);
  for (const r of list) if (r) r.attachments = all.filter((a) => a.feedback_id === r.id);
  return rows;
}

function nextNumber(project) {
  const row = db
    .prepare('SELECT COALESCE(MAX(number), 0) AS n FROM feedback WHERE project = ?')
    .get(project);
  return row.n + 1;
}

// ---- status + delete, shared by the HTTP server and the CLI -----------------
// A walkthrough's pins are separate items; the walkthrough resolves itself once
// every pin is resolved, and reopens when any pin is reopened.
function setStatus(id, resolve, note) {
  const now = new Date().toISOString();
  if (resolve) {
    db.prepare("UPDATE feedback SET status='resolved', resolved_at=?, resolution_note=? WHERE id=?")
      .run(now, note || null, id);
  } else {
    db.prepare("UPDATE feedback SET status='open', resolved_at=NULL, resolution_note=NULL WHERE id=?").run(id);
  }
  const row = db.prepare('SELECT session_id FROM feedback WHERE id = ?').get(id);
  if (row && row.session_id) {
    const open = db.prepare("SELECT COUNT(*) AS c FROM feedback WHERE session_id = ? AND status = 'open'")
      .get(row.session_id).c;
    if (resolve && !open) {
      db.prepare("UPDATE feedback SET status='resolved', resolved_at=?, resolution_note=? WHERE id=? AND status='open'")
        .run(now, 'All pins resolved', row.session_id);
    } else if (!resolve) {
      db.prepare("UPDATE feedback SET status='open', resolved_at=NULL, resolution_note=NULL WHERE id=?")
        .run(row.session_id);
    }
  }
}

// Delete an item (a walkthrough takes its pins with it). Files are removed only
// when no remaining attachment row points at them — a walkthrough and its pins
// share the same uploaded files.
function deleteItem(id) {
  const ids = [id, ...db.prepare('SELECT id FROM feedback WHERE session_id = ?').all(id).map((r) => r.id)];
  const ph = ids.map(() => '?').join(',');
  const shots = db.prepare(`SELECT screenshot FROM feedback WHERE id IN (${ph})`).all(...ids)
    .map((r) => r.screenshot).filter(Boolean);
  const paths = db.prepare(`SELECT DISTINCT path FROM attachments WHERE feedback_id IN (${ph})`).all(...ids)
    .map((r) => r.path);
  db.prepare(`DELETE FROM attachments WHERE feedback_id IN (${ph})`).run(...ids);
  db.prepare(`DELETE FROM feedback WHERE id IN (${ph})`).run(...ids);
  for (const p of new Set([...shots, ...paths])) {
    const stillUsed =
      db.prepare('SELECT 1 FROM attachments WHERE path = ? LIMIT 1').get(p) ||
      db.prepare('SELECT 1 FROM feedback WHERE screenshot = ? LIMIT 1').get(p);
    if (stillUsed) continue;
    const dir = p.startsWith('attachments/') ? ATTACH_DIR : SHOTS_DIR;
    try { fs.unlinkSync(path.join(dir, path.basename(p))); } catch { /* already gone */ }
  }
  return ids;
}

// Where a stored path lives on disk. Screenshots normally sit in SHOTS_DIR, but
// walkthrough pin screenshots are uploaded files ("attachments/…").
function filePath(rel) {
  if (!rel) return null;
  const dir = String(rel).startsWith('attachments/') ? ATTACH_DIR : SHOTS_DIR;
  return path.join(dir, path.basename(rel));
}

module.exports = {
  db, DB_PATH, SHOTS_DIR, ATTACH_DIR, nextNumber, withAttachments, setStatus, deleteItem, filePath,
};
