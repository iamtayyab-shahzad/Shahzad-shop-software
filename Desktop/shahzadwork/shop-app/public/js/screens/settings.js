// Settings: license key, backup folder (Google Drive) and backup status.
import { get, post, put, html, $, act, toast } from '../lib.js';

function describeLicense(lic) {
  switch (lic.state) {
    case 'valid': return lic.expires ? `Licensed to ${lic.shop} until ${lic.expires}.` : `Licensed to ${lic.shop} (no end date).`;
    case 'expiring': return `Licensed, but it ends on ${lic.expires} (${lic.daysLeft} day(s) left). Contact your software provider to renew.`;
    case 'expired': return 'The license has ended. You can still see all records and reports, but you cannot add or change anything.';
    case 'missing': return 'No license key is entered yet.';
    default: return lic.message || 'The license key is not valid.';
  }
}

function describeLastBackup(last) {
  if (!last) return { text: 'No backup has been made yet.', kind: 'warn' };
  const when = new Date(last.at).toLocaleString();
  if (last.copied) return { text: `Last backup: ${when}. Saved on this computer and copied to the backup folder.`, kind: 'good' };
  return {
    text: `Last backup: ${when}. Saved on this computer only, NOT in the backup folder. ${last.copyError || ''}`,
    kind: last.copyError && !/No backup folder/.test(last.copyError) ? 'bad' : 'warn',
  };
}

export async function render(el) {
  const [status, backup] = await Promise.all([get('/api/status'), get('/api/settings/backup')]);
  const lic = status.license;
  const licKind = lic.state === 'valid' ? 'good' : lic.state === 'expiring' ? 'warn' : 'bad';
  const info = describeLastBackup(backup.lastBackup);
  const folderWarn = backup.folder && backup.problem ? backup.problem : '';

  el.innerHTML = html`
    <h1>Settings</h1>
    <div class="card"><h2>License</h2>
      <div class="status ${licKind}">${describeLicense(lic)}</div>
      <p>Computer code: <strong id="machine-code">${status.machineCode || 'not available'}</strong>
        <button type="button" class="secondary" id="copy-code">Copy code</button></p>
      <p class="muted">The license key works on this computer only. To get a key, send this code to your software provider.</p>
      <label>New license key<textarea id="key" rows="3" placeholder="Paste the key you received here"></textarea></label>
      <button type="button" id="save-key" class="always">Save license key</button></div>

    <div class="card"><h2>Backup</h2>
      <div class="status ${folderWarn ? 'bad' : info.kind}">${info.text}${folderWarn ? ` Warning: ${folderWarn}` : ''}</div>
      <p class="muted">Backups are made automatically: when the program starts, and then every
        ${backup.everyHours || 6} hours while it stays open (only if something was added or changed).
        You do not need to press anything. Each backup is also copied to the folder below (for example your Google Drive folder),
        so your records are safe even if this computer breaks.</p>
      <label>Backup folder (for example G:\\My Drive\\ShopBackups)
        <input type="text" id="folder" value="${backup.folder || ''}"></label>
      <div class="row">
        <button type="button" id="save-folder" class="always">Save folder</button>
        <button type="button" class="secondary" id="backup-now">Make a backup now</button>
      </div></div>`.s;

  $('#copy-code').onclick = (e) => act(e.target, async () => {
    await navigator.clipboard.writeText($('#machine-code').textContent);
    toast('Computer code copied.');
  });
  $('#save-key').onclick = (e) => act(e.target, async () => {
    const r = await post('/api/license', { key: $('#key').value });
    toast(describeLicense(r.license));
    location.reload();
  });
  $('#save-folder').onclick = (e) => act(e.target, async () => {
    await put('/api/settings/backup', { folder: $('#folder').value });
    toast('Folder saved. Backups will be copied there.');
    await render(el);
  });
  $('#backup-now').onclick = (e) => act(e.target, async () => {
    const r = await post('/api/backup/test');
    toast(r.copied ? 'Backup saved here and in the backup folder.' : `Backup saved on this computer only. ${r.copyError || ''}`,
      r.copied ? 'ok' : 'error');
    await render(el);
  });
}
