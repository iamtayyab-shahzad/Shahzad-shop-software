// Settings page: backup folder, backup status and license status.
// Talks only to this computer (127.0.0.1) through the /api routes.

const $ = (id) => document.getElementById(id);

async function api(method, route, body) {
  const res = await fetch(route, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  return { ok: res.ok, status: res.status, data };
}

function setMessage(el, text, kind) {
  el.textContent = text || '';
  el.className = 'message' + (kind ? ' ' + kind : '');
}

function describeLicense(lic) {
  switch (lic.state) {
    case 'valid': return lic.expires
      ? `Licensed until ${lic.expires}.` : 'Licensed (no expiry date).';
    case 'expiring': return `Licensed, but it ends in ${lic.daysLeft} day(s). Contact your supplier to renew.`;
    case 'expired': return 'The license has expired. You can view and export your records, but you cannot add or change anything.';
    case 'missing': return 'No license key is entered yet.';
    case 'clock-error': return lic.message || 'The computer date looks wrong. Fix the date and time.';
    default: return lic.message || 'The license key is not valid.';
  }
}

function describeLastBackup(last) {
  if (!last) return { text: 'No backup has been made yet.', kind: 'warn' };
  const when = new Date(last.at).toLocaleString();
  if (last.copyError) {
    return { text: `Last backup: ${when}. Saved on this computer, but NOT copied to the backup folder. Reason: ${last.copyError}`, kind: 'bad' };
  }
  if (last.copied) {
    return { text: `Last backup: ${when}. Saved on this computer and copied to the backup folder.`, kind: 'good' };
  }
  return { text: `Last backup: ${when}. Saved on this computer only. ${last.copyError || 'No backup folder is chosen.'}`, kind: 'warn' };
}

async function loadSettings() {
  const { data } = await api('GET', '/api/settings/backup');
  if (data.folder && !$('folder').value) $('folder').value = data.folder;
  const info = describeLastBackup(data.lastBackup);
  const box = $('backup-status');
  box.textContent = info.text;
  box.className = 'status ' + info.kind;
  if (data.problem && info.kind === 'good') {
    box.textContent += ` Warning: ${data.problem}`;
    box.className = 'status warn';
  }
}

async function loadLicense() {
  const { data } = await api('GET', '/api/status');
  if (data.license) $('license-text').textContent = describeLicense(data.license);
}

$('save-folder').addEventListener('click', async () => {
  const folder = $('folder').value.trim();
  const msg = $('folder-message');
  if (!folder) { setMessage(msg, 'Type the folder path first.', 'error'); return; }
  const { ok, data } = await api('PUT', '/api/settings/backup', { folder });
  if (!ok) { setMessage(msg, data.error || 'The folder could not be saved.', 'error'); return; }
  setMessage(msg, 'Folder saved. Future backups will be copied there.', 'ok');
  await loadSettings();
});

$('test-backup').addEventListener('click', async () => {
  const btn = $('test-backup');
  const msg = $('backup-message');
  btn.disabled = true;
  setMessage(msg, 'Making a backup...', '');
  const { ok, data } = await api('POST', '/api/backup/test', {});
  btn.disabled = false;
  if (!ok) { setMessage(msg, data.error || 'The backup failed.', 'error'); return; }
  if (data.copied) setMessage(msg, 'Backup saved here and in the backup folder.', 'ok');
  else setMessage(msg, `Backup saved on this computer only. ${data.copyError || ''}`, 'error');
  await loadSettings();
});

loadLicense();
loadSettings();
