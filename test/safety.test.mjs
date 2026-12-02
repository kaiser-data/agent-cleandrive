// Safety-model tests. Everything runs inside a throwaway fake $HOME, so no real
// file is ever at risk. Run: npm test   (node:test, zero dependencies)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, symlinkSync, linkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const FAKE_HOME = realpathSync(mkdtempSync(path.join(tmpdir(), 'cleandrive-test-')));
process.env.HOME = FAKE_HOME;
process.env.CLEANDRIVE_HOME = path.join(FAKE_HOME, '.config', 'cleandrive');

const h = (...p) => path.join(FAKE_HOME, ...p);
let A, O, U;

before(async () => {
  mkdirSync(process.env.CLEANDRIVE_HOME, { recursive: true });
  writeFileSync(path.join(process.env.CLEANDRIVE_HOME, 'config.json'), JSON.stringify({
    protected: ['~/.claude', '~/Library/Application Support/Claude'],
    extraCaches: ['~/Library/Application Support/Claude/Cache'],
    remote: { host: '', path: '' },
  }));
  U = await import('../lib/util.js');
  A = await import('../lib/actions.js');
  O = await import('../lib/offload.js');
});

after(() => rmSync(FAKE_HOME, { recursive: true, force: true }));

const dir = (...p) => { const d = h(...p); mkdirSync(d, { recursive: true }); writeFileSync(path.join(d, 'f'), 'x'); return d; };
const item = (p, category, action) => ({ id: 't', path: p, category, plannedAction: action, kb: 1 });

test('fake HOME is in effect (tests never see the real home)', () => {
  assert.equal(U.HOME, FAKE_HOME);
  assert.equal(U.DATA_DIR, path.join(process.env.CLEANDRIVE_HOME, 'data'));
});

test('rm deletes a regenerable cache', async () => {
  const d = dir('Library', 'Caches', 'some-app');
  const r = await A.executeItem(item(d, 'cache', 'rm'));
  assert.equal(r.ok, true);
  assert.equal(existsSync(d), false);
});

test('rm deletes node_modules', async () => {
  const d = dir('code', 'app', 'node_modules');
  assert.equal((await A.executeItem(item(d, 'node_modules', 'rm'))).ok, true);
  assert.equal(existsSync(d), false);
});

test('a project can never be rm-ed, even with a forged action', async () => {
  const d = dir('code', 'my-project');
  await assert.rejects(A.executeItem(item(d, 'projects', 'rm')), /not deletable/);
  assert.equal(existsSync(d), true);
});

test('appdata rm is refused until reviewed', async () => {
  const d = dir('Library', 'Application Support', 'BigApp');
  await assert.rejects(A.executeItem(item(d, 'appdata', 'rm')), /mark it reviewed/);
  assert.equal(existsSync(d), true);
  const r = await A.executeItem({ ...item(d, 'appdata', 'rm'), reviewed: true });
  assert.equal(r.ok, true);
});

test('apps are never deletable', async () => {
  const d = dir('Applications', 'Some.app');
  await assert.rejects(A.executeItem(item(d, 'apps', 'rm')), /not deletable/);
  assert.equal(existsSync(d), true);
});

test('protected paths are refused even as a cache rm', async () => {
  const d = dir('.claude', 'projects');
  await assert.rejects(A.executeItem(item(d, 'cache', 'rm')), /user-protected/);
  await assert.rejects(A.executeItem(item(h('.claude'), 'cache', 'rm')), /user-protected/);
  assert.equal(existsSync(d), true);
});

test('extraCaches carve out exactly one path from a protected root', async () => {
  const cache = dir('Library', 'Application Support', 'Claude', 'Cache');
  const sub = dir('Library', 'Application Support', 'Claude', 'Cache', 'sub');
  await assert.rejects(A.executeItem(item(sub, 'cache', 'rm')), /user-protected/);
  assert.equal((await A.executeItem(item(cache, 'cache', 'rm'))).ok, true);
  const sessions = dir('Library', 'Application Support', 'Claude', 'sessions');
  await assert.rejects(A.executeItem(item(sessions, 'cache', 'rm')), /user-protected/);
});

