import test from 'node:test';
import assert from 'node:assert/strict';
import {blocksCliUpgrade, canCheckUpdate, canDownloadUpdate, deferRestart, downloadReady, updateFailed, updateRestartDelay} from '../app/app-update.js';
import {updatePresentation} from '../renderer/app-update.js';

test('offered version is explicit and duplicate calls cannot start another check or download', () => {
  const offer = {status:'available',version:'0.1.25',checkedAt:'2026-11-28T08:00:00Z'};
  assert.equal(canCheckUpdate(offer),true);
  assert.equal(canDownloadUpdate(offer,'0.1.25'),true);
  assert.equal(canDownloadUpdate(offer,'0.1.24'),false);
  for(const status of ['checking','downloading','downloaded','installing']){
    assert.equal(canCheckUpdate({...offer,status}),false);
    assert.equal(canDownloadUpdate({...offer,status},offer.version),false);
  }
});

test('download with restart gives a 20 second countdown and deferral preserves the staged update', () => {
  const downloading = {status:'downloading',version:'0.1.25',installMode:'restart',percent:75};
  assert.equal(blocksCliUpgrade(downloading),true);
  const ready = downloadReady(downloading,downloading.version,1_000);
  assert.deepEqual(ready,{...downloading,status:'downloaded',percent:100,restartAt:1_000+updateRestartDelay});
  assert.equal(updateRestartDelay,20_000);
  assert.equal(blocksCliUpgrade(ready),true);
  assert.equal(deferRestart(ready,'0.1.24'),ready);
  const deferred = deferRestart(ready,ready.version);
  assert.equal(deferred.installMode,'onQuit');
  assert.equal(deferred.restartAt,undefined);
  assert.equal(deferred.status,'downloaded');
  assert.equal(blocksCliUpgrade(deferred),false);
  assert.equal(downloadReady(deferred,deferred.version,2_000),deferred);
});

test('download for next launch does not schedule a restart or allow redundant download', () => {
  const ready = downloadReady({status:'downloading',version:'0.1.25',installMode:'onQuit'},'0.1.25',1_000);
  assert.equal(ready.status,'downloaded');
  assert.equal(ready.restartAt,undefined);
  assert.equal(canDownloadUpdate(ready,ready.version),false);
  assert.equal(deferRestart(ready,ready.version),ready);
});

test('download failures retain the requested mode and version for retry; check failures allow a new check', () => {
  const downloading={status:'downloading',version:'0.1.25',installMode:'restart'};
  const failed=updateFailed(downloading,'Network unavailable');
  assert.equal(failed.status,'error');
  assert.equal(failed.retryDownload,true);
  assert.equal(failed.installMode,'restart');
  assert.equal(canDownloadUpdate(failed,failed.version),true);
  assert.equal(canCheckUpdate(failed),true);
  const checkFailed=updateFailed({status:'checking'},'Network unavailable');
  assert.equal(checkFailed.retryDownload,false);
  assert.equal(canDownloadUpdate(checkFailed,undefined),false);
});

test('settings show the offered version, localized actions, last check, progress and next-launch state',()=>{
  const offer={status:'available',version:'0.1.25'};
  const zh=updatePresentation(offer,'zh');
  assert.match(zh.status,/0\.1\.25/);
  assert.equal(zh.restart,'安装并重启');
  assert.equal(zh.nextLaunch,'下载并在下次启动时更新');
  assert.equal(updatePresentation(offer,'en').offer,true);
  assert.match(updatePresentation({status:'current',checkedAt:'2026-11-28T08:00:00Z'},'zh').status,/检查于/);
  assert.match(updatePresentation({status:'downloading',version:offer.version,percent:45.6},'en').status,/46%/);
  assert.match(updatePresentation({status:'downloaded',version:offer.version},'zh').status,/下次启动/);
  assert.equal(updatePresentation({status:'manual',manualReason:'feed'},'zh').manual,true);
  assert.equal(updatePresentation({status:'error',retryDownload:true,message:'Network unavailable'},'en').retry,true);
  assert.match(updatePresentation({status:'error',message:'Network unavailable'},'en').status,/Network unavailable/);
});
