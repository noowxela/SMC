#!/usr/bin/env node
// verify-web: generic verification driver for Vite web apps (see ../SKILL.md).
// Zero dependencies (Node 22+: global fetch / WebSocket). Drives headless Chrome over CDP.
// Per-repo settings live in ../verify.config.json.
//
//   verify-web launch [--port N] [--evidence DIR] [--no-build]   build (optional) + start an isolated server
//   verify-web doctor                                           read-only health check of that instance
//   verify-web browser goto [PATH]                              open BASE_URL + PATH (PATH defaults to "")
//   verify-web browser eval JS                                  evaluate JS in the page, print the JSON value
//   verify-web browser click SELECTOR                           real mouse click at the element's centre
//   verify-web browser click-at X Y                             real mouse click at viewport coordinates (canvas)
//   verify-web browser fill SELECTOR VALUE                      focus, select all, insert text (inputs/textareas)
//   verify-web browser select SELECTOR VALUE                    choose an <option> value and fire change
//   verify-web browser press KEY                                Enter, Escape, Tab, Space, arrows, single keys, ctrl+k
//   verify-web browser text [SELECTOR]                          visible text (default: body)
//   verify-web browser aria [SELECTOR]                          accessibility-ish outline: role/tag + name (default: body)
//   verify-web browser screenshot NAME                          PNG -> <evidence>/NAME.png
//   verify-web browser upload SELECTOR FILE                     set a file input, like picking a file
//   verify-web browser downloads                                list files downloaded by the page (<run dir>/downloads)
//   verify-web browser console                                  console errors / uncaught exceptions seen so far
//   verify-web browser frame [CSS]                             run later eval/text/click/screenshot inside an iframe (default: first iframe)
//   verify-web browser main                                     go back to the top-level page
//   verify-web browser viewport W H                             resize the viewport (e.g. phone 390 844)
//   verify-web http METHOD PATH [JSON]                          plain HTTP call to the verification server
//   verify-web evidence NAME [TEXT]                             write TEXT (or stdin) to <evidence>/NAME
//   verify-web cleanup                                          stop what launch started, delete the run dir, keep evidence
//   verify-web status                                           print the state file
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http');
const { spawn, spawnSync, execFileSync } = require('child_process');

const SKILL = path.resolve(__dirname, '..');
const ROOT = path.resolve(SKILL, '..', '..', '..');
const CFG = JSON.parse(fs.readFileSync(path.join(SKILL, 'verify.config.json'), 'utf8'));
const APP = CFG.app;
const STATE = process.env.VERIFY_STATE || path.join(os.tmpdir(), 'verify-' + APP + '-state.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const die = (msg, code = 1) => { console.error('verify-web(' + APP + '): ' + msg); process.exit(code); };
const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { return null; } };
const writeState = s => fs.writeFileSync(STATE, JSON.stringify(s, null, 2) + '\n');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };
const fill = (arr, port, dir) => arr.map(a => String(a).replace(/\{port\}/g, String(port)).replace(/\{evidence\}/g, dir || '').replace(/\{root\}/g, ROOT));

function args(argv) { const o = { _: [] }; for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a.startsWith('--')) { const n = a.slice(2); if (n === 'no-build') o[n] = true; else { o[n] = argv[i + 1]; i++; } } else o._.push(a); } return o; }