test('protected roots (~, ~/Documents, ~/Library, …) are refused as targets', async () => {
  for (const p of ['Documents', 'Desktop', 'Downloads', 'Pictures', 'Library']) {
    mkdirSync(h(p), { recursive: true });
    await assert.rejects(A.executeItem(item(h(p), 'cache', 'rm')), /protected directory/, p);
  }
  await assert.rejects(A.executeItem(item(FAKE_HOME, 'cache', 'rm')), /outside|protected/);
});

test('paths outside $HOME are refused', async () => {
  await assert.rejects(A.executeItem(item('/usr/local/lib', 'cache', 'rm')), /outside/);
});

test('unknown actions do nothing', async () => {
  const d = dir('code', 'other');
  const r = await A.executeItem(item(d, 'projects', 'keep'));
  assert.equal(r.ok, false);
  assert.equal(existsSync(d), true);
});

test('archive+rm keeps the local copy when the remote is not configured', async () => {
  const d = dir('code', 'stale-project');
  await assert.rejects(A.executeItem(item(d, 'projects', 'archive+rm')), /remote not configured/);
  assert.equal(existsSync(d), true);
});

test('only approved scan items are executable (allowlist by construction)', () => {
  const data = U.DATA_DIR;
  mkdirSync(data, { recursive: true });
  writeFileSync(path.join(data, 'latest.json'), JSON.stringify({ items: [
    { id: 'a', path: h('x'), category: 'cache', suggest: 'rm' },
    { id: 'b', path: h('y'), category: 'cache', suggest: 'rm' },
  ] }));
  writeFileSync(path.join(data, 'plan.json'), JSON.stringify({ items: {
    a: { status: 'approved' }, b: { status: 'skipped' }, forged: { status: 'approved', action: 'rm' },
  } }));
  assert.deepEqual(A.approvedItems().map((i) => i.id), ['a']);
});

test('offload refuses symlinks, hard links, stubs, .git, node_modules, ~/Library, protected, pinned', () => {
  const cfg = { protected: ['~/.claude'] };
  const f = (rel) => { const p = h(rel); mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, 'data'); return p; };
  const ok = f('Movies/clip.mov');
  assert.ok(O.validateSource(ok, cfg));

  symlinkSync(ok, h('Movies/link.mov'));
  assert.throws(() => O.validateSource(h('Movies/link.mov'), cfg), /symlink/);
  const hl = f('Movies/hard.mov'); linkSync(hl, h('Movies/hard2.mov'));
  assert.throws(() => O.validateSource(hl, cfg), /hard links/);
  assert.throws(() => O.validateSource(f('Movies/old.mov.cloud'), cfg), /stub/);
  assert.throws(() => O.validateSource(f('code/p/.git/pack.bin'), cfg), /\.git/);
  assert.throws(() => O.validateSource(f('code/p/node_modules/big.bin'), cfg), /node_modules/);
  assert.throws(() => O.validateSource(f('Library/Mail/big.bin'), cfg), /Library/);
  assert.throws(() => O.validateSource(f('Pictures/Photos Library.photoslibrary/a.heic'), cfg), /library package/);
  assert.throws(() => O.validateSource(f('.claude/history.jsonl'), cfg), /protected/);
  assert.throws(() => O.validateSource(ok, cfg, [h('Movies')]), /pinned/);
});

test('run() kills a hung command at its timeout instead of blocking the scan', async () => {
  const t0 = Date.now();
  const r = await U.run('sleep', ['10'], { timeoutMs: 200 });
  assert.equal(r.timedOut, true);
  assert.equal(r.code, -1);
  assert.ok(Date.now() - t0 < 2000);
  const ok = await U.run('echo', ['hi'], { timeoutMs: 2000 });
  assert.deepEqual([ok.code, ok.out.trim(), ok.timedOut], [0, 'hi', undefined]);
});

test('actionRefusal: the preview agrees with the executor', () => {
  const p = h('code', 'proj');
  assert.match(A.actionRefusal(item(p, 'projects', 'rm')), /projects can only be archived/);
  assert.equal(A.actionRefusal(item(p, 'projects', 'archive+rm')), null);
  assert.match(A.actionRefusal(item(h('Library', 'Application Support', 'X'), 'appdata', 'rm')), /mark it reviewed/);
  assert.equal(A.actionRefusal({ ...item(h('Library', 'Application Support', 'X'), 'appdata', 'rm'), reviewed: true }), null);
  assert.match(A.actionRefusal(item(h('.claude', 'x'), 'cache', 'rm')), /user-protected/);
  assert.equal(A.actionRefusal(item('~/.cache/foo', 'cache', 'rm')), null, '~ paths from the scan are expanded');
  assert.match(A.actionRefusal(item(p, 'apps', 'review')), /not an executable action/);
});

