/*
 * Pryme NAS module — multi-user accounts, folder permissions and the Control Panel
 * (User & Group · Shared Folders · Services · Storage Manager · Resource Monitor · System Info ·
 *  Firmware · IP Blocking · Package Center · Log · colour tags). Loaded by agent.js. Zero dependencies.
 */
'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

module.exports = function nas(ctx) {
  const { cfg, ROOT, STATE_DIR, VERSION, HttpErr, hashPass, safeEq, saveCfg, run, driveList, diskHealth, stats, readTemp, netInfo, dropSessions, sessionList, TRASH } = ctx;

  /* ---------------------------------------------------------------- helpers */
  const now = () => Date.now();
  const sh = (cmd, args, { timeout = 30000, env } = {}) => new Promise(ok => execFile(cmd, args, { timeout, maxBuffer: 16e6, env: env ? { ...process.env, ...env } : process.env },
    (e, so, se) => ok({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: String(so || ''), err: String(se || (e && !so ? e.message : '')) })));
  const normIp = ip => String(ip || '').replace(/^::ffff:/, '').trim();
  const vnorm = v => (path.posix.normalize('/' + String(v || '/')).replace(/\/+$/, '')) || '/';
  const bad = (code, msg) => { throw new HttpErr(code, msg); };

  /* ---------------------------------------------------------------- two-step login (TOTP, works with Google Authenticator) */
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const b32enc = buf => { let bits = 0, val = 0, out = ''; for (const x of buf) { val = (val << 8) | x; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } } if (bits) out += B32[(val << (5 - bits)) & 31]; return out; };
  const b32dec = s => { let bits = 0, val = 0; const out = []; for (const c of String(s).toUpperCase().replace(/[^A-Z2-7]/g, '')) { val = (val << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); };
  function totpAt(secret, step) {
    const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
    const h = crypto.createHmac('sha1', b32dec(secret)).update(msg).digest(), o = h[h.length - 1] & 15;
    return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
  }
  function totpOk(secret, code, lastStep) {
    code = String(code || '').replace(/\D/g, ''); if (code.length !== 6) return 0;
    const s = Math.floor(now() / 30000);
    for (const d of [0, -1, 1]) if (s + d > (lastStep || 0) && safeEq(totpAt(secret, s + d), code)) return s + d;
    return 0;
  }
  const needs2fa = U => !!(U && U.totp && U.totp.on);
  function check2fa(U, code) {
    if (!needs2fa(U)) return true;
    const st = totpOk(U.totp.secret, code, U.totp.last);
    if (!st) return false;
    U.totp.last = st; saveCfg(); return true;
  }

  /* ---------------------------------------------------------------- Windows (SMB) logins for Pryme users */
  // /usr/local/sbin/pryme-smbuser (made by nas-plus-3.sh) creates the matching login; each user then sees \\server\<their name>
  function smbSync(name, pw, del) {
    const helper = '/usr/local/sbin/pryme-smbuser';
    if (!fs.existsSync(helper)) return;
    const p = spawn(helper, del ? ['delete', name] : ['set', name], { stdio: ['pipe', 'ignore', 'ignore'] });
    p.on('error', () => {}); if (!del) p.stdin.end(String(pw) + '\n'); else p.stdin.end();
  }

  /* ---------------------------------------------------------------- storage quota (user's home folder) */
  const usage = new Map();
  async function homeUsage(U) {
    const c = usage.get(U.name); if (c && now() - c.at < 60000) return c.bytes;
    let bytes = 0, n = 0;
    async function rec(d) { for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) { if (++n > 400000) return; const f = path.join(d, e.name); if (e.isDirectory()) await rec(f); else { const s = await fsp.lstat(f).catch(() => null); if (s) bytes += s.size; } } }
    if (U.home) await rec(path.join(ROOT, U.home));
    usage.set(U.name, { at: now(), bytes }); return bytes;
  }
  async function quotaCheck(U, v, incoming) {
    if (!U || !U.quota || !U.home) return;
    v = vnorm(v); if (!(v === U.home || v.startsWith(U.home + '/'))) return;
    const used = await homeUsage(U);
    if (used + (Number(incoming) || 0) > U.quota) bad(507, `Your space is full (${(used / 1e9).toFixed(2)} of ${(U.quota / 1e9).toFixed(0)} GB used). Delete something or ask an administrator.`);
    const c = usage.get(U.name); if (c) c.bytes += Number(incoming) || 0;
  }

  /* ---------------------------------------------------------------- activity log */
  const LOG = path.join(STATE_DIR, 'activity.log');
  function act(U, ip, ev, detail) {
    const line = JSON.stringify({ t: now(), u: U ? U.name : null, ip: normIp(ip) || null, ev, d: detail == null ? undefined : String(detail).slice(0, 300) }) + '\n';
    fs.appendFile(LOG, line, () => {
      fs.stat(LOG, (e, s) => {
        if (e || s.size < 3e6) return;
        fs.readFile(LOG, 'utf8', (e2, t) => { if (!e2) fs.writeFile(LOG, t.slice(Math.floor(t.length / 2)).replace(/^[^\n]*\n/, ''), () => {}); });
      });
    });
  }
  async function readLog({ q = '', user = '', limit = 400, kinds } = {}) {
    let t = ''; try { t = await fsp.readFile(LOG, 'utf8'); } catch {}
    const out = []; const lines = t.split('\n'); const ql = String(q).toLowerCase();
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      if (!lines[i]) continue;
      let e; try { e = JSON.parse(lines[i]); } catch { continue; }
      if (user && e.u !== user) continue;
      if (kinds && !kinds.some(k => e.ev.startsWith(k))) continue;
      if (ql && !(`${e.u} ${e.ip} ${e.ev} ${e.d || ''}`.toLowerCase().includes(ql))) continue;
      out.push(e);
    }
    return out;
  }

  /* ---------------------------------------------------------------- users */
  const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,31}$/;
  const LEVELS = ['rw', 'ro'];
  const isOwner = U => !!U && String(U.name).toLowerCase() === String(cfg.username).toLowerCase();
  function ensureUsers() {
    if (!Array.isArray(cfg.users)) cfg.users = [];
    let o = cfg.users.find(isOwner);
    if (!o) { o = { name: cfg.username, admin: true, perms: {}, created: now(), desc: 'Owner' }; cfg.users.unshift(o); }
    // install.sh --setup may change the owner password → keep the owner account in step with it
    if (o.passHash !== cfg.passHash || o.salt !== cfg.salt) { o.salt = cfg.salt; o.passHash = cfg.passHash; }
    o.admin = true; o.disabled = false;
    for (const u of cfg.users) if (!u.perms || typeof u.perms !== 'object') u.perms = {};
    cfg.ipBlock = Object.assign({ auto: true, list: [], allow: [] }, cfg.ipBlock || {});
    saveCfg();
  }
  ensureUsers();
  const findUser = name => cfg.users.find(u => String(u.name).toLowerCase() === String(name || '').toLowerCase()) || null;
  const owner = () => findUser(cfg.username);
  function setPassword(U, pw) {
    if (String(pw || '').length < 6) bad(400, 'Password: at least 6 characters');
    U.salt = crypto.randomBytes(16).toString('hex'); U.passHash = hashPass(pw, U.salt);
    if (isOwner(U)) { cfg.salt = U.salt; cfg.passHash = U.passHash; }
  }
  function checkLogin(name, pw) {
    const U = findUser(String(name || '').trim());
    if (!U || U.disabled || !U.passHash) { hashPass(pw || '', 'x'); return null; }
    return safeEq(hashPass(pw || '', U.salt), U.passHash) ? U : null;
  }
  function loginOk(U, ip, via) {
    U.lastLogin = now(); U.lastIp = normIp(ip); saveCfg();
    fails.delete(normIp(ip)); act(U, ip, 'login', via || 'web');
  }
  const userPublic = U => ({ name: U.name, admin: !!U.admin, owner: isOwner(U), disabled: !!U.disabled, desc: U.desc || '', email: U.email || '',
    created: U.created || null, lastLogin: U.lastLogin || null, lastIp: U.lastIp || null, perms: U.perms || {}, home: U.home || null, quota: U.quota || 0, twofa: needs2fa(U) });

  /* ---------------------------------------------------------------- permissions */
  // access(U, "/Drive/Folder/x") → 'rw' (read+write) · 'ro' (read only) · 'list' (can only see the way to a shared folder) · null
  function access(U, v) {
    if (!U) return null;
    if (U.admin) return 'rw';
    v = vnorm(v);
    if (v === '/') return 'list';
    let best = null, len = -1;
    const perms = Object.entries(U.perms || {}).filter(([, l]) => LEVELS.includes(l));
    for (const [k, l] of perms) if ((v === k || v.startsWith(k + '/')) && k.length > len) { best = l; len = k.length; }
    if (best) return best;
    for (const [k] of perms) if (k.startsWith(v + '/')) return 'list';
    return null;
  }
  function need(U, v, lvl) {
    const a = access(U, v);
    const ok = lvl === 'list' ? !!a : lvl === 'read' ? a === 'rw' || a === 'ro' : a === 'rw';
    if (!ok) bad(403, a && lvl === 'write' ? 'You can only view this folder (read-only)' : 'You do not have access to this folder');
  }
  const canWriteParent = (U, v) => access(U, path.posix.dirname(vnorm(v))) === 'rw';

  /* ---------------------------------------------------------------- IP blocking */
  const fails = new Map(), autoBlocked = new Map();
  const ipList = () => cfg.ipBlock.list || [];
  function ipBlocked(ip) {
    ip = normIp(ip);
    if (!ip || ip === '127.0.0.1' || ip === '::1' || (cfg.ipBlock.allow || []).some(a => a.ip === ip)) return false;
    if (ipList().some(b => b.ip === ip)) return true;
    const u = autoBlocked.get(ip);
    if (u && u > now()) return true;
    if (u) autoBlocked.delete(ip);
    return false;
  }
  function loginFailed(ip, name, via) {
    ip = normIp(ip);
    act(null, ip, 'login-failed', `${String(name || '').slice(0, 40)}${via ? ' (' + via + ')' : ''}`);
    if (!ip) return;
    const f = fails.get(ip) && now() - fails.get(ip).t < 15 * 60e3 ? fails.get(ip) : { n: 0, t: now() };
    f.n++; f.t = now(); fails.set(ip, f);
    if (cfg.ipBlock.auto && f.n >= 10 && !(cfg.ipBlock.allow || []).some(a => a.ip === ip) && ip !== '127.0.0.1') {
      autoBlocked.set(ip, now() + 3600e3); fails.delete(ip);
      act(null, ip, 'ip-blocked', 'Automatic: 10 wrong passwords in 15 minutes (1 hour)');
      notify(`Pryme blocked ${ip} for 1 hour (10 wrong passwords)`);
    }
  }
  function notify(msg) { execFile('sh', ['-c', 'command -v pryme-notify >/dev/null && pryme-notify "$0"', msg], () => {}); }

  /* ---------------------------------------------------------------- live connections */
  const live = new Map();
  function touch(key, U, ip, via, ua) {
    if (!U) return;
    const old = live.get(key);
    if (old && now() - old.at < 5000) { old.at = now(); return; }
    live.set(key, { user: U.name, ip: normIp(ip), via, ua: String(ua || '').slice(0, 160), at: now(), since: old ? old.since : now() });
  }
  setInterval(() => { for (const [k, v] of live) if (now() - v.at > 30 * 60e3) live.delete(k); }, 60e3).unref();

  /* ---------------------------------------------------------------- tags (Finder-style colour labels) */
  const TAGS_FILE = path.join(STATE_DIR, 'tags.json');
  const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray'];
  let tags = {}; try { tags = JSON.parse(fs.readFileSync(TAGS_FILE, 'utf8')) || {}; } catch {}
  const saveTags = () => fs.writeFile(TAGS_FILE, JSON.stringify(tags), { mode: 0o600 }, () => {});
  function tagsMove(from, to) {
    from = vnorm(from); to = vnorm(to); let ch = false;
    for (const k of Object.keys(tags)) if (k === from || k.startsWith(from + '/')) { tags[to + k.slice(from.length)] = tags[k]; delete tags[k]; ch = true; }
    if (ch) saveTags();
  }
  const tagsFor = U => Object.fromEntries(Object.entries(tags).filter(([p]) => access(U, p) === 'rw' || access(U, p) === 'ro'));

  /* ---------------------------------------------------------------- background tasks (apt, updates) */
  let task = null;
  function startTask(title, cmd, args, env, after) {
    if (task && task.running) bad(409, `Please wait — "${task.title}" is still running`);
    const t = task = { id: crypto.randomBytes(4).toString('hex'), title, running: true, ok: null, log: '', at: now(), end: null };
    const p = spawn(cmd, args, { env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive', ...(env || {}) } });
    const add = d => { t.log = (t.log + d.toString()).slice(-60000); };
    p.stdout.on('data', add); p.stderr.on('data', add);
    p.on('error', e => add('\n' + e.message));
    p.on('close', async code => {
      t.running = false; t.ok = code === 0; t.end = now();
      if (after) { try { await after(t); } catch (e) { add('\n' + e.message); } }
      act(t.user, null, 'task', `${title}: ${t.ok ? 'done' : 'failed'}`);
      pkgCache.at = 0; updCache.at = 0;
    });
    return t;
  }
  const taskPublic = () => task && { id: task.id, title: task.title, running: task.running, ok: task.ok, at: task.at, end: task.end, log: task.log.slice(-8000) };

  /* ---------------------------------------------------------------- services */
  const SERVICES = [
    { id: 'smb', name: 'Windows File Sharing (SMB)', units: ['smbd'], desc: 'Map \\\\server\\Pryme as a network drive' },
    { id: 'wsdd', name: 'Network discovery', units: ['wsdd', 'wsdd2'], desc: 'Server shows up in Windows "Network"' },
    { id: 'ssh', name: 'SSH terminal', units: ['ssh', 'sshd'], desc: 'Remote command line' },
    { id: 'jellyfin', name: 'Jellyfin Media Server', units: ['jellyfin'], desc: 'Movies & music to TV / phone (port 8096)' },
    { id: 'cockpit', name: 'Cockpit server admin', units: ['cockpit.socket'], desc: 'Advanced admin in the browser (port 9090)' },
    { id: 'tailscale', name: 'Tailscale VPN', units: ['tailscaled'], desc: 'Reach your server safely from anywhere' },
    { id: 'syncthing', name: 'Syncthing', units: ['syncthing@' + (cfg.deskUser || 'pryme')], desc: 'Folder sync between devices' },
    { id: 'docker', name: 'Docker', units: ['docker'], desc: 'Containers' },
    { id: 'libvirt', name: 'Virtual machines (KVM)', units: ['libvirtd'], desc: 'Run VMs on the server' },
    { id: 'fail2ban', name: 'Fail2ban', units: ['fail2ban'], desc: 'Blocks hacking attempts' },
    { id: 'ufw', name: 'Firewall', units: ['ufw'], desc: 'Only your home network can connect' },
    { id: 'backup', name: 'Daily backup', units: ['pryme-backup.timer'], desc: 'Snapshots to Pryme-Backup every night' },
    { id: 'clamscan', name: 'Weekly virus scan', units: ['pryme-clamscan.timer'], desc: 'ClamAV scan every Sunday' },
    { id: 'freshclam', name: 'Virus definitions', units: ['clamav-freshclam'], desc: 'Keeps ClamAV up to date' },
    { id: 'smart', name: 'Disk health monitor', units: ['smartmontools', 'smartd'], desc: 'Warns before a disk fails' },
    { id: 'pryme', name: 'Pryme agent', units: ['pryme-agent'], desc: 'This dashboard', locked: true },
  ];
  async function services() {
    const units = SERVICES.flatMap(s => s.units);
    const r = await sh('systemctl', ['show', ...units, '-p', 'Id,LoadState,ActiveState,SubState,UnitFileState'], { timeout: 8000 });
    const info = {};
    for (const blk of r.out.split(/\n\s*\n/)) {
      const o = Object.fromEntries(blk.split('\n').filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      if (o.Id) info[o.Id] = o;
    }
    const get = u => info[u] || info[u + '.service'] || {};
    return SERVICES.map(s => {
      const u = s.units.find(x => get(x).LoadState === 'loaded') || s.units[0], i = get(u);
      return { id: s.id, name: s.name, desc: s.desc, unit: u, installed: i.LoadState === 'loaded', active: i.ActiveState === 'active', state: i.SubState || i.ActiveState || 'unknown',
        enabled: /^(enabled|static|alias|indirect|generated)/.test(i.UnitFileState || ''), locked: !!s.locked };
    });
  }
  async function serviceCtl(id, action) {
    const s = SERVICES.find(x => x.id === id); if (!s) bad(400, 'Unknown service');
    if (s.locked) bad(400, 'Pryme cannot stop itself here');
    if (!['start', 'stop', 'restart', 'enable', 'disable'].includes(action)) bad(400, 'Unknown action');
    const cur = (await services()).find(x => x.id === id);
    if (!cur.installed) bad(400, 'Not installed — add it in Package Center');
    const args = action === 'enable' ? ['enable', '--now', cur.unit] : action === 'disable' ? ['disable', '--now', cur.unit] : [action, cur.unit];
    if (id === 'ufw' && (action === 'stop' || action === 'disable')) { const r = await sh('ufw', ['disable']); if (r.code) bad(500, r.err.trim() || 'Failed'); }
    else if (id === 'ufw' && (action === 'start' || action === 'enable')) { const r = await sh('ufw', ['--force', 'enable']); if (r.code) bad(500, r.err.trim() || 'Failed'); }
    const r = await sh('systemctl', args, { timeout: 60000 });
    if (r.code) bad(500, (r.err || r.out).trim().split('\n').pop() || 'Failed');
    return { ok: true };
  }

  /* ---------------------------------------------------------------- storage */
  let diskCache = { at: 0, data: null };
  async function storage() {
    if (!diskCache.data || now() - diskCache.at > 120000) diskCache = { at: now(), data: await diskHealth() };
    const drives = await driveList();
    let sys = { total: 0, free: 0 }; try { const s = await fsp.statfs('/'); sys = { total: s.blocks * s.bsize, free: s.bavail * s.bsize }; } catch {}
    const df = await sh('df', ['-B1', '--output=source,fstype,size,used,avail,target'], { timeout: 5000 });
    const fsl = df.out.split('\n').slice(1).map(l => l.trim().split(/\s+/)).filter(a => a.length >= 6 && /^\/dev\//.test(a[0]))
      .map(a => ({ dev: a[0], type: a[1], size: +a[2], used: +a[3], free: +a[4], mount: a.slice(5).join(' ') }));
    return { disks: diskCache.data, drives, system: sys, filesystems: fsl, checkedAt: diskCache.at };
  }

  /* ---------------------------------------------------------------- resource monitor */
  function memInfo() {
    const m = {}; try { for (const l of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) { const x = /^(\w+):\s+(\d+)/.exec(l); if (x) m[x[1]] = +x[2] * 1024; } } catch {}
    const total = m.MemTotal || os.totalmem(), avail = m.MemAvailable || os.freemem(), cache = (m.Cached || 0) + (m.Buffers || 0);
    return { total, used: total - avail, free: m.MemFree || os.freemem(), cache, avail, swapTotal: m.SwapTotal || 0, swapUsed: (m.SwapTotal || 0) - (m.SwapFree || 0) };
  }
  let ioPrev = null, ioRate = { r: 0, w: 0 };
  function readIo() {
    try {
      let r = 0, w = 0;
      for (const l of fs.readFileSync('/proc/diskstats', 'utf8').split('\n')) { const a = l.trim().split(/\s+/); if (a.length > 9 && /^(sd[a-z]+|nvme\d+n\d+|vd[a-z]+|hd[a-z]+)$/.test(a[2])) { r += +a[5]; w += +a[9]; } }
      return { r: r * 512, w: w * 512, t: now() };
    } catch { return null; }
  }
  setInterval(() => { const c = readIo(); if (c && ioPrev) { const s = (c.t - ioPrev.t) / 1000 || 1; ioRate = { r: Math.max(0, (c.r - ioPrev.r) / s), w: Math.max(0, (c.w - ioPrev.w) / s) }; } ioPrev = c; }, 2000).unref();
  async function monitor() {
    const s = await stats();
    return { at: now(), cpu: s.cpu, load: s.load, cores: s.cores, mem: memInfo(), net: s.net, disk: ioRate, temp: s.temp, uptime: s.uptime };
  }
  async function processes() {
    const r = await sh('ps', ['-eo', 'pid,user:16,pcpu,pmem,rss,etimes,comm', '--sort=-pcpu', '--no-headers'], { timeout: 5000 });
    return r.out.split('\n').filter(Boolean).slice(0, 60).map(l => {
      const a = l.trim().split(/\s+/);
      return { pid: +a[0], user: a[1], cpu: +a[2], mem: +a[3], rss: +a[4] * 1024, secs: +a[5], name: a.slice(6).join(' ') };
    });
  }
  async function connections() {
    const web = [...live.values()].filter(v => now() - v.at < 10 * 60e3).sort((a, b) => b.at - a.at);
    const smb = [];
    const r = await sh('smbstatus', ['-b'], { timeout: 5000 });
    for (const l of r.out.split('\n')) {
      const m = /^\s*(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s*\(?(ipv4:|ipv6:)?([^)\s]*)\)?\s+(\S+)?/.exec(l);
      if (m) smb.push({ pid: +m[1], user: m[2], machine: m[4], ip: (m[6] || '').replace(/:\d+$/, ''), protocol: m[7] || '' });
    }
    const w = await sh('who', [], { timeout: 3000 });
    const ssh = w.out.split('\n').filter(Boolean).map(l => { const a = l.trim().split(/\s+/); return { user: a[0], tty: a[1], since: a.slice(2, 4).join(' '), from: (l.match(/\(([^)]+)\)/) || [])[1] || 'console' }; });
    return { web, smb, ssh };
  }

  /* ---------------------------------------------------------------- system info */
  const rd = f => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };
  async function sysinfo() {
    const s = await stats(), n = netInfo();
    const route = await sh('ip', ['route', 'show', 'default'], { timeout: 3000 });
    const addrs = await sh('ip', ['-o', '-4', 'addr', 'show'], { timeout: 3000 });
    const dns = (rd('/run/systemd/resolve/resolv.conf') || rd('/etc/resolv.conf')).split('\n').filter(l => /^nameserver/.test(l)).map(l => l.split(/\s+/)[1]);
    return {
      name: cfg.name, hostname: os.hostname(), model: [rd('/sys/class/dmi/id/sys_vendor'), rd('/sys/class/dmi/id/product_name')].filter(Boolean).join(' ') || 'PC',
      board: [rd('/sys/class/dmi/id/board_vendor'), rd('/sys/class/dmi/id/board_name')].filter(Boolean).join(' '),
      bios: [rd('/sys/class/dmi/id/bios_vendor'), rd('/sys/class/dmi/id/bios_version'), rd('/sys/class/dmi/id/bios_date')].filter(Boolean).join(' · '),
      cpu: s.cpuModel, cores: s.cores, threads: os.cpus().length, ram: os.totalmem(), os: s.os, kernel: s.kernel, arch: os.arch(),
      uptime: s.uptime, time: now(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, temp: readTemp(),
      version: VERSION, node: process.version,
      net: n && { iface: n.iface, ip: n.ip, mac: n.mac, mask: n.netmask, link: s.net && s.net.link, gateway: (/default via (\S+)/.exec(route.out) || [])[1] || null, dns,
        all: addrs.out.split('\n').map(l => (/^\d+:\s+(\S+)\s+inet\s+([\d.]+\/\d+)/.exec(l) || []).slice(1)).filter(a => a.length && a[0] !== 'lo').map(([i, a]) => ({ iface: i, addr: a })) },
    };
  }

  /* ---------------------------------------------------------------- firmware / updates */
  let updCache = { at: 0, data: null };
  async function osUpdates() {
    if (updCache.data && now() - updCache.at < 10 * 60e3) return updCache.data;
    const r = await sh('apt', ['list', '--upgradable'], { timeout: 60000, env: { LANG: 'C' } });
    const list = r.out.split('\n').map(l => /^([^/\s]+)\/\S+\s+(\S+)\s+\S+\s+\[upgradable from: ([^\]]+)\]/.exec(l)).filter(Boolean).map(m => ({ pkg: m[1], to: m[2], from: m[3] }));
    let lastCheck = null; try { lastCheck = (await fsp.stat('/var/lib/apt/periodic/update-success-stamp')).mtimeMs; } catch { try { lastCheck = (await fsp.stat('/var/cache/apt/pkgcache.bin')).mtimeMs; } catch {} }
    updCache = { at: now(), data: { list, lastCheck, reboot: fs.existsSync('/var/run/reboot-required'), security: list.filter(x => /security/.test(x.to)).length } };
    return updCache.data;
  }
  async function repoInfo() {
    const dir = cfg.repoDir && fs.existsSync(path.join(cfg.repoDir, '.git')) ? cfg.repoDir : null;
    if (!dir) return { dir: null };
    const st = await fsp.stat(dir); const who = (await sh('id', ['-nu', String(st.uid)])).out.trim() || 'root';
    const head = (await sh('runuser', ['-u', who, '--', 'git', '-C', dir, 'log', '-1', '--format=%h %cs %s'])).out.trim();
    let remote = null;
    try { remote = (/VERSION = '([^']+)'/.exec(await fsp.readFile(path.join(dir, 'server-agent', 'agent.js'), 'utf8')) || [])[1]; } catch {}
    return { dir, owner: who, head, repoVersion: remote };
  }
  async function prymeUpdate(U) {
    const info = await repoInfo();
    if (!info.dir) bad(400, 'Pryme does not know where its download folder is. Run install.sh once from your pryme-server-pc folder.');
    const script = [
      'set -e', `cd "$1"`, 'runuser -u "$2" -- git pull --ff-only', 'node --check server-agent/agent.js', 'node --check server-agent/nas.js',
      'cp server-agent/agent.js /opt/pryme/agent.js', 'cp server-agent/nas.js /opt/pryme/nas.js',
      'rm -rf /opt/pryme/public.new && cp -r web /opt/pryme/public.new && rm -rf /opt/pryme/public && mv /opt/pryme/public.new /opt/pryme/public',
      'echo "Updated. Pryme restarts in 3 seconds…"',
    ].join('\n');
    const t = startTask('Update Pryme', 'bash', ['-c', script, 'pryme-update', info.dir, info.owner], null, async tk => {
      if (tk.ok) setTimeout(() => spawn('systemctl', ['restart', 'pryme-agent'], { detached: true, stdio: 'ignore' }).unref(), 3000);
    });
    t.user = U; return taskPublic();
  }

  // NAS+ features (per-drive shares, recycle bin, versions, bit-rot check, UPS, pool, Jellyfin, Windows logins, HTTPS, Tailscale)
  async function nasPlusRun(U) {
    if (task && task.running) bad(409, 'Another job is running — wait for it to finish');
    const info = await repoInfo();
    if (!info.dir) bad(400, 'Pryme does not know where its download folder is. Run install.sh once from your pryme-server-pc folder.');
    const script = [
      'cd "$1" || exit 1', 'runuser -u "$2" -- git pull --ff-only || echo "(could not download the newest scripts — using the ones here)"',
      'export PRYME_AUTO=1; ok=0',
      'for n in 1 2 3 4; do [ -f server-agent/nas-plus-$n.sh ] || { ok=$((ok+1)); continue; }; echo; echo "######## NAS+ phase $n ########"; if bash server-agent/nas-plus-$n.sh </dev/null; then ok=$((ok+1)); fi; done',
      'echo; echo "$ok of 4 phases finished. Pryme restarts in 3 seconds…"; [ "$ok" = 4 ]',
    ].join('\n');
    const t = startTask('NAS+ setup', 'bash', ['-c', script, 'pryme-nasplus', info.dir, info.owner], null, async () => {
      setTimeout(() => spawn('systemctl', ['restart', 'pryme-agent'], { detached: true, stdio: 'ignore' }).unref(), 3000);
    });
    t.user = U; return taskPublic();
  }

  /* ---------------------------------------------------------------- Backup (which folders go to the Pryme-Backup disk every night) */
  const BK_FILE = '/etc/pryme/backup.json', BK_DISK = 'Pryme-Backup';
  const bkSizes = new Map(); let bkBusy = false;
  function bkRead() { try { const j = JSON.parse(fs.readFileSync(BK_FILE, 'utf8')); return { items: Array.isArray(j.items) ? j.items : [], keepDays: j.keepDays || 14 }; } catch { return { items: [], keepDays: 14, missing: true }; } }
  async function bkMeasure(paths) {
    if (bkBusy) return; bkBusy = true;
    try {
      for (const v of paths) {
        const c = bkSizes.get(v); if (c && now() - c.at < 30 * 60000) continue;
        const r = await sh('du', ['-sb', '--exclude=.pryme-trash', path.join(ROOT, v)], { timeout: 20 * 60000 });
        const n = parseInt(r.out, 10); bkSizes.set(v, { at: now(), bytes: isNaN(n) ? null : n });
      }
    } finally { bkBusy = false; }
  }
  async function backupGet() {
    const conf = bkRead(), folders = [];
    for (const d of await driveList()) {
      if (d.name === BK_DISK) continue;
      for (const e of await fsp.readdir(path.join(ROOT, d.name), { withFileTypes: true }).catch(() => [])) {
        if (!e.isDirectory() || e.name.startsWith('.') || /^(lost\+found|System Volume Information|\$RECYCLE\.BIN)$/i.test(e.name)) continue;
        const v = `/${d.name}/${e.name}`, c = bkSizes.get(v);
        folders.push({ path: v, drive: d.name, name: e.name, size: c ? c.bytes : null, on: conf.items.includes(v) });
      }
    }
    bkMeasure(folders.map(f => f.path)).catch(() => {});
    let disk = null; try { const s = await fsp.statfs(path.join(ROOT, BK_DISK)); disk = { total: s.blocks * s.bsize, free: s.bavail * s.bsize }; } catch {}
    const snaps = (await fsp.readdir(path.join(ROOT, BK_DISK, 'snapshots')).catch(() => [])).filter(n => /^\d{4}-\d{2}-\d{2}/.test(n)).sort().reverse();
    const r = await sh('systemctl', ['show', 'pryme-backup.service', '-p', 'ActiveState', '-p', 'Result', '-p', 'ExecMainExitTimestamp']);
    const prop = Object.fromEntries(r.out.split('\n').filter(Boolean).map(l => l.split(/=(.*)/s).slice(0, 2)));
    const t = await sh('systemctl', ['show', 'pryme-backup.timer', '-p', 'NextElapseUSecRealtime']);
    let health = null; try { const hd = (await diskHealth()) || []; const k = hd.find(x => /FUJITSU/i.test(x.model || '')) || null; health = k && k.status; } catch {}
    return { items: conf.items, keepDays: conf.keepDays, configured: !conf.missing, folders, disk, snapshots: snaps, running: prop.ActiveState === 'activating',
      lastResult: prop.Result || null, lastEnd: prop.ExecMainExitTimestamp || null, next: (t.out.split('=')[1] || '').trim() || null, health, measuring: bkBusy };
  }
  function backupSet(U, ip, b) {
    const items = [...new Set((Array.isArray(b.items) ? b.items : []).map(vnorm))].filter(v => v.split('/').length === 3 && !v.startsWith('/' + BK_DISK + '/') && !v.includes('..'));
    const keepDays = Math.min(90, Math.max(3, Number(b.keepDays) || 14));
    fs.writeFileSync(BK_FILE, JSON.stringify({ items, keepDays }, null, 2));
    act(U, ip, 'settings', `Backup list: ${items.length} folder(s), keep ${keepDays} days`);
    return { ok: true };
  }

  /* ---------------------------------------------------------------- package center */
  const PKGS = [
    { id: 'samba', name: 'Windows File Sharing', pkg: 'samba', cat: 'File sharing', desc: 'Your drives as a network drive in File Explorer', core: true },
    { id: 'wsdd', name: 'Windows Network discovery', pkg: 'wsdd', cat: 'File sharing', desc: 'Server appears in File Explorer → Network' },
    { id: 'syncthing', name: 'Syncthing', pkg: 'syncthing', cat: 'File sharing', desc: 'Keep folders in sync between PCs & phones' },
    { id: 'jellyfin', name: 'Jellyfin Media Server', pkg: 'jellyfin', cat: 'Multimedia', desc: 'Netflix-style app for your own movies & music', script: 'curl -fsSL https://repo.jellyfin.org/install-debuntu.sh | bash' },
    { id: 'ffmpeg', name: 'FFmpeg', pkg: 'ffmpeg', cat: 'Multimedia', desc: 'Photo & video thumbnails, live screen', core: true },
    { id: 'rclone', name: 'rclone', pkg: 'rclone', cat: 'Backup', desc: 'Google Drive / OneDrive / iCloud backup engine', core: true },
    { id: 'zip', name: 'Zip', pkg: 'zip', cat: 'Backup', desc: 'Download whole folders as .zip', core: true },
    { id: 'clamav', name: 'ClamAV Antivirus', pkg: 'clamav', cat: 'Security', desc: 'Virus scanner' },
    { id: 'fail2ban', name: 'Fail2ban', pkg: 'fail2ban', cat: 'Security', desc: 'Blocks password-guessing attacks' },
    { id: 'tailscale', name: 'Tailscale VPN', pkg: 'tailscale', cat: 'Security', desc: 'Private, safe access from anywhere', script: 'curl -fsSL https://tailscale.com/install.sh | sh' },
    { id: 'cockpit', name: 'Cockpit', pkg: 'cockpit', cat: 'Utilities', desc: 'Advanced server admin in the browser' },
    { id: 'cockpit-machines', name: 'Cockpit Virtual Machines', pkg: 'cockpit-machines', cat: 'Utilities', desc: 'Create & run VMs from Cockpit' },
    { id: 'qemu', name: 'KVM Virtualization', pkg: 'qemu-system-x86', cat: 'Utilities', desc: 'Run Windows / Linux VMs (needs VT-x in BIOS)' },
    { id: 'docker', name: 'Docker', pkg: 'docker.io', cat: 'Utilities', desc: 'Run apps in containers' },
    { id: 'nut', name: 'UPS support (NUT)', pkg: 'nut', cat: 'Utilities', desc: 'Safe shutdown on power cuts when a UPS is plugged in' },
    { id: 'mergerfs', name: 'Drive pool (mergerfs)', pkg: 'mergerfs', cat: 'File sharing', desc: 'Several drives shown as one big drive' },
    { id: 'nfs', name: 'NFS server', pkg: 'nfs-kernel-server', cat: 'File sharing', desc: 'Shares for Linux / Mac / media players' },
    { id: 'smartmontools', name: 'Disk health (SMART)', pkg: 'smartmontools', cat: 'Utilities', desc: 'Warns before a disk fails', core: true },
    { id: 'openssh', name: 'SSH server', pkg: 'openssh-server', cat: 'Utilities', desc: 'Remote command line', core: true },
    { id: 'xdotool', name: 'xdotool', pkg: 'xdotool', cat: 'Utilities', desc: 'Mouse & keyboard control in Live Screen' },
  ];
  let pkgCache = { at: 0, data: null };
  async function packages() {
    if (pkgCache.data && now() - pkgCache.at < 60000) return { list: pkgCache.data, task: taskPublic() };
    const r = await sh('dpkg-query', ['-W', '-f=${Package}\t${db:Status-Abbrev}\t${Version}\n', ...PKGS.map(p => p.pkg)], { timeout: 10000 });
    const st = {};
    for (const l of r.out.split('\n')) { const [p, s, v] = l.split('\t'); if (p) st[p] = { inst: /^ii/.test(s || ''), ver: v }; }
    pkgCache = { at: now(), data: PKGS.map(p => ({ id: p.id, name: p.name, cat: p.cat, desc: p.desc, core: !!p.core, installed: !!(st[p.pkg] && st[p.pkg].inst), version: st[p.pkg] && st[p.pkg].inst ? st[p.pkg].ver : null })) };
    return { list: pkgCache.data, task: taskPublic() };
  }
  function pkgAct(U, id, action) {
    const p = PKGS.find(x => x.id === id); if (!p) bad(400, 'Unknown package');
    let t;
    if (action === 'install') t = p.script ? startTask(`Install ${p.name}`, 'bash', ['-c', `set -e; ${p.script}`]) : startTask(`Install ${p.name}`, 'bash', ['-c', 'apt-get update -q; apt-get install -y -q "$0"', p.pkg]);
    else if (action === 'remove') { if (p.core) bad(400, `${p.name} is needed by Pryme`); t = startTask(`Remove ${p.name}`, 'apt-get', ['remove', '-y', '-q', p.pkg]); }
    else bad(400, 'Unknown action');
    t.user = U; act(U, null, 'package', `${action} ${p.name}`);
    return taskPublic();
  }

  /* ---------------------------------------------------------------- fail2ban */
  async function f2b() {
    const s = await sh('fail2ban-client', ['status'], { timeout: 5000 });
    if (s.code) return { installed: false, jails: [] };
    const names = ((/Jail list:\s*(.*)/.exec(s.out) || [])[1] || '').split(/[,\s]+/).filter(Boolean);
    const jails = [];
    for (const j of names) {
      const r = await sh('fail2ban-client', ['status', j], { timeout: 5000 });
      jails.push({ name: j, failed: +((/Currently failed:\s*(\d+)/.exec(r.out) || [])[1] || 0), banned: ((/Banned IP list:\s*(.*)/.exec(r.out) || [])[1] || '').split(/\s+/).filter(Boolean), total: +((/Total banned:\s*(\d+)/.exec(r.out) || [])[1] || 0) });
    }
    return { installed: true, jails };
  }

  /* ---------------------------------------------------------------- shared folders */
  async function shares() {
    const out = [];
    for (const d of await driveList()) {
      const ents = await fsp.readdir(path.join(ROOT, d.name), { withFileTypes: true }).catch(() => []);
      for (const e of ents) {
        if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'lost+found' || e.name === TRASH) continue;
        const v = `/${d.name}/${e.name}`;
        out.push({ path: v, drive: d.name, name: e.name, perms: Object.fromEntries(cfg.users.filter(u => !u.admin).map(u => [u.name, (u.perms || {})[v] || null])) });
      }
    }
    return { shares: out, drives: (await driveList()).map(d => ({ name: d.name, free: d.free, total: d.total })), users: cfg.users.map(userPublic) };
  }
  const homeDrive = async () => { const ds = await driveList(); return (ds.find(d => d.name === 'Pryme-Vault') || ds.find(d => !/backup/i.test(d.name)) || ds[0] || {}).name || null; };
  function validPerms(p) {
    const out = {};
    for (const [k, l] of Object.entries(p || {})) { const v = vnorm(k); if (v.split('/').length >= 3 && LEVELS.includes(l) && !v.split('/').includes('..')) out[v] = l; }
    return out;
  }
  const adminsLeft = except => cfg.users.filter(u => u.admin && !u.disabled && u !== except).length;

  async function userSave(U, ip, b) {
    const isNew = !!b.create;
    let T = isNew ? null : findUser(b.name);
    if (!isNew && !T) bad(404, 'User not found');
    if (isNew) {
      const name = String(b.name || '').trim();
      if (!NAME_RE.test(name)) bad(400, 'Username: 2–32 letters, numbers, . _ - (no spaces)');
      if (findUser(name)) bad(409, 'That username is taken');
      if (!b.password) bad(400, 'Set a password');
      T = { name, created: now(), perms: {}, createdBy: U.name };
      setPassword(T, b.password);
      cfg.users.push(T);
    } else if (b.password) setPassword(T, b.password);
    if (b.password) smbSync(T.name, b.password);
    if (b.quota !== undefined) { const g = Number(b.quota) || 0; T.quota = g > 0 ? Math.round(g * 1e9) : 0; usage.delete(T.name); }
    if (b.reset2fa && T.totp) { delete T.totp; act(U, ip, 'settings', 'Two-step login turned off for ' + T.name); }
    if (b.desc !== undefined) T.desc = String(b.desc).slice(0, 80);
    if (b.email !== undefined) T.email = String(b.email).slice(0, 120);
    if (b.admin !== undefined && !isOwner(T)) { if (!b.admin && T.admin && adminsLeft(T) < 1) bad(400, 'Keep at least one administrator'); T.admin = !!b.admin; }
    if (b.disabled !== undefined && !isOwner(T)) { if (b.disabled && T === U) bad(400, 'You cannot disable yourself'); T.disabled = !!b.disabled; }
    if (b.perms !== undefined) T.perms = validPerms(b.perms);
    if (isNew && b.home !== false) {
      const d = await homeDrive();
      if (d) { const hv = `/${d}/Users/${T.name}`; await fsp.mkdir(path.join(ROOT, d, 'Users', T.name), { recursive: true }).catch(() => {}); T.home = hv; T.perms[hv] = 'rw'; }
    }
    if (T.disabled || (b.password && T !== U)) dropSessions(T.name);
    saveCfg();
    act(U, ip, isNew ? 'user-created' : 'user-changed', T.name + (b.password && !isNew ? ' (new password)' : ''));
    return { ok: true, user: userPublic(T) };
  }
  function userDelete(U, ip, name) {
    const T = findUser(name); if (!T) bad(404, 'User not found');
    if (isOwner(T)) bad(400, 'The owner account cannot be deleted');
    if (T === U) bad(400, 'You cannot delete yourself');
    if (T.admin && adminsLeft(T) < 1) bad(400, 'Keep at least one administrator');
    cfg.users = cfg.users.filter(u => u !== T); dropSessions(T.name); saveCfg(); smbSync(T.name, null, true);
    act(U, ip, 'user-deleted', T.name + (T.home ? ` (files kept in ${T.home})` : ''));
    return { ok: true };
  }

  /* ---------------------------------------------------------------- dispatcher */
  const PUBLIC = new Set(['whoami', 'me.password', 'me.2fa', 'me.2fa.start', 'me.2fa.confirm', 'me.2fa.off', 'me.usage', 'tags.get', 'tags.set', 'tags.list']);
  async function sysOp(b, U, ip) {
    const a = String(b.action || '');
    if (!U) bad(401, 'Please sign in');
    if (!PUBLIC.has(a) && !U.admin) bad(403, 'Only administrators can do this');
    switch (a) {
      case 'whoami': return { user: userPublic(U) };
      case 'me.password': {
        if (!safeEq(hashPass(b.old || '', U.salt), U.passHash)) bad(400, 'Current password is wrong');
        setPassword(U, b.new); saveCfg(); act(U, ip, 'password-changed', U.name); smbSync(U.name, b.new);
        return { ok: true };
      }
      case 'me.2fa': return { on: needs2fa(U) };
      case 'me.2fa.start': {
        const secret = b32enc(crypto.randomBytes(20));
        U.totpPending = secret; saveCfg();
        const label = encodeURIComponent(`Pryme (${cfg.name || 'Server'}):${U.name}`);
        return { secret: secret.replace(/(.{4})/g, '$1 ').trim(), uri: `otpauth://totp/${label}?secret=${secret}&issuer=Pryme&digits=6&period=30` };
      }
      case 'me.2fa.confirm': {
        if (!U.totpPending) bad(400, 'Start again');
        const st = totpOk(U.totpPending, b.code, 0);
        if (!st) bad(400, 'That code is not right — check the time on your phone and try the newest code');
        U.totp = { secret: U.totpPending, on: true, last: st, since: now() }; delete U.totpPending; saveCfg();
        act(U, ip, 'settings', 'Two-step login on'); return { ok: true };
      }
      case 'me.2fa.off': {
        if (!safeEq(hashPass(b.password || '', U.salt), U.passHash)) bad(400, 'Password is wrong');
        delete U.totp; saveCfg(); act(U, ip, 'settings', 'Two-step login off'); return { ok: true };
      }
      case 'me.usage': return { used: await homeUsage(U), quota: U.quota || 0, home: U.home || null };
      case 'tags.get': return { tags: tagsFor(U), colors: COLORS };
      case 'tags.set': {
        const paths = (Array.isArray(b.paths) ? b.paths : []).map(vnorm), c = String(b.color || '');
        if (!COLORS.includes(c)) bad(400, 'Unknown colour');
        for (const p of paths) {
          need(U, p, 'read');
          const cur = new Set(tags[p] || []); b.on === false ? cur.delete(c) : cur.add(c);
          if (cur.size) tags[p] = [...cur]; else delete tags[p];
        }
        saveTags(); return { ok: true, tags: tagsFor(U) };
      }
      case 'tags.list': {
        const c = String(b.color || ''), out = [];
        for (const [p, cs] of Object.entries(tagsFor(U))) {
          if (!cs.includes(c)) continue;
          const st = await fsp.stat(path.join(ROOT, p)).catch(() => null);
          if (!st) { delete tags[p]; continue; }
          out.push({ path: p, name: path.posix.basename(p), dir: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, mtime: st.mtimeMs, tags: cs });
        }
        return { color: c, entries: out.sort((x, y) => (y.dir - x.dir) || x.name.localeCompare(y.name)) };
      }

      case 'users.list': return { users: cfg.users.map(userPublic), groups: [
        { name: 'administrators', desc: 'Full control of the server', members: cfg.users.filter(u => u.admin).map(u => u.name) },
        { name: 'users', desc: 'Everyone — access only to folders you give them', members: cfg.users.map(u => u.name) }] };
      case 'users.save': return userSave(U, ip, b);
      case 'users.delete': return userDelete(U, ip, b.name);

      case 'shares.list': return shares();
      case 'shares.create': {
        const d = (await driveList()).find(x => x.name === b.drive); if (!d) bad(400, 'Choose a drive');
        const name = String(b.name || '').trim();
        if (!name || /[\/\\\0]/.test(name) || name.startsWith('.')) bad(400, 'Invalid folder name');
        await fsp.mkdir(path.join(ROOT, d.name, name));
        act(U, ip, 'share-created', `/${d.name}/${name}`); return { ok: true };
      }
      case 'shares.perm': {
        const T = findUser(b.user); if (!T) bad(404, 'User not found');
        const v = vnorm(b.path); if (v.split('/').length < 3) bad(400, 'Choose a folder');
        if (LEVELS.includes(b.level)) T.perms[v] = b.level; else delete T.perms[v];
        saveCfg(); act(U, ip, 'permission', `${T.name}: ${v} → ${b.level || 'no access'}`); return { ok: true };
      }

      case 'services.list': return { services: await services() };
      case 'services.ctl': { const r = await serviceCtl(b.id, b.op); act(U, ip, 'service', `${b.op} ${b.id}`); return r; }

      case 'storage': return storage();
      case 'monitor': return monitor();
      case 'processes': return { list: await processes() };
      case 'process.kill': {
        const pid = Number(b.pid);
        if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) bad(400, 'This process cannot be stopped');
        const r = await sh('kill', ['-TERM', String(pid)]); if (r.code) bad(400, r.err.trim() || 'Could not stop it');
        act(U, ip, 'process-stopped', `${pid} ${String(b.name || '').slice(0, 40)}`); return { ok: true };
      }
      case 'connections': return connections();
      case 'session.kick': {
        const T = findUser(b.user); if (!T) bad(404, 'User not found');
        if (T === U) bad(400, 'That is you');
        dropSessions(T.name); act(U, ip, 'signed-out', T.name); return { ok: true };
      }
      case 'sysinfo': return sysinfo();
      case 'sysname': {
        const n = String(b.name || '').trim().slice(0, 40); if (!n) bad(400, 'Enter a name');
        cfg.name = n; saveCfg(); act(U, ip, 'settings', 'Server name → ' + n); return { ok: true };
      }

      case 'firmware': return { version: VERSION, repo: await repoInfo(), os: await osUpdates(), task: taskPublic() };
      case 'firmware.check': { const t = startTask('Check for updates', 'apt-get', ['update', '-q']); t.user = U; return { task: taskPublic() }; }
      case 'firmware.os': { const t = startTask('Install system updates', 'apt-get', ['-y', '-q', '-o', 'Dpkg::Options::=--force-confold', 'upgrade']); t.user = U; act(U, ip, 'update', 'System updates started'); return { task: taskPublic() }; }
      case 'firmware.pryme': act(U, ip, 'update', 'Pryme update started'); return { task: await prymeUpdate(U) };
      case 'firmware.nasplus': act(U, ip, 'update', 'NAS+ setup started'); return { task: await nasPlusRun(U) };
      case 'backup.get': return backupGet();
      case 'backup.set': return backupSet(U, ip, b);
      case 'backup.run': { await sh('systemctl', ['start', '--no-block', 'pryme-backup.service']); act(U, ip, 'update', 'Backup started by hand'); return { ok: true }; }
      case 'task': return { task: taskPublic() };

      case 'packages': return packages();
      case 'package': return { task: pkgAct(U, b.id, b.op) };

      case 'ipblock': {
        const auto = [...autoBlocked].filter(([, t]) => t > now()).map(([ip2, t]) => ({ ip: ip2, until: t, auto: true }));
        return { settings: { auto: !!cfg.ipBlock.auto }, list: ipList(), auto, allow: cfg.ipBlock.allow || [], fail2ban: await f2b(), you: normIp(ip) };
      }
      case 'ipblock.add': case 'ipblock.allow': {
        const x = normIp(b.ip); if (!net.isIP(x)) bad(400, 'Enter a valid IP address');
        const key = a === 'ipblock.add' ? 'list' : 'allow';
        if (key === 'list' && x === normIp(ip)) bad(400, 'That is your own address — you would lock yourself out');
        cfg.ipBlock[key] = (cfg.ipBlock[key] || []).filter(e => e.ip !== x).concat({ ip: x, note: String(b.note || '').slice(0, 80), at: now(), by: U.name });
        if (key === 'allow') autoBlocked.delete(x);
        saveCfg(); act(U, ip, key === 'list' ? 'ip-blocked' : 'ip-allowed', x); return { ok: true };
      }
      case 'ipblock.remove': {
        const x = normIp(b.ip);
        cfg.ipBlock.list = ipList().filter(e => e.ip !== x); cfg.ipBlock.allow = (cfg.ipBlock.allow || []).filter(e => e.ip !== x); autoBlocked.delete(x); fails.delete(x);
        if (b.jail && /^[\w-]+$/.test(b.jail)) await sh('fail2ban-client', ['set', b.jail, 'unbanip', x]);
        saveCfg(); act(U, ip, 'ip-unblocked', x + (b.jail ? ` (${b.jail})` : '')); return { ok: true };
      }
      case 'ipblock.settings': cfg.ipBlock.auto = !!b.auto; saveCfg(); act(U, ip, 'settings', 'Auto block ' + (b.auto ? 'on' : 'off')); return { ok: true };

      case 'log': {
        const type = b.type || 'activity';
        if (type === 'activity') return { type, entries: await readLog({ q: b.q, user: b.user }) };
        if (type === 'connections') return { type, entries: await readLog({ q: b.q, user: b.user, kinds: ['login', 'logout', 'ip-', 'signed-out'] }) };
        if (type === 'files') return { type, entries: await readLog({ q: b.q, user: b.user, kinds: ['upload', 'mkdir', 'rename', 'delete', 'trash'] }) };
        const units = { system: [], backup: ['-u', 'pryme-backup', '-u', 'pryme-clamscan'], samba: ['-u', 'smbd'], pryme: ['-u', 'pryme-agent'] }[type];
        if (!units) bad(400, 'Unknown log');
        const r = await sh('journalctl', ['--no-pager', '-o', 'short-iso', '-n', '300', ...(type === 'system' ? ['-p', 'warning'] : []), ...units], { timeout: 10000 });
        const ql = String(b.q || '').toLowerCase();
        return { type, lines: r.out.split('\n').filter(l => l && (!ql || l.toLowerCase().includes(ql))).reverse().slice(0, 300) };
      }
      default: bad(400, 'Unknown action');
    }
  }

  return { findUser, owner, isOwner, checkLogin, loginOk, loginFailed, ipBlocked, access, need, canWriteParent, act, touch, live, sysOp, userPublic, tagsMove, setPassword, normIp, needs2fa, check2fa, quotaCheck, smbSync };
};
