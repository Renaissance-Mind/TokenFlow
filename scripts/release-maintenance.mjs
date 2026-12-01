#!/usr/bin/env node
// Run after publishing and verifying a release. Preserve active worktrees,
// uncommitted work, real collector data, and locally unique release evidence.
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
const options={keep:new Set([root]),releaseDirs:[],dryRun:false};
for(let i=2;i<process.argv.length;i++){
  const arg=process.argv[i];
  if(arg==='--dry-run')options.dryRun=true;
  else if(arg==='--keep-worktree'||arg==='--release-dir'){
    const value=process.argv[++i];if(!value)throw Error(`${arg} requires a path`);
    if(arg==='--keep-worktree')options.keep.add(path.resolve(value));
    else options.releaseDirs.push(path.resolve(value));
  }else throw Error(`Unknown option ${arg}`);
}
function ancestor(commit,ref){
  const result=spawnSync('git',['merge-base','--is-ancestor',commit,ref],{cwd:root});
  if(result.status===0)return true;
  if(result.status===1)return false;
  throw Error(`Cannot compare ${commit} and ${ref}`);
}
const status=()=>git('status','--porcelain=v1','--untracked-files=no');
if(git('branch','--show-current')!=='main'||status())throw Error('Run from a main checkout with all tracked changes committed');
if(!options.dryRun){
  git('fetch','origin','--prune');
  if(!ancestor('origin/main','main'))throw Error('main has diverged from origin/main; reconcile it before release');
  git('push','origin','main');
  git('fetch','origin','--prune');
  if(!ancestor('main','origin/main'))throw Error('Remote main does not contain local main');
  console.log(`Remote main contains ${git('rev-parse','--short','main')}`);
}