test('CLI: approve refuses a forged project rm, and dry-run never promises a refused action', async () => {
  const { execFileSync } = await import('node:child_process');
  const cli = (...a) => execFileSync(process.execPath, [path.resolve('bin/cleandrive.js'), ...a],
    { env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  const data = U.DATA_DIR;
  writeFileSync(path.join(data, 'latest.json'), JSON.stringify({ ts: 'x', disk: {}, items: [
    { id: 'proj', path: '~/code/old', category: 'projects', suggest: 'archive', kb: 1 },
    { id: 'npm', path: '~/.npm', category: 'pkgcache', suggest: 'clean', cleanCmd: 'npm cache clean --force', kb: 1 },
  ] }));
  writeFileSync(path.join(data, 'plan.json'), JSON.stringify({ items: {} }));
  let out = '';
  try { cli('approve', 'proj', '--action=rm'); } catch (e) { out = e.stdout; }
  assert.match(out, /refused proj/);
  assert.equal(A.loadPlan().items.proj, undefined, 'refused approval is not recorded');
  try { cli('approve', 'nope'); } catch (e) { out = e.stdout; }
  assert.match(out, /not in the current scan/);
  // a forged plan entry (bypassing approve) is still shown as refused in the preview
  writeFileSync(path.join(data, 'plan.json'), JSON.stringify({ items: {
    proj: { status: 'approved', action: 'rm' }, npm: { status: 'approved' } } }));
  out = cli('execute', '--dry-run');
  assert.match(out, /✗ refused rm: ~\/code\/old/);
  assert.match(out, /would clean: ~\/\.npm/);
  assert.doesNotMatch(out, /would rm: ~\/code\/old/);
});

test('failed actions record their reason in actions.log', async () => {
  const { readFileSync } = await import('node:fs');
  const d = dir('Library', 'Caches', 'log-reason');
  const r = await A.executeItem({ ...item(d, 'cache', 'keep'), id: 'logreason' });
  assert.equal(r.ok, false);
  const done = readFileSync(path.join(U.DATA_DIR, 'actions.log'), 'utf8').trim().split('\n')
    .map((l) => JSON.parse(l)).filter((e) => e.id === 'logreason' && e.event === 'done').pop();
  assert.match(done.error, /no executable action/);
});

test('archive lock: a dead holder is cleared, a live or unreadable holder still blocks', async () => {
  const { spawnSync } = await import('node:child_process');
  const Ar = await import('../lib/archives.js');
  const lock = path.join(U.DATA_DIR, 'archives.lock');
  mkdirSync(U.DATA_DIR, { recursive: true });
  // dead pid: a child that has already exited
  const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
  writeFileSync(lock, JSON.stringify({ pid: deadPid, startedAt: '2026-11-17T00:00:00Z' }));
  const release = Ar.acquireLock();
  assert.equal(existsSync(lock), true);
  release();
  assert.equal(existsSync(lock), false);
  // live pid (this process) keeps blocking
  writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: '2026-11-18T00:00:00Z' }));
  assert.throws(() => Ar.acquireLock(), /locked/);
  // unreadable / pid-less lock is never auto-cleared
  writeFileSync(lock, 'busy');
  assert.throws(() => Ar.acquireLock(), /locked/);
  rmSync(lock);
});

test('offload rsync omits -s (stock macOS openrsync rejects it)', () => {
  const args = O.rsyncArgs({ remote: { host: 'h', path: '/x' }, offload: {} });
  assert.ok(!args.includes('-s'));
});

test('remote.path with shell-active characters is refused (it reaches the remote shell)', () => {
  for (const bad of ['/mnt/my drive', "/mnt/it's", '/mnt/$(id)', '/mnt/a;b', '/mnt/`x`', 'relative', '/mnt/../etc', '/mnt/a\nb'])
    assert.match(A.remotePathRefusal(bad) || '', /remote.path/, bad);
  for (const ok of ['/media/user/drive/mac-backup', '/srv/backup_1/x-y.z', '/'])
    assert.equal(A.remotePathRefusal(ok), null, ok);
});

