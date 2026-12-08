'use strict';
/*
  U.COM Server-Verwaltung (AGM) · Node 22, keine fremden Pakete, läuft als root nur auf 127.0.0.1:8095.
  Caddy leitet https://<host>/_server/* hierher. Zweck: Updates einspielen, Rücksprung, Neustart,
  Logs und Status ansehen, Wartungspakete ausführen – ohne SSH.
  Erste Anmeldung: Einrichtungsschlüssel (steht am Ende der Installation auf der Konsole) + eigenes Passwort.
*/
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), { execFile, spawn } = require('child_process');
const OPS = process.env.OPS_DIR || '/srv/agm/ops';
const PORT = +process.env.AGENT_PORT || 8095;
const PREFIX = '/_server';
const CONF = path.join(OPS, 'agent.json');
const APPS = path.join(OPS, 'apps.json');
const LOG = path.join(OPS, 'agent.log');

const now = () => new Date().toISOString();
const rid = (n = 24) => crypto.randomBytes(n).toString('base64url');
const readJ = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJ = (f, o) => { fs.writeFileSync(f + '.tmp', JSON.stringify(o, null, 1), { mode: 0o600 }); fs.renameSync(f + '.tmp', f); };
const log = (who, what) => fs.appendFileSync(LOG, `${now()} ${who} ${what}\n`);
const hash = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');
let conf = readJ(CONF, {});
const apps = () => readJ(APPS, {});

function run(cmd, args, opt = {}) {
  return new Promise(ok => execFile(cmd, args, { timeout: opt.timeout || 60000, maxBuffer: 20e6, ...opt }, (e, so, se) => ok({ code: e ? (e.code ?? 1) : 0, out: String(so || '') + String(se || '') })));
}
const sessions = new Map(); const fails = new Map();
const ip = req => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
const sid = req => (req.headers.cookie || '').match(/(?:^|;\s*)ucom_ops=([\w-]+)/)?.[1];
const authed = req => { const s = sessions.get(sid(req)); if (!s || s.exp < Date.now()) return false; s.exp = Date.now() + 4 * 3600e3; return true; };
const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
const send = (res, code, body, type = 'application/json; charset=utf-8', h = {}) => { res.writeHead(code, { 'Content-Type': type, ...SEC, ...h }); res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
function body(req, limit) {
  return new Promise((ok, no) => { const ch = []; let n = 0; req.on('data', c => { n += c.length; if (n > limit) { no(new Error('zu groß')); req.destroy(); } else ch.push(c); }); req.on('end', () => ok(Buffer.concat(ch))); req.on('error', no); });
}
const jbody = async req => { try { return JSON.parse((await body(req, 1e5)).toString() || '{}'); } catch { return {}; } };

async function health(url) {
  for (let i = 0; i < 15; i++) {
    const ok = await new Promise(r => http.get(url, { timeout: 2000 }, res => { res.resume(); r(res.statusCode === 200); }).on('error', () => r(false)).on('timeout', function () { this.destroy(); r(false); }));
    if (ok) return true; await new Promise(r => setTimeout(r, 1000));
  }
  return false;
}
function releases(a) { const d = path.join(a.dir, 'releases'); try { return fs.readdirSync(d).filter(x => /^\d{8}-\d{6}/.test(x)).sort().reverse(); } catch { return []; } }
function current(a) { try { return path.basename(fs.readlinkSync(path.join(a.dir, 'current'))); } catch { return null; } }
async function activate(name, a, rel) {
  const link = path.join(a.dir, 'current'), tmp = link + '.new';
  try { fs.unlinkSync(tmp); } catch {}
  fs.symlinkSync(path.join(a.dir, 'releases', rel), tmp); fs.renameSync(tmp, link);
  await run('systemctl', ['restart', a.svc]);
  return a.health ? health(a.health) : true;
}
async function deploy(name, buf) {
  const a = apps()[name]; if (!a) throw new Error('Unbekannte App');
  if (buf[0] !== 0x1f || buf[1] !== 0x8b) throw new Error('Bitte ein .tar.gz-Paket hochladen');
  const rel = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15) + '-' + crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
  const dir = path.join(a.dir, 'releases', rel); fs.mkdirSync(dir, { recursive: true });
  const t = await new Promise(ok => { const p = spawn('tar', ['-xzf', '-', '-C', dir, '--no-same-owner']); let out = ''; p.stderr.on('data', d => out += d); p.on('close', code => ok({ code, out })); p.stdin.end(buf); });
  if (t.code) throw new Error('Entpacken fehlgeschlagen: ' + t.out.slice(0, 300));
  // Daten nie überschreiben: data/ aus dem Paket nur als Erstbefüllung, wenn der Datenordner leer ist
  const pd = path.join(dir, 'data');
  if (fs.existsSync(pd)) {
    if (a.data && (!fs.existsSync(a.data) || !fs.readdirSync(a.data).length)) { fs.mkdirSync(a.data, { recursive: true }); await run('cp', ['-a', pd + '/.', a.data]); if (a.user) await run('chown', ['-R', `${a.user}:${a.user}`, a.data]); log('agent', 'erstbefuellung ' + a.data); }
    fs.rmSync(pd, { recursive: true, force: true });
  }
  const entry = path.join(dir, a.entry || 'server.js');
  if (!fs.existsSync(entry)) throw new Error(`${a.entry || 'server.js'} fehlt im Paket`);
  const chk = await run('node', ['--check', entry]); if (chk.code) throw new Error('Syntaxfehler: ' + chk.out.slice(0, 500));
  if (a.user) await run('chown', ['-R', `${a.user}:${a.user}`, dir]);
  const prev = current(a);
  const ok = await activate(name, a, rel);
  if (!ok && prev) { await activate(name, a, prev); throw new Error(`Neue Fassung startet nicht – zurück auf ${prev}. Siehe Log.`); }
  for (const old of releases(a).slice(6)) fs.rmSync(path.join(a.dir, 'releases', old), { recursive: true, force: true });
  return { release: rel, ok };
}
async function maint(buf) {
  if (buf[0] !== 0x1f || buf[1] !== 0x8b) throw new Error('Bitte ein .tar.gz-Paket mit run.sh hochladen');
  const dir = path.join(OPS, 'maint', new Date().toISOString().replace(/[:.]/g, '-')); fs.mkdirSync(dir, { recursive: true });
  const t = await new Promise(ok => { const p = spawn('tar', ['-xzf', '-', '-C', dir, '--no-same-owner']); p.on('close', ok); p.stdin.end(buf); });
  if (t || !fs.existsSync(path.join(dir, 'run.sh'))) throw new Error('run.sh fehlt im Paket');
  const r = await run('bash', ['run.sh'], { cwd: dir, timeout: 15 * 60e3 });
  fs.writeFileSync(path.join(dir, 'output.txt'), r.out);
  return { code: r.code, out: r.out.slice(-20000), dir };
}
async function status() {
  const A = apps(), out = { host: conf.host, apps: {}, time: now() };
  for (const [n, a] of Object.entries(A)) out.apps[n] = { svc: a.svc, active: (await run('systemctl', ['is-active', a.svc])).out.trim(), current: current(a), releases: releases(a) };
  out.caddy = (await run('systemctl', ['is-active', 'caddy'])).out.trim();
  out.disk = (await run('df', ['-h', '/'])).out.trim().split('\n').pop();
  out.mem = (await run('free', ['-m'])).out.trim().split('\n')[1];
  out.uptime = (await run('uptime', [])).out.trim();
  out.backups = readJ(path.join(OPS, 'backup-last.json'), null);
  out.updates = (await run('bash', ['-c', 'ls /var/run/reboot-required 2>/dev/null && echo Neustart nötig || echo ok'])).out.trim();
  return out;
}