// A command line pointing into a checkout or artifact may belong to a running
// App or collector. Ignore this script and its own shell ancestry only.
const processes=process.platform==='win32'?[]:execFileSync('ps',['-axo','pid=,ppid=,command='],{encoding:'utf8',maxBuffer:16*1024*1024}).split('\n').map(line=>line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map(m=>({pid:Number(m[1]),parent:Number(m[2]),command:m[3]}));
const own=new Set();let pid=process.pid;
while(pid&&!own.has(pid)){own.add(pid);pid=processes.find(p=>p.pid===pid)?.parent;}
const inUse=dir=>processes.some(p=>!own.has(p.pid)&&p.command.includes(dir+path.sep));
const goneOrDirectory=async dir=>fs.lstat(dir).then(s=>s.isDirectory()&&!s.isSymbolicLink(),error=>{if(error.code==='ENOENT')return false;throw error;});
const remove=async (target,reason)=>{
  if(inUse(target)){console.log(`Keep (in use): ${target}`);return false;}
  console.log(`${options.dryRun?'Would remove':'Remove'}: ${target} — ${reason}`);
  if(!options.dryRun)await fs.rm(target,{recursive:true,force:true});
  return true;
};
const rows=execFileSync('git',['worktree','list','--porcelain','-z'],{cwd:root,encoding:'utf8'}).split('\0\0').filter(Boolean);
for(const row of rows){
  const fields=Object.fromEntries(row.split('\0').filter(Boolean).map(item=>{const at=item.indexOf(' ');return at<0?[item,'']:[item.slice(0,at),item.slice(at+1)];}));
  const dir=fields.worktree;
  if(!dir||options.keep.has(path.resolve(dir))||'locked' in fields||!ancestor(fields.HEAD,'main'))continue;
  // T3 thread paths remain attached to their agent. Its manager must detach
  // them before removal; keep them rather than invalidate a live session.
  if(dir.includes(`${path.sep}.t3-showai${path.sep}worktrees${path.sep}`)||inUse(dir)){
    console.log(`Keep (attached or in use): ${dir}`);continue;
  }
  if(!await goneOrDirectory(dir))continue;
  const changes=git('-C',dir,'status','--porcelain=v1','--untracked-files=all');
  if(changes){console.log(`Keep (uncommitted/untracked work): ${dir}`);continue;}
  const ignored=git('-C',dir,'status','--porcelain=v1','--ignored=matching','--untracked-files=normal').split('\n').filter(Boolean);
  const disposable=/^!! (?:node_modules\/|dist\/|desktop\/(?:app|collector|node_modules|node-arm64|node-x64|test-results)\/|\.DS_Store$)/;
  if(ignored.some(line=>!disposable.test(line))){console.log(`Keep (unclassified ignored files): ${dir}`);continue;}
  console.log(`${options.dryRun?'Would remove':'Remove'} merged clean worktree: ${dir}`);
  if(!options.dryRun)git('worktree','remove','--force',dir);
}
if(!options.dryRun)git('worktree','prune');
for(const rel of ['.playwright-cli','desktop/test-results']){
  const dir=path.join(root,rel);
  if(await goneOrDirectory(dir)&&spawnSync('git',['check-ignore','-q',rel],{cwd:root}).status===0)await remove(dir,'generated test cache');
}

const releaseRoot=path.join(root,'desktop/release');
const releaseDirs=[...options.releaseDirs];
if(await goneOrDirectory(releaseRoot)){
  releaseDirs.push(releaseRoot);
  for(const entry of await fs.readdir(releaseRoot,{withFileTypes:true})){if(entry.isDirectory()&&/^desktop-v\d+\.\d+\.\d+$/.test(entry.name))releaseDirs.push(path.join(releaseRoot,entry.name));}
}
const repo=releaseDirs.length?execFileSync('gh',['repo','view','--json','nameWithOwner','--jq','.nameWithOwner'],{cwd:root,encoding:'utf8'}).trim():'';
const releases=new Map();
async function release(version){
  if(!releases.has(version))releases.set(version,JSON.parse(execFileSync('gh',['api',`repos/${repo}/releases/tags/desktop-v${version}`],{cwd:root,encoding:'utf8'})));
  return releases.get(version);
}
async function sha(file){const hash=createHash('sha256');for await(const chunk of createReadStream(file))hash.update(chunk);return 'sha256:'+hash.digest('hex');}
for(const dir of new Set(releaseDirs)){
  if(!await goneOrDirectory(dir))continue;
  const entries=await fs.readdir(dir,{withFileTypes:true});
  const files=entries.filter(e=>e.isFile()&&/^TokenFlow-\d+\.\d+\.\d+-(?:mac|win)-(?:arm64|x64)\.(?:dmg|zip|exe)(?:\.blockmap)?$/.test(e.name));
  const versions=new Set(files.map(e=>e.name.match(/^TokenFlow-(\d+\.\d+\.\d+)-/)[1]));
  if(versions.size!==1){console.log(`Keep (no single versioned release payload): ${dir}`);continue;}
  const version=[...versions][0],published=await release(version);
  if(published.draft||published.prerelease){console.log(`Keep (not publicly released): ${dir}`);continue;}
  const assets=new Map(published.assets.filter(a=>a.state==='uploaded').map(a=>[a.name,a]));
  const expected=['mac-arm64.dmg','mac-arm64.zip','mac-x64.dmg','mac-x64.zip','win-x64.exe'].map(s=>`TokenFlow-${version}-${s}`);
  if(!expected.every(name=>assets.has(name))){console.log(`Keep (incomplete public release): ${dir}`);continue;}
  let allMatched=true;
  for(const file of files){
    const full=path.join(dir,file.name),asset=assets.get(file.name),stat=await fs.stat(full);
    if(!asset||stat.size!==asset.size||await sha(full)!==asset.digest){allMatched=false;console.log(`Keep (not identical to public asset): ${full}`);continue;}
    await remove(full,'verified public release duplicate');
  }
  if(allMatched)for(const name of ['mac','mac-arm64','win-unpacked','.icon-icns','.icon-ico']){
    const folder=path.join(dir,name);if(await goneOrDirectory(folder))await remove(folder,'published release build output');
  }
}
