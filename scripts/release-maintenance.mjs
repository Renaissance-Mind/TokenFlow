#!/usr/bin/env node
// Run after publishing and verifying a release. Preserve active worktrees,
// uncommitted work, real collector data, and locally unique release evidence.
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const gitAt=(repo,...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim();
const git=(...args)=>gitAt(root,...args);
const options={keep:new Set([root]),releaseDirs:[],additionalRepos:[],retainedDir:null,dryRun:false};
for(let i=2;i<process.argv.length;i++){
  const arg=process.argv[i];
  if(arg==='--dry-run')options.dryRun=true;
  else if(['--keep-worktree','--release-dir','--also-repo','--retained-dir'].includes(arg)){
    const value=process.argv[++i];if(!value)throw Error(`${arg} requires a path`);
    if(arg==='--keep-worktree')options.keep.add(path.resolve(value));
    else if(arg==='--release-dir')options.releaseDirs.push(path.resolve(value));
    else if(arg==='--also-repo')options.additionalRepos.push(path.resolve(value));
    else options.retainedDir=path.resolve(value);
  }else throw Error(`Unknown option ${arg}`);
}
function ancestor(commit,ref,repo=root){
  const result=spawnSync('git',['merge-base','--is-ancestor',commit,ref],{cwd:repo});
  if(result.status===0)return true;
  if(result.status===1)return false;
  throw Error(`Cannot compare ${commit} and ${ref}`);
}
const status=()=>git('status','--porcelain=v1','--untracked-files=no');
if(git('branch','--show-current')!=='main'||status())throw Error('Run from a main checkout with all tracked changes committed');
const repositories=[...new Set([root,...options.additionalRepos.map(repo=>gitAt(repo,'rev-parse','--show-toplevel'))])];
for(const repo of repositories){
  options.keep.add(repo);
  if(options.dryRun)continue;
  const g=(...args)=>gitAt(repo,...args);
  g('fetch','origin','--prune');
  if(!ancestor('origin/main','main',repo)&&!ancestor('main','origin/main',repo))throw Error(`main has diverged from origin/main: ${repo}`);
  if(ancestor('origin/main','main',repo))g('push','origin','refs/heads/main:refs/heads/main');
  for(const branch of g('for-each-ref','--format=%(refname:short)','refs/heads').split('\n').filter(Boolean)){
    if(branch==='main'||Number(g('rev-list','--count',branch,'--not','--remotes=origin'))===0)continue;
    const remote=`refs/remotes/origin/${branch}`;
    const exists=spawnSync('git',['show-ref','--verify','--quiet',remote],{cwd:repo}).status===0;
    if(exists&&!ancestor(remote,branch,repo))throw Error(`Local branch has diverged from origin/${branch}: ${repo}`);
    g('push','origin',`refs/heads/${branch}:refs/heads/${branch}`);
  }
  g('fetch','origin','--prune');
  if(!ancestor('main','origin/main',repo))throw Error(`Remote main does not contain local main: ${repo}`);
  for(const branch of g('for-each-ref','--format=%(refname:short)','refs/heads').split('\n').filter(Boolean)){
    if(Number(g('rev-list','--count',branch,'--not','--remotes=origin'))!==0)throw Error(`Unpushed commits remain: ${repo} ${branch}`);
  }
  console.log(`All committed refs are pushed: ${repo} (main ${g('rev-parse','--short','main')})`);
}

// A command line pointing into a checkout or artifact may belong to a running
// App or collector. Ignore this script and its own shell ancestry only.
const processes=process.platform==='win32'?[]:execFileSync('ps',['-axo','pid=,ppid=,command='],{encoding:'utf8',maxBuffer:16*1024*1024}).split('\n').map(line=>line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map(m=>({pid:Number(m[1]),parent:Number(m[2]),command:m[3]}));
const own=new Set();let pid=process.pid;
while(pid&&!own.has(pid)){own.add(pid);pid=processes.find(p=>p.pid===pid)?.parent;}
const directories=[];
if(process.platform!=='win32'){
  const result=spawnSync('lsof',['-w','-d','cwd','-Fn'],{encoding:'utf8',timeout:15000,maxBuffer:16*1024*1024});
  let owner=0;
  for(const line of (result.stdout||'').split('\n')){
    if(line.startsWith('p'))owner=Number(line.slice(1));
    if(line.startsWith('n')&&!own.has(owner))directories.push(line.slice(1));
  }
}
const inUse=dir=>directories.some(cwd=>cwd===dir||cwd.startsWith(dir+path.sep))||processes.some(p=>!own.has(p.pid)&&p.command.includes(dir));
const goneOrDirectory=async dir=>fs.lstat(dir).then(s=>s.isDirectory()&&!s.isSymbolicLink(),error=>{if(error.code==='ENOENT')return false;throw error;});
const remove=async (target,reason)=>{
  if(inUse(target)){console.log(`Keep (in use): ${target}`);return false;}
  console.log(`${options.dryRun?'Would remove':'Remove'}: ${target} — ${reason}`);
  if(!options.dryRun)await fs.rm(target,{recursive:true,force:true});
  return true;
};
for(const repo of repositories){
  const g=(...args)=>gitAt(repo,...args);
  const rows=execFileSync('git',['worktree','list','--porcelain','-z'],{cwd:repo,encoding:'utf8'}).split('\0\0').filter(Boolean);
  for(const row of rows){
    const fields=Object.fromEntries(row.split('\0').filter(Boolean).map(item=>{const at=item.indexOf(' ');return at<0?[item,'']:[item.slice(0,at),item.slice(at+1)];}));
    const dir=fields.worktree;
    if(!dir||options.keep.has(path.resolve(dir))||'locked' in fields||!ancestor(fields.HEAD,'main',repo))continue;
    if(!options.dryRun&&!ancestor(fields.HEAD,'origin/main',repo))continue;
    // Preserve T3-bound sessions and any checkout used by a live process.
    if(dir.includes(`${path.sep}.t3-showai${path.sep}worktrees${path.sep}`)||inUse(dir)){
      console.log(`Keep (attached or in use): ${dir}`);continue;
    }
    if(!await goneOrDirectory(dir))continue;
    const changes=g('-C',dir,'status','--porcelain=v1','--untracked-files=all');
    // Git does not ignore a symlink named node_modules via node_modules/.
    const dependencyLink=changes==='?? node_modules'&&(await fs.lstat(path.join(dir,'node_modules'))).isSymbolicLink();
    if(changes&&!dependencyLink){console.log(`Keep (uncommitted/untracked work): ${dir}`);continue;}
    const ignored=g('-C',dir,'status','--porcelain=v1','--ignored=matching','--untracked-files=normal').split('\n').filter(line=>line.startsWith('!! '));
    const disposable=/^!! (?:node_modules\/|dist\/|desktop\/(?:app|collector|node_modules|node-arm64|node-x64|test-results)\/|\.DS_Store$|\.wrangler\/|output\/|\.dev\.vars$)/;
    if(ignored.some(line=>!disposable.test(line))){console.log(`Keep (unclassified ignored files): ${dir}`);continue;}
    const retained=[];
    for(const name of ['output','.dev.vars']){
      if(ignored.some(line=>line===`!! ${name}`||line===`!! ${name}/`))retained.push(name);
    }
    const wrangler=path.join(dir,'.wrangler');
    if(await goneOrDirectory(wrangler)){
      // Wrangler state is not merely a build cache. Retain non-tmp contents.
      if((await fs.readdir(wrangler)).some(name=>name!=='tmp'))retained.push('.wrangler');
    }
    if(retained.length&&!options.retainedDir){console.log(`Keep (unique local evidence/state): ${dir}`);continue;}
    const destination=retained.length?path.join(options.retainedDir,`${path.basename(dir)}-${fields.HEAD.slice(0,8)}-${createHash('sha256').update(dir).digest('hex').slice(0,8)}-${Date.now()}`):null;
    if(destination&&path.resolve(destination).startsWith(path.resolve(dir)+path.sep))throw Error('Retained files must be outside the worktree');
    console.log(`${options.dryRun?'Would remove':'Remove'} merged clean worktree: ${dir}`);
    if(destination)console.log(`${options.dryRun?'Would retain':'Retain'} ${retained.join(', ')} outside checkout: ${destination}`);
    if(options.dryRun)continue;
    const moved=[];
    try{
      if(destination){
        await fs.mkdir(destination,{recursive:true,mode:0o700});
        for(const name of retained){await fs.rename(path.join(dir,name),path.join(destination,name));moved.push(name);}
        await fs.writeFile(path.join(destination,'origin.json'),JSON.stringify({worktree:dir,commit:fields.HEAD},null,2),{mode:0o600});
      }
      g('worktree','remove','--force',dir);
    }catch(error){
      for(const name of moved)await fs.rename(path.join(destination,name),path.join(dir,name));
      throw error;
    }
  }
  if(!options.dryRun)g('worktree','prune');
}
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

// Failed Electron/runtime downloads can leave large temporary copies even when
// the final release directory has already been cleaned. Keep the shared cache.
const tempRoot=await fs.realpath(os.tmpdir());
const electronCache=process.env.ELECTRON_CACHE||path.join(os.homedir(),process.platform==='darwin'?'Library/Caches/electron':'.cache/electron');
const cacheDirs=await goneOrDirectory(electronCache)?await fs.readdir(electronCache,{withFileTypes:true}):[];
for(const entry of await fs.readdir(tempRoot,{withFileTypes:true})){
  if(!entry.isDirectory()||!(/^(?:electron-download-|tokenflow-node-)[A-Za-z0-9]+$/.test(entry.name)))continue;
  const dir=path.join(tempRoot,entry.name);
  if(Date.now()-(await fs.stat(dir)).mtimeMs<24*60*60*1000||inUse(dir))continue;
  const contents=await fs.readdir(dir,{withFileTypes:true});
  const archive=contents.find(item=>item.isFile()&&(/^(?:electron|node)-v\d+\.\d+\.\d+-(?:darwin|win32|win|linux)-(?:arm64|x64)\.(?:zip|tar\.gz)$/.test(item.name)));
  if(!archive)continue;
  const file=path.join(dir,archive.name);
  if(entry.name.startsWith('electron-download-')){
    if(contents.length!==1)continue;
    const size=(await fs.stat(file)).size;
    let duplicate=false;
    for(const folder of cacheDirs.filter(item=>item.isDirectory())){
      const cached=path.join(electronCache,folder.name,archive.name);
      const info=await fs.stat(cached).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if(info?.isFile()&&info.size===size&&await sha(cached)===await sha(file)){duplicate=true;break;}
    }
    if(!duplicate)continue;
  }else{
    if(!archive.name.startsWith('node-'))continue;
    const extracted=archive.name.replace(/\.(zip|tar\.gz)$/,'');
    if(!contents.every(item=>item.name===archive.name||item.name===extracted&&item.isDirectory()))continue;
  }
  if(process.platform!=='win32'){
    const open=spawnSync('lsof',['-t','+D',dir],{encoding:'utf8',timeout:15000});
    if(open.error||open.stdout?.trim()||![0,1].includes(open.status))continue;
  }
  await remove(dir,'abandoned packaging download; regenerable or verified duplicate');
}
