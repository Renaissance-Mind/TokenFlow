// Shared by Settings and Dashboard so a pending restart remains actionable
// when the user leaves the update page.
export function updatePresentation(update, language) {
  const zh = language === 'zh';
  const version = update.version ? 'v' + update.version : '';
  const checked = update.checkedAt ? new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en', {hour:'2-digit', minute:'2-digit'}).format(new Date(update.checkedAt)) : '';
  const percent = Number.isFinite(update.percent) ? Math.round(update.percent) : null;
  const status = {
    idle: zh ? '尚未检查' : 'Not checked yet',
    checking: zh ? '正在检查更新…' : 'Checking for updates…',
    current: (zh ? '已是最新版本' : 'You’re up to date') + (checked ? (zh ? ' · 检查于 ' : ' · Checked ') + checked : ''),
    available: zh ? '发现新版本 ' + version : 'New version ' + version + ' available',
    downloading: update.staging ? (zh ? '正在准备安装 ' : 'Preparing to install ') + version + '…' : (zh ? '正在下载 ' : 'Downloading ') + version + (percent === null ? '…' : ' · ' + percent + '%'),
    downloaded: update.restartAt === undefined
      ? (zh ? version + ' 已下载，下次启动时更新' : version + ' downloaded · updates on next launch')
      : (zh ? version + ' 已下载，等待重启' : version + ' downloaded · ready to restart'),
    installing: (zh ? '正在重启安装 ' : 'Installing and restarting to ') + version,
    development: zh ? '开发版随源码更新' : 'Development builds update with source code',
    manual: update.manualReason === 'signature'
      ? (zh ? '当前 App 使用旧签名，请下载最新安装包，退出 TokenFlow 后替换 App。账号和用量记录会保留，完成后即可使用应用内更新。' : 'This App uses a legacy signature. Quit TokenFlow and replace it using the latest installer. Your account and usage history are retained, and in-app updates will then work.')
      : (zh ? '此构建缺少应用内更新配置，请通过安装包更新。' : 'This build is missing its update configuration. Use the installer to update.'),
    error: (zh ? '更新没有完成：' : 'Update failed: ') + (update.message || ''),
  }[update.status];
  return {
    status,
    busy: ['checking','downloading','installing'].includes(update.status),
    offer: update.status === 'available' || (update.status === 'checking' && !!update.version),
    manual: update.status === 'manual',
    retry: update.status === 'error' && !!update.retryDownload,
    ready: update.status === 'downloaded',
    restart: zh ? '安装并重启' : 'Install and restart',
    nextLaunch: zh ? '下载并在下次启动时更新' : 'Download and update on next launch',
    recheck: zh ? '重新检查更新' : 'Check again',
    check: zh ? '检查更新' : 'Check for updates',
    installer: zh ? '下载安装包 ↗' : 'Download installer ↗',
    retryLabel: zh ? '重试下载' : 'Retry download',
    restartNow: zh ? '立即重启' : 'Restart now',
  };
}

export function renderUpdateControls(state) {
  const $ = id => document.getElementById(id);
  const lang = state.settings.language;
  const updating = ['checking','installing'].includes(state.cli.updateStatus);
  const update = updatePresentation(state.update, lang);
  $('update').hidden = update.offer || update.busy || update.ready || update.manual || state.update.status === 'development';
  $('update').textContent = update.check;
  $('update').disabled = updating;
  $('recheckUpdate').hidden = !update.offer && !update.manual && state.update.status !== 'checking';
  $('recheckUpdate').title = update.recheck;
  $('recheckUpdate').setAttribute('aria-label', update.recheck);
  $('recheckUpdate').disabled = updating || update.busy;
  $('recheckUpdate').classList.toggle('checking', state.update.status === 'checking');
  $('downloadUpdate').hidden = !update.offer && !update.manual && !update.retry;
  $('downloadUpdate').textContent = update.manual ? update.installer : update.retry ? update.retryLabel : update.restart;
  $('downloadUpdate').disabled = updating || update.busy;
  $('downloadOnQuit').hidden = !update.offer;
  $('downloadOnQuit').textContent = update.nextLaunch;
  $('downloadOnQuit').disabled = updating || update.busy;
  $('installUpdate').hidden = !update.ready || state.update.restartAt !== undefined;
  $('installUpdate').textContent = update.restartNow;
  $('installUpdate').disabled = updating;
  $('updateStatus').classList.toggle('status-current',state.update.status==='current');
  $('updateStatus').classList.toggle('update-error',state.update.status==='error');
  $('updateStatus').setAttribute('role',state.update.status==='error'?'alert':'status');
  $('updateStatus').textContent = update.status || '';
}

export function createRestartNotice() {
  const notice = document.createElement('section');
  notice.className = 'app-restart-notice';
  notice.hidden = true;
  notice.setAttribute('aria-label', 'TokenFlow update');
  notice.innerHTML = '<div class="app-restart-copy" role="status"><strong></strong><p></p><p class="app-restart-error" role="alert" hidden></p></div><div class="app-restart-actions"><button type="button" class="app-restart-later"></button><button type="button" class="app-restart-now"></button></div>';
  document.body.append(notice);
  const title = notice.querySelector('strong'), detail = notice.querySelector('p'), error = notice.querySelector('.app-restart-error');
  const later = notice.querySelector('.app-restart-later'), now = notice.querySelector('.app-restart-now');
  let deadline, version, lang, interval, priorFocus, pending = false;
  notice.addEventListener('focusin', event => {
    if (event.relatedTarget instanceof HTMLElement && !notice.contains(event.relatedTarget)) priorFocus = event.relatedTarget;
  });
  function tick() {
    const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    now.textContent = lang === 'zh' ? '立即重启（' + seconds + ' 秒）' : 'Restart now (' + seconds + 's)';
  }
  async function act(action) {
    if (pending || notice.hidden) return;
    pending = true; later.disabled = now.disabled = true; error.hidden = true;
    try { await action(version); }
    catch (reason) { error.textContent = reason.message; error.hidden = false; }
    finally { pending = false; later.disabled = now.disabled = false; }
  }
  later.onclick = () => void act(window.tokenflow.deferUpdate);
  now.onclick = () => void act(window.tokenflow.installUpdate);
  document.addEventListener('keydown', event => {
    if (notice.hidden || document.body.inert || event.key !== 'Escape' || event.defaultPrevented || event.isComposing
      || document.querySelector('dialog[open], [aria-modal="true"], [role="menu"], [role="listbox"]')) return;
    event.preventDefault(); later.click();
  });
  return state => {
    const update = state.update;
    const visible = update.status === 'downloaded' && update.restartAt !== undefined;
    if (!visible && notice.contains(document.activeElement) && priorFocus?.isConnected) priorFocus.focus({preventScroll:true});
    notice.hidden = !visible;
    if (!visible) { clearInterval(interval); interval = undefined; return; }
    if (deadline !== update.restartAt || version !== update.version) error.hidden = true;
    deadline = update.restartAt; version = update.version; lang = state.settings.language;
    const zh = lang === 'zh';
    title.textContent = zh ? '重启 TokenFlow 以完成更新？' : 'Restart TokenFlow to finish updating?';
    notice.setAttribute('aria-label', title.textContent);
    detail.textContent = zh ? '版本 v' + version + ' 已下载，倒计时结束后自动重启。' : 'Version v' + version + ' is downloaded. Restarting when the countdown ends.';
    later.textContent = zh ? '稍后重启' : 'Restart later';
    tick();
    if (!interval) interval = setInterval(tick, 250);
  };
}
