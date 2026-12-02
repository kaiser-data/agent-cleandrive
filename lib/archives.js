// Versioned project archives. Local removal is gated on verification and durable receipts.
import { randomUUID, createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  writeFileSync, openSync, closeSync, fsyncSync, unlinkSync, rmSync, renameSync, mkdtempSync } from 'node:fs';
import { readdir, lstat, readlink } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, loadConfig, ensureDataDir, writeJson, run, withCatalog } from './util.js';
import { checkRemoteDrive, sshOpts, validateTarget, remotePathRefusal } from './actions.js';
import { isPinned, contains } from './projects.js';
export const RECEIPT_EXT = '.cleandrive-archive.json';
const catalog = () => path.join(DATA_DIR,'archives');
const q = s => "'" + String(s).replace(/'/g,"'\\''") + "'";
const present = p => { try { lstatSync(p); return true; } catch(e) { if(e.code==='ENOENT')return false; throw e; } };
const idValid = id => typeof id==='string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);

function remoteConfig(cfg) {
  const r=cfg.remote;
  if(!r || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(r.host||'') || (r.user && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(r.user))) throw Error('invalid remote host/user');
  const bad=remotePathRefusal(r.path); if(bad) throw Error('invalid remote path: '+bad);
  return r;
}
// No -s: stock macOS openrsync rejects it. Remote paths are remote.path (shell-inert by
// remotePathRefusal) plus /archives/<uuid>/payload, so they pass the remote shell unquoted.
// Never shell-quote them: rsync >=3.2.4 keeps the quotes literally and lands the payload
// under ~/'…' (the 2026-11-17 archive failure).
function transport(cfg) { return ['-e',['ssh','-o','BatchMode=yes','-o','ConnectTimeout=5',...sshOpts(cfg)].map(q).join(' ')]; }
function dest(cfg,p) {const r=remoteConfig(cfg);return `${r.user?r.user+'@':''}${r.host}:${p}`;}
async function ssh(cfg, command, runner) {
 const r=remoteConfig(cfg);
 return runner('ssh',['-o','BatchMode=yes','-o','ConnectTimeout=5',...sshOpts(cfg),`${r.user?r.user+'@':''}${r.host}`,command],{timeoutMs:30000});
}
// A lock whose holder pid is provably gone (ESRCH) is stale — a killed run — and is
// cleared once. A live holder, an EPERM pid, or an unreadable/pid-less lock still blocks.
function staleLockContent(file) {
 let raw; try {raw=readFileSync(file,'utf8');} catch {return null;}
 let pid; try {pid=JSON.parse(raw).pid;} catch {return null;}
 if(!Number.isInteger(pid) || pid<=0 || pid===process.pid)return null;
 try {process.kill(pid,0);return null;} catch(e) {return e.code==='ESRCH'?raw:null;}
}
export function acquireLock() {
 ensureDataDir(); const file=path.join(DATA_DIR,'archives.lock');
 let fd;
 for(let attempt=0;;attempt++) {
  try {fd=openSync(file,'wx',0o600);break;} catch(e) {
   if(e.code!=='EEXIST')throw e;
   const stale=attempt===0 && staleLockContent(file);
   // re-read just before unlinking so a lock another run created meanwhile is never removed
   if(!stale || (()=>{try {return readFileSync(file,'utf8')!==stale;} catch {return false;}})())
    throw Error('archive operation locked; inspect archives.lock before removing a stale lock');
   try {unlinkSync(file);} catch(u) {if(u.code!=='ENOENT')throw u;}
  }
 }
 try {writeFileSync(fd,JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()}));fsyncSync(fd);} finally {closeSync(fd);}
 return ()=>unlinkSync(file);
}
function syncDir(dir) {const fd=openSync(dir,'r');try {fsyncSync(fd);} finally {closeSync(fd);}}
function saveRecord(r) {mkdirSync(catalog(),{recursive:true});writeJson(path.join(catalog(),r.id+'.json'),r);syncDir(catalog());syncDir(DATA_DIR);}
function exclusiveReceipt(file,r) {
 const fd=openSync(file,'wx',0o600);try {writeFileSync(fd,JSON.stringify(r,null,2)+'\n');fsyncSync(fd);} finally {closeSync(fd);}
 syncDir(path.dirname(file));
}
function updateReceipt(file,r) {
 const old=JSON.parse(readFileSync(file,'utf8'));
 if(lstatSync(file).isSymbolicLink() || old.id!==r.id)throw Error('receipt changed; refusing overwrite');
 writeJson(file,r);syncDir(path.dirname(file));
}
// The receipt defines no executable shell text. Derive the only permitted remote
// payload path from the configured archive root and a validated UUID.
export function validateReceipt(r, cfg=loadConfig()) {
 if(!r || r.type!=='cleandrive-project-archive' || r.version!==1 || !idValid(r.id) || typeof r.originalPath!=='string' || !path.isAbsolute(r.originalPath))throw Error('invalid archive receipt');
 if(path.resolve(r.originalPath)!==r.originalPath)throw Error('receipt original path must be canonical');
 validateTarget({path:r.originalPath});
 const remote=remoteConfig(cfg);
 const expected=remote.path.replace(/\/$/,'')+'/archives/'+r.id+'/payload';
 if(r.remotePath!==expected || r.remote?.host!==remote.host || (r.remote?.user||'')!==(remote.user||'') || (r.remote?.uuid||'')!==(remote.uuid||'') || r.remote?.path!==remote.path)throw Error('receipt remote does not match configured archive drive');
 if(r.verification?.status!=='verified' || !/^[a-f0-9]{64}$/.test(r.contentHash||''))throw Error('receipt lacks verified content');
 return r;
}
export function listArchives(query='') {
 if(!existsSync(catalog()))return [];
 const result=[];
 for(const f of readdirSync(catalog())) {
  if(!/^[0-9a-f-]+\.json$/.test(f))continue;
  try {
   const r=JSON.parse(readFileSync(path.join(catalog(),f),'utf8'));
   if(!idValid(r.id) || r.type!=='cleandrive-project-archive' || r.version!==1
     || typeof r.originalPath!=='string' || typeof r.remotePath!=='string'
     || typeof r.remote?.host!=='string' || typeof r.state!=='string'
     || !Number.isFinite(r.bytes) || r.bytes<0
     || r.verification?.status!=='verified' || !Number.isFinite(Date.parse(r.verification.checkedAt)))continue;
   const localPresent=typeof r.originalPath==='string' && present(r.originalPath);
   const state=r.state==='removing'?'removal-interrupted':r.state==='remote-only'&&localPresent?'local-present':r.state==='local-and-remote'&&!localPresent?'local-missing':r.state;
   if(JSON.stringify([r.id,r.originalPath,r.remotePath,r.label]).toLowerCase().includes(String(query).toLowerCase()))result.push({...r,state,localPresent,independentBackup:'unknown'});
  } catch { /* malformed records never become executable */ }
 }
 return result.sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
}