test('a scan row relabelled to a deletable category is refused (latest.json is not trusted)', async () => {
  const proj = dir('code', 'thesis');
  await assert.rejects(A.executeItem(item(proj, 'cache', 'rm')), /does not match its category/);
  await assert.rejects(A.executeItem(item(proj, 'node_modules', 'rm')), /not a node_modules directory/);
  await assert.rejects(A.executeItem({ ...item(proj, 'appdata', 'rm'), reviewed: true }), /app-data/);
  await assert.rejects(A.executeItem({ ...item(proj, 'models', 'rm'), reviewed: true }), /model store/);
  await assert.rejects(A.executeItem(item(proj, 'made-up', 'rm')), /unknown category/);
  assert.equal(existsSync(proj), true);
  assert.match(A.actionRefusal(item(proj, 'cache', 'rm')), /does not match its category/);
});

test('a rewritten cleanCmd or an unknown package-cache path is refused', async () => {
  const npm = dir('.npm');
  await assert.rejects(A.executeItem({ ...item(npm, 'pkgcache', 'clean'), cleanCmd: `rm -rf ${h('code')}` }), /clean command does not match/);
  const other = dir('code', 'not-a-cache');
  await assert.rejects(A.executeItem({ ...item(other, 'pkgcache', 'rm') }), /not a known package cache/);
  assert.equal(existsSync(other), true);
  assert.equal(A.actionRefusal({ ...item('~/.npm', 'pkgcache', 'clean'), cleanCmd: 'npm cache clean --force' }), null);
});

test('only projects can be archived: archive+rm on apps/appdata/caches is refused', async () => {
  const app = dir('Applications', 'Keep.app');
  const ad = dir('Library', 'Application Support', 'Chats');
  await assert.rejects(A.executeItem(item(app, 'apps', 'archive+rm')), /cannot be archived/);
  await assert.rejects(A.executeItem({ ...item(ad, 'appdata', 'archive+rm'), reviewed: true }), /cannot be archived/);
  assert.match(A.actionRefusal(item(app, 'apps', 'archive')), /cannot be archived/);
  assert.equal(existsSync(app), true);
  assert.equal(existsSync(ad), true);
});

test('dashboard refuses cross-site, DNS-rebound and token-less API requests', async () => {
  const S = await import('../lib/server.js');
  const tok = 'a'.repeat(48);
  const req = (headers, url = '/api/execute', method = 'POST') => ({ url, method, headers });
  const ok = { host: '127.0.0.1:4499', 'x-cleandrive-token': tok, 'content-type': 'application/json' };
  assert.equal(S.requestRefusal(req(ok), 4499, tok), null);
  assert.equal(S.requestRefusal(req({ ...ok, host: 'localhost:4499', origin: 'http://localhost:4499' }), 4499, tok), null);
  assert.match(S.requestRefusal(req({ ...ok, host: 'evil.example:4499' }), 4499, tok), /bad host/);
  assert.match(S.requestRefusal(req({ ...ok, origin: 'https://evil.example' }), 4499, tok), /cross-origin/);
  assert.match(S.requestRefusal(req({ ...ok, 'x-cleandrive-token': undefined }), 4499, tok), /token/);
  assert.match(S.requestRefusal(req({ ...ok, 'x-cleandrive-token': 'b'.repeat(48) }), 4499, tok), /token/);
  assert.match(S.requestRefusal(req({ ...ok, 'content-type': 'text/plain' }), 4499, tok), /content-type/);
  assert.match(S.requestRefusal(req({ host: 'evil.example:4499' }, '/', 'GET'), 4499, tok), /bad host/, 'page itself is not served to a rebound host');
  assert.equal(S.requestRefusal(req({ host: '127.0.0.1:4499' }, '/', 'GET'), 4499, tok), null);
});

test('node:sqlite is optional: only catalog.js imports it, and only lazily', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const files = [...readdirSync('lib').map((f) => path.join('lib', f)), 'bin/cleandrive.js'];
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    if (!f.endsWith('catalog.js')) assert.doesNotMatch(src, /from 'node:sqlite'|import\('node:sqlite'\)/, f);
    assert.doesNotMatch(src, /^import[^;]*catalog\.js/m, `${f} must not statically import the catalog`);
  }
});

