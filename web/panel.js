/* Pryme Control Panel — NAS admin (User & Group, Shared Folders, Services, Storage Manager,
 * Resource Monitor, System Info, Update, IP Blocking, Package Center, Log). Uses helpers from app.js. */
'use strict';
const sys = (action, extra) => post('/api/sys', { action, ...(extra || {}) });
const CP = { sec: 'users', open: false, timers: [], hist: { cpu: [], mem: [], rx: [], tx: [], dr: [], dw: [] }, monTab: 'perf', userTab: 'users', logType: 'activity' };
const CP_SECS = [
  ['users', 'User & Group', 'i-users', '#0a84ff', 'Accounts, roles & passwords'],
  ['shares', 'Shared Folders', 'i-files', '#ff9f0a', 'Who can open which folder'],
  ['services', 'Services', 'i-panel', '#5e5ce6', 'File sharing, media, VPN…'],
  ['storage', 'Storage Manager', 'i-drive', '#30d158', 'Drives, space & disk health'],
  ['backup', 'Backup', 'i-restore', '#ff9f0a', 'What goes to the Backup disk every night'],
  ['monitor', 'Resource Monitor', 'i-bolt', '#64d2ff', 'CPU, memory, network, users'],
  ['info', 'System Info', 'i-screen', '#0a84ff', 'Hardware, network & software'],
  ['firmware', 'Firmware', 'i-restart', '#32d74b', 'Pryme & system updates'],
  ['ipblock', 'IP Blocking', 'i-shield', '#ff453a', 'Block attackers'],
  ['packages', 'Package Center', 'i-apps', '#ffd60a', 'Install server apps'],
  ['log', 'Log', 'i-list', '#98989d', 'Who did what, and when'],
];
const LV = { rw: 'Read & write', ro: 'Read only', '': 'No access' };
const pct = (a, b) => (b ? Math.round(a / b * 100) : 0);
const ago = t => { if (!t) return 'never'; const s = (Date.now() - t) / 1000; return s < 60 ? 'just now' : s < 3600 ? Math.floor(s / 60) + ' min ago' : s < 86400 ? Math.floor(s / 3600) + ' h ago' : fmtDate(t); };
const cpStop = () => { CP.timers.forEach(clearInterval); CP.timers = []; };
const every = (ms, fn) => { const t = setInterval(() => { if (S.tab !== 'panel') return cpStop(); fn(); }, ms); CP.timers.push(t); };
const sw = (on, attrs = '') => `<button class="switch${on ? ' on' : ''}" ${attrs} role="switch" aria-checked="${on ? 'true' : 'false'}"><i></i></button>`;
const chip = (txt, cls) => `<span class="chip ${cls || ''}">${esc(txt)}</span>`;
const body = () => $('#cpBody');

function cpOpen() {
  if (!S.admin) return setTab('home');
  cpNav(); cpShow(CP.sec);
}
// Control Panel items live in the main sidebar (DSM style)
function cpNav() {
  const el = $('#sideCp'); if (!el) return;
  el.innerHTML = CP_SECS.map(([id, name, icon, col]) => `<button data-cp="${id}" class="${S.tab === 'panel' && CP.sec === id ? 'active' : ''}"><span class="si" style="color:${col}"><svg><use href="#${icon}"/></svg></span><span>${name}</span></button>`).join('');
  $$('#sideCp [data-cp]').forEach(b => (b.onclick = () => { CP.sec = b.dataset.cp; if (S.tab === 'panel') { $('#app').classList.add('detail'); cpNav(); cpShow(CP.sec); } else setTab('panel'); }));
}
async function cpShow(sec) {
  cpStop(); CP.sec = sec; cpNav();
  const [, name, , , sub] = CP_SECS.find(x => x[0] === sec);
  $('#pageTitle').textContent = name; $('#pageSub').textContent = sub;
  $('#cpMain').innerHTML = `<div class="cp-head"><p class="muted small">${sub}</p><span class="spacer"></span><div class="cp-acts" id="cpActs"></div></div><div class="cp-body" id="cpBody"><div class="fempty"><div class="spinner" style="margin:0 auto;border-color:var(--border2);border-top-color:var(--accent)"></div></div></div><nav class="tabbar hidden" id="cpTabs"></nav>`;
  if (S.phase !== 'online') { body().innerHTML = `<div class="fempty">${ico('power')}<b>Server is off</b>Turn it on to use the Control Panel.</div>`; return; }
  try { await SECTIONS[sec](); }
  catch (e) {
    const old = /Unknown action|Not found/.test(e.message);
    body().innerHTML = `<div class="fempty">${ico('x')}<b>${old ? 'Update your server first' : 'Could not load'}</b>${esc(old ? 'This needs Pryme 3.2 on the server.' : e.message)}${old ? `<div class="code" style="text-align:left;margin:14px auto 0;max-width:460px">cd ~/pryme-server-pc && git pull\nsudo bash server-agent/install.sh</div>` : ''}</div>`;
  }
}
const acts = html => { $('#cpActs').innerHTML = html; };
async function run(fn, okMsg) { try { const r = await fn(); if (okMsg) toast(okMsg, 'ok'); return r; } catch (e) { toast(e.message, 'err'); throw e; } }

