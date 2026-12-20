#!/usr/bin/env node
/*
 * Pryme Server PC — Server Agent
 * Runs on the server PC (Xubuntu). Zero dependencies (Node.js >= 18.15).
 * Serves the Pryme dashboard itself on the home network (http://<server-ip>) and links out to Pryme Cloud (Render).
 * - File manager API for all drives mounted under storageRoot (/srv/pryme)
 * - Power off / restart
 * - Live screen (framebuffer -> MJPEG via ffmpeg)
 * - System stats
 * - UDP beacon so clients auto-discover & auto-link (IP + MAC for Wake-on-LAN)
 */
'use strict';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const dgram = require('dgram');
const { spawn, execFile } = require('child_process');

const VERSION = '3.3.0';
const CONFIG_PATH = process.env.PRYME_CONFIG || '/etc/pryme/config.json';
const BEACON_PORT = 7101;
const DRY = process.env.PRYME_DRYRUN === '1';

const hashPass = (pw, salt) => crypto.scryptSync(String(pw), salt, 64).toString('hex');
const safeEq = (a, b) => {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

function loadConfig() { try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { return null; } }
function saveConfig(c) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(c, null, 2), { mode: 0o600 });
}

/* ------------------------------------------------- Pryme Cloud setup */
if (process.argv.includes('--cloud')) {
  const c = loadConfig();
  if (!c) { console.error('Run install.sh first.'); process.exit(1); }
  const url = (process.argv[process.argv.indexOf('--cloud') + 1] || '').trim().replace(/\/+$/, '');
  if (url === 'off') { delete c.cloudUrl; saveConfig(c); console.log('Pryme Cloud link disabled'); process.exit(0); }
  if (!/^https?:\/\/[^\s]+$/.test(url)) { console.error('Usage: node agent.js --cloud https://your-app.onrender.com'); process.exit(1); }
  c.cloudUrl = url;
  c.cloudKey = c.cloudKey || crypto.randomBytes(24).toString('hex');
  saveConfig(c);
  console.log('PRYME_AGENT_KEY=' + c.cloudKey);
  process.exit(0);
}

/* ------------------------------------------------------------------ setup */
if (process.argv.includes('--setup')) {
  const old = loadConfig() || {};
  const user = process.env.PRYME_SET_USER || old.username;
  const pass = process.env.PRYME_SET_PASS;
  if (!user || (!pass && !old.passHash)) {
    console.error('Set PRYME_SET_USER and PRYME_SET_PASS (use install.sh).');
    process.exit(1);
  }
  const salt = pass ? crypto.randomBytes(16).toString('hex') : old.salt;
  const cfg = {
    ...old,
    id: old.id || crypto.randomUUID(),
    name: process.env.PRYME_SET_NAME || old.name || 'Pryme Server PC',
    port: old.port || 7100,
    storageRoot: process.env.PRYME_SET_ROOT || old.storageRoot || '/srv/pryme',
    username: user,
    salt,
    passHash: pass ? hashPass(pass, salt) : old.passHash,
    // New password => new key => clients must link again (safer)
    apiKey: pass ? crypto.randomBytes(32).toString('hex') : old.apiKey,
    fbdev: old.fbdev || '/dev/fb0',
    screenFps: old.screenFps || 10,
    screenWidth: old.screenWidth || 1280,
  };
  saveConfig(cfg);
  fs.mkdirSync(cfg.storageRoot, { recursive: true });
  console.log('Pryme config saved -> ' + CONFIG_PATH);
  process.exit(0);
}

const cfg = loadConfig();
if (!cfg) { console.error('No config found. Run install.sh first.'); process.exit(1); }
const ROOT = path.resolve(cfg.storageRoot);
fs.mkdirSync(ROOT, { recursive: true });

/* ---------------------------------------------------------------- network */
function netInfo() {
  const list = [];
  for (const [iface, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) list.push({ iface, ip: a.address, mac: a.mac, netmask: a.netmask });
    }
  }
  const score = n => (/^(en|eth)/.test(n.iface) ? 3 : /^wl/.test(n.iface) ? 2 : /^(docker|br-|veth|virbr|tailscale|zt)/.test(n.iface) ? 0 : 1);
  list.sort((x, y) => score(y) - score(x));
  return list[0] || null;
}
const bcastAddr = (ip, mask) => {
  const a = ip.split('.').map(Number), m = mask.split('.').map(Number);
  return a.map((v, i) => (v & m[i]) | (~m[i] & 255)).join('.');
};

/* ----------------------------------------------------------------- beacon */
const sock = dgram.createSocket('udp4');
sock.on('error', e => console.warn('beacon:', e.message));
sock.bind(() => { sock.setBroadcast(true); beacon(); });
function beacon() {
  const n = netInfo();
  if (!n) return;
  const msg = Buffer.from(JSON.stringify({ pryme: 1, id: cfg.id, name: cfg.name, ip: n.ip, port: cfg.port, mac: n.mac, v: VERSION }));
  for (const addr of new Set([bcastAddr(n.ip, n.netmask), '255.255.255.255'])) sock.send(msg, BEACON_PORT, addr, () => {});
}
setInterval(beacon, 1000);

/* ------------------------------------------------------------------ stats */
function cpuTimes() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) { for (const v of Object.values(c.times)) total += v; idle += c.times.idle; }
  return { idle, total };
}
let cpuPrev = cpuTimes(), cpuPct = 0;
let netPrev = null, netRate = { rx: 0, tx: 0 };
function readNetBytes(iface) {
  try {
    const line = fs.readFileSync('/proc/net/dev', 'utf8').split('\n').find(l => l.trim().startsWith(iface + ':'));
    if (!line) return null;
    const f = line.split(':')[1].trim().split(/\s+/).map(Number);
    return { rx: f[0], tx: f[8], t: Date.now() };
  } catch { return null; }
}
setInterval(() => {
  const n = cpuTimes(), dt = n.total - cpuPrev.total, di = n.idle - cpuPrev.idle;
  cpuPct = dt > 0 ? Math.max(0, Math.min(100, Math.round((1 - di / dt) * 100))) : 0;
  cpuPrev = n;
  const ni = netInfo(), cur = ni && readNetBytes(ni.iface);
  if (cur && netPrev) {
    const s = (cur.t - netPrev.t) / 1000 || 1;
    netRate = { rx: Math.max(0, (cur.rx - netPrev.rx) / s), tx: Math.max(0, (cur.tx - netPrev.tx) / s) };
  }
  netPrev = cur;
}, 1000).unref();

function readTemp() {
  try {
    for (const h of fs.readdirSync('/sys/class/hwmon')) {
      const d = '/sys/class/hwmon/' + h;
      let name = '';
      try { name = fs.readFileSync(d + '/name', 'utf8').trim(); } catch {}
      if (['coretemp', 'k10temp', 'zenpower', 'cpu_thermal', 'acpitz'].includes(name)) {
        const v = parseInt(fs.readFileSync(d + '/temp1_input', 'utf8'), 10);
        if (v) return Math.round(v / 1000);
      }
    }
  } catch {}
  try {
    const v = parseInt(fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8'), 10);
    if (v) return Math.round(v / 1000);
  } catch {}
  return null;
}
let osName = 'Linux';
try { osName = (fs.readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME="?([^"\n]+)/m) || [])[1] || osName; } catch {}

async function driveList() {
  const out = [];
  let ents = [];
  try { ents = await fsp.readdir(ROOT, { withFileTypes: true }); } catch {}
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const p = path.join(ROOT, e.name);
    let total = 0, free = 0;
    try { const s = await fsp.statfs(p); total = s.blocks * s.bsize; free = s.bavail * s.bsize; } catch {}
    out.push({ name: e.name, path: '/' + e.name, total, free });
  }
  // order: Pryme-Vault, Pryme-Core, other drives, Pryme-Backup last
  const rank = n => (n === 'Pryme-Vault' ? 0 : n === 'Pryme-Core' ? 1 : /backup/i.test(n) ? 3 : 2);
  return out.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

async function stats() {
  const ni = netInfo();
  let link = null;
  if (ni) { try { link = parseInt(fs.readFileSync(`/sys/class/net/${ni.iface}/speed`, 'utf8'), 10); } catch {} }
  let sys = { total: 0, free: 0 };
  try { const s = await fsp.statfs('/'); sys = { total: s.blocks * s.bsize, free: s.bavail * s.bsize }; } catch {}
  const cpus = os.cpus();
  return {
    name: cfg.name, hostname: os.hostname(), os: osName, kernel: os.release(), version: VERSION,
    uptime: os.uptime(), cpu: cpuPct, cpuModel: (cpus[0] && cpus[0].model || '').replace(/\s+/g, ' ').trim(),
    cores: cpus.length, load: os.loadavg(),
    mem: { total: os.totalmem(), used: os.totalmem() - os.freemem() },
    temp: readTemp(),
    net: ni ? { ip: ni.ip, mac: ni.mac, iface: ni.iface, link: link > 0 ? link : null, rx: netRate.rx, tx: netRate.tx } : null,
    system: sys,
    drives: await driveList(),
  };
}

/* ---------------------------------------------------------------- helpers */
class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }
function json(res, code, obj, headers = {}) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store', ...headers });
  res.end(b);
}
function readBody(req, limit = 1e6) {
  return new Promise((ok, bad) => {
    let n = 0; const ch = [];
    req.on('data', d => { n += d.length; if (n > limit) { bad(new HttpErr(413, 'Body too large')); req.destroy(); } else ch.push(d); });
    req.on('end', () => { try { ok(ch.length ? JSON.parse(Buffer.concat(ch).toString('utf8')) : {}); } catch { bad(new HttpErr(400, 'Bad JSON')); } });
    req.on('error', bad);
  });
}
// Virtual path ("/Drive1/Movies") -> real path inside ROOT. Never escapes ROOT.
function vpath(v) {
  const n = (path.posix.normalize('/' + String(v || '/')).replace(/\/+$/, '')) || '/';
  const real = n === '/' ? ROOT : path.join(ROOT, n);
  if (real !== ROOT && !real.startsWith(ROOT + path.sep)) throw new HttpErr(400, 'Bad path');
  return { v: n, real };
}
const cleanName = s => {
  s = String(s || '').trim();
  if (!s || s === '.' || s === '..' || /[\/\\\0]/.test(s)) throw new HttpErr(400, 'Invalid name');
  return s;
};
const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp',
  mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav',
  ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', pdf: 'application/pdf', txt: 'text/plain; charset=utf-8',
  json: 'application/json', html: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8',
  zip: 'application/zip',
};
let hasZip = false;
execFile('sh', ['-c', 'command -v zip'], e => (hasZip = !e));
const mime = n => MIME[path.extname(n).slice(1).toLowerCase()] || 'application/octet-stream';

/* ------------------------------------------------------------------ files */
async function list(q, U) {
  const { v, real } = vpath(q.get('path'));
  NAS.need(U, v, 'list');
  const ents = await fsp.readdir(real, { withFileTypes: true });
  const kid = n => (v === '/' ? '' : v) + '/' + n;
  const items = await Promise.all(ents.filter(e => !e.name.endsWith('.pryme-part') && e.name !== '.pryme-trash' && NAS.access(U, kid(e.name))).map(async e => {
    try {
      const s = await fsp.stat(path.join(real, e.name));
      return { name: e.name, dir: s.isDirectory(), size: s.isDirectory() ? 0 : s.size, mtime: s.mtimeMs, hidden: e.name.startsWith('.') };
    } catch { return null; }
  }));
  const entries = items.filter(Boolean).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  return { path: v, entries, drives: v === '/' ? (await driveList()).filter(d => NAS.access(U, d.path)) : undefined, access: NAS.access(U, v) };
}

