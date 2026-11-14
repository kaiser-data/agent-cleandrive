import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { discoverProjects, inspectProject, projectScanItems } from '../lib/projects.js';
const root = mkdtempSync(path.join(tmpdir(), 'cleandrive-evidence-'));
after(() => rmSync(root, { recursive: true, force: true }));
function file(p, age = 120) { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, 'x'); const t = new Date(Date.now() - age * 864e5); utimesSync(p,t,t); }
const noSpotlight = async () => ({code:0,out:'(null)',err:''});
test('discovers projects under groups without duplicates or symlink traversal', async () => {
  const r=path.join(root,'nested'); file(path.join(r,'group','a','package.json')); file(path.join(r,'group','b','pyproject.toml'));
  symlinkSync(path.join(r,'group','a'),path.join(r,'alias'));
  const found=await discoverProjects([r,path.join(r,'group')],{});
  assert.deepEqual(found.map(x=>path.basename(x.path)).sort(),['a','b']);
});
test('loose files stay visible as a group while nested projects are discovered', async()=>{
  const r=path.join(root,'loose'); file(path.join(r,'notes.txt')); file(path.join(r,'app','package.json'));
  const found=await discoverProjects([r],{}); assert.equal(found.length,2); assert.equal(found.find(x=>x.path===r).kind,'group'); assert.equal(found.find(x=>x.path===r).children.length,1);
});
test('ignores generated changes, reports absent Spotlight separately, honors explicit cutoff',async()=>{
  const p=path.join(root,'old'); file(path.join(p,'main.py')); file(path.join(p,'.venv','recent.py'),0);
  const e=await inspectProject(p,{}, {runner:noSpotlight}); assert.equal(e.band,'archive-candidate'); assert.equal(e.lastOpened,null); assert.ok(e.idleDays>=119);
  assert.equal((await inspectProject(p,{staleDays:180},{runner:noSpotlight})).band,'review');
});
test('missing source evidence and unreadable roots stay unknown',async()=>{
  assert.equal((await inspectProject(path.join(root,'missing'),{}, {runner:noSpotlight})).band,'unknown');
  const p=path.join(root,'empty'); mkdirSync(p); assert.equal((await inspectProject(p,{}, {runner:noSpotlight})).band,'unknown');
});
test('Git worktree marker invokes Git; dirty/untracked state prevents automatic recommendation',async()=>{
 const p=path.join(root,'worktree'); file(path.join(p,'.git')); file(path.join(p,'main.py'));
 const runner=async(cmd,args)=>cmd==='mdls'?noSpotlight():{code:0,out:args.includes('status')?'?? new.py\0':String(Math.floor((Date.now()-120*864e5)/1000)),err:''};
 const e=await inspectProject(p,{}, {runner}); assert.equal(e.git.dirty,true); assert.equal(e.suggest,'keep'); assert.equal(e.band,'review');
});
test('pins override evidence and protected subtrees are not discovered',async()=>{
 const p=path.join(root,'pinned'); file(path.join(p,'main.py'));
 assert.equal((await inspectProject(p,{pins:[p]},{runner:noSpotlight})).band,'pinned');
 assert.deepEqual(await discoverProjects([p],{protected:[p]}),[]);
});

test('small discovered projects remain visible and grouping totals do not double-count',()=>{
 const base='/group', child='/group/small', entries=[{path:child,kind:'project'},{path:base,kind:'group',children:[child]}];
 const activity=[{band:'recent',suggest:'keep',note:'recent'},{band:'unknown',suggest:'keep',note:'unknown'}];
 const items=projectScanItems(entries,[10240,40960],activity,new Map());
 assert.equal(items.length,2);assert.equal(items.find(i=>i.path===child).kb,10240);assert.equal(items.reduce((n,i)=>n+i.kb,0),40960);
});