const PAGE = `<!doctype html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Server · U.COM</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;background:#f4f4f7;color:#111}main{max-width:880px;margin:0 auto;padding:28px 18px}h1{font-size:22px}h2{font-size:17px;margin:26px 0 8px}.c{background:#fff;border-radius:14px;padding:18px;margin:12px 0;box-shadow:0 2px 10px rgba(0,0,0,.05)}input,select{font:inherit;padding:9px 11px;border:1px solid #ccc;border-radius:9px;width:100%;box-sizing:border-box;margin:4px 0 10px}button{font:inherit;padding:9px 16px;border:0;border-radius:9px;background:#0F134C;color:#fff;cursor:pointer;margin:2px 6px 2px 0}button.s{background:#e4e4ea;color:#111}pre{background:#0d0d14;color:#d8f5d8;padding:12px;border-radius:10px;overflow:auto;max-height:420px;font-size:12px;white-space:pre-wrap}.ok{color:#127a2d;font-weight:600}.bad{color:#b00020;font-weight:600}table{width:100%;border-collapse:collapse}td{padding:5px 4px;border-top:1px solid #eee;vertical-align:top}</style>
<main><h1>Server-Verwaltung · U.COM</h1><div id="v">Lädt …</div></main>
<script>
const B='${PREFIX}/api/', H={'X-Ops':'1'};
const $=s=>document.querySelector(s), esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function api(p,o={}){const r=await fetch(B+p,{...o,headers:{...H,...(o.headers||{})}});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||r.status);return j}
async function start(){const s=await api('state');if(s.setup)return form('Ersteinrichtung','Einrichtungsschlüssel (steht auf der Server-Konsole) und ein eigenes Passwort (mind. 14 Zeichen) für diese Seite.',['key','Einrichtungsschlüssel','text'],'setup');if(!s.authed)return form('Anmelden','',null,'login');dash()}
function form(t,hint,extra,ep){$('#v').innerHTML='<div class="c"><h2>'+t+'</h2><p>'+hint+'</p><form id="f">'+(extra?'<label>'+extra[1]+'</label><input name="'+extra[0]+'" autocomplete="off" required>':'')+'<label>Passwort</label><input name="password" type="password" autocomplete="'+(ep==='setup'?'new-password':'current-password')+'" required><button>Weiter</button></form></div>';$('#f').onsubmit=async e=>{e.preventDefault();try{await api(ep,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.fromEntries(new FormData(e.target)))});start()}catch(x){alert(x.message)}}}
async function dash(){const s=await api('status');let h='<div class="c"><b>'+esc(s.host)+'</b><br>'+esc(s.uptime)+'<br>Speicher: '+esc(s.disk)+'<br>RAM (MB): '+esc(s.mem)+'<br>Caddy: <span class="'+(s.caddy==='active'?'ok':'bad')+'">'+esc(s.caddy)+'</span> · Updates: '+esc(s.updates)+'<br>Letzte Sicherung: '+esc(s.backups?s.backups.time+' ('+s.backups.size+')':'noch keine')+' <button class="s" onclick="logout()">Abmelden</button></div>';
for(const[n,a]of Object.entries(s.apps)){h+='<div class="c"><h2>'+esc(n)+' <span class="'+(a.active==='active'?'ok':'bad')+'">'+esc(a.active)+'</span></h2>Aktiv: '+esc(a.current)+'<br><label>Neue Fassung (.tar.gz)</label><input type="file" id="u_'+n+'" accept=".gz,.tgz"><button onclick="dep(\\''+n+'\\')">Einspielen</button><button class="s" onclick="rs(\\''+n+'\\')">Neu starten</button><button class="s" onclick="lg(\\''+a.svc+'\\')">Log</button><table>'+a.releases.map(r=>'<tr><td>'+esc(r)+(r===a.current?' ✓':'')+'</td><td>'+(r===a.current?'':'<button class="s" onclick="rb(\\''+n+'\\',\\''+r+'\\')">Zurück auf diese</button>')+'</td></tr>').join('')+'</table></div>'}
h+='<div class="c"><h2>Wartungspaket</h2><p>.tar.gz mit run.sh – wird als root ausgeführt.</p><input type="file" id="mt" accept=".gz,.tgz"><button onclick="mt()">Ausführen</button></div><pre id="o"></pre>';$('#v').innerHTML=h}
async function up(url,inp){const f=$(inp).files[0];if(!f)return alert('Datei wählen');$('#o').textContent='Lädt hoch …';try{const r=await api(url,{method:'POST',body:f});$('#o').textContent=JSON.stringify(r,null,1).replace(/\\\\n/g,'\\n');}catch(x){$('#o').textContent='FEHLER: '+x.message}}
function dep(n){if(confirm('Neue Fassung für '+n+' einspielen?'))up('deploy?app='+n,'#u_'+n).then(dash2)}
function mt(){if(confirm('Wartungspaket als root ausführen?'))up('maint','#mt')}
const dash2=()=>setTimeout(()=>{const o=$('#o').textContent;dash().then(()=>$('#o').textContent=o)},300);
async function rs(n){const r=await api('restart',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({app:n})});$('#o').textContent=JSON.stringify(r);dash2()}
async function rb(n,r){if(!confirm('Zurück auf '+r+'?'))return;const x=await api('rollback',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({app:n,release:r})});$('#o').textContent=JSON.stringify(x);dash2()}
async function lg(s){const r=await api('logs?svc='+encodeURIComponent(s));$('#o').textContent=r.out}
async function logout(){await api('logout',{method:'POST'});start()}
start();
</script></html>`;