async function download(req, res, q, U) {
  const { v: dv, real } = vpath(q.get('path'));
  NAS.need(U, dv, 'read');
  const st = await fsp.stat(real).catch(() => null);
  if (!st) throw new HttpErr(404, 'Not found');
  const name = path.basename(real);
  const asZip = st.isDirectory() && hasZip && q.get('format') !== 'tar';
  const fname = st.isDirectory() ? name + (asZip ? '.zip' : '.tar') : name;
  const disp = (q.get('inline') === '1' ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(fname);
  if (st.isDirectory()) {
    // folders stream as one archive (no compression = full speed)
    res.writeHead(200, { 'Content-Type': asZip ? 'application/zip' : 'application/x-tar', 'Content-Disposition': disp });
    const t = asZip ? spawn('zip', ['-r', '-0', '-q', '-', name, '-x', '*/.pryme-trash/*', '*.pryme-part'], { cwd: path.dirname(real) })
                    : spawn('tar', ['-C', path.dirname(real), '--exclude=.pryme-trash', '--exclude=*.pryme-part', '-cf', '-', name]);
    t.stdout.pipe(res);
    res.on('close', () => t.kill());
    return;
  }
  let start = 0, end = st.size - 1, code = 200;
  const h = { 'Content-Type': mime(name), 'Content-Disposition': disp, 'Accept-Ranges': 'bytes', 'Last-Modified': st.mtime.toUTCString() };
  const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (r && st.size > 0) {
    if (r[1] === '') start = Math.max(0, st.size - Number(r[2]));
    else { start = Number(r[1]); if (r[2] !== '') end = Math.min(end, Number(r[2])); }
    if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    code = 206; h['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  h['Content-Length'] = st.size === 0 ? 0 : end - start + 1;
  res.writeHead(code, h);
  if (st.size === 0 || req.method === 'HEAD') return res.end();
  const s = fs.createReadStream(real, { start, end, highWaterMark: 1 << 20 });
  s.pipe(res);
  s.on('error', () => res.destroy());
  res.on('close', () => s.destroy());
}

async function walk(q, U) {
  const { v, real } = vpath(q.get('path'));
  NAS.need(U, v, 'read');
  const st = await fsp.stat(real).catch(() => null);
  if (!st) throw new HttpErr(404, 'Not found');
  const name = path.basename(real);
  if (!st.isDirectory()) return { type: 'file', name, size: st.size, files: [{ rel: name, path: v, size: st.size }], dirs: [] };
  const files = [], dirs = [name];
  let total = 0;
  async function rec(dReal, dV, rel) {
    const ents = await fsp.readdir(dReal, { withFileTypes: true }).catch(() => []);
    for (const e of ents) {
      if (e.name.endsWith('.pryme-part') || e.name === TRASH) continue;
      const r = rel + '/' + e.name, pv = (dV === '/' ? '' : dV) + '/' + e.name, pr = path.join(dReal, e.name);
      if (e.isDirectory()) { dirs.push(r); await rec(pr, pv, r); }
      else if (e.isFile()) {
        const s = await fsp.stat(pr).catch(() => null);
        if (s) { files.push({ rel: r, path: pv, size: s.size }); total += s.size; }
      }
      if (files.length > 200000) throw new HttpErr(413, 'Too many files');
    }
  }
  await rec(real, v, name);
  return { type: 'dir', name, size: total, files, dirs };
}

async function upload(req, res, q, U, ip) {
  const { v: uv, real: dir } = vpath(q.get('path'));
  if (dir === ROOT) throw new HttpErr(400, 'Open a drive first, then upload');
  NAS.need(U, uv, 'write');
  await NAS.quotaCheck(U, uv, Number(req.headers['content-length']) || 0);
  const parts = String(q.get('name') || '').split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.some(s => s === '.' || s === '..')) throw new HttpErr(400, 'Invalid name');
  const target = path.join(dir, ...parts);
  if (!target.startsWith(ROOT + path.sep)) throw new HttpErr(400, 'Bad path');
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tmp = path.join(path.dirname(target), '.' + path.basename(target) + '.pryme-part');
  const ws = fs.createWriteStream(tmp, { highWaterMark: 1 << 20, flush: true }); // flush = fsync before the file is renamed into place (power-cut safe)
  try {
    await new Promise((ok, bad) => {
      req.pipe(ws);
      req.on('close', () => { if (!req.complete) { ws.destroy(); bad(new HttpErr(499, 'Upload cancelled')); } });
      ws.on('error', bad);
      ws.on('finish', ok);
    });
    await fsp.rename(tmp, target);
    photoCache.at = 0;
    NAS.act(U, ip, 'upload', (uv === '/' ? '' : uv) + '/' + parts.join('/') + ' (' + ws.bytesWritten + ' bytes)');
  } catch (e) {
    await fsp.unlink(tmp).catch(() => {});
    throw e;
  }
  json(res, 200, { ok: true });
}

/* ------------------------------------------------------------------ power */
function power(action) {
  const cmd = action === 'restart' ? 'reboot' : 'poweroff';
  console.log('Power:', cmd);
  if (DRY) return;
  setTimeout(() => execFile('systemctl', [cmd, '--no-wall'], () => {}), 200);
}

/* -------------------------------------------- smart plug: delayed power cut */
// Before shutting down, ask the plug to switch itself OFF after N seconds (the server is off by then).
// Then "Power On" from any browser = plug ON -> BIOS (Restore on AC Power Loss = Power On) starts the PC.
function plugDelayedOff(sec = 45) {
  const p = cfg.plug;
  if (!p || !p.cutAfterShutdown || !p.ip) return Promise.resolve(false);
  const ip = p.ip;
  const url = p.type === 'shelly1' ? `http://${ip}/relay/0?turn=on&timer=${sec}`
    : p.type === 'shelly2' ? `http://${ip}/rpc/Switch.Set?id=0&on=true&toggle_after=${sec}`
    : p.type === 'tasmota' ? `http://${ip}/cm?cmnd=${encodeURIComponent(`Backlog Delay ${sec * 10}; Power Off`)}` : null;
  if (!url) return Promise.resolve(false);
  return new Promise(ok => {
    const r = http.get(url, { timeout: 3000 }, res => { res.resume(); console.log('Smart plug: power off in', sec, 's'); ok(res.statusCode < 400); });
    r.on('timeout', () => r.destroy()); r.on('error', e => { console.warn('Smart plug:', e.message); ok(false); });
  });
}

/* ----------------------------------------------------------------- screen */
const SOI = Buffer.from([0xff, 0xd8]), EOI = Buffer.from([0xff, 0xd9]);
const screen = { proc: null, viewers: new Set(), last: null, error: null, stopTimer: null, mode: null };

/* --- Desktop (X11) detection: Xubuntu / any Xorg desktop --- */
const DISPLAY = cfg.display || ':0';
function findXauth() {
  if (cfg.xauth && fs.existsSync(cfg.xauth)) return cfg.xauth;
  const c = [];
  for (const f of [`/var/run/lightdm/root/${DISPLAY}`, `/run/lightdm/root/${DISPLAY}`]) if (fs.existsSync(f)) c.push(f);
  const add = f => { try { c.push({ f, t: fs.statSync(f).mtimeMs }); } catch {} };
  try { for (const u of fs.readdirSync('/home')) add(`/home/${u}/.Xauthority`); } catch {}
  try { for (const u of fs.readdirSync('/run/user')) { add(`/run/user/${u}/gdm/Xauthority`); try { for (const f of fs.readdirSync(`/run/user/${u}`)) if (/^xauth_/.test(f)) add(`/run/user/${u}/${f}`); } catch {} } } catch {}
  const s = c.find(x => typeof x === 'string');
  if (s) return s;
  const objs = c.filter(x => typeof x === 'object').sort((a, b) => b.t - a.t);
  return objs[0] ? objs[0].f : null;
}
const hasX = () => cfg.screenMode !== 'console' && fs.existsSync('/tmp/.X11-unix/X' + DISPLAY.replace(/^:/, '').split('.')[0]);
function xEnv() { const e = { ...process.env, DISPLAY }; const a = findXauth(); if (a) e.XAUTHORITY = a; return e; }
let hasXdotool = null;
function checkXdotool() { return new Promise(r => execFile('sh', ['-c', 'command -v xdotool'], e => r(!e))); }
checkXdotool().then(v => (hasXdotool = v));

function startScreen() {
  clearTimeout(screen.stopTimer);
  if (screen.proc) return;
  screen.error = null;
  const fps = String(cfg.screenFps || 12), w = cfg.screenWidth || 1280;
  const out = ['-vf', `scale=${w}:-2`, '-pix_fmt', 'yuvj420p', '-q:v', '5', '-f', 'mjpeg', 'pipe:1'];
  let args, env = process.env;
  if (cfg.screenArgs) { args = cfg.screenArgs; screen.mode = 'custom'; }
  else if (hasX()) {
    screen.mode = 'desktop'; env = xEnv();
    args = ['-loglevel', 'error', '-f', 'x11grab', '-draw_mouse', '1', '-framerate', fps, '-i', DISPLAY, ...out];
  } else {
    screen.mode = 'console';
    args = ['-loglevel', 'error', '-f', 'fbdev', '-framerate', fps, '-i', cfg.fbdev || '/dev/fb0', ...out];
  }
  let p;
  try { p = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'], env }); }
  catch (e) { screen.error = e.message; return; }
  screen.proc = p;
  let buf = Buffer.alloc(0), errText = '';
  p.stdout.on('data', d => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    let s, e;
    while ((s = buf.indexOf(SOI)) !== -1 && (e = buf.indexOf(EOI, s + 2)) !== -1) {
      const frame = Buffer.from(buf.subarray(s, e + 2));
      buf = buf.subarray(e + 2);
      screen.last = frame;
      for (const res of screen.viewers) {
        if (res.writableLength > 3e6) continue; // slow viewer: drop frame
        res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`);
        res.write(frame); res.write('\r\n');
      }
    }
    if (buf.length > 16e6) buf = Buffer.alloc(0);
  });
  p.stderr.on('data', d => { errText = (errText + d).slice(-500); });
  p.on('error', e => { screen.error = e.code === 'ENOENT' ? 'ffmpeg is not installed' : e.message; });
  p.on('exit', code => {
    if (screen.proc === p) screen.proc = null;
    if (code && !screen.error) screen.error = errText.trim() || 'Screen capture stopped (' + code + ')';
    for (const res of screen.viewers) res.end();
    screen.viewers.clear();
  });
}
function stopScreenSoon(ms = 4000) {
  clearTimeout(screen.stopTimer);
  screen.stopTimer = setTimeout(() => {
    if (!screen.viewers.size && screen.proc) { screen.proc.kill('SIGTERM'); screen.proc = null; }
  }, ms);
}
function streamScreen(req, res) {
  startScreen();
  if (!screen.proc) throw new HttpErr(503, screen.error || 'Screen not available');
  res.writeHead(200, {
    'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
    'Cache-Control': 'no-store, no-cache, must-revalidate', Pragma: 'no-cache', Connection: 'close',
  });
  screen.viewers.add(res);
  if (screen.last) { res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${screen.last.length}\r\n\r\n`); res.write(screen.last); res.write('\r\n'); }
  res.on('close', () => { screen.viewers.delete(res); if (!screen.viewers.size) stopScreenSoon(); });
}

/* ------------------------------------------- remote mouse / keyboard */
let geom = null, inputChain = Promise.resolve();
const xdo = args => new Promise((ok, bad) => execFile('xdotool', args, { env: xEnv(), timeout: 4000 }, (e, so, se) => (e ? bad(new Error((se || e.message).trim())) : ok(so))));
async function geometry() {
  if (!geom) { const [w, h] = (await xdo(['getdisplaygeometry'])).trim().split(/\s+/).map(Number); geom = { w, h }; setTimeout(() => (geom = null), 30000); }
  return geom;
}
const KEY_OK = /^[A-Za-z0-9_+]{1,40}$/;
async function runInput(events) {
  if (!hasX()) throw new HttpErr(409, 'No desktop running on the server');
  if (!hasXdotool) { hasXdotool = await checkXdotool(); if (!hasXdotool) throw new HttpErr(501, 'xdotool is not installed (sudo apt install xdotool)'); }
  const g = await geometry();
  const P = (x, y) => [String(Math.round(Math.max(0, Math.min(1, +x || 0)) * (g.w - 1))), String(Math.round(Math.max(0, Math.min(1, +y || 0)) * (g.h - 1)))];
  const btn = b => String([1, 2, 3].includes(+b) ? +b : 1);
  for (const ev of events.slice(0, 60)) {
    switch (ev.t) {
      case 'move': await xdo(['mousemove', ...P(ev.x, ev.y)]); break;
      case 'down': await xdo(['mousemove', ...P(ev.x, ev.y), 'mousedown', btn(ev.b)]); break;
      case 'up': await xdo(['mousemove', ...P(ev.x, ev.y), 'mouseup', btn(ev.b)]); break;
      case 'click': await xdo(['mousemove', ...P(ev.x, ev.y), 'click', '--repeat', String(ev.n === 2 ? 2 : 1), btn(ev.b)]); break;
      case 'scroll': { const n = Math.min(10, Math.max(1, Math.abs(ev.n | 0) || 1)); await xdo(['mousemove', ...P(ev.x, ev.y), 'click', '--repeat', String(n), ev.dy < 0 ? '4' : '5']); break; }
      case 'key': if (KEY_OK.test(ev.k || '')) await xdo(['key', '--clearmodifiers', ev.k]); break;
      case 'type': if (typeof ev.s === 'string' && ev.s.length <= 200) await xdo(['type', '--delay', '0', '--', ev.s]); break;
    }
  }
}

/* ------------------------------------- built-in web dashboard (no install) */
const PUB = path.resolve(cfg.publicDir || path.join(__dirname, 'public'));
const SESS_PATH = path.join(path.dirname(CONFIG_PATH), 'sessions.json');
let sessions = {};
try { sessions = JSON.parse(fs.readFileSync(SESS_PATH, 'utf8')); } catch {}
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const saveSessions = () => { try { fs.writeFileSync(SESS_PATH, JSON.stringify(sessions), { mode: 0o600 }); } catch {} };
const cookies = req => Object.fromEntries(String(req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(x => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
// sessions[sha(token)] = { e: expiry, u: username }  (old builds stored just the expiry = the owner)
const sExp = v => (typeof v === 'number' ? v : v && v.e) || 0;
const sUser = v => (typeof v === 'number' ? cfg.username : v && v.u);
function sessionGet(req) {
  const t = cookies(req).pryme_sid; if (!t) return null;
  const h = sha(t), e = sessions[h];
  if (!e || sExp(e) <= Date.now()) return null;
  const U = NAS.findUser(sUser(e));
  return U && !U.disabled ? { U, h } : null;
}
function sessionOk(req) { return !!sessionGet(req); }
function newSession(name) {
  const t = crypto.randomBytes(32).toString('hex'), now = Date.now();
  for (const [k, v] of Object.entries(sessions)) if (sExp(v) < now) delete sessions[k];
  sessions[sha(t)] = { e: now + 30 * 864e5, u: name || cfg.username }; saveSessions();
  return `pryme_sid=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}`;
}
function dropSessions(name) {
  const n = String(name).toLowerCase();
  for (const [k, v] of Object.entries(sessions)) if (String(sUser(v)).toLowerCase() === n) { delete sessions[k]; NAS.live.delete(k); }
  for (const [k, v] of NAS.live) if (String(v.user).toLowerCase() === n) NAS.live.delete(k);
  saveSessions();
}
const clientIp = req => String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function serveStatic(res, p) {
  if (p === '/') p = '/index.html';
  const f = path.join(PUB, path.posix.normalize(p));
  if (!f.startsWith(PUB + path.sep)) return json(res, 400, { error: 'Bad path' });
  fs.readFile(f, (e, b) => {
    if (e) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(b);
  });
}
const powerState = { action: null, at: 0 };
const PLUG_TYPES = ['none', 'shelly1', 'shelly2', 'tasmota', 'custom'];
// Windows "Power On" file: double-click on any PC on the home Wi-Fi → sends the Wake-on-LAN magic packet (PowerShell is built in)
function makeWolBat(mac, bcasts, openUrl, name) {
  const m = String(mac || '').toUpperCase().replace(/[^0-9A-F]/g, '');
  if (m.length !== 12) return null;
  const macTxt = m.match(/../g).join('-');
  const targets = [...new Set(['255.255.255.255', ...(bcasts || [])].filter(t => /^\d+\.\d+\.\d+\.\d+$/.test(t)))].map(t => `'${t}'`).join(',');
  const ps = `$b=[byte[]]('${macTxt}' -split '-' | %% {[Convert]::ToByte($_,16)}); $p=[byte[]]((,0xFF*6)+($b*16)); ` +
    `$u=New-Object Net.Sockets.UdpClient; $u.EnableBroadcast=$true; ` +
    `foreach($i in 1..5){ foreach($t in @(${targets})){ foreach($port in 7,9){ try{[void]$u.Send($p,$p.Length,$t,$port)}catch{} } }; Start-Sleep -Milliseconds 400 }; $u.Close()`;
  const safeName = String(name || 'Pryme Server PC').replace(/[^\w .-]/g, '');
  return ['@echo off', `title ${safeName} - Power On`, 'echo Waking ' + safeName + ' (' + macTxt + ') ...',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "${ps}"`,
    'echo Wake signal sent. The server will be online in about 30-60 seconds.',
    openUrl && /^https?:\/\/[\w.:\-\/]+$/.test(openUrl) ? `timeout /t 2 >nul & start "" "${openUrl}"` : 'timeout /t 4 >nul', ''].join('\r\n');
}
function sendWolBat(res, bat) {
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="Pryme Power On.bat"', 'Cache-Control': 'no-store' });
  res.end(bat);
}

const usedHandoffs = new Map();
async function localRoute(req, res, p, M) {
  if (p === '/local/handoff' && M === 'GET') {
    const q = new URL(req.url, 'http://x').searchParams, u = q.get('u') || '', e = Number(q.get('e')) || 0, s = q.get('s') || '';
    const now = Date.now(); for (const [k, t] of usedHandoffs) if (t < now) usedHandoffs.delete(k);
    const HU = NAS.findUser(u);
    const good = cfg.cloudKey && HU && !HU.disabled && e > now && e < now + 120000 && !usedHandoffs.has(s)
      && safeEq(s, crypto.createHmac('sha256', cfg.cloudKey).update(`handoff|${u}|${e}`).digest('hex'));
    if (!good) { res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' }); return res.end(); }
    usedHandoffs.set(s, e);
    NAS.act(HU, clientIp(req), 'login', 'fast mode (from Pryme Cloud)');
    res.writeHead(302, { Location: '/', 'Set-Cookie': newSession(HU.name), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    return res.end();
  }
  if (p === '/local/state') {
    const sg = sessionGet(req), ok = !!sg, n = netInfo();
    const out = { configured: true, loggedIn: ok, mode: 'server', version: VERSION };
    if (ok) Object.assign(out, {
      user: sg.U.name, admin: !!sg.U.admin, owner: NAS.isOwner(sg.U), home: sg.U.home || null, online: true, activeJobs: 0, plug: cfg.plug || { type: 'none' }, cloudUrl: cfg.cloudUrl || null, cloudOk: cloudState.ok,
      server: { id: cfg.id, name: cfg.name, ip: n && n.ip, mac: n && n.mac, port: cfg.port },
      phase: powerState.action && Date.now() - powerState.at < 120000 ? (powerState.action === 'restart' ? 'restarting' : 'shutting-down') : 'online',
    });
    return json(res, 200, out);
  }
  if (p === '/local/login' && M === 'POST') {
    const b = await readBody(req);
    if (pairFails > 20) await sleep(5000);
    const LU = NAS.checkLogin(b.username, b.password);
    if (LU && NAS.needs2fa(LU) && !b.code) return json(res, 401, { error: 'Enter the 6-digit code from your authenticator app', need2fa: true });
    if (LU && !NAS.check2fa(LU, b.code)) { pairFails++; NAS.loginFailed(clientIp(req), b.username, 'home network (wrong 2-step code)'); await sleep(800); return json(res, 401, { error: 'That code is not right — try the newest one', need2fa: true }); }
    if (LU) { pairFails = 0; NAS.loginOk(LU, clientIp(req), 'home network'); return json(res, 200, { ok: true }, { 'Set-Cookie': newSession(LU.name) }); }
    pairFails++; NAS.loginFailed(clientIp(req), b.username, 'home network'); await sleep(800);
    return json(res, 401, { error: 'Wrong username or password' });
  }
  const SG = sessionGet(req);
  if (!SG) return json(res, 401, { error: 'Please sign in', login: true });
  const LUser = SG.U;
  if (p === '/local/logout' && M === 'POST') {
    const t = cookies(req).pryme_sid; if (t) { delete sessions[sha(t)]; NAS.live.delete(sha(t)); saveSessions(); }
    NAS.act(LUser, clientIp(req), 'logout');
    return json(res, 200, { ok: true }, { 'Set-Cookie': 'pryme_sid=; Path=/; Max-Age=0' });
  }
  if (p === '/local/wol.bat') {
    const n = netInfo();
    const bat = n && makeWolBat(n.mac, [bcastAddr(n.ip, n.netmask)], cfg.cloudUrl || agentStatus().lanUrl, cfg.name);
    if (!bat) return json(res, 500, { error: 'MAC address not found' });
    return sendWolBat(res, bat);
  }
  if (p === '/local/settings' && M === 'POST') {
    const b = await readBody(req);
    if (b.plug && !LUser.admin) return json(res, 403, { error: 'Only administrators can do this' });
    if (b.plug && typeof b.plug === 'object') {
      cfg.plug = { type: PLUG_TYPES.includes(b.plug.type) ? b.plug.type : 'none', ip: String(b.plug.ip || '').trim(),
        onUrl: String(b.plug.onUrl || '').trim(), offUrl: String(b.plug.offUrl || '').trim(), cutAfterShutdown: !!b.plug.cutAfterShutdown };
    }
    if (b.newPassword) {
      if (!safeEq(hashPass(b.oldPassword || '', LUser.salt), LUser.passHash)) return json(res, 400, { error: 'Current password is wrong' });
      if (String(b.newPassword).length < 6) return json(res, 400, { error: 'Password: min 6 characters' });
      NAS.setPassword(LUser, b.newPassword); NAS.act(LUser, clientIp(req), 'password-changed', LUser.name); NAS.smbSync(LUser.name, b.newPassword);
    }
    saveConfig(cfg);
    return json(res, 200, { ok: true });
  }
  if (p === '/local/jobs') return json(res, 200, { jobs: [] });
  if (p === '/local/wake') return json(res, 200, { ok: true, already: true });
  return json(res, 404, { error: 'Not found' });
}

/* ------------------------------------------------ power-cut safety */
// Durable write: data reaches the disk before we continue (survives a power cut)
function writeDurable(f, data) {
  const tmp = f + '.tmp', fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, f);
}
const STATE_DIR = process.env.PRYME_STATE_DIR || '/var/lib/pryme';
fs.mkdirSync(STATE_DIR, { recursive: true });
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const BOOT_ID = (() => { try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return 'unknown'; } })();
let pstate = {};
try { pstate = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
const safety = { powercuts: Array.isArray(pstate.powercuts) ? pstate.powercuts : [], recovered: null };
// A new boot whose previous boot never shut down cleanly = power cut / hard reset
if (pstate.bootId && pstate.bootId !== BOOT_ID && pstate.clean === false) {
  const ev = { at: pstate.lastSeen || null, back: Date.now() - os.uptime() * 1000 };
  safety.powercuts.unshift(ev); safety.powercuts = safety.powercuts.slice(0, 30); safety.recovered = ev;
  console.warn('⚠ Previous shutdown was NOT clean (power cut or hard reset). Disks were auto-checked at boot.');
}
function saveState(clean) {
  try { writeDurable(STATE_FILE, JSON.stringify({ bootId: BOOT_ID, clean, lastSeen: Date.now(), powercuts: safety.powercuts })); } catch {}
}
saveState(false);
setInterval(() => saveState(false), 60000).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  saveState(true);
  try { if (screen.proc) screen.proc.kill(); } catch {}
  process.exit(0);
});

const run = (cmd, args, timeout = 8000) => new Promise(ok => execFile(cmd, args, { timeout, maxBuffer: 8e6 }, (e, so) => ok(e && !so ? '' : String(so || ''))));
const readNum = f => { try { return Number(fs.readFileSync(f, 'utf8').trim()); } catch { return null; } };

/* ------------------------------------------------ disk health (SMART) */
let healthCache = { at: 0, data: null };
async function diskHealth() {
  let tree = [];
  try { tree = JSON.parse(await run('lsblk', ['-J', '-b', '-o', 'NAME,TYPE,SIZE,MODEL,TRAN,ROTA,MOUNTPOINTS'])).blockdevices || []; } catch {}
  const out = [];
  for (const d of tree) {
    if (d.type !== 'disk' || /^(loop|zram|sr|ram)/.test(d.name)) continue;
    const mounts = [];
    (function walkm(n) { for (const m of n.mountpoints || []) if (m) mounts.push(m); for (const c of n.children || []) walkm(c); })(d);
    let j = null;
    for (const extra of [[], ['-d', 'sat']]) {
      try { const t = await run('smartctl', ['-j', '-a', ...extra, '/dev/' + d.name], 15000); const p = JSON.parse(t); if (p.smart_status || p.ata_smart_attributes || p.nvme_smart_health_information_log) { j = p; break; } } catch {}
    }
    const attr = id => { const a = j && j.ata_smart_attributes && j.ata_smart_attributes.table && j.ata_smart_attributes.table.find(x => x.id === id); return a ? Number(a.raw && a.raw.value) : null; };
    const nv = j && j.nvme_smart_health_information_log;
    const realloc = attr(5), pending = attr(197);
    const passed = j && j.smart_status ? j.smart_status.passed : null;
    const status = !j ? 'unknown' : passed === false ? 'failing' : (realloc > 0 || pending > 0) ? 'warning' : 'healthy';
    out.push({
      dev: d.name, model: (j && j.model_name) || d.model || 'Disk', size: Number(d.size) || 0, usb: d.tran === 'usb', ssd: d.rota === false || d.rota === '0',
      status, temp: j && j.temperature ? j.temperature.current : null, hours: j && j.power_on_time ? j.power_on_time.hours : null,
      cycles: j ? j.power_cycle_count ?? null : null, unsafe: nv ? nv.unsafe_shutdowns : (attr(192) ?? attr(174)),
      realloc, pending, system: mounts.includes('/'), mounts,
    });
  }
  return out;
}
async function svc(name) { return (await run('systemctl', ['is-active', name], 3000)).trim() === 'active'; }
async function health() {
  if (healthCache.data && Date.now() - healthCache.at < 90000) return { ...healthCache.data, safety: safetyInfo() };
  const n = netInfo(), ip = n ? n.ip : '';
  let wol = null;
  if (n) { const t = await run('ethtool', [n.iface], 3000); const m = /Wake-on:\s*(\w+)/.exec(t.split('Supports Wake-on')[1] || t); wol = m ? m[1].includes('g') : null; }
  let backupLast = null;
  const bshow = await run('systemctl', ['show', 'pryme-backup.service', '-p', 'ExecMainExitTimestamp', '-p', 'ExecMainStatus'], 3000);
  const ts = /ExecMainExitTimestamp=(.+)/.exec(bshow); if (ts && ts[1].trim()) backupLast = { at: Date.parse(ts[1].trim().replace(/ \+?\w+$/, '')) || null, ok: /ExecMainStatus=0/.test(bshow) };
  const services = [
    { id: 'samba', name: 'Windows File Sharing', on: await svc('smbd'), url: ip ? `\\\\${ip}\\Pryme` : null },
    { id: 'smart', name: 'Disk Health Monitor', on: (await svc('smartmontools')) || (await svc('smartd')) },
    { id: 'backup', name: 'Daily Backup', on: await svc('pryme-backup.timer'), last: backupLast },
    { id: 'jellyfin', name: 'Jellyfin Media', on: await svc('jellyfin'), url: ip ? `http://${ip}:8096` : null },
    { id: 'cloud', name: 'Pryme Cloud', on: !!cloudState.ok, url: cfg.cloudUrl || null },
    { id: 'wol', name: 'Wake-on-LAN', on: wol },
    { id: 'cbackup', name: 'Cloud Backup', on: cfg.cloudJobs.length > 0, last: (() => { const l = cfg.cloudJobs.map(j => j.last).filter(Boolean).sort((a, b) => b.at - a.at)[0]; return l ? { at: l.at, ok: l.ok } : null; })() },
    { id: 'ssh', name: 'Remote Terminal (SSH)', on: (await svc('ssh')) || (await svc('ssh.socket')) },
    { id: 'cockpit', name: 'Server Admin (Cockpit)', on: await svc('cockpit.socket'), url: ip ? `https://${ip}:9090` : null },
    { id: 'pcbackup', name: 'PC Backup', on: true, url: agentStatus().lanUrl ? `irm ${agentStatus().lanUrl}/pc-backup.ps1 | iex` : null },
  ];
  healthCache = { at: Date.now(), data: { disks: await diskHealth(), services } };
  return { ...healthCache.data, safety: safetyInfo() };
}
function safetyInfo() {
  let cmd = ''; try { cmd = fs.readFileSync('/proc/cmdline', 'utf8'); } catch {}
  let mounts = []; try { mounts = fs.readFileSync('/proc/mounts', 'utf8').split('\n').map(l => l.split(' ')).filter(f => f[1] && (f[1] === '/' || f[1].startsWith(ROOT + '/'))).map(f => ({ mount: f[1].replace(/\\040/g, ' '), fs: f[2] })); } catch {}
  const journaled = mounts.filter(m => ['ext4', 'btrfs', 'xfs', 'zfs', 'f2fs'].includes(m.fs)).length;
  const checks = [
    { id: 'journal', label: 'Crash-safe file systems', ok: mounts.length > 0 && journaled === mounts.length, info: mounts.map(m => `${m.mount === '/' ? 'System' : path.basename(m.mount)}: ${m.fs}`).join(' · ') || '—' },
    { id: 'flush', label: 'Fast flush to disk (≤3 s)', ok: (readNum('/proc/sys/vm/dirty_expire_centisecs') || 3000) <= 500 },
    { id: 'fsck', label: 'Auto-repair disks after a power cut', ok: /fsck\.repair=yes/.test(cmd) },
    { id: 'atomic', label: 'Safe uploads (no half-written files)', ok: true },
    { id: 'cache', label: 'Extra-safe disk write cache', ok: fs.existsSync('/etc/systemd/system/pryme-safe-cache.service'), optional: true },
  ];
  const ok = checks.filter(c => !c.optional && c.ok).length, total = checks.filter(c => !c.optional).length;
  return { checks, score: Math.round(ok / total * 100), powercuts: safety.powercuts, recovered: safety.recovered, ups: false };
}

/* ------------------------------------------------ recycle bin */
const TRASH = '.pryme-trash';
async function dirSize(p) {
  let total = 0, n = 0;
  async function rec(d) { for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) { if (++n > 100000) return; const f = path.join(d, e.name); if (e.isDirectory()) await rec(f); else { const s = await fsp.lstat(f).catch(() => null); if (s) total += s.size; } } }
  await rec(p); return total;
}
async function moveToTrash(v) {
  const { v: vp, real } = vpath(v);
  const seg = vp.split('/').filter(Boolean);
  if (seg.length < 2) throw new HttpErr(400, 'Drives cannot be deleted');
  if (seg.includes(TRASH)) return fsp.rm(real, { recursive: true, force: true });
  const st = await fsp.lstat(real);
  const tdir = path.join(ROOT, seg[0], TRASH), id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  await fsp.mkdir(path.join(tdir, id), { recursive: true });
  const size = st.isDirectory() ? await dirSize(real) : st.size;
  await fsp.rename(real, path.join(tdir, id, path.basename(real)));
  writeDurable(path.join(tdir, id + '.json'), JSON.stringify({ id, name: path.basename(real), from: vp, drive: seg[0], at: Date.now(), size, dir: st.isDirectory() }));
}
// Files deleted from Windows (Samba recycle bin) land in <drive>/.pryme-trash/windows/<user>/<original path>
const WINBIN = 'windows';
function winSrc(it) { return path.join(ROOT, it.loc || it.drive, TRASH, it.wbase || WINBIN, Buffer.from(it.id.slice(2), 'base64url').toString()); }
// <loc>/.pryme-trash/windows/<user>/<path> (still on its drive)  or  Pryme-Backup/.pryme-trash/windows-from/<drive>/<user>/<path> (moved)
async function winItems(loc, out, wbase = WINBIN, drive = loc) {
  const base = path.join(ROOT, loc, TRASH, wbase); let n = 0;
  async function rec(d) {
    for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (++n > 5000) return;
      const f = path.join(d, e.name);
      if (e.isDirectory()) { await rec(f); continue; }
      const st = await fsp.lstat(f).catch(() => null); if (!st) continue;
      const rel = path.relative(base, f), parts = rel.split(path.sep);
      out.push({ id: 'w_' + Buffer.from(rel).toString('base64url'), name: e.name, from: '/' + drive + '/' + parts.slice(1).join('/'),
        drive, loc, wbase, at: Math.max(st.atimeMs, st.ctimeMs), size: st.size, dir: false, win: true, by: parts[0] });
    }
  }
  await rec(base);
}
async function trashItems() {
  const items = [];
  for (const d of await driveList()) {
    const tdir = path.join(ROOT, d.name, TRASH);
    for (const f of await fsp.readdir(tdir).catch(() => [])) {
      if (!f.endsWith('.json')) continue;
      try { const it = JSON.parse(await fsp.readFile(path.join(tdir, f), 'utf8')); it.loc = d.name; items.push(it); } catch {}
    }
    await winItems(d.name, items);
    for (const od of await fsp.readdir(path.join(tdir, 'windows-from')).catch(() => [])) await winItems(d.name, items, path.join('windows-from', od), od);
  }
  return items.sort((a, b) => b.at - a.at);
}
async function pruneEmpty(dir, stop) {
  while (dir.startsWith(stop + path.sep)) { try { await fsp.rmdir(dir); } catch { return; } dir = path.dirname(dir); }
}
async function trashRemove(it) {
  const tdir = path.join(ROOT, it.loc || it.drive, TRASH);
  if (it.win) { const f = winSrc(it); await fsp.rm(f, { force: true }); return pruneEmpty(path.dirname(f), path.join(tdir, it.wbase || WINBIN)); }
  await fsp.rm(path.join(tdir, it.id), { recursive: true, force: true });
  await fsp.rm(path.join(tdir, it.id + '.json'), { force: true });
}
async function trashRestore(ids) {
  const all = await trashItems(); let n = 0;
  for (const it of all.filter(x => ids.includes(x.id))) {
    let { real: target } = vpath(it.from);
    if (fs.existsSync(target)) { const ext = path.extname(target); target = target.slice(0, target.length - ext.length) + ' (restored)' + ext; }
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const src = it.win ? winSrc(it) : path.join(ROOT, it.loc || it.drive, TRASH, it.id, it.name);
    try { await fsp.rename(src, target); }
    catch (e) { if (e.code !== 'EXDEV') throw e; await fsp.cp(src, target, { recursive: true, preserveTimestamps: true }); await fsp.rm(src, { recursive: true, force: true }); }  // trash on the Backup disk → copy back
    await trashRemove(it); n++;
  }
  return { ok: true, restored: n };
}
async function trashEmpty(ids) {
  const all = await trashItems(); let n = 0;
  for (const it of all.filter(x => !ids || ids.includes(x.id))) { await trashRemove(it); n++; }
  return { ok: true, deleted: n };
}
// Items older than 30 days are removed automatically
setInterval(async () => { const old = (await trashItems()).filter(i => Date.now() - i.at > 30 * 864e5).map(i => i.id); if (old.length) trashEmpty(old); }, 6 * 3600e3).unref();

/* ------------------------------------------------ photos */
const IMG_RE = /\.(jpe?g|png|gif|webp|bmp)$/i;
let photoCache = { key: '', at: 0, data: null };
async function photos(b, U) {
  const { v, real } = vpath(b.path || '/');
  NAS.need(U, v, 'list');
  const ckey = (U && U.name) + '|' + v;
  if (photoCache.key === ckey && Date.now() - photoCache.at < 60000) return photoCache.data;
  const out = []; let seen = 0;
  async function rec(dReal, dV) {
    for (const e of await fsp.readdir(dReal, { withFileTypes: true }).catch(() => [])) {
      if (e.name.startsWith('.') || ++seen > 300000 || out.length >= 5000) continue;
      const pr = path.join(dReal, e.name), pv = (dV === '/' ? '' : dV) + '/' + e.name;
      if (!NAS.access(U, pv)) continue;
      if (e.isDirectory()) await rec(pr, pv);
      else if (IMG_RE.test(e.name) && NAS.access(U, pv) !== 'list') { const s = await fsp.stat(pr).catch(() => null); if (s && s.size > 2048) out.push({ path: pv, name: e.name, size: s.size, mtime: s.mtimeMs, folder: dV }); }
    }
  }
  await rec(real, v);
  out.sort((a, b2) => b2.mtime - a.mtime);
  photoCache = { key: ckey, at: Date.now(), data: { path: v, photos: out, total: out.length } };
  return photoCache.data;
}
const THUMB_DIR = path.join(STATE_DIR, 'thumbs');
fs.mkdirSync(THUMB_DIR, { recursive: true });
let thumbBusy = 0; const thumbWait = [];
const thumbSlot = () => new Promise(r => { if (thumbBusy < 2) { thumbBusy++; r(); } else thumbWait.push(r); });
const thumbDone = () => { const n = thumbWait.shift(); if (n) n(); else thumbBusy--; };
async function thumb(req, res, q, U) {
  const { v: tv, real } = vpath(q.get('path'));
  NAS.need(U, tv, 'read');
  const st = await fsp.stat(real).catch(() => null);
  if (!st || !st.isFile()) throw new HttpErr(404, 'Not found');
  const w = Math.min(800, Math.max(64, Number(q.get('w')) || 360));
  const key = crypto.createHash('sha1').update(real + '|' + st.mtimeMs + '|' + w).digest('hex');
  const out = path.join(THUMB_DIR, key.slice(0, 2), key + '.jpg');
  if (!fs.existsSync(out)) {
    await fsp.mkdir(path.dirname(out), { recursive: true });
    await thumbSlot();
    try {
      await new Promise(ok => execFile('ffmpeg', ['-loglevel', 'error', '-y', '-i', real, '-vf', `scale='min(${w},iw)':-2`, '-frames:v', '1', '-q:v', '5', out + '.tmp.jpg'], { timeout: 20000 }, () => ok()));
      if (fs.existsSync(out + '.tmp.jpg')) fs.renameSync(out + '.tmp.jpg', out);
    } finally { thumbDone(); }
  }
  if (!fs.existsSync(out)) { res.writeHead(302, { Location: '/api/download?inline=1&path=' + encodeURIComponent(q.get('path')) }); return res.end(); }
  const buf = await fsp.readFile(out);
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=86400' });
  res.end(buf);
}

/* ------------------------------------------------ cloud backup (Google Drive · OneDrive · iCloud) */
// Uses rclone. Files are copied FROM the cloud TO a Pryme drive: <drive>/Cloud Backup/<provider>/...
const RCLONE_CONF = process.env.PRYME_RCLONE_CONFIG || path.join(path.dirname(CONFIG_PATH), 'rclone.conf');
const rcEnv = () => ({ ...process.env, RCLONE_CONFIG: RCLONE_CONF });
const PROVIDERS = {
  gdrive: { type: 'drive', label: 'Google Drive', folder: 'Google Drive', oauth: 'drive' },
  // Google stopped letting apps read a whole Photos library (Mar 2025). Google Takeout can export
  // Google Photos into Google Drive every 2 months; Pryme picks those archives up and unzips them.
  gphotos: { via: 'gdrive', label: 'Google Photos', folder: 'Google Photos', takeout: true },
  onedrive: { type: 'onedrive', label: 'OneDrive', folder: 'OneDrive', oauth: 'onedrive' },
  icloud: { type: 'iclouddrive', label: 'iCloud Drive', folder: 'iCloud Drive', service: 'drive' },
  icloudphotos: { type: 'iclouddrive', label: 'iCloud Photos', folder: 'iCloud Photos', service: 'photos' },
};
function rc(args, { timeout = 60000, input } = {}) {
  return new Promise(ok => {
    const p = spawn('rclone', args, { env: rcEnv() });
    let out = '', err = '', done = false;
    const t = setTimeout(() => { if (!done) { p.kill(); err += '\nTimed out'; } }, timeout);
    p.stdout.on('data', d => (out += d)); p.stderr.on('data', d => (err += d));
    p.on('error', e => { done = true; clearTimeout(t); ok({ code: -1, out, err: e.code === 'ENOENT' ? 'rclone is not installed — run install.sh again' : e.message }); });
    p.on('close', code => { done = true; clearTimeout(t); ok({ code, out, err }); });
    if (input) p.stdin.end(input); else p.stdin.end();
  });
}
const rcErr = r => (r.err.split('\n').map(l => l.replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d (ERROR|NOTICE|CRITICAL) ?: ?/, '').trim()).filter(l => l && !/Config file .* not found/.test(l)).pop() || 'rclone failed');
// Non-interactive config: answer every follow-up question with its default
async function rcConfig(first, name) {
  let r = await rc([...first, '--non-interactive'], { timeout: 120000 });
  for (let i = 0; i < 12; i++) {
    let st; try { st = JSON.parse(r.out); } catch { if (r.code) throw new HttpErr(400, rcErr(r)); return { done: true }; }
    if (st.Error) throw new HttpErr(400, st.Error);
    if (!st.State || !st.Option) return { done: true };
    const o = st.Option;
    if (o.Name === 'config_2fa') return { done: false, state: st.State, ask: '2fa', help: o.Help };
    const ans = o.DefaultStr != null && o.DefaultStr !== '' ? o.DefaultStr : (o.Examples && o.Examples[0] ? String(o.Examples[0].Value) : (o.Default != null ? String(o.Default) : ''));
    r = await rc(['config', 'update', name, '--continue', '--state', st.State, '--result', ans, '--non-interactive'], { timeout: 120000 });
  }
  return { done: true };
}
async function remotes() {
  const r = await rc(['listremotes', '--long'], { timeout: 15000 });
  const have = {};
  for (const l of r.out.split('\n')) { const m = /^(\S+):\s+(\S+)/.exec(l.trim()); if (m) have[m[1]] = m[2]; }
  return Object.entries(PROVIDERS).map(([id, p]) => ({ id, label: p.label, connected: !!have[p.via || id], via: p.via || null }));
}
let authProc = null;
function killAuth() { if (authProc) { try { authProc.proc.kill(); } catch {} authProc = null; } }
async function connectStart(id) {
  const P = PROVIDERS[id]; if (!P || !P.oauth) throw new HttpErr(400, 'Unknown account type');
  killAuth();
  const proc = spawn('rclone', ['authorize', P.oauth, '--auth-no-open-browser'], { env: rcEnv() });
  authProc = { id, proc, out: '' };
  const add = d => { if (authProc && authProc.proc === proc) authProc.out += d; };
  proc.stdout.on('data', add); proc.stderr.on('data', add);
  proc.on('error', () => {});
  setTimeout(() => { if (authProc && authProc.proc === proc) killAuth(); }, 15 * 60e3).unref();
  let local = null;
  for (let i = 0; i < 100 && !local; i++) { await sleep(100); const m = /http:\/\/127\.0\.0\.1:53682\/auth\?state=[\w-]+/.exec(authProc ? authProc.out : ''); if (m) local = m[0]; }
  if (!local) { const o = authProc ? authProc.out : ''; killAuth(); throw new HttpErr(500, /not found|ENOENT/.test(o) ? 'rclone is not installed' : 'Could not start sign-in'); }
  const loc = await new Promise((ok, bad) => http.get(local, r => { r.resume(); ok(r.headers.location); }).on('error', bad));
  if (!loc) throw new HttpErr(500, 'Could not get the sign-in link');
  return { authUrl: loc };
}
async function connectFinish(id, pasted) {
  if (!authProc || authProc.id !== id) throw new HttpErr(400, 'Sign-in expired — press Connect again');
  let u; try { u = new URL(String(pasted || '').trim()); } catch { throw new HttpErr(400, 'Paste the full address (it starts with http://127.0.0.1:53682/ or http://localhost:53682/)'); }
  if (!/^(127\.0\.0\.1|localhost)$/.test(u.hostname) || u.port !== '53682' || !u.searchParams.get('code')) throw new HttpErr(400, 'That is not the right address. Copy the address of the page that says "This site can\'t be reached".');
  const target = `http://127.0.0.1:53682${u.pathname}${u.search}`;
  await new Promise(ok => http.get(target, r => { r.resume(); r.on('end', ok); }).on('error', ok));
  let token = null;
  for (let i = 0; i < 300 && !token; i++) {
    await sleep(100);
    const o = authProc ? authProc.out : '';
    const m = /--->\s*(\{[\s\S]*?\})\s*<---/.exec(o);
    if (m) token = m[1].trim();
    else if (!authProc || authProc.proc.exitCode !== null) break;
  }
  const out = authProc ? authProc.out : ''; killAuth();
  if (!token) throw new HttpErr(400, 'Sign-in failed: ' + ((/(?:ERROR|Failed)[^\n]*/i.exec(out) || [])[0] || 'no token received — try again'));
  await rc(['config', 'delete', id], { timeout: 15000 });
  await rcConfig(['config', 'create', id, PROVIDERS[id].type, 'token', token], id);
  return { ok: true };
}
let icloudPending = null;
async function icloudStart(id, appleId, password) {
  const P = PROVIDERS[id]; if (!P || P.type !== 'iclouddrive') throw new HttpErr(400, 'Unknown account type');
  if (!appleId || !password) throw new HttpErr(400, 'Apple ID and password are required');
  await rc(['config', 'delete', id], { timeout: 15000 });
  const args = ['config', 'create', id, 'iclouddrive', 'apple_id', String(appleId), 'password', String(password)];
  if (P.service === 'photos') args.push('service', 'photos');
  args.push('--obscure');
  const r = await rcConfig(args, id);
  if (!r.done) { icloudPending = { id, state: r.state }; return { ok: true, needCode: true }; }
  return { ok: true };
}
async function icloudCode(id, code) {
  if (!icloudPending || icloudPending.id !== id) throw new HttpErr(400, 'Start again — the code request expired');
  const st = icloudPending.state; icloudPending = null;
  const r = await rcConfig(['config', 'update', id, '--continue', '--state', st, '--result', String(code || '').trim()], id);
  if (!r.done) { icloudPending = { id, state: r.state }; return { ok: true, needCode: true }; }
  return { ok: true };
}
async function browse(id, p) {
  if (!PROVIDERS[id]) throw new HttpErr(400, 'Unknown account');
  if (PROVIDERS[id].via) id = PROVIDERS[id].via;
  const clean = String(p || '').replace(/^\/+|\/+$/g, '');
  const r = await rc(['lsjson', `${id}:${clean}`, '--max-depth', '1', '--no-mimetype'], { timeout: 90000 });
  if (r.code) throw new HttpErr(502, rcErr(r));
  let items = []; try { items = JSON.parse(r.out || '[]'); } catch {}
  return { path: clean, items: items.map(i => ({ name: i.Name, dir: i.IsDir, size: i.Size, mtime: Date.parse(i.ModTime) || 0 })).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name)) };
}
// ---- backup jobs ----
cfg.cloudJobs = Array.isArray(cfg.cloudJobs) ? cfg.cloudJobs : [];
const running = new Map();
const saveCfg = () => { try { saveConfig(cfg); } catch (e) { console.warn('config save:', e.message); } };
function jobDest(j, item) {
  const base = path.join(ROOT, j.drive, 'Cloud Backup', PROVIDERS[j.remote].folder);
  return item.dir ? path.join(base, ...item.path.split('/')) : path.join(base, ...path.posix.dirname(item.path).split('/').filter(x => x && x !== '.'));
}
async function runJob(id) {
  const j = cfg.cloudJobs.find(x => x.id === id);
  if (!j) throw new HttpErr(404, 'Backup not found');
  if (running.has(id)) return { ok: true, already: true };
  if (!(await driveList()).some(d => d.name === j.drive)) throw new HttpErr(400, 'Destination drive is not connected');
  const run = { started: Date.now(), bytes: 0, total: 0, files: 0, totalFiles: 0, speed: 0, item: 0, proc: null, stop: false, errors: 0 };
  running.set(id, run);
  (async () => {
    let ok = true, msg = 'Done';
    if (PROVIDERS[j.remote] && PROVIDERS[j.remote].takeout) {
      try { msg = await runTakeout(j, run); } catch (e) { ok = false; msg = e.message || 'Failed'; }
    }
    else for (let i = 0; i < j.items.length && !run.stop; i++) {
      const it = j.items[i]; run.item = i;
      const dest = jobDest(j, it); fs.mkdirSync(dest, { recursive: true });
      const src = `${j.remote}:${it.path}`;
      const r = await new Promise(done => {
        const p = spawn('rclone', ['copy', src, dest, '--stats', '2s', '--stats-log-level', 'NOTICE', '--use-json-log', '-v', '--transfers', '3', '--retries', '3', '--create-empty-src-dirs'], { env: rcEnv() });
        run.proc = p; let lastErr = '', base = { b: run.bytes, f: run.files };
        const onLine = l => {
          let o; try { o = JSON.parse(l); } catch { return; }
          if (o.stats) { run.bytes = base.b + (o.stats.bytes || 0); run.total = Math.max(run.total, base.b + (o.stats.totalBytes || 0)); run.files = base.f + (o.stats.transfers || 0); run.totalFiles = Math.max(run.totalFiles, base.f + (o.stats.totalTransfers || 0)); run.speed = o.stats.speed || 0; run.errors += 0; }
          if (o.level === 'error') lastErr = o.msg;
        };
        let buf = '';
        p.stderr.on('data', d => { buf += d; let k; while ((k = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, k)); buf = buf.slice(k + 1); } });
        p.on('error', e => done({ code: -1, err: e.code === 'ENOENT' ? 'rclone is not installed' : e.message }));
        p.on('close', code => done({ code, err: lastErr }));
      });
      if (r.code) { ok = false; msg = r.err || 'Some files could not be copied'; }
    }
    if (run.stop) { ok = false; msg = 'Stopped'; }
    j.last = { at: Date.now(), ok, msg, bytes: run.bytes, files: run.files, took: Date.now() - run.started };
    running.delete(id); saveCfg(); photoCache.at = 0;
  })();
  return { ok: true };
}
// rclone copy/copyto with live progress into `run`
function rcTransfer(args, run) {
  return new Promise(done => {
    const p = spawn('rclone', [...args, '--stats', '2s', '--stats-log-level', 'NOTICE', '--use-json-log', '-v', '--retries', '3'], { env: rcEnv() });
    run.proc = p; let lastErr = '', buf = ''; const base = run.bytes;
    const onLine = l => { let o; try { o = JSON.parse(l); } catch { return; } if (o.stats) { run.bytes = base + (o.stats.bytes || 0); run.speed = o.stats.speed || 0; } if (o.level === 'error') lastErr = o.msg; };
    p.stderr.on('data', d => { buf += d; let k; while ((k = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, k)); buf = buf.slice(k + 1); } });
    p.on('error', e => done({ code: -1, err: e.code === 'ENOENT' ? 'rclone is not installed' : e.message }));
    p.on('close', code => done({ code, err: lastErr }));
  });
}
const runCmd = (cmd, args, run) => new Promise(done => {
  const p = spawn(cmd, args); if (run) run.proc = p; let err = '';
  p.stderr.on('data', d => (err = (err + d).slice(-400))); p.stdout.resume();
  p.on('error', e => done({ code: -1, err: e.code === 'ENOENT' ? `${cmd} is not installed — run install.sh again` : e.message }));
  p.on('close', code => done({ code, err: err.trim() }));
});
// Google Photos via Google Takeout: Drive/Takeout/*.zip|.tgz  →  <drive>/Cloud Backup/Google Photos/<album>/...
async function runTakeout(j, run) {
  const base = path.join(ROOT, j.drive, 'Cloud Backup', PROVIDERS[j.remote].folder), stage = path.join(base, '.takeout');
  fs.mkdirSync(stage, { recursive: true });
  const l = await rc(['lsjson', 'gdrive:Takeout', '--files-only', '--no-mimetype'], { timeout: 120000 });
  if (l.code) { if (/not found|doesn't exist/i.test(l.err)) throw new Error('No Takeout export in your Google Drive yet — see "How it works"'); throw new Error(rcErr(l)); }
  let list = []; try { list = JSON.parse(l.out || '[]'); } catch {}
  j.done = Array.isArray(j.done) ? j.done : [];
  const todo = list.filter(f => /\.(zip|tgz|tar\.gz)$/i.test(f.Name) && !j.done.includes(f.Name + '|' + f.Size)).sort((a, b) => a.Name.localeCompare(b.Name));
  if (!todo.length) return list.length ? 'Up to date — no new Takeout export' : 'No Takeout export in your Google Drive yet';
  run.total = todo.reduce((a, f) => a + (f.Size || 0), 0); run.totalFiles = todo.length;
  let n = 0;
  for (const f of todo) {
    if (run.stop) break;
    const file = path.join(stage, f.Name), x = path.join(stage, 'x');
    const r = await rcTransfer(['copyto', `gdrive:Takeout/${f.Name}`, file], run);
    if (r.code) throw new Error(r.err || 'Download failed: ' + f.Name);
    if (run.stop) break;
    fs.rmSync(x, { recursive: true, force: true }); fs.mkdirSync(x, { recursive: true });
    const u = /\.zip$/i.test(f.Name) ? await runCmd('unzip', ['-o', '-q', file, '-x', '*.json', '-d', x], run)
      : await runCmd('tar', ['-xzf', file, '--exclude=*.json', '-C', x], run);
    if (u.code === -1 || u.code > 1) throw new Error('Could not unzip ' + f.Name + (u.err ? ': ' + u.err : ''));
    // Takeout/<"Google Photos" in your language>/<album>/files
    const tk = path.join(x, 'Takeout'); let src = fs.existsSync(tk) ? tk : x;
    if (src === tk) { const d = fs.readdirSync(tk).find(n => /photo|foto|照片|写真/i.test(n)) || fs.readdirSync(tk)[0]; if (d) src = path.join(tk, d); }
    const c = await runCmd('cp', ['-a', src + '/.', base + '/'], run);
    fs.rmSync(x, { recursive: true, force: true }); fs.rmSync(file, { force: true });
    if (c.code) throw new Error('Could not save photos: ' + c.err);
    j.done.push(f.Name + '|' + f.Size); n++; run.files = n; saveCfg();
  }
  try { fs.rmdirSync(stage); } catch {}
  return n ? `Imported ${n} Takeout file${n > 1 ? 's' : ''}` : 'Stopped';
}
// Dropped/uploaded Google Photos .zip (Takeout or photos.google.com "Download") → unpack next to it
async function importZip(v) {
  const { real } = vpath(v);
  if (!/\.(zip|tgz|tar\.gz)$/i.test(real)) throw new HttpErr(400, 'Not a .zip file');
  if (!fs.existsSync(real)) throw new HttpErr(404, 'File not found');
  const dir = path.dirname(real), x = path.join(dir, '.unzip-' + crypto.randomBytes(3).toString('hex'));
  fs.mkdirSync(x, { recursive: true });
  try {
    const u = /\.zip$/i.test(real) ? await runCmd('unzip', ['-o', '-q', real, '-x', '*.json', '-d', x]) : await runCmd('tar', ['-xzf', real, '--exclude=*.json', '-C', x]);
    if (u.code === -1 || u.code > 1) throw new HttpErr(400, 'Could not unzip: ' + (u.err || 'bad file'));
    // Takeout zip → album folders go into ".../Google Photos/"; a normal zip → its files stay in this folder
    const tk = path.join(x, 'Takeout'); let src = x, dest = dir;
    if (fs.existsSync(tk)) { const d = fs.readdirSync(tk).find(n => /photo|foto|照片|写真/i.test(n)); src = d ? path.join(tk, d) : tk; const gp = dir.split(path.sep).lastIndexOf('Google Photos'); if (gp > 0) dest = dir.split(path.sep).slice(0, gp + 1).join(path.sep); }
    const c = await runCmd('cp', ['-a', src + '/.', dest + '/']);
    if (c.code) throw new HttpErr(500, 'Could not save photos: ' + c.err);
    fs.rmSync(real, { force: true }); photoCache.at = 0;
    return { ok: true };
  } finally { fs.rmSync(x, { recursive: true, force: true }); }
}
setInterval(() => {
  const now = Date.now(), h = new Date().getHours();
  for (const j of cfg.cloudJobs) {
    if (j.schedule === 'manual' || running.has(j.id)) continue;
    const gap = now - ((j.last && j.last.at) || 0), day = 864e5;
    const due = j.schedule === 'weekly' ? gap > 7 * day - 3600e3 && (h >= (j.hour ?? 2) || gap > 8 * day)
      : gap > day - 3600e3 && (h >= (j.hour ?? 2) || gap > 2 * day);
    if (due) runJob(j.id).catch(() => {});
  }
}, 60000).unref();
const jobView = j => { const r = running.get(j.id); return { ...j, done: undefined, label: PROVIDERS[j.remote] ? PROVIDERS[j.remote].label : j.remote, running: r ? { bytes: r.bytes, total: r.total, files: r.files, totalFiles: r.totalFiles, speed: r.speed, item: r.item, started: r.started } : null }; };
async function cloudOp(b) {
  switch (b.action) {
    case 'status': {
      const v = await rc(['version'], { timeout: 10000 });
      const ver = (/rclone v([\d.]+)/.exec(v.out) || [])[1] || null;
      return { rclone: ver, icloud: ver ? ver.split('.').map(Number).reduce((a, n, i) => a + n * [10000, 100, 1][i], 0) >= 16900 : false,
        accounts: ver ? await remotes() : [], jobs: cfg.cloudJobs.map(jobView), drives: (await driveList()).map(d => d.name) };
    }
    case 'connectStart': return connectStart(b.id);
    case 'connectFinish': return connectFinish(b.id, b.url);
    case 'icloudStart': return icloudStart(b.id, b.appleId, b.password);
    case 'icloudCode': return icloudCode(b.id, b.code);
    case 'disconnect': {
      if (!PROVIDERS[b.id]) throw new HttpErr(400, 'Unknown account');
      if (PROVIDERS[b.id].via) throw new HttpErr(400, 'Google Photos uses your Google Drive connection — disconnect Google Drive instead');
      await rc(['config', 'delete', b.id], { timeout: 15000 });
      return { ok: true };
    }
    case 'browse': return browse(b.id, b.path);
    case 'importZip': return importZip(b.path);
    case 'jobSave': {
      const j = b.job || {};
      if (!PROVIDERS[j.remote]) throw new HttpErr(400, 'Choose an account');
      const items = PROVIDERS[j.remote].takeout ? [{ path: 'Takeout', dir: true }] : (Array.isArray(j.items) ? j.items : []).map(i => ({ path: String(i.path || '').replace(/^\/+|\/+$/g, ''), dir: !!i.dir })).filter(i => i.path || i.dir);
      if (!items.length) throw new HttpErr(400, 'Choose at least one folder or file');
      if (!(await driveList()).some(d => d.name === j.drive)) throw new HttpErr(400, 'Choose a destination drive');
      const job = { id: j.id || crypto.randomBytes(5).toString('hex'), name: String(j.name || PROVIDERS[j.remote].label + ' backup').slice(0, 60), remote: j.remote, items,
        drive: j.drive, schedule: ['daily', 'weekly', 'manual'].includes(j.schedule) ? j.schedule : 'daily', hour: Math.min(23, Math.max(0, Number(j.hour) || 2)) };
      const old = cfg.cloudJobs.findIndex(x => x.id === job.id);
      if (old >= 0) { job.last = cfg.cloudJobs[old].last; if (cfg.cloudJobs[old].remote === job.remote) job.done = cfg.cloudJobs[old].done; cfg.cloudJobs[old] = job; } else cfg.cloudJobs.push(job);
      saveCfg();
      if (b.runNow) runJob(job.id).catch(() => {});
      return { ok: true, id: job.id };
    }
    case 'jobDelete': { const r = running.get(b.id); if (r) { r.stop = true; try { r.proc.kill(); } catch {} } cfg.cloudJobs = cfg.cloudJobs.filter(x => x.id !== b.id); saveCfg(); return { ok: true }; }
    case 'jobRun': return runJob(b.id);
    case 'jobStop': { const r = running.get(b.id); if (r) { r.stop = true; try { r.proc.kill(); } catch {} } return { ok: true }; }
    default: throw new HttpErr(400, 'Unknown action');
  }
}

/* --------------------------------------- operations (LAN + Pryme Cloud) */
const NAS = require('./nas.js')({ cfg, ROOT, STATE_DIR, VERSION, HttpErr, hashPass, safeEq, saveCfg, run, driveList, diskHealth, stats, readTemp, netInfo, dropSessions, TRASH });
const ADMIN_OPS = new Set(['input', 'power', 'snap', 'screenStatus', 'cloud']);
const OPS = {
  async mkdir(b, U, ip) {
    const { v, real } = vpath(b.path);
    if (real === ROOT) throw new HttpErr(400, 'Open a drive first');
    NAS.need(U, v, 'write');
    await fsp.mkdir(path.join(real, cleanName(b.name)));
    NAS.act(U, ip, 'mkdir', (v === '/' ? '' : v) + '/' + b.name);
    return { ok: true };
  },
  async rename(b, U, ip) {
    const { v, real } = vpath(b.path);
    if (v.split('/').length <= 2) throw new HttpErr(400, 'Drives cannot be renamed here');
    if (!NAS.canWriteParent(U, v)) throw new HttpErr(403, 'You cannot rename this');
    const to = path.join(path.dirname(real), cleanName(b.newName));
    if (fs.existsSync(to)) throw new HttpErr(409, 'A file with that name already exists');
    await fsp.rename(real, to);
    NAS.tagsMove(v, path.posix.join(path.posix.dirname(v), b.newName));
    NAS.act(U, ip, 'rename', v + ' → ' + b.newName);
    return { ok: true };
  },
  async delete(b, U, ip) {
    const paths = Array.isArray(b.paths) ? b.paths : [];
    for (const x of paths) {
      const { v, real } = vpath(x);
      if (v.split('/').length <= 2) throw new HttpErr(400, 'Drives cannot be deleted');
      if (!NAS.canWriteParent(U, v)) throw new HttpErr(403, 'You cannot delete ' + path.posix.basename(v));
      NAS.act(U, ip, 'delete', v + (b.permanent ? ' (forever)' : ' (to Trash)'));
      if (b.permanent) await fsp.rm(real, { recursive: true, force: true });
      else await moveToTrash(v);
    }
    photoCache.at = 0;
    return { ok: true, deleted: paths.length, trash: !b.permanent };
  },
  health: () => health(),
  trash: async (b, U) => { const items = (await trashItems()).filter(i => NAS.canWriteParent(U, i.from)); return { items, size: items.reduce((a, i) => a + (i.size || 0), 0) }; },
  async trashRestore(b, U, ip) {
    const mine = new Set((await OPS.trash({}, U)).items.map(i => i.id));
    const ids = (Array.isArray(b.ids) ? b.ids : []).filter(i => mine.has(i));
    NAS.act(U, ip, 'trash-restore', ids.length + ' item(s)');
    return trashRestore(ids);
  },
  async trashEmpty(b, U, ip) {
    const mine = (await OPS.trash({}, U)).items.map(i => i.id);
    const ids = Array.isArray(b.ids) ? b.ids.filter(i => mine.includes(i)) : U.admin ? null : mine;
    NAS.act(U, ip, 'trash-empty', ids ? ids.length + ' item(s)' : 'everything');
    return trashEmpty(ids);
  },
  photos: (b, U) => photos(b, U),
  pull: (b, U, ip) => pullPiece(b, U, ip),
  push: (b, U) => pushFile(b, U),
  cloud: b => cloudOp(b || {}),
  sys: (b, U, ip) => NAS.sysOp(b || {}, U, ip),
  // Pryme Cloud asks the server to check a username/password (users made in User & Group can sign in there too)
  async auth(b, U, ip) {
    const LU = NAS.checkLogin(b.username, b.password);
    if (!LU) { NAS.loginFailed(b.ip, b.username, 'Pryme Cloud'); throw new HttpErr(401, 'Wrong username or password'); }
    if (NAS.needs2fa(LU) && !b.code) throw new HttpErr(401, '2FA:Enter the 6-digit code from your authenticator app');
    if (!NAS.check2fa(LU, b.code)) { NAS.loginFailed(b.ip, b.username, 'Pryme Cloud (wrong 2-step code)'); throw new HttpErr(401, '2FA:That code is not right — try the newest one'); }
    NAS.loginOk(LU, b.ip, 'Pryme Cloud');
    return { name: LU.name, admin: !!LU.admin };
  },
  // owner signs in on Pryme Cloud with the Render password; if two-step login is on, the server checks the code
  async check2fa(b) {
    const LU = NAS.findUser(b.username); if (!LU || !NAS.needs2fa(LU)) return { ok: true };
    if (!b.code) throw new HttpErr(401, '2FA:Enter the 6-digit code from your authenticator app');
    if (!NAS.check2fa(LU, b.code)) throw new HttpErr(401, '2FA:That code is not right — try the newest one');
    return { ok: true };
  },
  async input(b) {
    const evs = Array.isArray(b.events) ? b.events : [];
    const job = inputChain.then(() => runInput(evs));
    inputChain = job.catch(() => {});
    await job;
    return { ok: true };
  },
  stats: () => stats(),
  list: (b, U) => list(new URLSearchParams({ path: b.path || '/' }), U),
  screenStatus: async () => ({ running: !!screen.proc, error: screen.error, hasFrame: !!screen.last, mode: hasX() ? 'desktop' : 'console', control: hasX() && hasXdotool !== false }),
  // one JPEG frame for the low-bandwidth cloud preview
  async snap() {
    startScreen(); stopScreenSoon(8000);
    const t0 = Date.now(), had = screen.last;
    while (Date.now() - t0 < 4000 && (!screen.last || (screen.last === had && Date.now() - t0 < 300))) await sleep(100);
    if (!screen.last) throw new HttpErr(503, screen.error || 'Screen not ready yet');
    return { jpeg: screen.last.toString('base64') };
  },
  async power(b) { const action = b.action === 'restart' ? 'restart' : 'shutdown'; setTimeout(() => doPower(action), 300); return { ok: true, action }; },
};
async function doPower(action) {
  powerState.action = action; powerState.at = Date.now();
  if (action === 'shutdown') await plugDelayedOff(45);
  await cloudPost('/agent/bye', { action }, 2000).catch(() => {}); // lets Pryme Cloud cut a Tuya plug afterwards
  power(action);
}

/* ------------------------------------------- Pryme Cloud link (Render) */
// The agent calls OUT to Render (no port forwarding / router setup needed).
const https = require('https');
function cloudPost(p, body, timeout) {
  return new Promise((ok, bad) => {
    if (!cfg.cloudUrl || !cfg.cloudKey) return bad(new Error('cloud off'));
    let u; try { u = new URL(p, cfg.cloudUrl); } catch (e) { return bad(e); }
    const data = Buffer.from(JSON.stringify(body || {}));
    const r = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', timeout,
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, 'x-agent-key': cfg.cloudKey } }, res => {
      const ch = []; res.on('data', d => ch.push(d));
      res.on('end', () => { let d = {}; try { d = JSON.parse(Buffer.concat(ch).toString()); } catch {} res.statusCode < 300 ? ok(d) : bad(new Error(d.error || 'cloud ' + res.statusCode)); });
    });
    r.on('timeout', () => r.destroy(new Error('cloud timeout'))); r.on('error', bad);
    r.end(data);
  });
}
function agentStatus() {
  const n = netInfo(), wp = cfg.webPort === undefined ? 80 : cfg.webPort;
  const host = n ? n.ip : '';
  const bcast = n ? bcastAddr(n.ip, n.netmask) : null;
  return { id: cfg.id, name: cfg.name, version: VERSION, ip: host, mac: n && n.mac, bcast, desktop: hasX(),
    lanUrl: host ? `http://${host}${wp === 80 ? '' : ':' + (wp || cfg.port)}` : null,
    mdnsUrl: `http://${os.hostname()}.local${wp === 80 ? '' : ':' + (wp || cfg.port)}`,
    phase: powerState.action && Date.now() - powerState.at < 120000 ? (powerState.action === 'restart' ? 'restarting' : 'shutting-down') : 'online' };
}
/* Big transfers through Pryme Cloud (away from home — no Fast mode needed).
   Uploads arrive in 8 MB pieces: the cloud holds one piece, the server fetches it and writes it in place.
   Downloads, photos and thumbnails: the server streams the file up to the cloud, which passes it straight on. */