function req(port, method, p, headers, body) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: headers || {} }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject); r.setTimeout(20000, () => r.destroy(new Error('timeout'))); if (body) r.write(body); r.end();
  });
}
function listeners(port) {
  try { const out = execFileSync('ss', ['-ltnpH', 'sport = :' + port], { encoding: 'utf8' }); return [...new Set([...out.matchAll(/pid=(\d+)/g)].map(m => Number(m[1])))]; } catch (e) { return null; }
}
function descendants(pid) {
  const out = []; const walk = p => { let kids = []; try { kids = execFileSync('pgrep', ['-P', String(p)], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean).map(Number); } catch (e) { } for (const k of kids) { out.push(k); walk(k); } }; walk(pid); return out;
}
const head = () => spawnSync('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
const dirty = () => spawnSync('git', ['-C', ROOT, 'status', '--porcelain'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).length;

async function launch(o) {
  const old = readState();
  if (old && old.serverPid && alive(old.serverPid)) die('an instance from this state file is still running (pid ' + old.serverPid + ', port ' + old.port + '). Run cleanup first, or set VERIFY_STATE to another file for a parallel run.');
  const run = Date.now().toString(36) + '-' + process.pid;
  const port = Number(o.port || process.env.VERIFY_PORT || CFG.defaultPort);
  if ((CFG.forbiddenPorts || []).includes(port)) die('refusing port ' + port + ' (' + (CFG.forbiddenReason || 'reserved') + ')', 2);
  try { await req(port, 'GET', '/'); die('port ' + port + ' already answers HTTP; pick another --port', 2); } catch (e) { if (String(e.message).startsWith('port ')) throw e; }
  const dir = path.join(os.tmpdir(), 'verify-' + APP + '-run-' + run);
  const evidence = path.resolve(o.evidence || path.join(os.tmpdir(), 'verify-' + APP + '-evidence'));
  fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(evidence, { recursive: true }); fs.mkdirSync(path.join(dir, 'downloads'), { recursive: true });
  const logFile = path.join(dir, 'server.log');
  const env = Object.assign({}, process.env, CFG.env || {});
  const cwd = path.join(ROOT, CFG.cwd || '.');
  if (CFG.build && !o['no-build']) {
    const b = spawnSync(CFG.build[0], fill(CFG.build.slice(1), port, evidence), { cwd, env, encoding: 'utf8' });
    fs.writeFileSync(path.join(evidence, 'build.log'), (b.stdout || '') + (b.stderr || ''));
    if (b.status !== 0) die('build failed:\n' + ((b.stdout || '') + (b.stderr || '')).slice(-2500));
  }
  const log = fs.openSync(logFile, 'a');
  const cmd = fill(CFG.serve, port, evidence);
  const child = spawn(cmd[0], cmd.slice(1), { cwd, env, detached: true, stdio: ['ignore', log, log] });
  child.unref();
  const readyPath = CFG.readyPath || CFG.basePath || '/';
  let ready = false, last = '';
  for (let i = 0; i < 160; i++) {
    try { const r = await req(port, 'GET', readyPath); last = r.status + ' ' + r.body.toString().slice(0, 80); if (r.status === 200 && (!CFG.readyIncludes || r.body.toString().includes(CFG.readyIncludes))) { ready = true; break; } } catch (e) { }
    if (!alive(child.pid)) break;
    await sleep(250);
  }
  if (!ready) { try { process.kill(-child.pid, 'SIGTERM'); } catch (e) { } die('server did not become ready at ' + readyPath + ' (last: ' + last + '); log:\n' + fs.readFileSync(logFile, 'utf8').slice(-1500)); }
  const s = { app: APP, run, port, basePath: CFG.basePath || '/', url: 'http://127.0.0.1:' + port + (CFG.basePath || '/'), dir, evidence, serverPid: child.pid, chromePid: null, cdpPort: null, startedAt: new Date().toISOString(), head: head(), dirtyFiles: dirty(), built: !!(CFG.build && !o['no-build']) };
  writeState(s);
  console.log(JSON.stringify({ ok: true, url: s.url, port, evidence, serverPid: s.serverPid, state: STATE, head: s.head, built: s.built }, null, 2));
}

async function doctor() {
  const s = readState(); const out = { state: STATE, ok: true, checks: {} };
  if (!s) { console.log(JSON.stringify({ ok: false, error: 'no state file; run launch first' }, null, 2)); process.exit(1); }
  const bad = (k, v) => { out.checks[k] = v; out.ok = false; };
  Object.assign(out, { url: s.url, evidence: s.evidence, serverPid: s.serverPid, launchHead: s.head });
  if (alive(s.serverPid)) out.checks.serverAlive = true; else bad('serverAlive', false);
  try { const r = await req(s.port, 'GET', CFG.readyPath || s.basePath); const ok = r.status === 200 && (!CFG.readyIncludes || r.body.toString().includes(CFG.readyIncludes)); if (ok) out.checks.httpReady = r.status; else bad('httpReady', r.status + ' ' + r.body.toString().slice(0, 80)); } catch (e) { bad('httpReady', String(e.message)); }
  const ls = listeners(s.port);
  if (ls === null) out.checks.portOwner = 'unknown (ss unavailable)';
  else { const ours = new Set([s.serverPid, ...descendants(s.serverPid)]); if (ls.some(p => ours.has(p))) out.checks.portOwner = 'ours (' + ls.join(',') + ')'; else bad('portOwner', 'port held by pid ' + ls.join(',') + ', not this run'); }
  if ((CFG.forbiddenPorts || []).includes(s.port)) bad('forbiddenPort', s.port);
  const now = head(); out.checks.head = now === s.head ? now : 'changed since launch: ' + s.head + ' -> ' + now;
  if (s.built && now !== s.head) out.checks.note = 'preview serves the build made at launch; relaunch to pick up code changes';
  if (s.chromePid) out.checks.chromeAlive = alive(s.chromePid);
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : 1);
}

// ---------------- browser (headless Chrome over CDP) ----------------
function chromeBin() { return [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => p && fs.existsSync(p)) || die('Chrome not found (set CHROME=...)', 2); }
async function ensureChrome(s) {
  if (s.chromePid && alive(s.chromePid) && s.cdpPort) { try { await fetch('http://127.0.0.1:' + s.cdpPort + '/json/version'); return s; } catch (e) { } }
  const cdp = 9500 + Math.floor(Math.random() * 400), profile = path.join(s.dir, '.verify-chrome');
  const flags = ['--headless=new', '--remote-debugging-port=' + cdp, '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--window-size=' + (CFG.window || '1400,1000'), '--mute-audio'];
  flags.push(...(CFG.chromeFlags || ['--disable-gpu']));
  const c = spawn(chromeBin(), [...flags, 'about:blank'], { stdio: 'ignore', detached: true });
  c.unref();
  for (let i = 0; i < 80; i++) { try { await fetch('http://127.0.0.1:' + cdp + '/json/version'); break; } catch (e) { await sleep(250); } }
  s.chromePid = c.pid; s.cdpPort = cdp; writeState(s); return s;
}
async function page(s) {
  const list = await (await fetch('http://127.0.0.1:' + s.cdpPort + '/json/list')).json();
  const tgt = list.find(t => t.type === 'page') || die('no Chrome page target');
  const ws = new WebSocket(tgt.webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pend = new Map(); const events = [];
  ws.onmessage = m => { const j = JSON.parse(m.data); if (j.id && pend.has(j.id)) { pend.get(j.id)(j); pend.delete(j.id); } else events.push(j); };
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async expr => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result && r.result.exceptionDetails) throw new Error('page error: ' + (r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description || r.result.exceptionDetails.text)); return r.result.result.value; };
  return { send, evaluate, events, close: () => ws.close() };
}
const consoleFile = s => path.join(s.dir, 'console.jsonl');
function saveConsole(s, events) {
  const lines = [];
  for (const e of events) {
    if (e.method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(e.params.type)) lines.push({ type: e.params.type, text: e.params.args.map(a => a.value !== undefined ? String(a.value) : a.description || '').join(' ').slice(0, 500) });
    if (e.method === 'Runtime.exceptionThrown') lines.push({ type: 'exception', text: String((e.params.exceptionDetails.exception && e.params.exceptionDetails.exception.description) || e.params.exceptionDetails.text).slice(0, 500) });
    if (e.method === 'Log.entryAdded' && e.params.entry.level === 'error') lines.push({ type: 'log-' + e.params.entry.source, text: String(e.params.entry.text).slice(0, 300), url: e.params.entry.url });
  }
  if (lines.length) fs.appendFileSync(consoleFile(s), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
}
const Q = JSON.stringify;
async function browser(o) {
  let s = readState() || die('run launch first');
  const [cmd, a, b] = o._; if (!cmd) die('usage: verify-web browser <goto|eval|click|click-at|fill|select|press|text|aria|screenshot|upload|downloads|console|viewport> ...');
  if (cmd === 'console') { console.log(fs.existsSync(consoleFile(s)) ? fs.readFileSync(consoleFile(s), 'utf8') : '(no console errors recorded)'); return; }
  if (cmd === 'downloads') { const d = path.join(s.dir, 'downloads'); console.log(JSON.stringify(fs.readdirSync(d).map(f => ({ file: f, bytes: fs.statSync(path.join(d, f)).size, path: path.join(d, f) })), null, 2)); return; }
  s = await ensureChrome(s);
  const p = await page(s);
  await p.send('Page.enable'); await p.send('Runtime.enable'); await p.send('Log.enable');
  const topEvaluate = p.evaluate;
  const frameSel = s.frame || null;
  // When `browser frame` selected an iframe, run JS inside it (same-origin only) with `document`/`window` bound to the frame.
  p.evaluate = async expr => {
    if (!frameSel) return topEvaluate(expr);
    return topEvaluate('(() => { const f = document.querySelector(' + Q(frameSel) + '); if (!f || !f.contentDocument) throw new Error(\'frame not found or cross-origin: \' + ' + Q(frameSel) + '); return (function(document, window){ return (' + expr + '); })(f.contentDocument, f.contentWindow); })()');
  };
  p.frameOffset = async () => frameSel ? topEvaluate('(() => { const r = document.querySelector(' + Q(frameSel) + ').getBoundingClientRect(); return { x: r.left, y: r.top }; })()') : { x: 0, y: 0 };
  try { await p.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path.join(s.dir, 'downloads'), eventsEnabled: true }); } catch (e) { }
  try {
    if (cmd === 'goto') {
      let rel = a || '';
      const url = /^https?:/.test(rel) ? rel : s.url.replace(/\/$/, '') + '/' + rel.replace(/^\//, '');
      if (s.frame) { s.frame = null; writeState(s); }
      await p.send('Page.navigate', { url }); await sleep(Number(o.wait || CFG.settleMs || 1500));
      if (CFG.readySelector) { for (let i = 0; i < 80; i++) { if (await p.evaluate('!!document.querySelector(' + Q(CFG.readySelector) + ')')) break; await sleep(250); } }
      await sleep(Number(CFG.afterReadyMs || 0));
      console.log(JSON.stringify({ url: await p.evaluate('location.href'), title: await p.evaluate('document.title') }));
    } else if (cmd === 'eval') {
      console.log(JSON.stringify(await p.evaluate(a), null, 2));
    } else if (cmd === 'click' || cmd === 'click-at') {
      let box;
      if (cmd === 'click') {
        box = await p.evaluate("(function(){var e=document.querySelector(" + Q(a) + ");if(!e)return null;e.scrollIntoView({block:'center',inline:'center'});var r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height,disabled:!!e.disabled};})()");
        if (!box || !box.w) die('selector not found or not visible: ' + a);
      } else box = { x: Number(a), y: Number(b) };
      const off = cmd === 'click' ? await p.frameOffset() : { x: 0, y: 0 }; box.x += off.x; box.y += off.y;
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await sleep(Number(o.wait || 900)); console.log('clicked ' + (cmd === 'click' ? a : a + ',' + b) + (box.disabled ? ' (element is disabled)' : ''));
    } else if (cmd === 'fill') {
      const ok = await p.evaluate("(function(){var e=document.querySelector(" + Q(a) + ");if(!e)return false;e.focus();if(e.select)e.select();return true;})()");
      if (!ok) die('selector not found: ' + a);
      if (b) await p.send('Input.insertText', { text: b });
      else { await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', windowsVirtualKeyCode: 8 }); await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', windowsVirtualKeyCode: 8 }); }
      await p.evaluate("(function(){var e=document.querySelector(" + Q(a) + ");e.dispatchEvent(new Event('input',{bubbles:true}));})()");
      await sleep(700); console.log('filled ' + a);
    } else if (cmd === 'select') {
      const ok = await p.evaluate("(function(){var e=document.querySelector(" + Q(a) + ");if(!e)return 'missing';var v=" + Q(b) + ";var op=[...e.options].find(o=>o.value===v)||[...e.options].find(o=>o.textContent.trim()===v);if(!op)return 'no option '+v+'; options: '+[...e.options].map(o=>o.value).join('|');e.value=op.value;e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return 'ok';})()");
      if (ok !== 'ok') die('select failed on ' + a + ': ' + ok);
      await sleep(900); console.log('selected ' + b + ' in ' + a);
    } else if (cmd === 'press') {
      const parts = String(a).toLowerCase().split('+'); const key = parts.pop(); const mods = (parts.includes('ctrl') ? 2 : 0) | (parts.includes('alt') ? 1 : 0) | (parts.includes('meta') || parts.includes('cmd') ? 4 : 0) | (parts.includes('shift') ? 8 : 0);
      const map = { enter: ['Enter', 13, '\r'], escape: ['Escape', 27, ''], tab: ['Tab', 9, ''], space: [' ', 32, ' '], backspace: ['Backspace', 8, ''], arrowdown: ['ArrowDown', 40, ''], arrowup: ['ArrowUp', 38, ''], arrowleft: ['ArrowLeft', 37, ''], arrowright: ['ArrowRight', 39, ''] };
      const [k, code, text] = map[key] || [key.length === 1 ? key : key, key.toUpperCase().charCodeAt(0), key.length === 1 && !mods ? key : ''];
      await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: key === 'space' ? 'Space' : undefined, windowsVirtualKeyCode: code, modifiers: mods, text: mods ? '' : text });
      await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, windowsVirtualKeyCode: code, modifiers: mods });
      await sleep(Number(o.wait || 700)); console.log('pressed ' + a);
    } else if (cmd === 'text') {
      console.log(await p.evaluate("(function(){var e=document.querySelector(" + Q(a || 'body') + ");return e ? e.innerText : '(no element)';})()"));
    } else if (cmd === 'aria') {
      console.log(await p.evaluate(`(function(){var root=document.querySelector(${Q(a || 'body')});if(!root)return '(no element)';var out=[];var els=[root,...root.querySelectorAll('h1,h2,h3,button,a,input,select,textarea,[role],[aria-label],canvas,audio,img[alt],output,[role=status]')];for(var e of els){var r=e.getBoundingClientRect();var cs=getComputedStyle(e);if((!r.width&&!r.height)||cs.visibility==='hidden'||e.hidden)continue;var role=e.getAttribute('role')||e.tagName.toLowerCase();var name=e.getAttribute('aria-label')||(e.labels&&e.labels[0]?e.labels[0].innerText:'')||e.getAttribute('placeholder')||e.getAttribute('alt')||(e.innerText||'').trim().replace(/\\s+/g,' ').slice(0,80);var extra='';if(e.hasAttribute('aria-pressed'))extra+=' pressed='+e.getAttribute('aria-pressed');if(e.hasAttribute('aria-checked'))extra+=' checked='+e.getAttribute('aria-checked');if(e.hasAttribute('aria-current'))extra+=' current='+e.getAttribute('aria-current');if('value' in e&&/input|select|textarea/.test(e.tagName.toLowerCase())&&e.type!=='password')extra+=' value='+JSON.stringify(String(e.value).slice(0,60));if(e.disabled)extra+=' disabled';out.push(role+' "'+name+'"'+extra);}return out.join('\\n');})()`));
    } else if (cmd === 'screenshot') {
      const r = await p.send('Page.captureScreenshot', { format: 'png' });
      const f = path.join(s.evidence, (a || 'screenshot').replace(/\.png$/, '') + '.png'); fs.mkdirSync(s.evidence, { recursive: true }); fs.writeFileSync(f, Buffer.from(r.result.data, 'base64')); console.log(f);
    } else if (cmd === 'upload') {
      const doc = await p.send('DOM.getDocument', { depth: -1 });
      const n = await p.send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: a });
      if (!n.result || !n.result.nodeId) die('file input not found: ' + a);
      await p.send('DOM.setFileInputFiles', { nodeId: n.result.nodeId, files: [path.resolve(b)] });
      await sleep(1500); console.log('uploaded ' + b + ' into ' + a);
    } else if (cmd === 'frame') {
      s.frame = a || 'iframe'; writeState(s); console.log('now driving inside frame ' + s.frame + ' (same-origin only)');
    } else if (cmd === 'main') {
      s.frame = null; writeState(s); console.log('now driving the top-level page');
    } else if (cmd === 'viewport') {
      await p.send('Emulation.setDeviceMetricsOverride', { width: Number(a), height: Number(b), deviceScaleFactor: 1, mobile: Number(a) < 600 });
      await sleep(800); console.log('viewport ' + a + 'x' + b);
    } else die('unknown browser command ' + cmd);
  } finally { saveConsole(s, p.events); p.close(); }
}

