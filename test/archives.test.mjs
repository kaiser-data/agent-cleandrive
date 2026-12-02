import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
const home=fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(),'cleandrive-archives-')));
process.env.HOME=home; process.env.CLEANDRIVE_HOME=path.join(home,'.config','cleandrive');
let A,U;
before(async()=>{
 fs.mkdirSync(process.env.CLEANDRIVE_HOME,{recursive:true});
 fs.writeFileSync(path.join(process.env.CLEANDRIVE_HOME,'config.json'),JSON.stringify({protected:['~/private'],remote:{host:'test-host',user:'test',path:'/archive',uuid:'test-drive'}}));
 U=await import('../lib/util.js'); A=await import('../lib/archives.js');
});
after(()=>fs.rmSync(home,{recursive:true,force:true}));
function project(name) {const p=path.join(home,'projects',name);fs.mkdirSync(p,{recursive:true});fs.writeFileSync(path.join(p,'source.txt'),'valuable work');return {path:p,kb:1,category:'projects'};}
function fake(options={}) {
 const objects=new Map();
 return {checkDrive:async()=>({ok:true}), runner:async(cmd,args)=>{
  if(cmd==='lsof')return {code:1,out:'',err:''};
  if(cmd==='ssh')return {code:options.recordFail&&args.at(-1).includes('receipt.json')?1:0,out:'',err:''};
  if(cmd==='rsync') {
   if(args.includes('--itemize-changes'))return {code:0,out:options.verifyFail?'>f+++++++++ source.txt\n':'',err:''};
   const [src,dst]=args.slice(-2);
   if(src.startsWith(home)) {objects.set(dst,fs.readFileSync(path.join(src,'source.txt'))); if(options.change)fs.writeFileSync(path.join(src,'source.txt'),'changed');}
   else {fs.writeFileSync(path.join(dst,'source.txt'),objects.get(src)||'valuable work');}
   return {code:options.transferFail?1:0,out:'',err:'simulated transfer failure'};
  }
  throw Error('unexpected command '+cmd);
 }};
}
test('archive creates durable receipts and restore verifies before publishing',async()=>{
 const it=project('roundtrip'), deps=fake(); const r=await A.archiveProject(it,{...deps,removeLocal:true});
 assert.equal(r.ok,true);assert.equal(fs.existsSync(it.path),false);assert.equal(fs.existsSync(it.path+A.RECEIPT_EXT),true);
 const records=A.listArchives('roundtrip');assert.equal(records.length,1);assert.equal(records[0].independentBackup,'unknown');assert.equal(records[0].state,'remote-only');
 const restored=await A.restoreArchive(r.receipt.id,deps);assert.equal(restored.ok,true);assert.equal(fs.readFileSync(path.join(it.path,'source.txt'),'utf8'),'valuable work');
 await assert.rejects(A.restoreArchive(r.receipt.id,deps),/exists/);
});
test('each archive gets a unique version and copy-only leaves local files',async()=>{
 const it=project('versions');const x=await A.archiveProject(it,fake());const y=await A.archiveProject(it,fake());
 assert.equal(x.ok,true);assert.notEqual(x.receipt.id,y.receipt.id);assert.notEqual(x.receipt.remotePath,y.receipt.remotePath);assert.ok(fs.existsSync(it.path));
});
for(const failure of ['transferFail','verifyFail','recordFail','change'])test(failure+' keeps local work',async()=>{
 const it=project(failure); const r=await A.archiveProject(it,{...fake({[failure]:true}),removeLocal:true}); assert.equal(r.ok,false); assert.ok(fs.existsSync(it.path));
});
test('open files, failed lsof, pins and receipt conflicts prevent removal',async()=>{
 for(const code of [0,2]) {const it=project('open-'+code),deps=fake();const runner=deps.runner;deps.runner=(cmd,args)=>cmd==='lsof'?Promise.resolve({code,out:code===0?'p123\n':'',err:code===2?'failed':''}):runner(cmd,args);
 assert.equal((await A.archiveProject(it,{...deps,removeLocal:true})).ok,false);assert.ok(fs.existsSync(it.path));}
 const it=project('receipt-conflict');fs.writeFileSync(it.path+A.RECEIPT_EXT,'unrelated');assert.equal((await A.archiveProject(it,{...fake(),removeLocal:true})).ok,false);assert.ok(fs.existsSync(it.path));
 const pin=project('pinned');U.ensureDataDir();U.writeJson(path.join(U.DATA_DIR,'offloaded.json'),{pins:[pin.path]});assert.equal((await A.archiveProject(pin,{...fake(),removeLocal:true})).ok,false);assert.ok(fs.existsSync(pin.path));
});
test('restore rejects forged remote paths and unsafe local destinations',async()=>{
 const it=project('forged');const r=await A.archiveProject(it,fake());const receipt=path.join(home,'forged.json');
 fs.writeFileSync(receipt,JSON.stringify({...r.receipt,remotePath:'/etc'}));await assert.rejects(A.restoreArchive(receipt,fake()),/receipt|remote/i);
 fs.writeFileSync(receipt,JSON.stringify({...r.receipt,originalPath:'/etc/escape'}));await assert.rejects(A.restoreArchive(receipt,fake()),/outside|receipt/i);
});
test('restoration verification failure never publishes destination',async()=>{
 const it=project('bad-restore');const r=await A.archiveProject(it,{...fake(),removeLocal:true});
 await assert.rejects(A.restoreArchive(r.receipt.id,fake({verifyFail:true})),/verif/i);assert.equal(fs.existsSync(it.path),false);
});
test('real rsync roundtrip preserves nested files, executable mode and internal symlinks',async()=>{
 const it=project("real transfer ' unicode ä"),remote=path.join(home,'fake-remote');
 fs.mkdirSync(path.join(it.path,'nested'));fs.writeFileSync(path.join(it.path,'nested','run.sh'),'#!/bin/sh\necho hello\n',{mode:0o755});
 fs.symlinkSync('nested/run.sh',path.join(it.path,'runner'));
 const runner=async(cmd,args,opts)=>{
  if(cmd==='lsof')return {code:1,out:'',err:''};
  if(cmd==='ssh')return U.run('sh',['-c',args.at(-1).replace(/ && sync -f -- .*$/, '').replace(/\/archive(?=\/|')/g,remote)],opts);
  if(cmd==='rsync') {
   const filtered=[];for(let i=0;i<args.length;i++){if(args[i]==='-e'){i++;continue;}filtered.push(args[i].startsWith('test@test-host:')?args[i].slice('test@test-host:'.length).replace('/archive',remote):args[i]);}
   return U.run(cmd,filtered,opts);
  }
  throw Error(cmd);
 };
 const deps={runner,checkDrive:async()=>({ok:true})};
 const result=await A.archiveProject(it,{...deps,removeLocal:true});assert.equal(result.ok,true,result.output);
 assert.ok(fs.existsSync(path.join(remote,'archives',result.receipt.id,'receipt.json')));
 const restored=await A.restoreArchive(it.path+A.RECEIPT_EXT,deps);assert.equal(restored.ok,true);
 assert.equal(fs.readlinkSync(path.join(it.path,'runner')),'nested/run.sh');assert.ok(fs.statSync(path.join(it.path,'nested','run.sh')).mode & 0o100);
});
test('archive roundtrip works with stock macOS /usr/bin/rsync (openrsync)',{skip:!fs.existsSync('/usr/bin/rsync')},async()=>{
 const it=project('stock-rsync'),remote=path.join(home,'fake-remote-stock');
 fs.mkdirSync(path.join(it.path,'nested'));fs.writeFileSync(path.join(it.path,'nested','a.txt'),'x');
 const runner=async(cmd,args,opts)=>{
  if(cmd==='lsof')return {code:1,out:'',err:''};
  if(cmd==='ssh')return U.run('sh',['-c',args.at(-1).replace(/ && sync -f -- .*$/, '').replace(/\/archive(?=\/|')/g,remote)],opts);
  if(cmd==='rsync') {
   const filtered=[];for(let i=0;i<args.length;i++){if(args[i]==='-e'){i++;continue;}filtered.push(args[i].startsWith('test@test-host:')?args[i].slice('test@test-host:'.length).replace('/archive',remote):args[i]);}
   return U.run('/usr/bin/rsync',filtered,opts);
  }
  throw Error(cmd);
 };
 const result=await A.archiveProject(it,{runner,checkDrive:async()=>({ok:true})});
 assert.equal(result.ok,true,result.output);
 assert.equal(fs.readFileSync(path.join(remote,'archives',result.receipt.id,'payload','nested','a.txt'),'utf8'),'x');
});
test('rsync remote path is plain and unquoted, without -s (stock macOS openrsync lacks it)',async()=>{
 const it=project('rsync-args'),seen=[],deps=fake();const runner=deps.runner;
 deps.runner=(cmd,args,o)=>{if(cmd==='rsync')seen.push(args);return runner(cmd,args,o);};
 assert.equal((await A.archiveProject(it,deps)).ok,true);assert.ok(seen.length>=2);
 for(const args of seen){assert.ok(!args.includes('-s'),'openrsync rejects -s');const remoteArg=args.at(-1);
  assert.match(remoteArg,/^[^:]+:\/[^']+\/payload\/$/,'remote path must be a plain absolute path: '+remoteArg);}
});
test('failed mount, unsafe symlink ancestors and concurrent lock never remove a source',async()=>{
 const it=project('mount-failure');assert.equal((await A.archiveProject(it,{...fake(),checkDrive:async()=>({ok:false,msg:'drive missing'}),removeLocal:true})).ok,false);assert.ok(fs.existsSync(it.path));
 const alias=path.join(home,'alias');fs.symlinkSync(path.dirname(it.path),alias);assert.equal((await A.archiveProject({...it,path:path.join(alias,'mount-failure')},fake())).ok,false);
 fs.writeFileSync(path.join(U.DATA_DIR,'archives.lock'),'busy');try{assert.equal((await A.archiveProject(it,fake())).ok,false);}finally{fs.unlinkSync(path.join(U.DATA_DIR,'archives.lock'));}
});
test('local catalog write failure and final-stage source mutation keep the source',async()=>{
 const it=project('catalog-fail'),dir=path.join(U.DATA_DIR,'archives'),saved=dir+'-saved';fs.renameSync(dir,saved);fs.writeFileSync(dir,'not a directory');
 try{assert.equal((await A.archiveProject(it,{...fake(),removeLocal:true})).ok,false);assert.ok(fs.existsSync(it.path));}finally{fs.unlinkSync(dir);fs.renameSync(saved,dir);}
 const changed=project('late-change'),deps=fake();const runner=deps.runner;
 deps.runner=async(cmd,args)=>{const r=await runner(cmd,args);if(cmd==='ssh'&&args.at(-1).includes('receipt.json'))fs.appendFileSync(path.join(changed.path,'source.txt'),'changed');return r;};
 assert.equal((await A.archiveProject(changed,{...deps,removeLocal:true})).ok,false);assert.ok(fs.existsSync(changed.path));
});
test('restore rejects noncanonical receipt paths with canceled symlink segments',async()=>{
 const it=project('canonical'),r=await A.archiveProject(it,fake());
 const external=path.join(home,'external');fs.mkdirSync(external);fs.symlinkSync(external,path.join(home,'link'));
 const receipt=path.join(home,'noncanonical.json');
 fs.writeFileSync(receipt,JSON.stringify({...r.receipt,originalPath:home+'/link/../missing-project'}));
 await assert.rejects(A.restoreArchive(receipt,{...fake(),dryRun:true}),/canonical/);
});
test('malformed and unverified catalog records are not displayed as verified archives',()=>{
 const id='22222222-2222-2222-2222-222222222222',file=path.join(U.DATA_DIR,'archives',id+'.json');
 fs.mkdirSync(path.dirname(file),{recursive:true});
 fs.writeFileSync(file,JSON.stringify({type:'cleandrive-project-archive',id}));assert.equal(A.listArchives(id).length,0);
 fs.writeFileSync(file,JSON.stringify({type:'cleandrive-project-archive',version:1,id,originalPath:home+'/bad',remote:{host:'test-host'},remotePath:'/archive/bad',bytes:1,verification:{status:'failed',checkedAt:'today'}}));assert.equal(A.listArchives(id).length,0);
});