async function handle(req, res) {
  const u = new URL(req.url, 'http://x'); let p = u.pathname;
  if (!p.startsWith(PREFIX)) return send(res, 404, { error: 'nicht gefunden' });
  p = p.slice(PREFIX.length) || '/';
  if (p === '/' || p === '') return send(res, 200, PAGE, 'text/html; charset=utf-8');
  if (!p.startsWith('/api/')) return send(res, 404, { error: 'nicht gefunden' });
  p = p.slice(5);
  if (req.method !== 'GET' && req.headers['x-ops'] !== '1') return send(res, 403, { error: 'abgelehnt' });
  if (p === 'state') return send(res, 200, { setup: !conf.hash, authed: authed(req) });
  const key = ip(req), f = fails.get(key);
  if (p === 'setup' && req.method === 'POST') {
    if (conf.hash) return send(res, 400, { error: 'schon eingerichtet' });
    if (f && f.until > Date.now()) return send(res, 429, { error: 'Zu viele Fehlversuche, 15 Min. warten' });
    const b = await jbody(req); const want = (fs.readFileSync(path.join(OPS, 'SETUP-KEY'), 'utf8') || '').trim();
    if (!want || !b.key || !crypto.timingSafeEqual(Buffer.from(String(b.key).trim().padEnd(64)), Buffer.from(want.padEnd(64)))) { const n = (f?.n || 0) + 1; fails.set(key, { n, until: n >= 5 ? Date.now() + 9e5 : 0 }); return send(res, 401, { error: 'Schlüssel falsch' }); }
    if (String(b.password || '').length < 14) return send(res, 400, { error: 'Passwort: mindestens 14 Zeichen' });
    conf.salt = rid(16); conf.hash = hash(b.password, conf.salt); writeJ(CONF, conf); fs.renameSync(path.join(OPS, 'SETUP-KEY'), path.join(OPS, 'SETUP-KEY.benutzt'));
    log(key, 'eingerichtet'); const s = rid(); sessions.set(s, { exp: Date.now() + 4 * 3600e3 });
    return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': `ucom_ops=${s}; Path=${PREFIX}; HttpOnly; Secure; SameSite=Strict; Max-Age=14400` });
  }
  if (p === 'login' && req.method === 'POST') {
    if (f && f.until > Date.now()) return send(res, 429, { error: 'Zu viele Fehlversuche, 15 Min. warten' });
    const b = await jbody(req);
    if (!conf.hash || hash(String(b.password || ''), conf.salt) !== conf.hash) { const n = (f?.n || 0) + 1; fails.set(key, { n, until: n >= 5 ? Date.now() + 9e5 : 0 }); log(key, 'login fehlgeschlagen'); await new Promise(r => setTimeout(r, 800)); return send(res, 401, { error: 'Passwort falsch' }); }
    fails.delete(key); const s = rid(); sessions.set(s, { exp: Date.now() + 4 * 3600e3 }); log(key, 'login');
    return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': `ucom_ops=${s}; Path=${PREFIX}; HttpOnly; Secure; SameSite=Strict; Max-Age=14400` });
  }
  if (!authed(req)) return send(res, 401, { error: 'Bitte anmelden' });
  if (p === 'logout') { sessions.delete(sid(req)); return send(res, 200, { ok: true }); }
  if (p === 'status') return send(res, 200, await status());
  if (p === 'logs') { const svc = u.searchParams.get('svc'); if (!/^[\w.-]+$/.test(svc || '')) return send(res, 400, { error: 'svc' }); return send(res, 200, await run('journalctl', ['-u', svc, '-n', '300', '--no-pager'])); }
  if (p === 'restart' && req.method === 'POST') { const a = apps()[(await jbody(req)).app]; if (!a) return send(res, 404, { error: 'App' }); await run('systemctl', ['restart', a.svc]); log(key, 'neustart ' + a.svc); return send(res, 200, { ok: a.health ? await health(a.health) : true }); }
  if (p === 'rollback' && req.method === 'POST') { const b = await jbody(req); const a = apps()[b.app]; if (!a || !releases(a).includes(b.release)) return send(res, 404, { error: 'Fassung' }); const ok = await activate(b.app, a, b.release); log(key, `rollback ${b.app} ${b.release}`); return send(res, 200, { ok }); }
  if (p === 'deploy' && req.method === 'POST') { try { const r = await deploy(u.searchParams.get('app'), await body(req, 300e6)); log(key, `deploy ${u.searchParams.get('app')} ${r.release}`); return send(res, 200, r); } catch (e) { log(key, 'deploy fehler ' + e.message); return send(res, 400, { error: e.message }); } }
  if (p === 'maint' && req.method === 'POST') { try { const r = await maint(await body(req, 300e6)); log(key, `wartung code ${r.code} ${r.dir}`); return send(res, 200, r); } catch (e) { return send(res, 400, { error: e.message }); } }
  send(res, 404, { error: 'unbekannt' });
}
http.createServer((q, s) => handle(q, s).catch(e => send(s, 500, { error: e.message }))).listen(PORT, '127.0.0.1', () => console.log('Server-Verwaltung auf 127.0.0.1:' + PORT));