function cloudGetBlob(id) {
  return new Promise((ok, bad) => {
    const u = new URL('/agent/blob?id=' + encodeURIComponent(id), cfg.cloudUrl);
    const r = (u.protocol === 'https:' ? https : http).request(u, { method: 'GET', timeout: 120000, headers: { 'x-agent-key': cfg.cloudKey } }, res => {
      const ch = []; res.on('data', d => ch.push(d));
      res.on('end', () => (res.statusCode === 200 ? ok(Buffer.concat(ch)) : bad(new HttpErr(502, 'A piece got lost on the way — try again'))));
    });
    r.on('timeout', () => r.destroy(new Error('cloud timeout'))); r.on('error', bad); r.end();
  });
}
async function pullPiece(b, U, ip) {
  const { v: uv, real: dir } = vpath(b.path);
  if (dir === ROOT) throw new HttpErr(400, 'Open a drive first, then upload');
  NAS.need(U, uv, 'write');
  const parts = String(b.name || '').split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.some(s => s === '.' || s === '..')) throw new HttpErr(400, 'Invalid name');
  const target = path.join(dir, ...parts);
  if (!target.startsWith(ROOT + path.sep)) throw new HttpErr(400, 'Bad path');
  const off = Math.max(0, Number(b.off) || 0), total = Math.max(0, Number(b.total) || 0);
  if (off === 0) await NAS.quotaCheck(U, uv, total);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tmp = path.join(path.dirname(target), '.' + path.basename(target) + '.pryme-part');
  const buf = await cloudGetBlob(b.id);
  if (buf.length !== Number(b.len)) throw new HttpErr(502, 'A piece got lost on the way — try again');
  if (off > 0) { const st = await fsp.stat(tmp).catch(() => null); if (!st || st.size < off) throw new HttpErr(409, 'Upload was interrupted — start it again'); }
  const fh = await fsp.open(tmp, off === 0 ? 'w' : 'r+');
  const last = off + buf.length >= total;
  try { if (buf.length) await fh.write(buf, 0, buf.length, off); if (last) { await fh.truncate(total); await fh.sync(); } } finally { await fh.close(); }
  if (!last) return { ok: true, next: off + buf.length };
  await fsp.rename(tmp, target);
  photoCache.at = 0;
  NAS.act(U, ip, 'upload', (uv === '/' ? '' : uv) + '/' + parts.join('/') + ' (' + total + ' bytes, via Pryme Cloud)');
  return { ok: true, done: true };
}
function cloudPushRes(id) {
  const { PassThrough } = require('stream');
  const pt = new PassThrough({ highWaterMark: 1 << 20 });
  pt.headersSent = false;
  pt.setHeader = () => {};
  pt.writeHead = (code, h = {}) => {
    pt.headersSent = true;
    const u = new URL('/agent/push?id=' + encodeURIComponent(id), cfg.cloudUrl);
    const r = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST',
      headers: { 'x-agent-key': cfg.cloudKey, 'x-status': String(code), 'x-head': Buffer.from(JSON.stringify(h)).toString('base64'), 'Content-Type': 'application/octet-stream' } }, resp => resp.resume());
    r.on('error', () => pt.destroy());
    pt.on('error', () => r.destroy());
    pt.pipe(r);
    return pt;
  };
  return pt;
}
async function pushFile(b, U) {
  const q = new URLSearchParams(String(b.query || '').replace(/^\?/, ''));
  const fakeReq = { method: b.head ? 'HEAD' : 'GET', headers: b.range ? { range: String(b.range) } : {} };
  const res = cloudPushRes(b.id);
  if (b.kind === 'thumb') await thumb(fakeReq, res, q, U); else await download(fakeReq, res, q, U);
  return { ok: true };
}
let cloudState = { ok: false, error: null };
async function runCloudCmd(c) {
  let reply;
  try {
    if (!OPS[c.op]) throw new HttpErr(400, 'Unknown op');
    let U = null;
    if (c.op !== 'auth' && c.op !== 'check2fa') {
      U = c.user ? NAS.findUser(c.user) : NAS.owner();
      if (!U || U.disabled) throw new HttpErr(401, 'This account is disabled');
      if (ADMIN_OPS.has(c.op) && !U.admin) throw new HttpErr(403, 'Only administrators can do this');
      NAS.touch('cloud:' + U.name, U, c.ip, 'Pryme Cloud', c.ua);
    }
    reply = { id: c.id, ok: true, data: await OPS[c.op](c.args || {}, U, c.ip) };
  }
  catch (e) { reply = { id: c.id, ok: false, error: e.message, code: typeof e.code === 'number' ? e.code : 500 }; }
  cloudPost('/agent/reply', reply, 20000).catch(() => {});
}
async function cloudLoop() {
  if (!cfg.cloudUrl || !cfg.cloudKey) return;
  console.log('Pryme Cloud link →', cfg.cloudUrl);
  for (;;) {
    try {
      const r = await cloudPost('/agent/poll', { status: agentStatus() }, 90000); // first call may wait ~1 min while Render wakes up
      if (!cloudState.ok) console.log('Pryme Cloud: connected');
      cloudState = { ok: true, error: null };
      for (const c of r.cmds || []) runCloudCmd(c);
    } catch (e) {
      if (cloudState.ok || cloudState.error !== e.message) console.warn('Pryme Cloud:', e.message);
      cloudState = { ok: false, error: e.message };
      await sleep(5000);
    }
  }
}
setTimeout(cloudLoop, 1000);