// Content digest is portable; stability digest additionally detects local inode,
// metadata and timestamp changes during transfer, including generated files.
async function fingerprint(root) {
 const content=createHash('sha256'), stability=createHash('sha256'); let bytes=0;
 async function visit(p) {
  const st=await lstat(p),rel=path.relative(root,p);
  const type=st.isDirectory()?'d':st.isFile()?'f':st.isSymbolicLink()?'l':'special';
  if(type==='special')throw Error('unsupported special file: '+p);
  const fields=[rel,type];
  if(type==='f') {
   const h=createHash('sha256');for await(const chunk of createReadStream(p))h.update(chunk);
   fields.push(st.size,h.digest('hex'));bytes+=st.size;
  } else if(type==='l') {
   const link=await readlink(p);
   // External references are not self-contained archives.
   if(path.isAbsolute(link) || !contains(root,path.resolve(path.dirname(p),link)))throw Error('external symlink needs review: '+p);
   fields.push(link);
  }
  content.update(JSON.stringify(fields)+'\n');
  stability.update(JSON.stringify([rel,st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs,st.mode,st.nlink])+'\n');
  if(type==='d')for(const name of (await readdir(p)).sort())await visit(path.join(p,name));
 }
 await visit(root);
 return {content:content.digest('hex'),stability:stability.digest('hex'),bytes};
}
function same(a,b) {return a.content===b.content && a.stability===b.stability;}
function verified(r) {
 if(r.code!==0)return false;
 return !r.out.trim().split('\n').filter(Boolean).some(l=>{
  const flags=l.split(' ')[0];return flags[0]!=='.' || flags.includes('c') || flags.includes('s') || flags.includes('+');
 });
}
async function assertClosed(src, runner) {
 const r=await runner('lsof',['-nP','-F','p','+D',src],{timeoutMs:15000});
 if(r.code!==1 || r.out.trim() || r.err.trim())throw Error(r.code===0?'project has open files; close it before removal':'open-file inspection failed; local copy kept');
}
async function remoteReceipt(cfg, r, runner) {
 const file=r.remotePath.replace(/\/payload$/,'')+'/receipt.json';
 const encoded=Buffer.from(JSON.stringify(r,null,2)+'\n').toString('base64');
 const res=await ssh(cfg,`printf %s ${q(encoded)} | base64 -d > ${q(file+'.tmp')} && mv -- ${q(file+'.tmp')} ${q(file)} && sync -f -- ${q(path.posix.dirname(file))}`,runner);
 if(res.code!==0)throw Error('remote receipt write failed');
}

