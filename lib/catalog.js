// Unified SQLite catalog of everything stored on the remote archive drive.
// The JSON files (offloaded.json, archive receipts, manifest.jsonl) remain the
// durable source of truth; this DB mirrors them for fast local queries.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDataDir, readJson, fmtGB, loadConfig } from './util.js';
import { loadIndex } from './offload.js';
import { listArchives } from './archives.js';
import { checkRemoteDrive, sshOpts } from './actions.js';
import { run } from './util.js';

const DB_FILE = path.join(DATA_DIR, 'catalog.db');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS items (
    id            TEXT PRIMARY KEY,
    type          TEXT NOT NULL CHECK(type IN ('offload','archive')),
    local_path    TEXT NOT NULL,
    remote_host   TEXT NOT NULL,
    remote_path   TEXT NOT NULL,
    size_bytes    INTEGER NOT NULL,
    sha256        TEXT,
    state         TEXT NOT NULL,
    label         TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT,
    metadata      TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_local_path ON items(local_path);
  CREATE INDEX IF NOT EXISTS idx_state      ON items(state);
  CREATE INDEX IF NOT EXISTS idx_type       ON items(type);
`;

let _db;
function db() {
  if (_db) return _db;
  ensureDataDir();
  _db = new DatabaseSync(DB_FILE);
  _db.exec('PRAGMA journal_mode=WAL');
  _db.exec('PRAGMA foreign_keys=ON');
  _db.exec(SCHEMA);
  return _db;
}

export function closeDb() {
  if (_db) { _db.close(); _db = null; }
}

// --- write ---

export function record(item) {
  const d = db();
  d.prepare(`
    INSERT INTO items (id, type, local_path, remote_host, remote_path,
                       size_bytes, sha256, state, label, created_at, updated_at, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      state=excluded.state, updated_at=excluded.updated_at,
      local_path=excluded.local_path, metadata=excluded.metadata
  `).run(
    item.id, item.type, item.local_path, item.remote_host, item.remote_path,
    item.size_bytes, item.sha256 || null, item.state, item.label || null,
    item.created_at, item.updated_at || null, item.metadata ? JSON.stringify(item.metadata) : null,
  );
}

export function updateState(id, state, extra = {}) {
  const d = db();
  const now = new Date().toISOString();
  if (Object.keys(extra).length) {
    const row = d.prepare('SELECT metadata FROM items WHERE id=?').get(id);
    const prev = row?.metadata ? JSON.parse(row.metadata) : {};
    d.prepare('UPDATE items SET state=?, updated_at=?, metadata=? WHERE id=?')
      .run(state, now, JSON.stringify({ ...prev, ...extra }), id);
  } else {
    d.prepare('UPDATE items SET state=?, updated_at=? WHERE id=?').run(state, now, id);
  }
}

export function remove(id) {
  db().prepare('DELETE FROM items WHERE id=?').run(id);
}

// --- read ---

export function all(filters = {}) {
  let sql = 'SELECT * FROM items WHERE 1=1';
  const params = [];
  if (filters.type) { sql += ' AND type=?'; params.push(filters.type); }
  if (filters.state) { sql += ' AND state=?'; params.push(filters.state); }
  sql += ' ORDER BY size_bytes DESC';
  return db().prepare(sql).all(...params);
}

export function search(query) {
  return db().prepare(
    "SELECT * FROM items WHERE local_path LIKE ? OR label LIKE ? ORDER BY size_bytes DESC"
  ).all(`%${query}%`, `%${query}%`);
}

export function get(id) {
  return db().prepare('SELECT * FROM items WHERE id=?').get(id) || null;
}

export function stats() {
  const d = db();
  const total = d.prepare('SELECT COUNT(*) as n, COALESCE(SUM(size_bytes),0) as bytes FROM items').get();
  const byType = d.prepare('SELECT type, COUNT(*) as n, COALESCE(SUM(size_bytes),0) as bytes FROM items GROUP BY type').all();
  const byState = d.prepare('SELECT state, COUNT(*) as n, COALESCE(SUM(size_bytes),0) as bytes FROM items GROUP BY state').all();
  const onRemote = d.prepare(
    "SELECT COUNT(*) as n, COALESCE(SUM(size_bytes),0) as bytes FROM items WHERE state NOT IN ('local','fetched')"
  ).get();
  return { total, byType, byState, onRemote };
}

// --- sync: rebuild from existing JSON sources ---

export function sync({ onData } = {}) {
  const d = db();
  const cfg = loadConfig();
  const host = cfg.remote?.host || 'unknown';
  const basePath = cfg.remote?.path || '';
  let added = 0, updated = 0;

  // 1. Offloaded files from offloaded.json
  const idx = loadIndex();
  for (const [absPath, entry] of Object.entries(idx.files || {})) {
    const id = entry.sha256 || absPath;
    const existing = d.prepare('SELECT id, state FROM items WHERE id=?').get(id);
    const item = {
      id,
      type: 'offload',
      local_path: absPath,
      remote_host: host,
      remote_path: `${basePath.replace(/\/$/, '')}/offload/${entry.object || ''}`,
      size_bytes: entry.size || 0,
      sha256: entry.sha256 || null,
      state: entry.state || 'offloaded',
      label: path.basename(absPath),
      created_at: entry.offloadedAt || new Date().toISOString(),
      updated_at: entry.fetchedAt || null,
      metadata: { mtimeMs: entry.mtimeMs, object: entry.object },
    };
    record(item);
    if (existing) updated++; else added++;
  }

  // 2. Archived projects from receipt files
  const archives = listArchives();
  for (const a of archives) {
    const existing = d.prepare('SELECT id FROM items WHERE id=?').get(a.id);
    record({
      id: a.id,
      type: 'archive',
      local_path: a.originalPath,
      remote_host: a.remote?.host || host,
      remote_path: a.remotePath,
      size_bytes: a.bytes || 0,
      sha256: a.contentHash || null,
      state: a.state,
      label: a.label || path.basename(a.originalPath),
      created_at: a.createdAt || new Date().toISOString(),
      updated_at: a.restoredAt || null,
      metadata: { verification: a.verification, independentBackup: a.independentBackup },
    });
    if (existing) updated++; else added++;
  }

  onData?.(`synced: ${added} added, ${updated} updated\n`);
  return { added, updated };
}

// Pull manifest.jsonl from the remote and merge entries not yet in the catalog.
export async function syncRemote({ onData } = {}) {
  const cfg = loadConfig();
  const r = cfg.remote;
  if (!r?.host || !r?.path) throw new Error('remote not configured');
  const drive = await checkRemoteDrive(cfg);
  if (!drive.ok) throw new Error(drive.msg);

  const dest = `${r.user ? r.user + '@' : ''}${r.host}`;
  const base = ['-o', 'ConnectTimeout=10', '-o', 'BatchMode=yes', ...sshOpts(cfg)];
  const manifestPath = `${r.path.replace(/\/$/, '')}/offload/manifest.jsonl`;
  const q = `'${manifestPath.replace(/'/g, `'\\''`)}'`;
  const res = await run('ssh', [...base, dest, `cat ${q} 2>/dev/null`]);

  let added = 0;
  if (res.code === 0 && res.out.trim()) {
    const d = db();
    for (const line of res.out.trim().split('\n')) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.event !== 'offload' || !entry.sha256) continue;
      const existing = d.prepare('SELECT id FROM items WHERE id=?').get(entry.sha256);
      if (existing) continue;
      record({
        id: entry.sha256,
        type: 'offload',
        local_path: entry.path,
        remote_host: r.host,
        remote_path: `${r.path.replace(/\/$/, '')}/offload/${entry.object || ''}`,
        size_bytes: entry.size || 0,
        sha256: entry.sha256,
        state: entry.state || 'offloaded',
        label: path.basename(entry.path),
        created_at: entry.offloadedAt || new Date().toISOString(),
        metadata: { mtimeMs: entry.mtimeMs, object: entry.object, mac: entry.mac },
      });
      added++;
    }
  }

  // Also check for archive receipts on the remote
  const archiveDir = `${r.path.replace(/\/$/, '')}/archives`;
  const q2 = `'${archiveDir.replace(/'/g, `'\\''`)}'`;
  const ls = await run('ssh', [...base, dest, `ls ${q2} 2>/dev/null`]);
  const remoteArchiveIds = ls.code === 0 ? ls.out.trim().split('\n').filter(Boolean) : [];
  onData?.(`remote: ${res.code === 0 ? 'manifest read' : 'manifest not found'}, ${remoteArchiveIds.length} archive dirs\n`);
  onData?.(`synced from remote: ${added} new offload entries\n`);
  return { added, remoteArchiveIds };
}
