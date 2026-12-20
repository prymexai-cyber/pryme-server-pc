#!/usr/bin/env node
/*
 * Pryme Cloud — runs free on Render. Zero dependencies.
 * An always-on HTTPS page so you can reach your server from any laptop / phone, even when the server is OFF:
 *  - Login (PRYME_USERNAME / PRYME_PASSWORD)
 *  - Power ON via a smart plug's cloud (Tuya / Smart Life, Shelly Cloud) or a home-WiFi plug link
 *  - Shut down / restart, stats, file browse/rename/delete, low-bandwidth live view + mouse/keyboard,
 *    relayed to the server agent (the agent connects OUT to here — no router setup)
 *  - Big file transfers are NOT relayed (Render bandwidth is small) → "Fast mode" opens the server directly on home Wi-Fi
 */
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VERSION = '3.2.0';
const E = process.env;
const PORT = Number(E.PORT) || 10000;
const USER = E.PRYME_USERNAME || '';
const PASS = E.PRYME_PASSWORD || '';
const AGENT_KEY = E.PRYME_AGENT_KEY || '';
const WEB = path.resolve(E.PRYME_WEB_DIR || path.join(__dirname, '..', 'web'));
if (!USER || PASS.length < 6 || AGENT_KEY.length < 16) console.warn('⚠️  Set PRYME_USERNAME, PRYME_PASSWORD (min 6) and PRYME_AGENT_KEY in Render → Environment.');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const safeEq = (a, b) => { const A = Buffer.from(String(a)), B = Buffer.from(String(b)); return A.length === B.length && crypto.timingSafeEqual(A, B); };
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
function json(res, code, obj, headers = {}) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store', ...headers });
  res.end(b);
}
function readBody(req, limit = 1e6) {
  return new Promise((ok, bad) => {
    const ch = []; let n = 0;
    req.on('data', d => { n += d.length; if (n > limit) { bad(Object.assign(new Error('Too large'), { code: 413 })); req.destroy(); } else ch.push(d); });
    req.on('end', () => { try { ok(ch.length ? JSON.parse(Buffer.concat(ch).toString()) : {}); } catch { bad(Object.assign(new Error('Bad JSON'), { code: 400 })); } });
    req.on('error', bad);
  });
}