test('offload lsof check fails closed: an lsof error never counts as "not open"', async () => {
  const f = h('lsof-probe.bin'); writeFileSync(f, 'x');
  const r = (res) => async () => res;
  assert.equal(await O.inUse(f, r({ code: 1, out: '', err: '' })), false);
  assert.equal(await O.inUse(f, r({ code: 0, out: '123\n', err: '' })), true);
  await assert.rejects(O.inUse(f, r({ code: 1, out: '', err: 'lsof: WARNING: can\'t stat()' })), /lsof/);
  await assert.rejects(O.inUse(f, r({ code: -1, out: '', err: 'timed out' })), /lsof/);
  await assert.rejects(O.inUse(f, r({ code: 0, out: '', err: '' })), /lsof/);
});

test('offload re-checks the file live before unlink: change, pin, or open file keeps it', async () => {
  const { lstatSync, appendFileSync, utimesSync } = await import('node:fs');
  const free = async () => ({ code: 1, out: '', err: '' });
  const f = h('Movies', 'fresh.mov'); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, 'payload');
  const st = lstatSync(f), sha = await O.sha256File(f);
  assert.equal(await O.freshnessRefusal(f, st, sha, { runner: free }), null);
  assert.match(await O.freshnessRefusal(f, st, sha, { runner: async () => ({ code: 0, out: '9\n', err: '' }) }), /opened/);
  // same size and mtime, different content → only the re-hash catches it
  writeFileSync(f, 'PAYLOAD'); utimesSync(f, st.atime, st.mtime);
  const st2 = lstatSync(f);
  assert.match(await O.freshnessRefusal(f, st2, sha, { runner: free }), /changed/);
  appendFileSync(f, 'more');
  assert.match(await O.freshnessRefusal(f, st2, sha, { runner: free }), /changed/);
  const st3 = lstatSync(f), sha3 = await O.sha256File(f);
  O.setPin(f, true);
  try { assert.match(await O.freshnessRefusal(f, st3, sha3, { runner: free }), /pinned/); } finally { O.setPin(f, false); }
  assert.equal(existsSync(f), true);
});

test('offload never overwrites an existing .cloud stub; fetch never overwrites a file', async () => {
  const { readFileSync } = await import('node:fs');
  const f = h('Movies', 'stubbed.mov'); mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f + '.cloud', 'user content');
  assert.throws(() => O.writeStub(f, { size: 1, sha256: 'a'.repeat(64), mtimeMs: 0 }, { remote: { host: 'h', path: '/x' } }), /already exists/);
  assert.equal(readFileSync(f + '.cloud', 'utf8'), 'user content');
  const tmp = h('Movies', '.dl.tmp'); writeFileSync(tmp, 'downloaded'); writeFileSync(f, 'created meanwhile');
  assert.throws(() => O.placeExclusive(tmp, f, 'target'), /already exists/);
  assert.equal(readFileSync(f, 'utf8'), 'created meanwhile');
  assert.equal(existsSync(tmp), true);
});

test('fetch refuses a stub whose folder resolves outside $HOME (symlinked parent)', async () => {
  const outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'cleandrive-outside-')));
  try {
    writeFileSync(path.join(outside, 'v.mov.cloud'), JSON.stringify({ cleandrive: 'offload-stub', sha256: 'b'.repeat(64), size: 1 }));
    symlinkSync(outside, h('linked-out'));
    const [r] = await O.fetchPaths([h('linked-out', 'v.mov.cloud')], { dryRun: true });
    assert.equal(r.ok, false); assert.match(r.error, /resolves outside/);
    assert.equal(existsSync(path.join(outside, 'v.mov')), false);
  } finally { rmSync(outside, { recursive: true, force: true }); }
});

test('offload lock is exclusive: only a provably dead holder is cleared', async () => {
  const U = await import('../lib/util.js');
  const file = path.join(U.DATA_DIR, 'offload.lock');
  O.acquireLock(); assert.throws(() => O.acquireLock(), /active/); O.releaseLock();
  assert.equal(existsSync(file), false);
  writeFileSync(file, JSON.stringify({ pid: 999999 })); O.acquireLock(); O.releaseLock(); // dead pid
  writeFileSync(file, JSON.stringify({ pid: 1 })); assert.throws(() => O.acquireLock(), /active/); // EPERM = alive
  writeFileSync(file, 'garbage'); assert.throws(() => O.acquireLock(), /active/);
  rmSync(file);
});
