// Evidence is advisory: age never authorizes removal.
import { readdir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, readJson, expandHome, run } from './util.js';
export const GENERATED = new Set(['.git','node_modules','.venv','venv','__pycache__','.pytest_cache','.next','.turbo','target','dist','build','.cache']);
const MARKERS = new Set(['.git','package.json','pyproject.toml','Cargo.toml','go.mod','pom.xml']);
export const contains = (parent, child) => child === parent || child.startsWith(parent + path.sep);
export function projectPins(cfg = {}) {
  return [...(cfg.pins || []), ...(readJson(path.join(DATA_DIR,'offloaded.json'), {}).pins || [])].map(p=>path.resolve(expandHome(p)));
}
export function isPinned(p, cfg = {}) { return projectPins(cfg).some(pin=>contains(pin,p) || contains(p,pin)); }

export async function discoverProjects(roots, cfg = {}) {
  const found = [];
  const protectedPaths=(cfg.protected || []).map(p=>path.resolve(expandHome(p)));
  const depthLimit=Math.max(1,Math.min(8,Number(cfg.projectDepth)||3));
  async function walk(p, depth) {
    if(protectedPaths.some(pp=>contains(pp,p))) return;
    let entries;
    try { if(!(await lstat(p)).isDirectory()) return; entries=await readdir(p,{withFileTypes:true}); }
    catch { found.push({path:p,kind:'unclassified',incomplete:true}); return; }
    const marked=entries.some(e=>MARKERS.has(e.name));
    const loose=entries.some(e=>!e.isDirectory() && !e.isSymbolicLink() && !e.name.endsWith('.cleandrive-archive.json') && !['.DS_Store'].includes(e.name));
    const children=entries.filter(e=>e.isDirectory() && !GENERATED.has(e.name) && !e.name.startsWith('.'));
    // Marked projects are boundaries; grouping folders retain only residual size.
    if(marked || depth>=depthLimit || !children.length) {
      found.push({path:p,kind:marked?'project':'unclassified',incomplete:protectedPaths.some(pp=>contains(p,pp))}); return;
    }
    const start=found.length;
    for(const e of children) await walk(path.join(p,e.name),depth+1);
    if(loose || entries.some(e=>e.isDirectory() && !children.includes(e))) {
      found.push({path:p,kind:'group',children:found.slice(start).map(x=>x.path).filter(child=>!found.slice(start).some(other=>other.path!==child && contains(other.path,child))),incomplete:true});
    }
  }
  const unique=[...new Set(roots.map(p=>path.resolve(expandHome(p))))].sort((a,b)=>a.length-b.length);
  const covered=[];
  for(const p of unique) { if(covered.some(r=>contains(r,p))) continue; covered.push(p); await walk(p,0); }
  return found;
}

