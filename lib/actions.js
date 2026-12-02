import { appendFileSync, existsSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { archiveProject } from './archives.js';
import { isPinned, contains } from './projects.js';
import { PKG_CACHES, APPDATA_ROOTS } from './scan.js';
import {
  HOME, DATA_DIR, loadConfig, readJson, writeJson, run, runShell, ensureDataDir,
} from './util.js';

const PLAN_FILE = path.join(DATA_DIR, 'plan.json');
const LOG_FILE = path.join(DATA_DIR, 'actions.log');

// Categories whose items may be deleted directly (regenerable data only).
const RM_ALLOWED = new Set(['pkgcache', 'cache', 'node_modules']);
// Review-only categories where rm unlocks only after an explicit human review
// (plan.reviewed === true). Apps stay manual: outside $HOME, often root-owned.
const REVIEW_RM_UNLOCK = new Set(['appdata', 'models']);
// Never touch these paths or anything above them, whatever the plan says.
const DENY = ['~', '~/Documents', '~/Desktop', '~/Downloads', '~/Pictures', '~/Library']
  .map((p) => (p === '~' ? HOME : path.join(HOME, p.slice(2))));

export function loadPlan() {
  return readJson(PLAN_FILE, { items: {} });
}

export function savePlan(plan) {
  ensureDataDir();
  writeJson(PLAN_FILE, plan);
}

export function setPlanItem(id, patch) {
  const plan = loadPlan();
  plan.items[id] = { ...(plan.items[id] || {}), ...patch, updated: new Date().toISOString() };
  savePlan(plan);
  return plan.items[id];
}

// Apply many plan changes in one read/write (dashboard one-click presets).
export function setPlanItems(changes) {
  const plan = loadPlan();
  const updated = new Date().toISOString();
  for (const { id, ...patch } of changes) {
    if (!id) continue;
    plan.items[id] = { ...(plan.items[id] || {}), ...patch, updated };
  }
  savePlan(plan);
  return plan;
}

export function log(entry) {
  ensureDataDir();
  appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
}

function latestScan() {
  return readJson(path.join(DATA_DIR, 'latest.json'));
}

// A path is only actionable if it came out of the scan (allowlist by construction),
// lives under $HOME, and is not a protected root.
export function validateTarget(item) {
  const p = path.resolve(item.path.replace(/^~(?=$|\/)/, HOME));
  if (!p.startsWith(HOME + path.sep)) throw new Error(`refusing: ${p} is outside ${HOME}`);
  if (p.includes('..')) throw new Error('refusing: path traversal');
  for (let cursor = p; cursor !== path.dirname(cursor); cursor = path.dirname(cursor)) {
    try { if (lstatSync(cursor).isSymbolicLink()) throw new Error('refusing: symlink target or ancestor'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  if (DENY.includes(p)) throw new Error(`refusing: ${p} is a protected directory`);
  const cfg = loadConfig();
  const protectedPaths = (cfg.protected || []).map((x) => path.resolve(x.replace(/^~/, HOME)));
  // Exact config.extraCaches entries are user-declared regenerable and exempt
  // from the protected lock (subpaths of them are NOT — only the listed dir).
  const extraCaches = new Set((cfg.extraCaches || []).map((x) => path.resolve(x.replace(/^~/, HOME))));
  for (const pp of protectedPaths) {
    if ((contains(pp, p) || contains(p, pp)) && !extraCaches.has(p)) {
      throw new Error(`refusing: ${p} is user-protected (config.protected)`);
    }
  }
  return p;
}

// Extra ssh flags from config.remote (custom identity file / non-22 port).
// sshKey is expanded from ~ and validated to exist so a typo fails loudly.
export function sshOpts(cfg) {
  const { sshKey, sshPort } = cfg.remote || {};
  const opts = [];
  if (sshPort && Number(sshPort) !== 22) opts.push('-p', String(Number(sshPort)));
  if (sshKey) {
    const keyPath = path.resolve(sshKey.replace(/^~/, HOME));
    if (!existsSync(keyPath)) throw new Error(`remote.sshKey not found: ${keyPath}`);
    opts.push('-i', keyPath);
  }
  return opts;
}

// The archive path must live on the real archive drive, not on an empty mount
// point of the remote's system disk (drive unplugged / not mounted). With
// remote.uuid set, the filesystem holding remote.path must have that UUID;
// without it, it must at least not be the remote's root filesystem.
// needKB (+5% margin) is checked against the drive's free space.
export async function checkRemoteDrive(cfg, needKB = 0) {
  const { host, user, path: rpath, uuid } = cfg.remote || {};
  const dest = `${user ? user + '@' : ''}${host}`;
  const base = ['-o', 'ConnectTimeout=5', '-o', 'BatchMode=yes', ...sshOpts(cfg)];
  const q = `'${rpath.replace(/'/g, `'\\''`)}'`;
  const r = await run('ssh', [...base, dest, `findmnt -n -b -o UUID,TARGET,AVAIL -T ${q}`]);
  if (r.code === 255) return { ok: false, reachable: false, mounted: false, msg: (r.err || 'unreachable').trim().split('\n').pop() };
  const [fsUuid, target, avail] = r.out.trim().split(/\s+/);
  if (r.code !== 0 || !target) return { ok: false, reachable: true, mounted: false, msg: `archive path ${rpath} not found — is the archive drive mounted?` };
  const freeKB = Math.floor(Number(avail) / 1024);
  if (!Number.isFinite(freeKB) || freeKB < 0) return { ok: false, reachable: true, mounted: false, msg: 'archive free space could not be verified' };
  const mounted = uuid ? fsUuid === uuid : target !== '/';
  if (!mounted) {
    return { ok: false, reachable: true, mounted, freeKB, msg: `archive drive not mounted: ${rpath} is on ${target} (uuid ${fsUuid || '?'})${uuid ? `, expected uuid ${uuid}` : ''}` };
  }
  if (needKB && freeKB < needKB * 1.05) {
    return { ok: false, reachable: true, mounted, freeKB, msg: `not enough space on archive drive: ${Math.round(freeKB / 1024)} MB free, need ~${Math.round(needKB * 1.05 / 1024)} MB` };
  }
  return { ok: true, reachable: true, mounted, freeKB, msg: `archive drive mounted at ${target} — ${(freeKB / 1048576).toFixed(0)} GB free` };
}

export async function testRemote() {
  const cfg = loadConfig();
  const { host, path: rpath } = cfg.remote || {};
  if (!host || !rpath) return { ok: false, reachable: false, mounted: false, msg: 'remote not configured (set remote.host and remote.path in config.json)' };
  try { return await checkRemoteDrive(cfg); } catch (e) { return { ok: false, reachable: false, mounted: false, msg: e.message }; }
}

// Project archives use versioned destinations and durable recovery receipts.
export async function archive(item, options = {}) {
  const remote = loadConfig().remote;
  if (!remote?.host || !remote?.path) throw new Error('remote not configured');
  return archiveProject(item, options);
}

const EXECUTABLE = new Set(['clean', 'rm', 'archive', 'archive+rm']);

// latest.json is a plain file anyone with shell access can edit, so its category
// and cleanCmd are not trusted: re-derive both from the path, using the same
// source lists the scan uses. A row relabelled to a deletable category (or with
// a rewritten cleanCmd) is refused instead of executed.
const exp = (p) => path.resolve(p.replace(/^~(?=$|\/)/, HOME));
// Remote paths reach the remote shell (rsync without -s, ssh commands), so remote.path is
// limited to shell-inert characters: no quoting is ever needed, and every rsync works
// (stock macOS openrsync has no -s/--protect-args; rsync >=3.2.4 escapes args itself).
export const SAFE_REMOTE_PATH = /^\/[A-Za-z0-9._\/+@%=,-]*$/;
export function remotePathRefusal(p) {
  if (typeof p !== 'string' || !SAFE_REMOTE_PATH.test(p) || p.split('/').includes('..'))
    return `remote.path must be an absolute path of letters, digits and ._/+@%=,- only (got ${JSON.stringify(p)})`;
  return null;
}

export function provenanceRefusal(item, cfg = loadConfig()) {
  const p = exp(item.path);
  const parent = path.dirname(p);
  switch (item.category) {
    case 'pkgcache': {
      const known = PKG_CACHES.find((c) => exp(c.p) === p);
      if (!known) return 'not a known package cache path';
      if ((item.cleanCmd || null) !== known.cmd) return 'clean command does not match the scan definition';
      return null;
    }
    case 'cache': {
      const extra = (cfg.extraCaches || []).map(exp);
      if (extra.includes(p) || parent === exp('~/.cache') || parent === exp('~/Library/Caches')) return null;
      return 'not under a known cache directory';
    }
    case 'node_modules':
      return path.basename(p) === 'node_modules' ? null : 'not a node_modules directory';
    case 'appdata':
      return APPDATA_ROOTS.map(exp).includes(parent) ? null : 'not under a known app-data directory';
    case 'models':
      return p === exp('~/.ollama') ? null : 'not a known model store';
    case 'projects':
    case 'apps':
      return null; // projects are archive-only (verified before removal); apps are never executable
    default:
      return `unknown category '${item.category}'`;
  }
}

// Why this item/action would be refused, or null if it is allowed. One source of
// truth for approve, execute --dry-run and execute, so a preview never promises
// something the executor will refuse.
export function actionRefusal(item, action = item.plannedAction || item.suggest) {
  try { validateTarget(item); } catch (e) { return e.message.replace(/^refusing: /, ''); }
  if (item.kind === 'group') return 'grouping folder: select individual projects';
  const forged = provenanceRefusal(item);
  if (forged) return `scan entry does not match its category: ${forged}`;
  if ((action === 'archive' || action === 'archive+rm') && item.category !== 'projects') {
    return `category '${item.category}' cannot be archived (only projects)`;
  }
  if ((action === 'rm' || action === 'clean' || action === 'archive+rm') && isPinned(item.path, loadConfig())) return 'pinned to keep local';
  if (!EXECUTABLE.has(action)) return `'${action}' is not an executable action (review items are manual)`;
  if (action === 'clean' && !item.cleanCmd) return 'no clean command for this item — use rm';
  if (action === 'rm') {
    const reviewUnlocked = REVIEW_RM_UNLOCK.has(item.category) && item.reviewed === true;
    if (!RM_ALLOWED.has(item.category) && !reviewUnlocked) {
      const hint = REVIEW_RM_UNLOCK.has(item.category) ? ' (mark it reviewed first)'
        : item.category === 'projects' ? ' (projects can only be archived: use archive or archive+rm)' : '';
      return `category '${item.category}' is not deletable${hint}`;
    }
  }
  return null;
}

export function scanItem(id) {
  return latestScan()?.items.find((it) => it.id === id) || null;
}

export async function executeItem(item, { onData = () => {} } = {}) {
  const p = validateTarget(item);
  const action = item.plannedAction || item.suggest;
  if (item.kind === 'group') throw new Error('refusing: grouping folder; select individual projects');
  const forged = provenanceRefusal(item);
  if (forged) throw new Error(`refusing: scan entry does not match its category: ${forged}`);
  if ((action === 'archive' || action === 'archive+rm') && item.category !== 'projects') {
    throw new Error(`refusing: category '${item.category}' cannot be archived (only projects)`);
  }
  if (isPinned(p, loadConfig()) && ['rm', 'clean', 'archive+rm'].includes(action)) throw new Error('refusing: pinned to keep local');
  log({ event: 'start', id: item.id, path: p, action });

  let result;
  if (action === 'clean' && item.cleanCmd) {
    result = await runShell(item.cleanCmd, { onData });
    // Some caches keep residue after the official clean (e.g. npm _cacache logs) — that's fine.
    result = { ok: result.code === 0, output: (result.out + result.err).slice(-4000) };
  } else if (action === 'rm') {
    const reviewUnlocked = REVIEW_RM_UNLOCK.has(item.category) && item.reviewed === true;
    if (!RM_ALLOWED.has(item.category) && !reviewUnlocked) {
      const hint = REVIEW_RM_UNLOCK.has(item.category) ? ' (mark it reviewed first)' : '';
      throw new Error(`refusing rm: category '${item.category}' is not deletable${hint}`);
    }
    const r = await run('rm', ['-rf', p], { onData });
    result = { ok: r.code === 0, output: r.err || 'removed' };
  } else if (action === 'archive' || action === 'archive+rm') {
    const a = await archive(item, { onData, removeLocal: action === 'archive+rm' });
    result = { ok: a.ok, verified: a.verified, output: a.output.slice(-4000) };
  } else {
    result = { ok: false, output: `no executable action for '${action}' (review items are manual)` };
  }

  // Failures carry their reason in the audit log; plan.json lastOutput is overwritten on retry.
  log({ event: 'done', id: item.id, path: p, action, ok: result.ok, verified: result.verified,
    ...(result.ok ? {} : { error: String(result.output || '').trim().split('\n').pop().slice(0, 300) }) });
  setPlanItem(item.id, { status: result.ok ? 'done' : 'failed', lastOutput: result.output.slice(-2000) });
  return result;
}

// Merge scan + plan into actionable approved items
export function approvedItems() {
  const scan = latestScan();
  const plan = loadPlan();
  if (!scan) return [];
  return scan.items
    .filter((it) => plan.items[it.id]?.status === 'approved')
    .map((it) => ({
      ...it,
      plannedAction: plan.items[it.id].action || it.suggest,
      reviewed: plan.items[it.id].reviewed === true,
    }));
}