/* ------------------------------------------------------------ User & Group */
async function secUsers() {
  const [u, sh] = await Promise.all([sys('users.list'), sys('shares.list')]);
  CP.users = u.users; CP.groups = u.groups; CP.shares = sh.shares;
  acts(`<div class="seg"><button data-ut="users" class="${CP.userTab === 'users' ? 'on' : ''}">Users</button><button data-ut="groups" class="${CP.userTab === 'groups' ? 'on' : ''}">Groups</button></div><button class="btn primary sm" id="uNew">${ico('users')}Create</button>`);
  $$('[data-ut]').forEach(b => (b.onclick = () => { CP.userTab = b.dataset.ut; secUsers(); }));
  $('#uNew').onclick = () => userForm(null);
  const me = (S.st || {}).user;
  if (CP.userTab === 'groups') {
    body().innerHTML = `<div class="cards">${CP.groups.map(g => `<div class="card pad"><div class="row-between"><b>${esc(g.name)}</b>${chip(g.members.length + ' members')}</div><p class="muted small">${esc(g.desc)}</p><div class="tags-wrap">${g.members.map(m => `<span class="ptag">${esc(m)}</span>`).join('')}</div></div>`).join('')}</div>
      <p class="muted small">Administrators can open every folder and use the Control Panel. Users only see the folders you give them in <b>Shared Folders</b>, plus their own <b>My folder</b>.</p>`;
    return;
  }
  body().innerHTML = `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Name</th><th>Role</th><th class="hide-sm">Status</th><th class="hide-sm">Last sign-in</th><th></th></tr></thead><tbody>
    ${CP.users.map(x => `<tr data-u="${esc(x.name)}" class="click"><td><div class="uname"><span class="uav">${esc(x.name[0].toUpperCase())}</span><div><b>${esc(x.name)}</b>${x.name === me ? ' <span class="muted small">(you)</span>' : ''}<small class="muted">${esc(x.desc || x.email || '')}</small></div></div></td>
      <td>${x.owner ? chip('Owner', 'good') : x.admin ? chip('Administrator', 'mid') : chip('User')}</td>
      <td class="hide-sm">${x.disabled ? chip('Disabled', 'bad') : chip('Active', 'good')}</td><td class="hide-sm muted small">${esc(ago(x.lastLogin))}${x.lastIp ? ' · ' + esc(x.lastIp) : ''}</td><td class="r">${ico('right')}</td></tr>`).join('')}</tbody></table></div>
    <p class="muted small">Everyone signs in on the same page with their own username &amp; password — at home (<b>${esc(location.host)}</b>) and on Pryme Cloud when the server is on.</p>`;
  $$('[data-u]', body()).forEach(r => (r.onclick = () => userForm(CP.users.find(x => x.name === r.dataset.u))));
}
function permRows(perms, admin) {
  const keys = [...new Set([...CP.shares.map(s => s.path), ...Object.keys(perms || {})])].sort();
  if (admin) return `<p class="muted small">Administrators can open, change and delete everything.</p>`;
  if (!keys.length) return `<p class="muted small">No shared folders yet — create one in Shared Folders.</p>`;
  return `<div class="perm-list">${keys.map(k => `<label class="perm"><span>${FOLDER_SVG}<b class="ell">${esc(k.split('/').slice(2).join('/'))}</b><small class="muted">${esc(k.split('/')[1])}</small></span>
    <select data-perm="${esc(k)}">${['', 'ro', 'rw'].map(l => `<option value="${l}" ${(perms[k] || '') === l ? 'selected' : ''}>${LV[l]}</option>`).join('')}</select></label>`).join('')}</div>`;
}
function userForm(u) {
  const isNew = !u, me = (S.st || {}).user, x = u || { name: '', desc: '', email: '', admin: false, perms: {} };
  sheet(`<div class="sheet-h"><h3>${isNew ? 'Create user' : esc(x.name)}</h3><button class="icon-btn" data-close>${ico('x')}</button></div><div class="sheet-b">
    <div class="form2">
      <label class="field"><span>Username</span><input id="ufName" value="${esc(x.name)}" ${isNew ? '' : 'disabled'} autocomplete="off" placeholder="e.g. amma"></label>
      <label class="field"><span>Description</span><input id="ufDesc" value="${esc(x.desc)}" placeholder="e.g. Mom's phone"></label>
      <label class="field"><span>${isNew ? 'Password' : 'New password (leave empty to keep)'}</span><input id="ufPw" type="password" autocomplete="new-password"></label>
      <label class="field"><span>Confirm password</span><input id="ufPw2" type="password" autocomplete="new-password"></label>
      <label class="field"><span>Email (optional)</span><input id="ufMail" value="${esc(x.email)}" type="email"></label>
      <label class="field"><span>Role</span><select id="ufRole" ${x.owner ? 'disabled' : ''}><option value="user">User — only shared folders</option><option value="admin" ${x.admin ? 'selected' : ''}>Administrator — full control</option></select></label>
      <label class="field"><span>Space limit for their folder (GB, 0 = no limit)</span><input id="ufQuota" type="number" min="0" step="1" value="${x.quota ? Math.round(x.quota / 1e9) : 0}"></label>
      <label class="field"><span>Two-step login</span><div class="row-between" style="min-height:34px">${x.twofa ? '<span class="chip good">On</span>' : '<span class="muted small">Off — each user turns it on in Settings</span>'}${!isNew && x.twofa ? '<label class="check"><input type="checkbox" id="uf2fa"> <span>Turn off (lost phone)</span></label>' : ''}</div></label>
    </div>
    <p class="muted small">Windows: this user can open <code>\\\\${esc(location.hostname)}\\${esc(x.name || 'name')}</code> (their own folder) with the same username &amp; password.</p>
    ${!isNew && !x.owner && x.name !== me ? `<label class="check" style="margin:4px 0 10px"><input type="checkbox" id="ufDis" ${x.disabled ? 'checked' : ''}> <span>Disable this account (cannot sign in)</span></label>` : ''}
    <h4 class="sub-h">Folder access</h4><div id="ufPerms">${permRows(x.perms, x.admin)}</div>
    ${isNew ? `<p class="muted small">A private folder <b>Users/${esc(x.name || 'name')}</b> is made for each new user automatically.</p>` : x.home ? `<p class="muted small">My folder: <code>${esc(x.home)}</code></p>` : ''}
  </div><div class="sheet-f">${!isNew && !x.owner && x.name !== me ? `<button class="btn danger" id="ufDel" style="margin-right:auto">${ico('trash')}Delete</button>` : ''}<button class="btn" data-close>Cancel</button><button class="btn primary" id="ufSave">${isNew ? 'Create' : 'Save'}</button></div>`);
  $('#ufRole').onchange = () => { $('#ufPerms').innerHTML = permRows(collectPerms(), $('#ufRole').value === 'admin'); };
  function collectPerms() { const o = { ...(x.perms || {}) }; $$('#ufPerms [data-perm]').forEach(s => { if (s.value) o[s.dataset.perm] = s.value; else delete o[s.dataset.perm]; }); return o; }
  $('#ufSave').onclick = async () => {
    const pw = $('#ufPw').value;
    if (pw !== $('#ufPw2').value) return toast('Passwords do not match', 'err');
    if ((isNew || pw) && pw.length < 6) return toast('Password: at least 6 characters', 'err');
    const b = { name: isNew ? $('#ufName').value.trim() : x.name, create: isNew, desc: $('#ufDesc').value, email: $('#ufMail').value, perms: collectPerms() };
    if (pw) b.password = pw;
    if (!x.owner) b.admin = $('#ufRole').value === 'admin';
    if ($('#ufDis')) b.disabled = $('#ufDis').checked;
    b.quota = Number($('#ufQuota').value) || 0;
    if ($('#uf2fa') && $('#uf2fa').checked) b.reset2fa = true;
    try { await sys('users.save', b); closeSheet(); toast(isNew ? `User ${b.name} created` : 'Saved', 'ok'); secUsers(); } catch (e) { toast(e.message, 'err'); }
  };
  const del = $('#ufDel');
  if (del) del.onclick = async () => {
    closeSheet();
    if (!(await modal({ title: `Delete ${x.name}?`, text: 'They will be signed out and cannot sign in again. Their files stay on the server.', ok: 'Delete user', danger: true }))) return;
    run(() => sys('users.delete', { name: x.name }), 'User deleted').then(secUsers, () => {});
  };
}