export async function archiveProject(item,{dryRun=false,removeLocal=false,onData,runner=run,checkDrive=checkRemoteDrive}={}) {
 let release,receipt,receiptFile;
 try {
  const cfg=loadConfig(),src=validateTarget(item);remoteConfig(cfg);
  if(item.kind==='group')throw Error('grouping folder: select individual projects');
  if(!lstatSync(src).isDirectory())throw Error('project archive requires a directory');
  if(removeLocal && isPinned(src,cfg))throw Error('project is pinned to keep local');
  if(removeLocal && present(path.join(src,'.git')) && lstatSync(path.join(src,'.git')).isFile())throw Error('Git worktree uses external metadata; keep local until made self-contained');
  receiptFile=src+RECEIPT_EXT;
  if(removeLocal && present(receiptFile))throw Error('archive receipt already exists; keep it or relocate it before another offload');
  if(dryRun) {
   const drive=await checkDrive(cfg,item.grossKb||item.kb||0);
   if(!drive.ok)throw Error(drive.msg);
   return {ok:true,verified:false,output:`would archive ${src} to a new version under ${cfg.remote.path}/archives/${removeLocal?' and remove local only after verification and receipts':''}`};
  }
  release=acquireLock();
  if(removeLocal)await assertClosed(src,runner);
  const before=await fingerprint(src);
  const drive=await checkDrive(cfg,Math.max(item.grossKb||item.kb||0,Math.ceil(before.bytes/1024)));
  if(!drive.ok)throw Error(drive.msg);
  const id=randomUUID(),r=remoteConfig(cfg),remotePath=r.path.replace(/\/$/,'')+'/archives/'+id+'/payload';
  const make=await ssh(cfg,`test ! -L ${q(path.posix.dirname(path.posix.dirname(remotePath)))} && mkdir -p -- ${q(path.posix.dirname(path.posix.dirname(remotePath)))} && mkdir -- ${q(path.posix.dirname(remotePath))} && mkdir -- ${q(remotePath)}`,runner);
  if(make.code!==0)throw Error('cannot create unique remote archive directory');
  const target=dest(cfg,remotePath+'/');
  const transfer=await runner('rsync',['-aH','--partial','--stats',...transport(cfg),src+'/',target],{onData});
  if(transfer.code!==0)throw Error('archive transfer failed: '+(transfer.err||transfer.out));
  const check=await runner('rsync',['-aHnc','--delete','--itemize-changes',...transport(cfg),src+'/',target]);
  if(!verified(check))throw Error('archive checksum verification failed');
  if(!same(before,await fingerprint(src)))throw Error('source changed during archive; local copy kept');
  receipt={type:'cleandrive-project-archive',version:1,id,originalPath:src,label:path.basename(src),remote:{host:r.host,user:r.user||'',path:r.path,uuid:r.uuid||''},remotePath,bytes:before.bytes,contentHash:before.content,createdAt:new Date().toISOString(),verification:{status:'verified',checkedAt:new Date().toISOString()},independentBackup:'unknown',state:'local-and-remote',restoreCommand:`cleandrive restore ${id}`};
  await remoteReceipt(cfg,receipt,runner);saveRecord(receipt);
  await withCatalog(c=>c.record({
   id:receipt.id, type:'archive', local_path:src, remote_host:r.host,
   remote_path:remotePath, size_bytes:before.bytes, sha256:before.content,
   state:'local-and-remote', label:receipt.label, created_at:receipt.createdAt,
   metadata:{verification:receipt.verification, independentBackup:'unknown'},
  }));
  if(removeLocal) {
   exclusiveReceipt(receiptFile,receipt);
   // Recheck live policy and activity after every durable record is in place.
   validateTarget(item);
   if(isPinned(src,loadConfig()))throw Error('project is now pinned; local copy kept');
   await assertClosed(src,runner);
   if(!same(before,await fingerprint(src)))throw Error('source changed before removal; local copy kept');
   receipt.state='removing';await remoteReceipt(cfg,receipt,runner);saveRecord(receipt);updateReceipt(receiptFile,receipt);
   validateTarget(item);
   if(isPinned(src,loadConfig()))throw Error('project is now pinned; local copy kept');
   await assertClosed(src,runner);
   if(!same(before,await fingerprint(src)))throw Error('source changed before removal; local copy kept');
   // Quiescence is required: these checks are not an atomic filesystem snapshot.
   try {rmSync(src,{recursive:true});receipt.state='remote-only';}
   catch(err) {receipt.state='removal-failed';receipt.error=err.message;}
   saveRecord(receipt);updateReceipt(receiptFile,receipt);
   await withCatalog(c=>c.updateState(receipt.id, receipt.state));
   await remoteReceipt(cfg,receipt,runner);
   if(receipt.state==='removal-failed')throw Error('local removal failed; verified archive and receipt retained');
  }
  return {ok:true,verified:true,receipt,output:`VERIFIED: ${remotePath}\n${receipt.state}; independent backup unknown`};
 } catch(err) {
  return {ok:false,verified:!!receipt,receipt,output:err.message + (receipt?.state==='remote-only' ? '; local copy already removed; verified remote archive and local receipt retained' : '')};
 } finally {release?.();}
}

