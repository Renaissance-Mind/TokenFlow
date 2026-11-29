import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { _electron as electron } from '@playwright/test';
import { findCli, rememberCli } from '../app/cli-installation.js';

const execute = promisify(execFile);
const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const executablePath = process.env.TOKENFLOW_EXECUTABLE;
const previousPath = process.env.TOKENFLOW_PREVIOUS_EXECUTABLE;
const oldVersion = process.argv[2] || '0.2.95';
assert.ok(executablePath, 'Set TOKENFLOW_EXECUTABLE to a packaged macOS App executable');
assert.equal(process.platform, 'darwin', 'This background process verification uses macOS ps');
const bundledVersion = JSON.parse(await fs.readFile(path.join(desktop,'collector/package.json'),'utf8')).version;
assert.notEqual(oldVersion,bundledVersion);

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'tokenflow-bundled-upgrade-smoke-')));
const home = path.join(root,'home'), data = path.join(root,'collector'), profile = path.join(root,'desktop');
const scan = path.join(root,'sources'), prefix = path.join(root,'global'), bin = path.join(prefix,'bin');
const env = {
  PATH:[bin,path.dirname(process.execPath),'/usr/bin','/bin'].join(path.delimiter),
  HOME:home,USERPROFILE:home,LANG:'en_US.UTF-8',TMPDIR:os.tmpdir(),
  TOKENFLOW_HOME:data,TOKENUSAGE_HOME:data,TOKENFLOW_DESKTOP_DATA:profile,TOKENFLOW_SCAN_HOME:scan,
};
const readJson = async file => {
  const text = await fs.readFile(file,'utf8').catch(error=>{
    if(error.code==='ENOENT')return null;
    throw error;
  });
  return text===null?null:JSON.parse(text);
};
async function treeDigest(dir) {
  const hash=createHash('sha256');
  async function visit(folder) {
    for(const entry of (await fs.readdir(folder,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
      const file=path.join(folder,entry.name);
      hash.update(path.relative(dir,file));
      if(entry.isDirectory())await visit(file);
      else if(entry.isSymbolicLink())hash.update(await fs.readlink(file));
      else if(entry.isFile())hash.update(await fs.readFile(file));
    }
  }
  await visit(dir);
  return hash.digest('hex');
}

// A real SQLite ACP conversation in a T3 provider profile, not an injected
// collector response. The legacy collector cannot discover this path.
function proto(...fields){
  const varint=value=>{
    const bytes=[];let n=BigInt(value);
    do{bytes.push(Number(n&127n)|(n>127n?128:0));n>>=7n;}while(n);
    return Buffer.from(bytes);
  };
  return Buffer.concat(fields.map(([key,value])=>{
    if(typeof value==='number')return Buffer.concat([varint(key*8),varint(value)]);
    const bytes=Buffer.isBuffer(value)?value:Buffer.from(value);
    return Buffer.concat([varint(key*8+2),varint(bytes.length),bytes]);
  }));
}
let instance;
async function probe(exe,expectedVersion,expectedSource,expectedTokens){
  instance=await electron.launch({executablePath:exe,args:['--background'],env,timeout:60_000});
  const deadline=Date.now()+60_000;
  let result;
  while(Date.now()<deadline){
    const selected=await readJson(path.join(data,'cli-installation.json'));
    const status=await readJson(path.join(data,'background-status.json'));
    const cache=await readJson(path.join(data,'local-cache.json'));
    if(selected?.version===expectedVersion&&selected.source===expectedSource&&status?.pid&&cache){
      const command=await execute('/bin/ps',['-p',String(status.pid),'-o','command='],{env})
        .then(({stdout})=>stdout).catch(error=>{if(error.code===1)return '';throw error;});
      const tokens=cache.summary.agents.find(agent=>agent.agent==='antigravity')?.tokens||0;
      if(command.includes(selected.entrypoint)&&command.includes('collect --watch')&&tokens===expectedTokens){
        assert.equal(status.error,null);
        const version=await execute(selected.node,[selected.entrypoint,'--version'],{env});
        assert.equal(version.stdout.trim(),expectedVersion);
        const native=await instance.evaluate(({app,BrowserWindow})=>({appVersion:app.getVersion(),profile:app.getPath('userData'),visibleWindows:BrowserWindow.getAllWindows().filter(window=>window.isVisible()).length}));
        assert.equal(native.profile,profile);assert.equal(native.visibleWindows,0);
        result={appVersion:native.appVersion,cliVersion:expectedVersion,source:expectedSource,antigravityTokens:tokens,backgroundProcessVerified:true,visibleWindows:native.visibleWindows};
        break;
      }
    }
    await delay(200);
  }
  assert.ok(result,'App did not select and run the expected collector against the isolated ACP database');
  await instance.close();instance=null;
  return result;
}
try{
  await Promise.all([home,data,profile,scan,prefix].map(dir=>fs.mkdir(dir,{recursive:true})));
  await execute(process.execPath,[path.join(desktop,'node_modules/npm/bin/npm-cli.js'),'install','--global','--prefix',prefix,'--registry=https://registry.npmjs.org','--ignore-scripts','--no-audit','--no-fund','--cache',path.join(root,'npm-cache'),`@renaissancemind/tokenflow@${oldVersion}`],{env,timeout:180_000});
  // Use real global discovery, then seed the saved selection that an existing
  // App wrote on its previous launch. The isolated Desktop profile deliberately
  // skips host-global discovery during Electron launch.
  const discoveryEnv={...env};delete discoveryEnv.TOKENFLOW_DESKTOP_DATA;
  const old=await findCli({home,env:discoveryEnv,fallbackNode:process.execPath});
  assert.ok(old?.compatible);assert.equal(old.source,'installed');assert.equal(old.version,oldVersion);
  assert.ok(old.packageDir.startsWith(prefix+path.sep));
  const oldDigest=await treeDigest(old.packageDir);
  await rememberCli(old,home,env);
  const oldRun=await execute(old.node,[old.entrypoint,'--version'],{env});
  assert.equal(oldRun.stdout.trim(),oldVersion);

  const dir=path.join(scan,'.t3-showai/userdata/providers/antigravity/profile-hash/antigravity-acp/conversations');
  await fs.mkdir(dir,{recursive:true});
  const usage=proto([1,246],[2,100],[3,30],[11,'isolated-acp-response']);
  const metadata=proto([1,proto([3,246],[4,usage],[9,proto([4,proto([1,Math.floor(Date.now()/1000)])])])]);
  await execute('/usr/bin/sqlite3',[path.join(dir,'session.db'),`CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); INSERT INTO gen_metadata VALUES(1,X'${metadata.toString('hex')}');`],{env});
  await execute('/usr/bin/sqlite3',[path.join(path.dirname(dir),'conversation_summaries.db'),'CREATE TABLE conversation_summaries(id TEXT);'],{env});
  await fs.writeFile(path.join(data,'config.json'),JSON.stringify({serverUrl:'https://tokenflow.renaissancemind.ai',deviceName:'Isolated bundled CLI smoke',autoSyncPaused:false}));
  const before=previousPath?await probe(previousPath,oldVersion,'installed',0):null;
  const after=await probe(executablePath,bundledVersion,'managed',130);
  const restarted=await probe(executablePath,bundledVersion,'managed',130);
  const selected=await readJson(path.join(data,'cli-installation.json'));
  assert.ok(selected.entrypoint.startsWith(path.join(data,'cli',bundledVersion)+path.sep));
  assert.equal(await treeDigest(old.packageDir),oldDigest,'Original global package was modified');
  const oldAgain=await execute(old.node,[old.entrypoint,'--version'],{env});
  assert.equal(oldAgain.stdout.trim(),oldVersion);
  const launcher=await execute(path.join(data,'bin','tokenflow'),['--version'],{env});
  assert.equal(launcher.stdout.trim(),bundledVersion);
  console.log(JSON.stringify({before,after,restarted,oldGlobalUnchanged:true,managedLauncherVersion:launcher.stdout.trim()}));
}finally{
  if(instance)await instance.close();
  await fs.rm(root,{recursive:true,force:true});
}