/* ----------------------------------------------------------------- server */
let pairFails = 0;
const handler = async (req, res) => {
  const u = new URL(req.url, 'http://x'), q = u.searchParams, p = u.pathname, M = req.method;
  const ip = clientIp(req);
  try {
    if (NAS.ipBlocked(ip)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Blocked by Pryme (IP Blocking)'); }
    if (p === '/api/ping') return json(res, 200, { ok: true, id: cfg.id, name: cfg.name, v: VERSION, uptime: os.uptime() });
    // PC Backup setup script for Windows - the server address is filled in from the address the PC used
    if (p === '/pc-backup.ps1') {
      const host = String(req.headers.host || '').replace(/[^\w.\-:\[\]]/g, '');
      return fs.readFile(path.join(PUB, 'pc-backup.ps1'), 'utf8', (e, t) => {
        if (e) return json(res, 404, { error: 'Not found' });
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(t.replace(/__PRYME_HOST__/g, host));
      });
    }
    if (!p.startsWith('/api/') && !p.startsWith('/local/')) return serveStatic(res, p);
    if (p.startsWith('/local/')) return await localRoute(req, res, p, M);

    if (p === '/api/pair' && M === 'POST') {
      const b = await readBody(req);
      if (pairFails > 20) await sleep(5000);
      const PU = NAS.checkLogin(b.username, b.password);
      if (PU && PU.admin) {
        pairFails = 0; NAS.loginOk(PU, ip, 'Pryme PC app');
        const n = netInfo();
        return json(res, 200, { ok: true, apiKey: cfg.apiKey, id: cfg.id, name: cfg.name, mac: n && n.mac, ip: n && n.ip, port: cfg.port });
      }
      pairFails++; NAS.loginFailed(ip, b.username, 'Pryme PC app'); await sleep(800);
      throw new HttpErr(401, 'Wrong username or password');
    }

    let U = null;
    if (req.headers['x-pryme-key'] && safeEq(req.headers['x-pryme-key'], cfg.apiKey)) U = NAS.owner();
    else { const sg = sessionGet(req); if (sg) { U = sg.U; NAS.touch(sg.h, U, ip, 'web', req.headers['user-agent']); } }
    if (!U) {
      if (req.headers['x-pryme-key']) throw new HttpErr(401, 'Not linked — please link this PC again');
      return json(res, 401, { error: 'Please sign in', login: true });
    }
    const admin = () => { if (!U.admin) throw new HttpErr(403, 'Only administrators can do this'); };

    if (p === '/api/stats') return json(res, 200, await stats());
    if (p === '/api/health') return json(res, 200, await health());
    if (p === '/api/trash') return json(res, 200, await OPS.trash({}, U));
    if (p === '/api/photos') return json(res, 200, await photos({ path: q.get('path') || '/' }, U));
    if (p === '/api/thumb') return await thumb(req, res, q, U);
    if (p === '/api/list') return json(res, 200, await list(q, U));
    if (p === '/api/walk') return json(res, 200, await walk(q, U));
    if (p === '/api/download' && (M === 'GET' || M === 'HEAD')) return await download(req, res, q, U);
    if (p === '/api/upload' && M === 'PUT') return await upload(req, res, q, U, ip);
    if (p.startsWith('/api/screen')) admin();
    if (p === '/api/screen') return streamScreen(req, res);
    if (p === '/api/screen/snap') {
      if (!screen.last) throw new HttpErr(404, 'No frame yet');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Disposition': 'attachment; filename="pryme-screen.jpg"' });
      return res.end(screen.last);
    }
    if (p === '/api/screen/status') return json(res, 200, { running: !!screen.proc, error: screen.error, hasFrame: !!screen.last, mode: hasX() ? 'desktop' : 'console', control: hasX() && hasXdotool !== false });

    if (M === 'POST') {
      const b = await readBody(req);
      if (p === '/api/sys') return json(res, 200, await NAS.sysOp(b, U, ip));
      if (p === '/api/cloud') { admin(); return json(res, 200, await cloudOp(b)); }
      const op = { '/api/mkdir': 'mkdir', '/api/rename': 'rename', '/api/delete': 'delete', '/api/input': 'input', '/api/trash/restore': 'trashRestore', '/api/trash/empty': 'trashEmpty' }[p];
      if (op && ADMIN_OPS.has(op)) admin();
      if (op) return json(res, 200, await OPS[op](b, U, ip));
      if (p === '/api/power') {
        admin(); NAS.act(U, ip, 'power', b.action === 'restart' ? 'restart' : 'shut down');
        const action = b.action === 'restart' ? 'restart' : 'shutdown';
        json(res, 200, { ok: true, action });
        return doPower(action);
      }
    }
    throw new HttpErr(404, 'Not found');
  } catch (e) {
    const map = { ENOENT: 404, EEXIST: 409, EACCES: 403, EPERM: 403, ENOTDIR: 400, EISDIR: 400, ENOSPC: 507, EROFS: 403 };
    const code = typeof e.code === 'number' ? e.code : map[e.code] || 500;
    const msg = e.code === 'ENOSPC' ? 'Drive is full' : e.code === 'EEXIST' ? 'Already exists' : e.code === 'ENOENT' ? 'Not found' : e.message;
    if (!res.headersSent) json(res, code >= 400 && code < 600 ? code : 500, { error: msg });
    else res.destroy();
  }
};
function startHttp(port, required) {
  const s = http.createServer(handler);
  s.keepAliveTimeout = 65000;
  s.requestTimeout = 0; // allow huge uploads
  s.on('error', e => { if (required) throw e; console.warn(`Port ${port} not available (${e.code}) — use :${cfg.port}`); });
  s.listen(port, '0.0.0.0', () => {
    const n = netInfo();
    console.log(`Pryme Server Agent v${VERSION} → http://${n ? n.ip : '0.0.0.0'}${port === 80 ? '' : ':' + port}  storage=${ROOT}${DRY ? '  [DRY RUN]' : ''}`);
  });
}
startHttp(cfg.port, true);
// Port 80 too, so laptops/phones can just type the IP (or pryme-server.local)
const webPort = cfg.webPort === undefined ? 80 : cfg.webPort;
if (webPort && webPort !== cfg.port) startHttp(webPort, false);
// HTTPS on port 443 when a certificate exists (made by nas-plus-3.sh): https://<server-ip>
(function startHttps() {
  const dir = '/etc/pryme/tls', key = path.join(dir, 'key.pem'), crt = path.join(dir, 'cert.pem');
  if (!fs.existsSync(key) || !fs.existsSync(crt)) return;
  try {
    const s = require('https').createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(crt) }, handler);
    s.keepAliveTimeout = 65000; s.requestTimeout = 0;
    s.on('error', e => console.warn(`HTTPS port 443 not available (${e.code})`));
    s.listen(cfg.httpsPort || 443, '0.0.0.0', () => console.log('HTTPS on :' + (cfg.httpsPort || 443)));
  } catch (e) { console.warn('HTTPS off: ' + e.message); }
})();