export async function inspectProject(p, cfg = {}, { runner = run, now = Date.now() } = {}) {
  const e={newestSource:null,lastOpened:null,git:null,complete:true,errors:[]};
  let count=0;
  const deadline=Date.now()+(Number(cfg.evidenceTimeoutSec)||15)*1000;
  const protectedPaths=(cfg.protected||[]).map(x=>path.resolve(expandHome(x)));
  async function walk(dir) {
    if(Date.now()>deadline || count>100000) throw new Error('inspection limit reached');
    if(protectedPaths.some(pp=>contains(pp,dir))) throw new Error('protected subtree');
    for(const ent of await readdir(dir,{withFileTypes:true})) {
      count++;
      if(Date.now()>deadline || count>100000) throw new Error('inspection limit reached');
      if(GENERATED.has(ent.name) || ent.name.endsWith('.cleandrive-archive.json') || ent.name==='.DS_Store') continue;
      const f=path.join(dir,ent.name);
      if(ent.isDirectory()) await walk(f);
      else if(ent.isFile()) { const st=await lstat(f); e.newestSource=Math.max(e.newestSource||0,st.mtimeMs); }
      else if(ent.isSymbolicLink()) { e.complete=false; e.errors.push('symlink content not inspected'); }
    }
  }
  try { await walk(p); } catch(err) { e.complete=false; e.errors.push(err.message); }
  const opts={timeoutMs:5000};
  const opened=await runner('mdls',['-raw','-name','kMDItemLastUsedDate',p],opts);
  const t=Date.parse(opened.out.trim());
  if(opened.code===0 && Number.isFinite(t)) e.lastOpened=t;
  e.spotlight=e.lastOpened===null?'unavailable':'available';
  let gitMarker=false;
  try { await lstat(path.join(p,'.git')); gitMarker=true; } catch(err) { if(err.code!=='ENOENT') {e.complete=false;e.errors.push('Git marker unreadable');} }
  if(gitMarker) {
    const status=await runner('git',['--no-optional-locks','-C',p,'status','--porcelain=v1','-z','--untracked-files=normal'],opts);
    const commit=await runner('git',['-C',p,'log','-1','--format=%ct'],opts);
    const timestamp=Number(commit.out.trim())*1000;
    e.git={dirty:status.code===0?status.out.length>0:null,lastCommit:commit.code===0&&timestamp>0?timestamp:null};
    if(status.code!==0 || !e.git.lastCommit) {e.complete=false;e.errors.push('Git inspection incomplete');}
  }
  const latest=Math.max(e.newestSource||0,e.lastOpened||0,e.git?.lastCommit||0);
  e.idleDays=latest?Math.max(0,Math.floor((now-latest)/864e5)):null;
  const stale=Number.isFinite(Number(cfg.staleDays)) && Number(cfg.staleDays)>0?Number(cfg.staleDays):90;
  e.band=isPinned(p,cfg)?'pinned':!e.complete||e.newestSource===null?'unknown':e.git?.dirty?'review':e.idleDays<30?'recent':e.idleDays<stale?'review':'archive-candidate';
  e.suggest=e.band==='archive-candidate'?'archive':'keep';
  e.note=e.band==='pinned'?'keep local (pinned)':e.band==='unknown'?'activity unknown — inspection incomplete':e.git?.dirty?'review — uncommitted or untracked work':`${e.idleDays}d since latest observed activity — ${e.band}`;
  if(e.lastOpened===null) e.note+='; last-opened unavailable';
  return e;
}

// Emit every measured boundary, including small projects. Group rows account
// only for content not represented by descendants or dependency rows.
export function projectScanItems(projects, sizes, evidence, dependencies = new Map(), blocked = []) {
  const sizeByPath = new Map(projects.map((entry, i) => [entry.path, sizes[i]]));
  const items = [];
  projects.forEach((entry, i) => {
    const p = entry.path, kb = sizes[i];
    if (!kb) return;
    const activity = { ...evidence[i] };
    if (entry.incomplete || blocked.some(b => b.path === p)) {
      activity.complete = false;
      activity.band = 'unknown';
      activity.suggest = 'keep';
      activity.note = 'activity unknown — inspection incomplete';
    }
    const children = entry.children || [];
    let separatelyListed = children.reduce((sum, child) => sum + (sizeByPath.get(child) || 0), 0);
    for (const [dependency, depKB] of dependencies) {
      if (depKB >= 50 * 1024 && contains(p, dependency)
        && !children.some(child => contains(child, dependency))) separatelyListed += depKB;
    }
    items.push({
      path: p, kb: Math.max(0, kb - separatelyListed), grossKb: kb, kind: entry.kind,
      activity, active: activity.band === 'recent',
      suggest: entry.kind === 'project' ? activity.suggest : 'keep',
      note: (entry.kind === 'group' ? 'grouping folder (remaining content); '
        : entry.kind === 'unclassified' ? 'unclassified folder — manual review; ' : '') + activity.note,
    });
  });
  return items;
}