/* ------------------------------------------------------------ Shared Folders */
async function secShares() {
  const r = await sys('shares.list'); CP.shares = r.shares; CP.users = r.users;
  acts(`<button class="btn primary sm" id="shNew">${ico('folder-plus')}Create</button>`);
  $('#shNew').onclick = async () => {
    sheet(`<div class="sheet-h"><h3>Create shared folder</h3><button class="icon-btn" data-close>${ico('x')}</button></div><div class="sheet-b">
      <label class="field"><span>Name</span><input id="shName" placeholder="e.g. Family Photos"></label>
      <label class="field"><span>Drive</span><select id="shDrive">${r.drives.map(d => `<option>${esc(d.name)}</option>`).join('')}</select></label>
      <p class="muted small">Then choose who can open it.</p></div><div class="sheet-f"><button class="btn" data-close>Cancel</button><button class="btn primary" id="shOk">Create</button></div>`);
    $('#shOk').onclick = async () => { try { await sys('shares.create', { drive: $('#shDrive').value, name: $('#shName').value }); closeSheet(); toast('Folder created', 'ok'); secShares(); } catch (e) { toast(e.message, 'err'); } };
  };
  const others = r.users.filter(u => !u.admin);
  body().innerHTML = r.shares.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Name</th><th class="hide-sm">Drive</th><th>Who can open it</th><th></th></tr></thead><tbody>
    ${r.shares.map(s => { const who = Object.entries(s.perms).filter(([, l]) => l).map(([n, l]) => `${n} (${l === 'rw' ? 'read & write' : 'read only'})`); return `<tr class="click" data-s="${esc(s.path)}"><td><div class="uname"><span class="sfold">${FOLDER_SVG}</span><b>${esc(s.name)}</b></div></td><td class="hide-sm muted">${esc(s.drive)}</td><td class="small">${who.length ? esc(who.join(', ')) : '<span class="muted">Administrators only</span>'}</td><td class="r">${ico('right')}</td></tr>`; }).join('')}</tbody></table></div>
    <p class="muted small">Administrators always have full access. ${others.length ? '' : 'Create users in <b>User &amp; Group</b> to share folders with family.'}</p>` : `<div class="fempty">${ico('files')}<b>No folders yet</b>Create one, or add folders to a drive in File Station.</div>`;
  $$('[data-s]', body()).forEach(row => (row.onclick = () => {
    const s = r.shares.find(x => x.path === row.dataset.s);
    sheet(`<div class="sheet-h"><h3>${esc(s.name)}</h3><button class="icon-btn" data-close>${ico('x')}</button></div><div class="sheet-b"><p class="muted small" style="margin-top:0"><code>${esc(s.path)}</code></p>
      <h4 class="sub-h">Permissions</h4>${others.length ? `<div class="perm-list">${others.map(u => `<label class="perm"><span><span class="uav sm">${esc(u.name[0].toUpperCase())}</span><b>${esc(u.name)}</b></span><select data-u="${esc(u.name)}">${['', 'ro', 'rw'].map(l => `<option value="${l}" ${(s.perms[u.name] || '') === l ? 'selected' : ''}>${LV[l]}</option>`).join('')}</select></label>`).join('')}</div>` : '<p class="muted">No other users yet.</p>'}
      <p class="muted small">Administrators: read &amp; write.</p></div>
      <div class="sheet-f"><button class="btn" id="shOpen" style="margin-right:auto">${ico('open')}Open</button><button class="btn" data-close>Cancel</button><button class="btn primary" id="shSave">Save</button></div>`);
    $('#shOpen').onclick = () => { closeSheet(); S.path = s.path; setTab('files'); };
    $('#shSave').onclick = async () => {
      try { for (const sel of $$('#sheetCard [data-u]')) if ((s.perms[sel.dataset.u] || '') !== sel.value) await sys('shares.perm', { path: s.path, user: sel.dataset.u, level: sel.value || null }); closeSheet(); toast('Permissions saved', 'ok'); secShares(); }
      catch (e) { toast(e.message, 'err'); }
    };
  }));
}

/* ------------------------------------------------------------ Services */
async function secServices() {
  const { services } = await sys('services.list');
  acts(`<button class="icon-btn ghost" id="svR" title="Refresh">${ico('refresh')}</button>`); $('#svR').onclick = secServices;
  body().innerHTML = `<div class="list">${services.map(s => `<div class="li"><div class="li-t"><b>${esc(s.name)}</b><small class="muted">${esc(s.desc)}</small></div>
    <div class="li-r">${!s.installed ? `<button class="btn sm" data-pc>Get it</button>` : `${s.active ? chip('Running', 'good') : chip('Stopped')}${s.locked ? '' : `<button class="icon-btn ghost" data-rs="${s.id}" title="Restart">${ico('restart')}</button>${sw(s.enabled || s.active, `data-sw="${s.id}"`)}`}`}</div></div>`).join('')}</div>
    <p class="muted small">Switch = start now and also after every restart.</p>`;
  $$('[data-pc]', body()).forEach(b => (b.onclick = () => cpShow('packages')));
  $$('[data-sw]', body()).forEach(b => (b.onclick = async () => {
    const on = !b.classList.contains('on'); b.classList.toggle('on', on); b.disabled = true;
    try { await sys('services.ctl', { id: b.dataset.sw, op: on ? 'enable' : 'disable' }); toast(on ? 'Started' : 'Stopped', 'ok'); } catch (e) { toast(e.message, 'err'); }
    secServices();
  }));
  $$('[data-rs]', body()).forEach(b => (b.onclick = () => run(() => sys('services.ctl', { id: b.dataset.rs, op: 'restart' }), 'Restarted').then(secServices, () => {})));
}

/* ------------------------------------------------------------ Storage Manager */
async function secStorage() {
  const r = await sys('storage');
  acts(`<button class="icon-btn ghost" id="stR" title="Refresh">${ico('refresh')}</button>`); $('#stR').onclick = secStorage;
  const vol = (name, used, total, sub) => { const p = pct(used, total), c = p > 90 ? 'var(--bad)' : p > 75 ? 'var(--warn)' : 'var(--accent)';
    return `<div class="card pad"><div class="row-between"><b>${esc(name)}</b><span class="muted small">${p}% used</span></div><div class="bar lg"><i style="width:${p}%;background:${c}"></i></div><div class="row-between small"><span>${fmtBytes(used)} used</span><span class="muted">${fmtBytes(total - used)} free of ${fmtBytes(total)}</span></div>${sub ? `<p class="muted small" style="margin:6px 0 0">${sub}</p>` : ''}</div>`; };
  const HSC = { healthy: 'good', warning: 'mid', failing: 'bad', unknown: '' };
  body().innerHTML = `<h4 class="sub-h">Volumes</h4><div class="cards">${vol('System disk', r.system.total - r.system.free, r.system.total, 'Xubuntu + apps')}${r.drives.map(d => vol(d.name, d.total - d.free, d.total, d.path)).join('')}</div>
    <h4 class="sub-h">Disks</h4><div class="cards">${r.disks.map(d => `<div class="card pad disk"><div class="row-between"><b>${ico('drive')} ${esc(d.model)}</b>${chip(({ healthy: 'Healthy', warning: 'Warning', failing: 'Failing!', unknown: 'No SMART data' })[d.status], HSC[d.status])}</div>
      <dl class="kv sm"><dt>Device</dt><dd>/dev/${esc(d.dev)}${d.usb ? ' · USB' : ''}${d.ssd ? ' · SSD' : ' · HDD'}</dd><dt>Size</dt><dd>${fmtBytes(d.size)}</dd>
      ${d.temp != null ? `<dt>Temperature</dt><dd>${d.temp} °C</dd>` : ''}${d.hours != null ? `<dt>Powered on</dt><dd>${d.hours.toLocaleString()} h</dd>` : ''}${d.cycles != null ? `<dt>Power cycles</dt><dd>${d.cycles}</dd>` : ''}
      ${d.unsafe != null ? `<dt>Power cuts</dt><dd>${d.unsafe}</dd>` : ''}${d.realloc != null ? `<dt>Bad sectors</dt><dd>${d.realloc} reallocated · ${d.pending || 0} pending</dd>` : ''}<dt>Used for</dt><dd>${d.system ? 'System' : esc((d.mounts || []).filter(m => !/^\/(boot|var\/lib)/.test(m)).join(', ') || '—')}</dd></dl>
      ${d.status === 'warning' ? `<p class="small warn-txt">Copy important files to another disk and plan a replacement.</p>` : d.status === 'failing' ? `<p class="small bad-txt">This disk may fail soon — copy everything off it now.</p>` : ''}</div>`).join('')}</div>
    <p class="muted small">Health checked ${esc(ago(r.checkedAt))}.</p>`;
}

/* ------------------------------------------------------------ Resource Monitor */
function lineSvg(series, max, h = 90) {
  const W = 300, n = 60;
  const paths = series.map(({ data, color, fill }) => {
    if (!data.length) return '';
    const pts = data.slice(-n).map((v, i, a) => [W - (a.length - 1 - i) * (W / (n - 1)), h - 4 - Math.min(1, v / (max || 1)) * (h - 8)]);
    const d = 'M' + pts.map(p => p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' L');
    return (fill ? `<path d="${d} L${W} ${h} L${pts[0][0].toFixed(1)} ${h}Z" fill="${color}" opacity=".14"/>` : '') + `<path d="${d}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round"/>`;
  }).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${h}" preserveAspectRatio="none">${[0.25, 0.5, 0.75].map(f => `<line x1="0" x2="${W}" y1="${h * f}" y2="${h * f}" stroke="var(--border)" stroke-width="1"/>`).join('')}${paths}</svg>`;
}
function pieSvg(parts) {
  const tot = parts.reduce((a, p) => a + p.v, 0) || 1; let off = 0;
  return `<svg class="pie" viewBox="0 0 42 42"><circle cx="21" cy="21" r="15.9" fill="none" stroke="var(--tile2)" stroke-width="8"/>${parts.map(p => { const L = p.v / tot * 100, s = `<circle cx="21" cy="21" r="15.9" fill="none" stroke="${p.c}" stroke-width="8" stroke-dasharray="${L} ${100 - L}" stroke-dashoffset="${25 - off}"/>`; off += L; return s; }).join('')}</svg>`;
}
async function secMonitor() {
  acts('');
  const tb = $('#cpTabs'); tb.classList.remove('hidden');
  tb.innerHTML = [['perf', 'Performance', 'i-bolt'], ['proc', 'Processes', 'i-list'], ['conn', 'Connected Users', 'i-users']].map(([k, l, ic]) => `<button data-mt="${k}" class="${CP.monTab === k ? 'on' : ''}"><svg><use href="#${ic}"/></svg><span>${l}</span></button>`).join('');
  $$('[data-mt]', tb).forEach(b => (b.onclick = () => { CP.monTab = b.dataset.mt; cpStop(); secMonitor(); }));
  if (CP.monTab === 'proc') { await monProc(); every(5000, monProc); return; }
  if (CP.monTab === 'conn') { await monConn(); every(8000, monConn); return; }
  await monPerf(); every(2000, monPerf);
}
async function monPerf() {
  const m = await sys('monitor'), H = CP.hist, push = (k, v) => { H[k].push(v); if (H[k].length > 60) H[k].shift(); };
  push('cpu', m.cpu); push('mem', pct(m.mem.used, m.mem.total)); push('rx', m.net ? m.net.rx : 0); push('tx', m.net ? m.net.tx : 0); push('dr', m.disk.r); push('dw', m.disk.w);
  const nmax = Math.max(1024 * 64, ...H.rx, ...H.tx), dmax = Math.max(1024 * 256, ...H.dr, ...H.dw);
  const free = Math.max(0, m.mem.total - m.mem.used - m.mem.cache);
  const row = (c, l, v) => `<div class="mrow"><i style="background:${c}"></i><span>${l}</span><b>${v}</b></div>`;
  body().innerHTML = `<div class="mon2">
    <section><h4 class="mh">CPU Usage</h4><div class="mbox">${lineSvg([{ data: H.cpu, color: '#30d1c6' }], 100)}</div>
      ${row('#30d1c6', 'Usage', m.cpu + '%')}${row('transparent', 'Load average', m.load.map(x => x.toFixed(2)).join(' · '))}${m.temp ? row('transparent', 'Temperature', m.temp + ' °C') : ''}</section>
    <section><h4 class="mh">Memory Usage</h4><div class="mem-row">${pieSvg([{ v: m.mem.used, c: '#2fa4ff' }, { v: m.mem.cache, c: '#bf5af2' }, { v: free, c: '#a2d80f' }])}<div class="mbox">${lineSvg([{ data: H.mem, color: '#2fa4ff' }], 100)}</div></div>
      ${row('#2fa4ff', 'Used', fmtBytes(m.mem.used))}${row('#bf5af2', 'Cache', fmtBytes(m.mem.cache))}${row('#a2d80f', 'Free', fmtBytes(free))}${m.mem.swapTotal ? row('transparent', 'Swap', fmtBytes(m.mem.swapUsed) + ' / ' + fmtBytes(m.mem.swapTotal)) : ''}</section>
    <section><h4 class="mh">Network</h4><div class="mbox">${lineSvg([{ data: H.rx, color: '#30d158' }, { data: H.tx, color: '#ff9f0a' }], nmax)}</div>
      ${row('#30d158', 'Download', fmtRate(m.net ? m.net.rx : 0))}${row('#ff9f0a', 'Upload', fmtRate(m.net ? m.net.tx : 0))}</section>
    <section><h4 class="mh">Disk</h4><div class="mbox">${lineSvg([{ data: H.dr, color: '#5e5ce6' }, { data: H.dw, color: '#ff375f' }], dmax)}</div>
      ${row('#5e5ce6', 'Read', fmtRate(m.disk.r))}${row('#ff375f', 'Write', fmtRate(m.disk.w))}</section>
  </div><p class="muted small center">Up ${fmtDur(m.uptime)} · updates every 2 seconds</p>`;
}
async function monProc() {
  const { list } = await sys('processes');
  body().innerHTML = `<div class="tbl-wrap"><table class="tbl dense"><thead><tr><th>Process</th><th class="hide-sm">User</th><th class="r">CPU</th><th class="r">Memory</th><th class="hide-sm r">Running</th><th></th></tr></thead><tbody>
    ${list.map(p => `<tr><td><b>${esc(p.name)}</b> <span class="muted small">${p.pid}</span></td><td class="hide-sm muted">${esc(p.user)}</td><td class="r">${p.cpu.toFixed(1)}%</td><td class="r">${fmtBytes(p.rss)}</td><td class="hide-sm r muted">${fmtDur(p.secs)}</td><td class="r"><button class="link danger-link" data-kill="${p.pid}" data-n="${esc(p.name)}">End</button></td></tr>`).join('')}</tbody></table></div>`;
  $$('[data-kill]', body()).forEach(b => (b.onclick = async () => {
    if (!(await modal({ title: `End "${b.dataset.n}"?`, text: 'Unsaved work in this program is lost. System programs restart by themselves.', ok: 'End process', danger: true }))) return;
    run(() => sys('process.kill', { pid: +b.dataset.kill, name: b.dataset.n }), 'Process ended').then(monProc, () => {});
  }));
}
async function monConn() {
  const r = await sys('connections');
  const web = [...(r.web || [])];
  body().innerHTML = `<h4 class="sub-h">Pryme (web &amp; cloud)</h4>${web.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>User</th><th>From</th><th class="hide-sm">Device</th><th>Active</th><th></th></tr></thead><tbody>
      ${web.map(w => `<tr><td><b>${esc(w.user)}</b></td><td>${esc(w.via === 'web' ? w.ip : w.via)}</td><td class="hide-sm muted small ell" style="max-width:260px">${esc(uaShort(w.ua))}</td><td class="muted small">${esc(ago(w.at))}</td><td class="r">${w.user !== (S.st || {}).user ? `<button class="link danger-link" data-kick="${esc(w.user)}">Sign out</button>` : ''}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Nobody else right now.</p>'}
    <h4 class="sub-h">File Explorer (SMB)</h4>${r.smb.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>User</th><th>Computer</th><th>Protocol</th></tr></thead><tbody>${r.smb.map(s => `<tr><td><b>${esc(s.user)}</b></td><td>${esc(s.machine || s.ip)}</td><td class="muted">${esc(s.protocol)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No PCs connected as a network drive.</p>'}
    <h4 class="sub-h">Terminal (SSH / console)</h4>${r.ssh.length ? `<div class="tbl-wrap"><table class="tbl"><tbody>${r.ssh.map(s => `<tr><td><b>${esc(s.user)}</b></td><td>${esc(s.from)}</td><td class="muted">${esc(s.since)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">None.</p>'}`;
  $$('[data-kick]', body()).forEach(b => (b.onclick = async () => {
    if (!(await modal({ title: `Sign out ${b.dataset.kick}?`, text: 'All their open Pryme pages are signed out.', ok: 'Sign out', danger: true }))) return;
    run(() => sys('session.kick', { user: b.dataset.kick }), 'Signed out').then(monConn, () => {});
  }));
}
const uaShort = ua => { ua = String(ua || ''); const os = /Windows/.test(ua) ? 'Windows' : /iPhone|iPad/.test(ua) ? 'iPhone / iPad' : /Android/.test(ua) ? 'Android' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : ''; const br = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : ua.split(' ')[0]; return [br, os].filter(Boolean).join(' · '); };

/* ------------------------------------------------------------ System Info */
async function secInfo() {
  const r = await sys('sysinfo'); const n = r.net || {};
  acts(`<button class="btn sm" id="siName">${ico('edit')}Rename server</button>`);
  $('#siName').onclick = async () => { const v = await modal({ title: 'Server name', input: r.name, ok: 'Save' }); if (v) run(() => sys('sysname', { name: v }), 'Saved').then(secInfo, () => {}); };
  const kv = rows => `<dl class="kv">${rows.filter(x => x[1] != null && x[1] !== '').map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
  body().innerHTML = `<div class="cards two">
    <div class="card pad"><h4>General</h4>${kv([['Server name', r.name], ['Model', r.model], ['Motherboard', r.board], ['BIOS', r.bios], ['CPU', r.cpu], ['Cores', r.cores + (r.threads !== r.cores ? ` (${r.threads} threads)` : '')], ['Memory', fmtBytes(r.ram)], ['CPU temperature', r.temp != null ? r.temp + ' °C' : null], ['Running for', fmtDur(r.uptime)], ['Time', new Date(r.time).toLocaleString()], ['Time zone', r.timezone]])}</div>
    <div class="card pad"><h4>Network</h4>${kv([['Hostname', r.hostname], ['IP address', n.ip], ['Subnet mask', n.mask], ['Gateway', n.gateway], ['DNS', (n.dns || []).join(', ')], ['MAC address', (n.mac || '').toUpperCase()], ['Adapter', n.iface + (n.link ? ` · ${n.link >= 1000 ? n.link / 1000 + ' Gbps' : n.link + ' Mbps'}` : '')], ['All addresses', (n.all || []).map(a => `${a.addr} (${a.iface})`).join(', ')]])}</div>
    <div class="card pad"><h4>Software</h4>${kv([['Operating system', r.os], ['Kernel', r.kernel + ' · ' + r.arch], ['Pryme', 'v' + r.version], ['Node.js', r.node]])}</div>
  </div>`;
}

/* ------------------------------------------------------------ Update */
function taskBox(t) {
  if (!t) return '';
  return `<div class="card pad task ${t.running ? 'run' : t.ok ? 'ok' : 'bad'}"><div class="row-between"><b>${t.running ? '<span class="spinner sm"></span>' : t.ok ? '✅' : '⚠️'} ${esc(t.title)}</b><span class="muted small">${t.running ? 'running…' : t.ok ? 'finished' : 'failed'} · ${esc(ago(t.end || t.at))}</span></div><pre class="tlog">${esc((t.log || '').split('\n').slice(-14).join('\n')) || '…'}</pre></div>`;
}
function watchTask(rerender) {
  every(2000, async () => { try { const { task } = await sys('task'); const el = $('#taskSlot'); if (el) el.innerHTML = taskBox(task); if (task && !task.running) { cpStop(); rerender(); } } catch {} });
}
async function secFirmware() {
  const r = await sys('firmware'), os = r.os || {}, rp = r.repo || {};
  acts(`<button class="btn sm" id="fwCheck">${ico('refresh')}Check now</button>`);
  $('#fwCheck').onclick = () => run(() => sys('firmware.check')).then(() => { secFirmware(); }, () => {});
  body().innerHTML = `<div id="taskSlot">${taskBox(r.task)}</div><div class="cards two">
    <div class="card pad"><div class="row-between"><h4>Pryme</h4>${chip('v' + r.version, 'good')}</div>
      ${rp.dir ? `<dl class="kv sm"><dt>Download folder</dt><dd>${esc(rp.dir)}</dd><dt>Last change</dt><dd>${esc(rp.head || '—')}</dd></dl><button class="btn primary" id="fwPryme" ${r.task && r.task.running ? 'disabled' : ''}>${ico('download')}Update Pryme now</button><p class="muted small">Gets the newest Pryme from GitHub and restarts this page (about 10 seconds).</p>`
        : `<p class="muted small">Run the installer once more so this button can update Pryme for you:</p><div class="code">cd ~/pryme-server-pc && git pull\nsudo bash server-agent/install.sh</div>`}</div>
    <div class="card pad"><div class="row-between"><h4>${esc((S.stats && S.stats.os) || 'System')} updates</h4>${os.list && os.list.length ? chip(os.list.length + ' available', 'mid') : chip('Up to date', 'good')}</div>
      ${os.reboot ? `<p class="small warn-txt">A restart is needed to finish updates. <button class="link" id="fwReboot">Restart now</button></p>` : ''}
      ${os.list && os.list.length ? `<div class="upd-list">${os.list.slice(0, 60).map(u => `<div><b>${esc(u.pkg)}</b><span class="muted small">${esc(u.from)} → ${esc(u.to)}</span></div>`).join('')}${os.list.length > 60 ? `<div class="muted small">+ ${os.list.length - 60} more</div>` : ''}</div>
        <button class="btn primary" id="fwOs" ${r.task && r.task.running ? 'disabled' : ''}>${ico('download')}Install ${os.list.length} update${os.list.length === 1 ? '' : 's'}</button>` : `<p class="muted small">Everything is up to date.</p>`}
      <p class="muted small">Last checked: ${esc(ago(os.lastCheck))}. Your files are not touched by updates.</p></div></div>
    <div class="card pad" style="margin-top:12px"><div class="row-between"><h4>NAS+ features</h4>${chip('Big-NAS extras', 'mid')}</div>
      <p class="muted small">Per-drive Windows shares · Recycle Bin for Windows deletes · Previous Versions · weekly bit-rot check · SMART tests · UPS plug-and-play · Pryme-Storage pool · Jellyfin · Windows logins for every user · HTTPS · Tailscale. Safe to run again any time.</p>
      <button class="btn primary" id="fwNas" ${r.task && r.task.running ? 'disabled' : ''}>${ico('shield')}Set up / repair NAS+ features</button></div>`;
  const pb = $('#fwPryme'); if (pb) pb.onclick = async () => { if (!(await modal({ title: 'Update Pryme?', text: 'The dashboard restarts and comes back in about 10 seconds.', ok: 'Update' }))) return; run(() => sys('firmware.pryme')).then(() => { secFirmware(); }, () => {}); };
  const ob = $('#fwOs'); if (ob) ob.onclick = async () => { if (!(await modal({ title: 'Install system updates?', text: 'This can take 5–20 minutes. Keep the server on.', ok: 'Install' }))) return; run(() => sys('firmware.os')).then(() => secFirmware(), () => {}); };
  const rb = $('#fwReboot'); if (rb) rb.onclick = () => powerCmd('restart');
  const nb = $('#fwNas'); if (nb) nb.onclick = async () => { if (!(await modal({ title: 'Set up NAS+ features?', text: 'Takes 5–15 minutes. Windows file sharing blinks once and the dashboard restarts at the end. Your files are not touched.', ok: 'Start' }))) return; run(() => sys('firmware.nasplus')).then(() => secFirmware(), () => {}); };
  if (r.task && r.task.running) watchTask(secFirmware);
}

/* ------------------------------------------------------------ Backup (Hyper Backup style: pick folders → nightly versions on the Backup disk) */
async function secBackup() {
  const r = await sys('backup.get');
  const sel = new Set(r.items);
  acts(`<button class="btn sm" id="bkRun" ${r.running ? 'disabled' : ''}>${ico('restore')}${r.running ? 'Backing up…' : 'Back up now'}</button>`);
  $('#bkRun').onclick = () => run(() => sys('backup.run'), 'Backup started — it runs in the background').then(() => setTimeout(secBackup, 2000), () => {});
  const render = () => {
    const by = {}; r.folders.forEach(f => (by[f.drive] = by[f.drive] || []).push(f));
    const need = r.folders.filter(f => sel.has(f.path)).reduce((a, f) => a + (f.size || 0), 0), unknown = r.folders.some(f => sel.has(f.path) && f.size == null);
    const cap = r.disk ? r.disk.total : 0, pc = cap ? Math.min(100, Math.round(need / cap * 100)) : 0;
    const keep = $('#bkKeep') ? $('#bkKeep').value : r.keepDays;
    body().innerHTML = `${r.health && r.health !== 'healthy' ? `<div class="card pad" style="border-color:var(--warn)"><b class="warn-txt">⚠️ The backup disk reports a health warning.</b><p class="muted small" style="margin:4px 0 0">Keep only important things on it and plan a new backup disk.</p></div>` : ''}
      <div class="card pad"><div class="row-between"><h4>Nightly backup → Pryme-Backup</h4>${chip(r.running ? 'Running now' : r.lastResult === 'success' ? 'Last backup OK' : r.lastEnd ? 'Last backup failed' : 'Not run yet', r.running ? 'mid' : r.lastResult === 'success' ? 'good' : 'bad')}</div>
        <p class="muted small">Every night at 02:00 the folders you tick are copied to the Backup disk. Each night is kept as its own version for ${esc(r.keepDays)} days, so you can get back a file from an earlier day. Files you delete (Windows or Pryme) go to the Trash on the Backup disk.</p>
        <div class="dbar ${pc > 95 ? 'hot' : pc > 80 ? 'warm' : ''}"><i style="width:${pc}%"></i></div>
        <p class="small"><b>${fmtBytes(need)}</b>${unknown ? ' + still measuring…' : ''} selected · Backup disk ${r.disk ? fmtBytes(r.disk.total) : '?'}</p>
        ${cap && need > cap * 0.85 ? '<p class="small bad-txt">That is too much for the backup disk — untick something (versions and Trash need room too).</p>' : ''}
        <p class="muted small">Last: ${esc(r.lastEnd || 'never')} · Next: ${esc(r.next || '—')} · Versions on disk: ${r.snapshots.length}</p></div>
      ${Object.entries(by).map(([d, fs]) => `<h4 class="sub-h">${esc(d)}</h4><div class="list">${fs.map(f => `<label class="li" style="cursor:pointer"><input type="checkbox" data-bk="${esc(f.path)}" ${sel.has(f.path) ? 'checked' : ''}><span class="li-t"><b>${esc(f.name)}</b></span><span class="li-r muted small">${f.size == null ? 'measuring…' : fmtBytes(f.size)}</span></label>`).join('')}</div>`).join('')}
      <div class="row-between" style="margin-top:14px;align-items:flex-end"><label class="field" style="max-width:220px;margin:0"><span>Keep versions for (days)</span><input id="bkKeep" type="number" min="3" max="90" value="${esc(keep)}"></label><button class="btn primary" id="bkSave">Save</button></div>`;
    $$('[data-bk]', body()).forEach(c => (c.onchange = () => { c.checked ? sel.add(c.dataset.bk) : sel.delete(c.dataset.bk); render(); }));
    $('#bkSave').onclick = () => run(() => sys('backup.set', { items: [...sel], keepDays: +$('#bkKeep').value }), 'Saved — used from tonight').then(secBackup, () => {});
  };
  render();
  if (r.measuring || r.running || r.folders.some(f => f.size == null)) every(15000, async () => {
    const n = await sys('backup.get').catch(() => null); if (!n) return;
    n.folders.forEach(f => { const o = r.folders.find(x => x.path === f.path); if (o) o.size = f.size; });
    Object.assign(r, { running: n.running, lastResult: n.lastResult, lastEnd: n.lastEnd, snapshots: n.snapshots, measuring: n.measuring }); render();
  });
}

/* ------------------------------------------------------------ IP Blocking */
async function secIp() {
  const r = await sys('ipblock');
  acts(`<button class="btn primary sm" id="ipAdd">${ico('shield')}Block an IP</button>`);
  const addIp = kind => async () => {
    sheet(`<div class="sheet-h"><h3>${kind === 'ipblock.add' ? 'Block an IP address' : 'Always allow an IP'}</h3><button class="icon-btn" data-close>${ico('x')}</button></div><div class="sheet-b">
      <label class="field"><span>IP address</span><input id="ipV" placeholder="e.g. 192.168.1.66" inputmode="decimal"></label><label class="field"><span>Note (optional)</span><input id="ipN" placeholder="e.g. unknown phone"></label>
      <p class="muted small">Your address: <code>${esc(r.you)}</code></p></div><div class="sheet-f"><button class="btn" data-close>Cancel</button><button class="btn ${kind === 'ipblock.add' ? 'danger' : 'primary'}" id="ipOk">${kind === 'ipblock.add' ? 'Block' : 'Allow'}</button></div>`);
    $('#ipOk').onclick = () => run(() => sys(kind, { ip: $('#ipV').value.trim(), note: $('#ipN').value }), 'Saved').then(() => { closeSheet(); secIp(); }, () => {});
  };
  $('#ipAdd').onclick = addIp('ipblock.add');
  const rows = (list, extra) => list.length ? `<div class="tbl-wrap"><table class="tbl"><tbody>${list.map(x => `<tr><td><b>${esc(x.ip)}</b>${x.note ? ` <span class="muted small">${esc(x.note)}</span>` : ''}</td><td class="muted small">${x.until ? 'until ' + esc(new Date(x.until).toLocaleTimeString()) : x.at ? esc(ago(x.at)) + (x.by ? ' · ' + esc(x.by) : '') : ''}</td><td class="r"><button class="link" data-unb="${esc(x.ip)}" ${x.jail ? `data-jail="${esc(x.jail)}"` : ''}>${extra || 'Remove'}</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted small">None.</p>';
  const f2b = r.fail2ban || { jails: [] };
  const banned = f2b.jails.flatMap(j => j.banned.map(ip => ({ ip, jail: j.name, note: j.name })));
  body().innerHTML = `<div class="card pad"><div class="row-between"><div><b>Auto block</b><p class="muted small" style="margin:2px 0 0">10 wrong passwords in 15 minutes → that IP is blocked for 1 hour.</p></div>${sw(r.settings.auto, 'id="ipAuto"')}</div></div>
    <h4 class="sub-h">Blocked</h4>${rows(r.list, 'Unblock')}
    <h4 class="sub-h">Blocked automatically</h4>${rows(r.auto, 'Unblock')}
    <h4 class="sub-h">Fail2ban (SSH &amp; file sharing)</h4>${f2b.installed ? rows(banned, 'Unban') + `<p class="muted small">${f2b.jails.map(j => `${esc(j.name)}: ${j.total} banned in total`).join(' · ')}</p>` : '<p class="muted small">Fail2ban is not installed — add it in Package Center.</p>'}
    <div class="row-between" style="margin-top:20px"><h4 class="sub-h" style="margin:0">Always allowed</h4><button class="btn sm" id="ipAllow">Add</button></div>${rows(r.allow)}`;
  $('#ipAllow').onclick = addIp('ipblock.allow');
  $('#ipAuto').onclick = () => run(() => sys('ipblock.settings', { auto: !r.settings.auto }), 'Saved').then(secIp, () => {});
  $$('[data-unb]', body()).forEach(b => (b.onclick = () => run(() => sys('ipblock.remove', { ip: b.dataset.unb, jail: b.dataset.jail }), 'Removed').then(secIp, () => {})));
}

/* ------------------------------------------------------------ Package Center */
const PKG_IC = { samba: '🗂️', wsdd: '🖧', syncthing: '🔄', jellyfin: '🎬', ffmpeg: '🎞️', rclone: '☁️', zip: '🗜️', clamav: '🦠', fail2ban: '🚫', tailscale: '🔐', cockpit: '🖥️', 'cockpit-machines': '💻', qemu: '🧱', docker: '🐳', smartmontools: '🩺', openssh: '⌨️', xdotool: '🖱️' };
async function secPackages() {
  const r = await sys('packages');
  acts(`<span class="muted small">${r.list.filter(p => p.installed).length} of ${r.list.length} installed</span>`);
  const cats = [...new Set(r.list.map(p => p.cat))];
  const busy = r.task && r.task.running;
  body().innerHTML = `<div id="taskSlot">${taskBox(r.task)}</div>${cats.map(c => `<h4 class="sub-h">${esc(c)}</h4><div class="pkgs">${r.list.filter(p => p.cat === c).map(p => `<div class="pkg card"><span class="pkg-ic">${PKG_IC[p.id] || '📦'}</span><div class="pkg-t"><b>${esc(p.name)}</b><small class="muted">${esc(p.desc)}</small>${p.version ? `<small class="muted">v${esc(p.version.split(/[-+~]/)[0])}</small>` : ''}</div>
    <div class="pkg-a">${p.installed ? `${chip('Installed', 'good')}${p.core ? '' : `<button class="link danger-link" data-rm="${p.id}" ${busy ? 'disabled' : ''}>Remove</button>`}` : `<button class="btn sm primary" data-in="${p.id}" ${busy ? 'disabled' : ''}>Install</button>`}</div></div>`).join('')}</div>`).join('')}`;
  $$('[data-in]', body()).forEach(b => (b.onclick = () => run(() => sys('package', { id: b.dataset.in, op: 'install' }), 'Installing…').then(secPackages, () => {})));
  $$('[data-rm]', body()).forEach(b => (b.onclick = async () => { if (!(await modal({ title: 'Remove this app?', text: 'Its settings stay on the server. Your files are not touched.', ok: 'Remove', danger: true }))) return; run(() => sys('package', { id: b.dataset.rm, op: 'remove' })).then(secPackages, () => {}); }));
  if (busy) watchTask(secPackages);
}

/* ------------------------------------------------------------ Log */
const EV = { login: ['🔑', 'Signed in'], 'login-failed': ['⛔', 'Wrong password'], logout: ['🚪', 'Signed out'], upload: ['⬆️', 'Uploaded'], mkdir: ['📁', 'New folder'], rename: ['✏️', 'Renamed'], delete: ['🗑️', 'Deleted'],
  'trash-restore': ['♻️', 'Restored from Trash'], 'trash-empty': ['🗑️', 'Emptied Trash'], 'user-created': ['👤', 'User created'], 'user-changed': ['👤', 'User changed'], 'user-deleted': ['👤', 'User deleted'],
  permission: ['🔐', 'Folder permission'], 'share-created': ['📁', 'Shared folder created'], service: ['🧩', 'Service'], power: ['⏻', 'Power'], 'ip-blocked': ['🚫', 'IP blocked'], 'ip-unblocked': ['✅', 'IP unblocked'], 'ip-allowed': ['✅', 'IP allowed'],
  package: ['📦', 'Package'], update: ['🔄', 'Update'], task: ['⚙️', 'Task'], settings: ['⚙️', 'Settings'], 'password-changed': ['🔑', 'Password changed'], 'process-stopped': ['⛔', 'Process ended'], 'signed-out': ['🚪', 'Signed out by admin'] };
async function secLog() {
  const types = [['activity', 'All activity'], ['connections', 'Sign-ins'], ['files', 'File changes'], ['system', 'System warnings'], ['backup', 'Backup & virus scan'], ['samba', 'File sharing'], ['pryme', 'Pryme']];
  acts(`<input class="search" id="lgQ" placeholder="Search" type="search" value="${esc(CP.logQ || '')}">`);
  const r = await sys('log', { type: CP.logType, q: CP.logQ || '' });
  const head = `<div class="chips-row">${types.map(([k, l]) => `<button class="chip-btn${CP.logType === k ? ' on' : ''}" data-lt="${k}">${l}</button>`).join('')}</div>`;
  body().innerHTML = head + (r.entries ? (r.entries.length ? `<div class="tbl-wrap"><table class="tbl dense"><thead><tr><th>Time</th><th>Event</th><th class="hide-sm">User</th><th class="hide-sm">IP</th></tr></thead><tbody>${r.entries.map(e => { const ev = EV[e.ev] || ['•', e.ev]; return `<tr><td class="muted small nowrap">${esc(fmtDate(e.t))}</td><td><span class="ev">${ev[0]}</span> <b>${esc(ev[1])}</b> <span class="muted small brk">${esc(e.d || '')}</span><span class="show-sm muted small"> · ${esc(e.u || '—')}</span></td><td class="hide-sm">${esc(e.u || '—')}</td><td class="hide-sm muted small">${esc(e.ip || '')}</td></tr>`; }).join('')}</tbody></table></div>` : '<p class="muted">Nothing here yet.</p>')
    : `<pre class="jlog">${esc((r.lines || []).join('\n')) || 'Nothing here — good news.'}</pre>`);
  $$('[data-lt]', body()).forEach(b => (b.onclick = () => { CP.logType = b.dataset.lt; secLog(); }));
  let t; $('#lgQ').oninput = e => { clearTimeout(t); t = setTimeout(() => { CP.logQ = e.target.value; secLog().then(() => { const q = $('#lgQ'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }); }, 400); };
}

const SECTIONS = { backup: secBackup, users: secUsers, shares: secShares, services: secServices, storage: secStorage, monitor: secMonitor, info: secInfo, firmware: secFirmware, ipblock: secIp, packages: secPackages, log: secLog };
window.cpOpen = cpOpen;