export async function restoreArchive(idOrReceipt,{dryRun=false,onData,runner=run,checkDrive=checkRemoteDrive}={}) {
 const cfg=loadConfig();
 const file=idValid(idOrReceipt)?path.join(catalog(),idOrReceipt+'.json'):path.resolve(idOrReceipt);
 const receipt=validateReceipt(JSON.parse(readFileSync(file,'utf8')),cfg);
 const dst=receipt.originalPath;
 if(present(dst))throw Error('restore destination already exists; nothing overwritten');
 if(!existsSync(path.dirname(dst)))throw Error('restore parent directory is missing; create it before restoring');
 const drive=await checkDrive(cfg,0);if(!drive.ok)throw Error(drive.msg);
 if(dryRun)return {ok:true,output:`would restore ${receipt.remotePath} to ${dst}, verifying before publishing`};
 const release=acquireLock();let staging;
 try {
  validateTarget({path:dst});
  staging=mkdtempSync(path.join(path.dirname(dst),'.cleandrive-restore-'));
  const source=dest(cfg,receipt.remotePath+'/');
  const copy=await runner('rsync',['-aH','--partial',...transport(cfg),source,staging+'/'],{onData});
  if(copy.code!==0)throw Error('restore transfer failed');
  const check=await runner('rsync',['-aHnc','--delete','--itemize-changes',...transport(cfg),source,staging+'/']);
  if(!verified(check))throw Error('restore checksum verification failed');
  if((await fingerprint(staging)).content!==receipt.contentHash)throw Error('restored content does not match archived receipt');
  validateTarget({path:dst});
  // mkdir is an exclusive reservation: a concurrent creator cannot be overwritten.
  mkdirSync(dst);
  try {renameSync(staging,dst);staging=null;} catch(err) {throw Error('restore publish failed; staged copy retained: '+err.message);}
  const updated={...receipt,state:'local-and-remote',restoredAt:new Date().toISOString()};
  saveRecord(updated);
  await withCatalog(c=>c.updateState(receipt.id, 'local-and-remote', {restoredAt:updated.restoredAt}));
  if(present(dst+RECEIPT_EXT)) {
   try {const prior=JSON.parse(readFileSync(dst+RECEIPT_EXT,'utf8'));if(prior.id===receipt.id)updateReceipt(dst+RECEIPT_EXT,updated);} catch { /* restored data is already safe; unrelated receipt stays untouched */ }
  }
  return {ok:true,output:`restored and verified: ${dst}`,receipt:updated};
 } catch (err) {
  if (staging) err.message += `; staged files retained at ${staging}`;
  throw err;
 } finally {
  // Failed staging is retained for recovery, never confused with a published restore.
  release();
 }
}