async function httpCmd(o) {
  const s = readState() || die('run launch first');
  const [method, p, body] = o._;
  const r = await req(s.port, (method || 'GET').toUpperCase(), p || '/', body ? { 'Content-Type': 'application/json' } : {}, body);
  console.log('HTTP ' + r.status + ' ' + (r.headers['content-type'] || ''));
  console.log(r.body.toString().slice(0, 20000));
}

function evidence(o) {
  const s = readState();
  const ev = s ? s.evidence : path.resolve(o.dir || path.join(os.tmpdir(), 'verify-' + APP + '-evidence'));
  const name = o._[0] || die('usage: verify-web evidence NAME [TEXT]');
  const text = o._[1] != null ? o._[1] : fs.readFileSync(0, 'utf8');
  fs.mkdirSync(ev, { recursive: true }); const f = path.join(ev, name); fs.writeFileSync(f, text.endsWith('\n') ? text : text + '\n'); console.log(f);
}

async function cleanup() {
  const s = readState(); if (!s) { console.log('nothing to clean (no state file ' + STATE + ')'); return; }
  const report = { stopped: [], runDirRemoved: false, evidence: s.evidence };
  const stop = async (pid, label) => { if (!pid || !alive(pid)) return; const kids = descendants(pid); try { process.kill(-pid, 'SIGTERM'); } catch (e) { try { process.kill(pid, 'SIGTERM'); } catch (e2) { } } for (let i = 0; i < 20 && alive(pid); i++) await sleep(150); if (alive(pid)) { try { process.kill(-pid, 'SIGKILL'); } catch (e) { try { process.kill(pid, 'SIGKILL'); } catch (e2) { } } } for (const k of kids) if (alive(k)) { try { process.kill(k, 'SIGKILL'); } catch (e) { } } report.stopped.push(label + ' pid ' + pid); };
  await stop(s.chromePid, 'chrome'); await stop(s.serverPid, 'server');
  if (s.dir && path.basename(s.dir).startsWith('verify-' + APP + '-run-') && path.dirname(s.dir) === os.tmpdir()) {
    if (fs.existsSync(consoleFile(s))) { fs.mkdirSync(s.evidence, { recursive: true }); fs.copyFileSync(consoleFile(s), path.join(s.evidence, 'console-errors.jsonl')); }
    fs.rmSync(s.dir, { recursive: true, force: true }); report.runDirRemoved = true;
  }
  fs.rmSync(STATE, { force: true });
  report.serverStillAlive = !!(s.serverPid && alive(s.serverPid)); report.chromeStillAlive = !!(s.chromePid && alive(s.chromePid));
  report.portStillListening = await req(s.port, 'GET', '/').then(() => true, () => false);
  report.evidenceFiles = fs.existsSync(s.evidence) ? fs.readdirSync(s.evidence).sort() : [];
  console.log(JSON.stringify(report, null, 2));
}

(async () => {
  const [cmd, ...rest] = process.argv.slice(2); const o = args(rest);
  if (cmd === 'launch') return launch(o);
  if (cmd === 'doctor') return doctor();
  if (cmd === 'browser') { o._ = rest; return browser(o); }
  if (cmd === 'http') { o._ = rest; return httpCmd(o); }
  if (cmd === 'evidence') { o._ = rest; return evidence(o); }
  if (cmd === 'cleanup') return cleanup();
  if (cmd === 'status') { console.log(fs.existsSync(STATE) ? fs.readFileSync(STATE, 'utf8') : 'no state'); return; }
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').filter(l => l.startsWith('//   verify-web')).map(l => l.slice(3)).join('\n'));
  process.exit(cmd ? 2 : 0);
})().catch(e => die(e && e.stack || String(e)));
