// Exercise the real Settings DOM and styles in a headless browser. The inputs
// are updater states; this test does not replace the native updater or IPC.
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';

const browser = await chromium.launch({
  headless:true,
  executablePath:process.env.TOKENFLOW_CHROMIUM_PATH || undefined,
  args:['--allow-file-access-from-files'],
});
try {
  const page=await browser.newPage({viewport:{width:1440,height:960}});
  await page.goto(new URL('../renderer/index.html?mode=settings',import.meta.url).href);
  await page.evaluate(async()=>{
    const component=await import('./app-update.js');
    document.body.classList.add('settings-page');
    document.querySelectorAll('[data-settings-page]').forEach(p=>p.hidden=p.dataset.settingsPage!=='cliSection');
    document.querySelector('.app-restart-notice')?.remove();
    window.renderUpdateControls=component.renderUpdateControls;
    window.renderRestartNotice=component.createRestartNotice();
    // The standalone Settings page has no desktop bridge. Only the update row
    // is under test here; remove the unrelated bridge diagnostic.
    document.getElementById('error').hidden=true;
    document.getElementById('version').textContent='v0.1.24';
  });
  const render=(update,language='zh')=>page.evaluate(({update,language})=>{
    const state={update,settings:{language},cli:{updateStatus:'idle'}};
    window.renderUpdateControls(state);window.renderRestartNotice(state);
  },{update,language});

  await render({status:'idle'});
  await expect(page.locator('#update')).toHaveText('检查更新');
  await expect(page.locator('#downloadUpdate')).toBeHidden();
  await render({status:'current',checkedAt:'2026-11-28T08:00:00Z'});
  await expect(page.locator('#updateStatus')).toContainText('已是最新版本');
  await expect(page.locator('#updateStatus')).toContainText('检查于');
  await render({status:'available',version:'0.1.25'});
  await expect(page.locator('#updateStatus')).toContainText('v0.1.25');
  await expect(page.locator('#downloadUpdate')).toHaveText('安装并重启');
  await expect(page.locator('#downloadOnQuit')).toHaveText('下载并在下次启动时更新');
  await expect(page.locator('#recheckUpdate')).toBeVisible();
  for(const width of [1440,1000,800]){
    await page.setViewportSize({width,height:640});
    for(const language of ['zh','en']){
      await render({status:'available',version:'0.1.25'},language);
      assert.equal(await page.locator('.app-update-row').evaluate(row=>{
        const bounds=row.getBoundingClientRect();
        return Array.from(row.querySelectorAll('button:not([hidden])')).every(button=>{
          const rect=button.getBoundingClientRect();
          return rect.right<=Math.min(bounds.right,innerWidth)+1 && rect.bottom<=innerHeight && rect.width>0;
        });
      }),true,'Update actions fit at '+width+'px in '+language);
    }
  }
  await render({status:'checking',version:'0.1.25'});
  await expect(page.locator('#downloadUpdate')).toBeDisabled();
  await expect(page.locator('#downloadOnQuit')).toBeDisabled();
  await render({status:'downloading',version:'0.1.25',percent:37.2});
  await expect(page.locator('#updateStatus')).toContainText('37%');
  await expect(page.locator('#downloadUpdate')).toBeHidden();
  await render({status:'downloading',version:'0.1.25',percent:100,staging:true});
  await expect(page.locator('#updateStatus')).toContainText('正在准备安装');
  await render({status:'downloaded',version:'0.1.25',restartAt:Date.now()+20_000});
  await expect(page.locator('.app-restart-notice')).toBeVisible();
  await expect(page.locator('.app-restart-later')).toHaveText('稍后重启');
  await expect(page.locator('.app-restart-now')).toHaveText(/立即重启（\d+ 秒）/);
  await render({status:'downloaded',version:'0.1.25',installMode:'onQuit'});
  await expect(page.locator('.app-restart-notice')).toBeHidden();
  await expect(page.locator('#updateStatus')).toContainText('下次启动时更新');
  await expect(page.locator('#installUpdate')).toHaveText('立即重启');
  await render({status:'error',version:'0.1.25',retryDownload:true,message:'Network unavailable'});
  await expect(page.locator('#updateStatus')).toContainText('Network unavailable');
  await expect(page.locator('#downloadUpdate')).toHaveText('重试下载');
  await render({status:'manual',manualReason:'feed'});
  await expect(page.locator('#downloadUpdate')).toHaveText('下载安装包 ↗');
  console.log('App update UI passed: status and controls, bilingual responsive layout, countdown, deferred restart, retry and manual installer.');
} finally { await browser.close(); }