/* ---------------- sessions + login protection ---------------- */
// Sessions are signed (HMAC) so they survive Render restarts.
const SECRET = sha('pryme|' + AGENT_KEY + '|' + PASS);
// kind: o = owner (Render login) · a = administrator · u = user (accounts made in Control Panel → User & Group)
function makeToken(name, kind) {
  const exp = Date.now() + 30 * 864e5;
  const p = `${exp}.${crypto.randomBytes(8).toString('hex')}.${Buffer.from(String(name || USER)).toString('hex')}.${kind || 'o'}`;
  return p + '.' + crypto.createHmac('sha256', SECRET).update(p).digest('hex');
}
function tokenOk(t) {
  let m = /^(\d+)\.([0-9a-f]+)\.([0-9a-f]{64})$/.exec(t || '');
  if (m) return Number(m[1]) > Date.now() && safeEq(m[3], crypto.createHmac('sha256', SECRET).update(`${m[1]}.${m[2]}`).digest('hex')) ? { name: USER, admin: true, owner: true } : null;
  m = /^(\d+)\.([0-9a-f]+)\.([0-9a-f]{2,128})\.([oau])\.([0-9a-f]{64})$/.exec(t || '');
  if (!m || Number(m[1]) <= Date.now()) return null;
  if (!safeEq(m[5], crypto.createHmac('sha256', SECRET).update(`${m[1]}.${m[2]}.${m[3]}.${m[4]}`).digest('hex'))) return null;
  return { name: Buffer.from(m[3], 'hex').toString(), admin: m[4] !== 'u', owner: m[4] === 'o' };
}
const cookies = req => Object.fromEntries(String(req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(x => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const authed = req => tokenOk(cookies(req).pryme_cloud);
const cookieFor = (name, kind) => `pryme_cloud=${makeToken(name, kind)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${30 * 86400}`;
const fails = new Map();
// same public address (IPv4) or same /64 (IPv6) = same home network
function sameNet(a, b) {
  a = String(a || '').replace(/^::ffff:/, ''); b = String(b || '').replace(/^::ffff:/, '');
  if (!a || !b) return false;
  if (a.includes(':') && b.includes(':')) return a.split(':').slice(0, 4).join(':') === b.split(':').slice(0, 4).join(':');
  return a === b;
}
const ipOf = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
function blocked(ip) { const f = fails.get(ip); return f && f.n >= 8 && Date.now() - f.t < 15 * 60e3; }

/* ---------------- agent link (long-poll) ---------------- */
const agent = { last: 0, info: null, waiting: null, queue: [], pending: new Map() };
const online = () => Date.now() - agent.last < 40000 || !!agent.waiting;
// relayed transfers (see /api/upload, /api/download and /agent/blob, /agent/push)
const blobs = new Map(), pipes = new Map();
const PIECE_MAX = 16 * 1024 * 1024 + 1024;
const PASS_HEAD = new Set(['content-type', 'content-length', 'content-disposition', 'content-range', 'accept-ranges', 'last-modified', 'cache-control']);
function readRaw(req, limit) {
  return new Promise((ok, bad) => {
    const ch = []; let n = 0;
    req.on('data', d => { n += d.length; if (n > limit) { bad(Object.assign(new Error('Piece too big'), { code: 413 })); req.destroy(); } else ch.push(d); });
    req.on('end', () => ok(Buffer.concat(ch))); req.on('error', bad);
  });
}
function flush() {
  if (!agent.waiting || !agent.queue.length) return;
  const { res, timer } = agent.waiting; agent.waiting = null; clearTimeout(timer);
  json(res, 200, { cmds: agent.queue.splice(0) });
}
function rpc(op, args = {}, timeout = 20000, who = null, req = null) {
  if (!online()) return Promise.reject(Object.assign(new Error('Server is offline'), { code: 503 }));
  return new Promise((ok, bad) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => { agent.pending.delete(id); bad(Object.assign(new Error('Server did not answer'), { code: 504 })); }, timeout);
    agent.pending.set(id, { ok, bad, timer });
    const cmd = { id, op, args };
    if (who && !who.owner) cmd.user = who.name; // the owner (Render login) = the server's owner account
    if (req) { cmd.ip = ipOf(req); cmd.ua = String(req.headers['user-agent'] || '').slice(0, 160); }
    agent.queue.push(cmd); flush();
  });
}

/* ---------------- Pryme Waker (an always-on device at home sends Wake-on-LAN) ---------------- */
const waker = { last: 0, name: null, waiting: null, queue: [], mac: null };
const wakerOnline = () => Date.now() - waker.last < 45000 || !!waker.waiting;
const wakerToken = () => crypto.createHmac('sha256', SECRET).update('pryme-waker').digest('hex');
const knownMac = () => (agent.info && agent.info.mac) || E.SERVER_MAC || waker.mac || null;
function wakerFlush() {
  if (!waker.waiting || !waker.queue.length) return;
  const { res, timer } = waker.waiting; waker.waiting = null; clearTimeout(timer);
  json(res, 200, { cmds: waker.queue.splice(0), mac: knownMac() });
}
function wakeViaWaker() { waker.queue = [{ op: 'wake', mac: knownMac(), bcast: agent.info && agent.info.bcast }]; wakerFlush(); }

/* ---------------- power state ---------------- */
const st = { wakeAt: 0, cmd: null, cmdAt: 0, sawOffline: false, cutTimer: null };
function phase() {
  const on = online(), now = Date.now();
  if (st.cmd) {
    if (!on) st.sawOffline = true;
    if (on && !st.sawOffline && now - st.cmdAt < 120000) return st.cmd === 'restart' ? 'restarting' : 'shutting-down';
    if (!on && st.cmd === 'restart' && now - st.cmdAt < 240000) return 'restarting';
    if (!on && st.cmd === 'shutdown' && st.sawOffline) scheduleCut();
    st.cmd = null;
  }
  if (on) { st.wakeAt = 0; const ap = agent.info && agent.info.phase; return ap && ap !== 'online' ? ap : 'online'; }
  if (st.wakeAt && now - st.wakeAt < 180000) return 'booting';
  return 'offline';
}
setInterval(phase, 1000);

/* ---------------- smart plug (cloud) ----------------
 * PLUG_TYPE = tuya | shelly-cloud | webhook | local-url | none
 *  tuya:         TUYA_ENDPOINT (e.g. https://openapi.tuyaeu.com), TUYA_CLIENT_ID, TUYA_SECRET, TUYA_DEVICE_ID, [TUYA_SWITCH_CODE=switch_1]
 *  shelly-cloud: SHELLY_SERVER (e.g. https://shelly-123-eu.shelly.cloud), SHELLY_AUTH_KEY, SHELLY_DEVICE_ID
 *  webhook:      PLUG_ON_URL, PLUG_OFF_URL   (called from Render)
 *  local-url:    PLUG_ON_URL (opened in your browser — works only on home Wi-Fi, e.g. a Shelly/Tasmota link)
 * PLUG_CUT_AFTER_SHUTDOWN=1  → switch the plug OFF ~40 s after the server has shut down
 */
const PT = (E.PLUG_TYPE || 'none').toLowerCase();
function hreq(url, { method = 'GET', headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((ok, bad) => {
    const u = new URL(url);
    const r = (u.protocol === 'https:' ? https : http).request(u, { method, headers, timeout }, res => {
      const ch = []; res.on('data', d => ch.push(d));
      res.on('end', () => { const t = Buffer.concat(ch).toString(); let d = t; try { d = JSON.parse(t); } catch {} ok({ status: res.statusCode, data: d }); });
    });
    r.on('timeout', () => r.destroy(new Error('Smart plug cloud timeout'))); r.on('error', bad);
    r.end(body);
  });
}
// Tuya OpenAPI signing (HMAC-SHA256, see developer.tuya.com "Sign requests")
let tuyaToken = { v: '', exp: 0 };
function tuyaHeaders(method, p, body, token) {
  const t = String(Date.now()), nonce = '';
  const strToSign = [method, sha(body || ''), '', p].join('\n');
  const sign = crypto.createHmac('sha256', E.TUYA_SECRET).update(E.TUYA_CLIENT_ID + (token || '') + t + nonce + strToSign).digest('hex').toUpperCase();
  const h = { client_id: E.TUYA_CLIENT_ID, sign, t, sign_method: 'HMAC-SHA256' };
  if (token) h.access_token = token;
  if (body) h['Content-Type'] = 'application/json';
  return h;
}
async function tuyaCall(method, p, bodyObj) {
  const base = (E.TUYA_ENDPOINT || 'https://openapi.tuyaeu.com').replace(/\/+$/, '');
  if (!E.TUYA_CLIENT_ID || !E.TUYA_SECRET || !E.TUYA_DEVICE_ID) throw new Error('Tuya settings missing in Render');
  if (!tuyaToken.v || Date.now() > tuyaToken.exp) {
    const tp = '/v1.0/token?grant_type=1';
    const r = await hreq(base + tp, { headers: tuyaHeaders('GET', tp, '', '') });
    if (!r.data || !r.data.success) throw new Error('Tuya login failed: ' + ((r.data && r.data.msg) || r.status));
    tuyaToken = { v: r.data.result.access_token, exp: Date.now() + (r.data.result.expire_time - 120) * 1000 };
  }
  const body = bodyObj ? JSON.stringify(bodyObj) : '';
  const r = await hreq(base + p, { method, body: body || null, headers: tuyaHeaders(method, p, body, tuyaToken.v) });
  if (!r.data || !r.data.success) { if (r.data && /token/i.test(r.data.msg || '')) tuyaToken.v = ''; throw new Error('Tuya: ' + ((r.data && r.data.msg) || r.status)); }
  return r.data.result;
}
async function plug(on) {
  switch (PT) {
    case 'tuya':
      await tuyaCall('POST', `/v1.0/iot-03/devices/${encodeURIComponent(E.TUYA_DEVICE_ID)}/commands`,
        { commands: [{ code: E.TUYA_SWITCH_CODE || 'switch_1', value: !!on }] });
      return 'cloud';
    case 'shelly-cloud': {
      const base = String(E.SHELLY_SERVER || '').replace(/\/+$/, '');
      if (!base || !E.SHELLY_AUTH_KEY || !E.SHELLY_DEVICE_ID) throw new Error('Shelly Cloud settings missing in Render');
      const body = new URLSearchParams({ id: E.SHELLY_DEVICE_ID, auth_key: E.SHELLY_AUTH_KEY, channel: '0', turn: on ? 'on' : 'off' }).toString();
      const r = await hreq(base + '/device/relay/control', { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (!r.data || r.data.isok === false || r.status >= 400) throw new Error('Shelly Cloud: ' + JSON.stringify(r.data && r.data.errors || r.status));
      return 'cloud';
    }
    case 'webhook': {
      const u = on ? E.PLUG_ON_URL : E.PLUG_OFF_URL;
      if (!u) throw new Error('PLUG_ON_URL / PLUG_OFF_URL missing in Render');
      const r = await hreq(u, { method: E.PLUG_WEBHOOK_METHOD || 'GET' }); if (r.status >= 400) throw new Error('Webhook ' + r.status);
      return 'cloud';
    }
    case 'local-url': return on ? 'browser' : 'none';
    default: return 'none';
  }
}
function scheduleCut() {
  if (E.PLUG_CUT_AFTER_SHUTDOWN !== '1' || !['tuya', 'shelly-cloud', 'webhook'].includes(PT)) return;
  clearTimeout(st.cutTimer);
  st.cutTimer = setTimeout(() => { if (!online() && !st.wakeAt) plug(false).then(() => console.log('Plug OFF after shutdown'), e => console.warn(e.message)); }, 40000);
}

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

/* ---------------- static ---------------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
function serveStatic(res, p) {
  if (p === '/') p = '/index.html';
  const f = path.join(WEB, path.posix.normalize(p));
  if (!f.startsWith(WEB + path.sep)) return json(res, 400, { error: 'Bad path' });
  fs.readFile(f, (e, b) => {
    if (e) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY' });
    res.end(b);
  });
}

/* ---------------- HTTP ---------------- */
const SEC = { 'Strict-Transport-Security': 'max-age=31536000' };
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname, M = req.method;
  try {
    if (p === '/healthz') return json(res, 200, { ok: true });

    /* Pryme Waker */
    if (p === '/waker.ps1' || p === '/waker.js') {
      fs.readFile(path.join(__dirname, 'waker', p.slice(1)), 'utf8', (e, t) => {
        if (e) return json(res, 404, { error: 'Not found' });
        const host = 'https://' + String(req.headers['x-forwarded-host'] || req.headers.host || '').replace(/[^\w.:-]/g, '');
        const body = Buffer.from(t.split('__PRYME_URL__').join(host));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="pryme-${p.slice(1)}"`, 'Content-Length': body.length, 'Cache-Control': 'no-store' });
        res.end(body);
      });
      return;
    }
    if (p === '/waker/pair' && M === 'POST') {
      const ip = ipOf(req);
      if (blocked(ip)) return json(res, 429, { error: 'Too many tries. Wait 15 minutes.' });
      const b = await readBody(req);
      if (USER && PASS && safeEq(b.username || '', USER) && safeEq(b.password || '', PASS)) { fails.delete(ip); waker.name = String(b.name || 'Waker').slice(0, 40); return json(res, 200, { ok: true, token: wakerToken(), mac: knownMac() }); }
      const f = fails.get(ip) || { n: 0, t: Date.now() }; f.n++; f.t = Date.now(); fails.set(ip, f);
      await sleep(900); return json(res, 401, { error: 'Wrong username or password' });
    }
    if (p === '/waker/poll' && M === 'POST') {
      if (!safeEq(req.headers['x-waker-token'] || '', wakerToken())) return json(res, 401, { error: 'Not paired — run the waker setup again' });
      const b = await readBody(req);
      waker.last = Date.now(); waker.name = String(b.name || waker.name || 'Waker').slice(0, 40);
      if (b.mac && /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(b.mac)) waker.mac = b.mac;
      if (waker.waiting) { const w = waker.waiting; waker.waiting = null; clearTimeout(w.timer); json(w.res, 200, { cmds: [], mac: knownMac() }); }
      if (waker.queue.length) return json(res, 200, { cmds: waker.queue.splice(0), mac: knownMac() });
      const timer = setTimeout(() => { if (waker.waiting && waker.waiting.res === res) { waker.waiting = null; waker.last = Date.now(); json(res, 200, { cmds: [], mac: knownMac() }); } }, 25000);
      waker.waiting = { res, timer };
      res.on('close', () => { if (waker.waiting && waker.waiting.res === res) { clearTimeout(timer); waker.waiting = null; } });
      return;
    }

    /* agent side */
    if (p.startsWith('/agent/')) {
      if (!AGENT_KEY || !safeEq(req.headers['x-agent-key'] || '', AGENT_KEY)) return json(res, 401, { error: 'Bad agent key' });
      // relayed transfers: the server fetches an uploaded piece / streams a download back up
      if (p === '/agent/blob' && M === 'GET') {
        const id = u.searchParams.get('id'), blob = blobs.get(id);
        if (!blob) return json(res, 404, { error: 'Gone' });
        blobs.delete(id);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': blob.length });
        return res.end(blob);
      }
      if (p === '/agent/push' && M === 'POST') {
        const id = u.searchParams.get('id'), w = pipes.get(id);
        if (!w) { req.resume(); return json(res, 404, { error: 'Gone' }); }
        pipes.delete(id); clearTimeout(w.timer);
        let head = {}; try { head = JSON.parse(Buffer.from(String(req.headers['x-head'] || ''), 'base64').toString()); } catch {}
        const h = { 'X-Content-Type-Options': 'nosniff' };
        for (const [k, v] of Object.entries(head)) if (PASS_HEAD.has(k.toLowerCase())) h[k] = v;
        if (Number(req.headers['x-status']) === 302 && head.Location && String(head.Location).startsWith('/api/')) h.Location = head.Location;
        w.res.writeHead(Number(req.headers['x-status']) || 200, h);
        req.pipe(w.res);
        w.res.on('close', () => req.destroy());
        req.on('end', () => json(res, 200, { ok: true }));
        return;
      }
      const b = await readBody(req, 12e6);
      if (p === '/agent/poll') {
        agent.last = Date.now(); agent.pubIp = ipOf(req); if (b.status) agent.info = b.status;
        if (agent.waiting) { const w = agent.waiting; agent.waiting = null; clearTimeout(w.timer); json(w.res, 200, { cmds: [] }); }
        if (agent.queue.length) return json(res, 200, { cmds: agent.queue.splice(0) });
        const timer = setTimeout(() => { if (agent.waiting && agent.waiting.res === res) { agent.waiting = null; agent.last = Date.now(); json(res, 200, { cmds: [] }); } }, 25000);
        agent.waiting = { res, timer };
        res.on('close', () => { if (agent.waiting && agent.waiting.res === res) { clearTimeout(timer); agent.waiting = null; } });
        return;
      }
      if (p === '/agent/reply') {
        agent.last = Date.now();
        const w = agent.pending.get(b.id);
        if (w) { agent.pending.delete(b.id); clearTimeout(w.timer); b.ok ? w.ok(b.data) : w.bad(Object.assign(new Error(b.error || 'Error'), { code: b.code || 500 })); }
        return json(res, 200, { ok: true });
      }
      if (p === '/agent/bye') { // server is about to power off / restart (also when started from the home dashboard)
        Object.assign(st, { cmd: b.action === 'restart' ? 'restart' : 'shutdown', cmdAt: Date.now(), sawOffline: false });
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'Not found' });
    }

    if (!p.startsWith('/api/') && !p.startsWith('/local/')) return serveStatic(res, p);

    if (p === '/local/state') {
      const who = authed(req), ok = !!who, i = agent.info || {};
      const out = { configured: true, loggedIn: ok, mode: 'cloud', version: VERSION };
      if (ok) Object.assign(out, {
        user: who.name, admin: who.admin, owner: who.owner, phase: phase(), online: online(), agentVersion: (agent.info && agent.info.version) || null,
        server: { name: i.name || 'Pryme Server PC', ip: i.ip, mac: i.mac, port: 80 },
        lanUrl: i.lanUrl || null, mdnsUrl: i.mdnsUrl || null, desktop: !!i.desktop, home: online() && sameNet(ipOf(req), agent.pubIp),
        waker: { online: wakerOnline(), name: waker.name },
        plugType: PT, canWake: PT !== 'none' || wakerOnline(), canWol: !!((agent.info && agent.info.mac) || E.SERVER_MAC), plugCut: E.PLUG_CUT_AFTER_SHUTDOWN === '1', activeJobs: 0,
      });
      return json(res, 200, out);
    }
    // Same home network as the server → hand the browser over to the server itself (full speed, no cloud limits)
    if (p === '/local/handoff' && M === 'POST') {
      const who = authed(req);
      if (!who) return json(res, 401, { error: 'Please sign in', login: true });
      const lan = agent.info && agent.info.lanUrl;
      if (!online() || !lan || !/^http:\/\/[\w.\-]+(:\d+)?$/.test(lan)) return json(res, 409, { error: 'Server is not reachable on your network' });
      const e = Date.now() + 60000, sig = crypto.createHmac('sha256', AGENT_KEY).update(`handoff|${who.name}|${e}`).digest('hex');
      return json(res, 200, { url: `${lan}/local/handoff?u=${encodeURIComponent(who.name)}&e=${e}&s=${sig}` });
    }
    if (p === '/local/login' && M === 'POST') {
      const ip = ipOf(req);
      if (blocked(ip)) return json(res, 429, { error: 'Too many tries. Wait 15 minutes.' });
      const b = await readBody(req);
      const f2 = msg => { const f = fails.get(ip) || { n: 0, t: Date.now() }; f.n++; f.t = Date.now(); fails.set(ip, f); return json(res, 401, { error: msg, need2fa: true }); };
      if (USER && PASS && safeEq(b.username || '', USER) && safeEq(b.password || '', PASS)) {
        // two-step login: the server keeps the secret, so it checks the code (if the server is off, the password is enough to reach the power button)
        if (online()) { try { await rpc('check2fa', { username: USER, code: String(b.code || '').slice(0, 10) }, 15000); } catch (e) { if (e.code === 401 && /^2FA:/.test(e.message)) return f2(e.message.slice(4)); } }
        fails.delete(ip);
        return json(res, 200, { ok: true }, { ...SEC, 'Set-Cookie': cookieFor(USER, 'o') });
      }
      // other accounts live on the server (Control Panel → User & Group) — ask it
      if (online() && b.username && b.password) {
        try {
          const r = await rpc('auth', { username: String(b.username).slice(0, 64), password: String(b.password).slice(0, 200), code: String(b.code || '').slice(0, 10), ip }, 15000);
          fails.delete(ip);
          return json(res, 200, { ok: true }, { ...SEC, 'Set-Cookie': cookieFor(r.name, r.admin ? 'a' : 'u') });
        } catch (e) { if (e.code === 401 && /^2FA:/.test(e.message)) return f2(e.message.slice(4)); if (e.code !== 401) return json(res, 503, { error: 'Server did not answer — try again' }); }
      } else if (b.username && USER && !safeEq(b.username, USER)) {
        await sleep(600); return json(res, 503, { error: 'Your server is off. Only the owner can sign in while it is off.' });
      }
      const f = fails.get(ip) || { n: 0, t: Date.now() }; f.n++; f.t = Date.now(); fails.set(ip, f);
      await sleep(900);
      return json(res, 401, { error: 'Wrong username or password' });
    }
    const S = authed(req);
    if (!S) return json(res, 401, { error: 'Please sign in', login: true });
    const adminOnly = () => { if (!S.admin) throw Object.assign(new Error('Only administrators can do this'), { code: 403 }); };

    if (p === '/local/logout' && M === 'POST') return json(res, 200, { ok: true }, { 'Set-Cookie': 'pryme_cloud=; Path=/; Max-Age=0; Secure' });
    if (p === '/local/wake' && M === 'POST') {
      adminOnly();
      if (online()) return json(res, 200, { ok: true, already: true });
      const via = []; let how = 'none', plugErr = null;
      if (wakerOnline()) {
        if (!knownMac()) return json(res, 409, { error: 'Pryme does not know the server MAC yet — turn the server on once by hand, or set SERVER_MAC in Render' });
        wakeViaWaker(); via.push('waker');
      }
      if (PT !== 'none') { try { how = await plug(true); via.push(how); } catch (e) { plugErr = e.message; } }
      if (!via.length) return json(res, 400, { error: plugErr || 'No Pryme Waker or smart plug is set up', noPlug: true });
      st.wakeAt = Date.now(); st.cmd = null; clearTimeout(st.cutTimer);
      return json(res, 200, { ok: true, how, via, waker: via.includes('waker') ? waker.name : null, plugErr, openUrl: how === 'browser' ? E.PLUG_ON_URL : undefined });
    }
    if (p === '/local/plug' && M === 'POST') {
      adminOnly();
      const b = await readBody(req);
      if (b.action === 'off' && online()) return json(res, 409, { error: 'Server is ON — shut it down first' });
      await plug(b.action !== 'off');
      if (b.action !== 'off') st.wakeAt = Date.now();
      return json(res, 200, { ok: true });
    }
    if (p === '/local/wol.bat') {
      const i = agent.info || {};
      const bat = makeWolBat(i.mac || E.SERVER_MAC, [i.bcast].filter(Boolean), 'https://' + String(req.headers.host || '').replace(/[^\w.:-]/g, ''), i.name);
      if (!bat) return json(res, 409, { error: 'Server MAC not known yet — turn the server on once (or set SERVER_MAC in Render)' });
      return sendWolBat(res, bat);
    }
    if (p === '/local/jobs') return json(res, 200, { jobs: [] });

    /* relayed to the server */
    if (p === '/api/stats') return json(res, 200, await rpc('stats', {}, 20000, S, req));
    if (p === '/api/list') return json(res, 200, await rpc('list', { path: u.searchParams.get('path') || '/' }, 20000, S, req));
    if (p === '/api/screen/status') return json(res, 200, await rpc('screenStatus', {}, 20000, S, req));
    if (p === '/api/health') return json(res, 200, await rpc('health', {}, 40000, S, req));
    if (p === '/api/trash') return json(res, 200, await rpc('trash', {}, 20000, S, req));
    if (p === '/api/cloud' && M === 'POST') return json(res, 200, await rpc('cloud', await readBody(req), 150000, S, req));
    if (p === '/api/screen/snap') {
      const d = await rpc('snap', {}, 15000, S, req);
      const img = Buffer.from(d.jpeg, 'base64');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': img.length, 'Cache-Control': 'no-store',
        ...(u.searchParams.get('dl') ? { 'Content-Disposition': 'attachment; filename="pryme-screen.jpg"' } : {}) });
      return res.end(img);
    }
    if (M === 'POST') {
      const op = { '/api/sys': 'sys', '/api/mkdir': 'mkdir', '/api/rename': 'rename', '/api/delete': 'delete', '/api/input': 'input', '/api/power': 'power', '/api/trash/restore': 'trashRestore', '/api/trash/empty': 'trashEmpty' }[p];
      if (op) {
        const b = await readBody(req);
        const r = await rpc(op, b, op === 'sys' ? 120000 : 20000, S, req);
        if (op === 'power') Object.assign(st, { cmd: r.action, cmdAt: Date.now(), sawOffline: false, wakeAt: 0 });
        return json(res, 200, r);
      }
    }
    /* files, photos & thumbnails from anywhere — streamed through the cloud (no Fast mode needed) */
    if ((p === '/api/download' && (M === 'GET' || M === 'HEAD')) || (p === '/api/thumb' && M === 'GET')) {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => { if (pipes.get(id)) { pipes.delete(id); if (!res.headersSent) json(res, 504, { error: 'Server did not answer' }); } }, 90000);
      pipes.set(id, { res, timer });
      res.on('close', () => { const w = pipes.get(id); if (w && w.res === res) { clearTimeout(w.timer); pipes.delete(id); } });
      try { await rpc('push', { id, kind: p === '/api/thumb' ? 'thumb' : 'download', query: u.search, range: req.headers.range || null, head: M === 'HEAD' }, 60000, S, req); }
      catch (e) { const w = pipes.get(id); if (w) { clearTimeout(w.timer); pipes.delete(id); } if (!res.headersSent) json(res, typeof e.code === 'number' ? e.code : 500, { error: e.message }); }
      return;
    }
    if (p === '/api/upload' && M === 'PUT') {
      const q = u.searchParams, buf = await readRaw(req, PIECE_MAX);
      const id = crypto.randomUUID(); blobs.set(id, buf);
      const t = setTimeout(() => blobs.delete(id), 200000);
      try { return json(res, 200, await rpc('pull', { id, path: q.get('path'), name: q.get('name'), off: Number(q.get('off')) || 0, total: Number(q.get('total') || buf.length), len: buf.length }, 180000, S, req)); }
      finally { clearTimeout(t); blobs.delete(id); }
    }
    if (p === '/api/photos') return json(res, 200, await rpc('photos', { path: u.searchParams.get('path') || '/' }, 90000, S, req));
    if (['/api/screen', '/api/walk'].includes(p))
      return json(res, 409, { error: 'Open your server on home Wi-Fi for this', fast: true, lanUrl: agent.info && agent.info.lanUrl });
    return json(res, 404, { error: 'Not found' });
  } catch (e) {
    const code = typeof e.code === 'number' && e.code >= 400 && e.code < 600 ? e.code : 500;
    if (!res.headersSent) json(res, code, { error: e.message }); else res.destroy();
  }
});
server.keepAliveTimeout = 65000;
server.listen(PORT, () => console.log(`Pryme Cloud v${VERSION} on :${PORT}  plug=${PT}`));
