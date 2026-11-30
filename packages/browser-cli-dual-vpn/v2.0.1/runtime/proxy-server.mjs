// 常驻 CDP 代理服务：自己拉起 Chrome 并保持其存活，对外提供 HTTP 操作接口
// 用法: node cdpserver.mjs   （作为后台常驻任务运行）
// 调用: curl -s -X POST http://127.0.0.1:9333/cmd -d '{"cmd":"shot","args":["D:/a.png"]}'
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// 可移植：优先用 CDP_CHROME，其次探测常见安装位置，最后退回 PATH 上的 chrome
function findChrome() {
  if (process.env.CDP_CHROME) return process.env.CDP_CHROME;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const p of candidates) { try { if (fs.existsSync(p)) return p; } catch {} }
  return process.platform === 'win32' ? 'chrome.exe' : 'google-chrome';
}
const CHROME = findChrome();
// 单实例仅占用一组端口；多开请为每个实例指定不同的 CDP_PORT / CDP_API / CDP_PROFILE
// 例: CDP_PORT=9223 CDP_API=9334 CDP_PROFILE=D:/x/p2 CDP_KEYWORD=douyin node cdpserver.mjs
const PORT = Number(process.env.CDP_PORT || 9222);
const API = Number(process.env.CDP_API || 9333);
// CDP_PROXY: 未设置时保持旧版默认走 11719；显式空串表示直连（direct 工位）。
const PROXY_ENV = process.env.CDP_PROXY;
const PROXY = PROXY_ENV === undefined ? 'http://127.0.0.1:11719' : String(PROXY_ENV).trim();
// 使用独立 profile：与用户日常浏览器完全隔离，互不抢占登录态/标签页/窗口
// 注意：绝不能用默认 User Data，否则 Chrome 会把启动请求转给已运行进程，调试端口不生效
// 必须解析成绝对路径：传相对路径时, node 拉起的 Chrome 会把它解析到非预期的 cwd,
// 导致 profile 用错（且实测 9222 调试端口不绑定, cdpserver 等待超时退出）
// 默认 profile 放在当前工作目录，避免写死某台机器的绝对路径
const PROFILE = path.resolve(process.env.CDP_PROFILE || './chrome-cdp-profile');
const START_URL = process.env.CDP_URL || 'https://viggle.ai/meme/app/mix';
// 窗口偏移到屏幕外，避免弹出时抢占用户焦点与屏幕空间（headless 时忽略）
const OFFSCREEN = process.env.CDP_OFFSCREEN !== '0';
const HEADLESS = process.env.CDP_HEADLESS === '1';
const WIN_W = Number(process.env.CDP_WIN_W || 1280);
const WIN_H = Number(process.env.CDP_WIN_H || 900);

let ws = null;
let idCounter = 0;
let currentTargetId = null;
const pending = new Map();
let targetKeyword = process.env.CDP_KEYWORD || 'viggle'; // 当前操作的页面（可被 switch 切换）

function log(...a) { console.log(new Date().toISOString().slice(11, 19), ...a); }

// ---------------------------------------------------------------------------
// v2.0.1 修复（2026-11-30）：
//   1) 先监听 API 再拉起 Chrome —— 服务不会在启动失败时悄悄消失，调用方永远能问到真实原因
//      （旧版顶层 throw/exit(1) 会让 API ECONNREFUSED，而 CLI 侧仍报 STARTED）；
//   2) Chrome 退出事件落地成 health：chrome_alive / last_exit / fatal，不再"进程没了还说自己活着"；
//   3) Chrome 意外退出时控制性重启一次，仍失败则标记 chrome_dead，供上层判定失败；
//   4) 启动前清理本实例 profile 残留的 SingletonLock（强杀过 Chrome 后该锁会让新 Chrome 立刻退出）；
//   5) 代理不可达只记录告警，不阻断启动（避免把网络问题误判成实例故障）。
// ---------------------------------------------------------------------------
const HEALTH = {
  pid: process.pid, cdp_port: PORT, api_port: API, profile: PROFILE, proxy: PROXY || null,
  mode: 'init', fatal: null, last_error: null,
  chrome_pid: null, chrome_alive: false, chrome_restarts: 0, last_exit: null,
  cdp_ready: false, started_at: new Date().toISOString(), updated_at: new Date().toISOString(),
};
function touch(extra) {
  Object.assign(HEALTH, extra || {});
  HEALTH.updated_at = new Date().toISOString();
}
// v2.0.1：把"我拉起的 Chrome 是谁"落盘成 sidecar。上层据此判定存活/回收孤儿，
// 不必再去枚举 PowerShell Win32_Process（本机实测冷启动 8-10s，无法用于热路径）。
const INSTANCE_ID = process.env.CDP_INSTANCE_ID || '';
const PID_DIR = process.env.CDP_PID_DIR || '';
function sidecarPath() { return (INSTANCE_ID && PID_DIR) ? path.join(PID_DIR, INSTANCE_ID + '.chrome.json') : ''; }
function writeSidecar(pid, extra = {}) {
  const p = sidecarPath();
  if (!p) return;
  try {
    fs.mkdirSync(PID_DIR, { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ instance_id: INSTANCE_ID, chrome_pid: pid || null,
      cdp_port: PORT, api_port: API, profile: PROFILE, service_pid: process.pid,
      chrome_alive: HEALTH.chrome_alive, at: new Date().toISOString(), ...extra }, null, 2), 'utf8');
  } catch (e) { log('sidecar 写入失败', e.message); }
}
function clearSidecar() { const p = sidecarPath(); if (p) { try { fs.unlinkSync(p); } catch (_) {} } }
let shuttingDown = false;
let bootPromise = null;

async function proxyReachable() {
  if (!PROXY) return { required: false, reachable: null };
  try {
    // 任何 HTTP 响应都说明 TCP 口在听（代理对裸 GET 一般回 400，但 fetch 不抛）
    await fetch(PROXY + '/', { signal: AbortSignal.timeout(3000) });
    return { required: true, reachable: true };
  } catch (e) {
    return { required: true, reachable: false, error: String(e.message || e) };
  }
}

// 强杀 Chrome 会留下 SingletonLock/SingletonCookie，新 Chrome 见到"有主"就会立刻退出，
// 表现为 up 判 PASS 后十几秒内 Chrome 消失。启动前清掉本实例 profile 的残留锁。
function clearStaleProfileLock() {
  const locks = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];
  const cleared = [];
  for (const n of locks) {
    const p = path.join(PROFILE, n);
    try { if (fs.existsSync(p) || fs.lstatSync(p)) { fs.rmSync(p, { force: true }); cleared.push(n); } } catch (_) {}
  }
  if (cleared.length) log('清理 profile 残留锁:', cleared.join(','));
  return cleared;
}

function onChromeExit(code, signal) {
  const at = new Date().toISOString();
  touch({ chrome_alive: false, last_exit: { code: code === null ? null : code, signal: signal || null, at } });
  if (!shuttingDown) writeSidecar(HEALTH.chrome_pid, { chrome_alive: false, last_exit: HEALTH.last_exit });
  log('Chrome 退出, code=', code, 'signal=', signal);
  if (shuttingDown) return;
  if (HEALTH.chrome_restarts < 1) {
    HEALTH.chrome_restarts += 1;
    touch({ mode: 'restarting_chrome', last_error: 'CHROME_EXITED_RESTARTING' });
    log('Chrome 意外退出，2s 后重启一次（第 1 次）');
    setTimeout(() => {
      if (shuttingDown) return;
      try { clearStaleProfileLock(); chrome = spawnChrome(); } catch (e) { touch({ mode: 'chrome_dead', last_error: 'RESPAWN_ERROR: ' + String(e.message || e) }); }
    }, 2000);
  } else {
    touch({ mode: 'chrome_dead', fatal: 'CHROME_EXITED_TWICE', last_error: 'CHROME_EXITED_TWICE' });
    log('Chrome 连续退出，标记 chrome_dead');
  }
}

// Chrome 用 node 直接 detached 拉起（见 spawnChrome），调试端口稳定。
// 服务本身常驻，Chrome 通过 child.unref() 独立于 cdpserver 存活，不会被命令结束回收。
function spawnChrome() {
  const args = [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,OptimizationHints,MediaRouter',
    // ↓ 抑制"Chrome 未正确关闭/是否恢复"气泡、崩溃报告、错误对话框
    '--disable-session-crashed-bubble',
    '--disable-crash-reporter',
    '--disable-breakpad',
    '--noerrdialogs',
    // ↓ 抑制通知/权限/下载类弹窗
    '--deny-permission-prompts',
    '--disable-notifications',
    '--disable-popup-blocking',
    // ↓ 关闭后台联网（组件更新/变体实验），可消除幽灵标签与无谓弹窗
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-domain-reliability',
    '--metrics-recording-only',
    '--safebrowsing-disable-auto-update',
  ];
  if (PROXY) {
    args.push('--proxy-server=' + PROXY);
    args.push('--proxy-bypass-list=127.0.0.1;localhost;<-loopback>');
  } else {
    args.push('--no-proxy-server');
  }
  if (HEADLESS) {
    args.push('--headless=new');
  } else if (OFFSCREEN) {
    // 离屏：窗口真实存在但不落在可视区，用户看不到、也抢不到焦点
    args.push('--window-position=-32000,-32000');
  }
  args.push(`--window-size=${WIN_W},${WIN_H}`);
  args.push(START_URL);
  // 直接用 node 拉起 Chrome（detached + unref），使其独立于 cdpserver 进程存活，
  // 调试端口稳定监听。原先借 PowerShell Start-Process 的方式在本机不稳定：
  // 拉起的 Chrome 进程在、但 9222 调试端口不绑定，导致 cdpserver 等待超时退出。
  const child = spawn(CHROME, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  child.on('exit', (code, signal) => onChromeExit(code, signal));
  child.on('error', (e) => {
    log('spawn 错误', e.message);
    touch({ chrome_alive: false, last_error: 'SPAWN_ERROR: ' + e.message });
  });
  touch({ chrome_pid: child.pid, chrome_alive: true, mode: 'launching_chrome' });
  writeSidecar(child.pid);
  return child;
}

async function waitPort(retries = 40) {
  for (let i = 0; i < retries; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return true;
    } catch {}
    await new Promise(r => setTimeout(r, 1000));
  }
  return false;
}

function connectWS() {
  return new Promise(async (resolve, reject) => {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    let target = list.find(t => t.type === 'page' && t.url.includes(targetKeyword))
      || list.find(t => t.type === 'page');
    if (!target) return reject(new Error('无页面'));
    currentTargetId = target.id;
    const w = new WebSocket(target.webSocketDebuggerUrl);
    const timer = setTimeout(() => {
      try { w.close(); } catch (_) {}
      reject(new Error('WS_OPEN_TIMEOUT ' + currentTargetId));
    }, 8000);
    w.addEventListener('open', () => { clearTimeout(timer); resolve(w); });
    w.addEventListener('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

function send(method, params = {}) {
  const id = ++idCounter;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)); } }, 90000);
  });
}

async function ensure() {
  if (ws && ws.readyState === 1) return;
  let ok = false;
  try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1500) }); ok = r.ok; } catch {}
  if (!ok) { log('启动 Chrome...'); chrome = spawnChrome(); ok = await waitPort(); if (!ok) throw new Error('Chrome 端口未就绪'); }
  ws = await connectWS();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id); pending.delete(m.id);
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
    }
  });
  ws.addEventListener('close', () => { log('WS 断开'); ws = null; });
  await send('Page.enable'); await send('Runtime.enable'); await send('DOM.enable');
}

// 单实例独占一组端口。禁止"静默复用别人的 Chrome"——那会导致本实例 PROFILE 参数
// 被完全忽略，操作落到别的浏览器上, 属高危串台行为。
// 若确需重启后复用自己上次拉起的 Chrome, 显式设 CDP_REUSE=1 (自行承担风险)。
let chrome = null;

async function bootstrap() {
  touch({ mode: 'checking_cdp' });
  let ok0 = false;
  try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1500) }); ok0 = r.ok; } catch {}
  if (ok0) {
    if (process.env.CDP_REUSE !== '1') {
      log(`✗ 端口 ${PORT} 已被占用 —— 已有 CDP 实例在运行, 本实例拒绝接管以避免操作串台。`);
      touch({ mode: 'cdp_port_occupied', fatal: 'CDP_PORT_OCCUPIED',
        last_error: `CDP 端口 ${PORT} 已被其它实例占用，本实例拒绝接管` });
      return;
    }
    log(`⚠ CDP_REUSE=1: 复用端口 ${PORT} 上已运行的 Chrome (请确保它是本实例的)`);
    touch({ mode: 'reuse_pending' });
  } else {
    clearStaleProfileLock();
    const pr = await proxyReachable();
    if (pr.required) {
      touch({ proxy_reachable: pr.reachable, proxy_error: pr.error || null });
      if (!pr.reachable) log(`⚠ 代理 ${PROXY} 当前不可达（仅告警，不阻断启动）`);
    }
    log(`未检测到占用, 拉起本实例专属 Chrome (profile=${PROFILE})`);
    chrome = spawnChrome();
    if (!(await waitPort())) {
      touch({ mode: 'chrome_dead', fatal: 'CHROME_PORT_NOT_READY',
        last_error: `Chrome 调试端口 ${PORT} 在等待窗口内未就绪（Chrome 可能启动即退出）` });
      log('✗ Chrome 端口未就绪，标记 chrome_dead（API 保持存活以便上层查询原因）');
      return;
    }
  }
  try {
    await ensure();
    touch({ mode: 'ready', cdp_ready: true, fatal: null });
    log('CDP 就绪');
  } catch (e) {
    touch({ mode: 'cdp_down', cdp_ready: false, fatal: 'CDP_CONNECT_FAILED', last_error: String(e.message || e) });
    log('✗ CDP 连接失败:', e.message);
  }
}

const server = http.createServer(async (req, res) => {
  const setCORS = () => { res.setHeader('Content-Type', 'application/json; charset=utf-8'); };
  if (req.method !== 'POST') { setCORS(); res.end(JSON.stringify({ ok: false, error: 'use POST' })); return; }
  let body = '';
  req.on('data', c => body += c);
  req.on('end', async () => {
    setCORS();
    try {
      const { cmd, args = [] } = JSON.parse(body || '{}');
      // health/quit 永远秒回：API 存活是"能问到真相"的前提，不因 CDP 未就绪而阻塞
      if (cmd !== 'health' && cmd !== 'quit' && bootPromise) await bootPromise;
      if (cmd !== 'health' && cmd !== 'quit') await ensure();
      let out;
      switch (cmd) {
        case 'health': {
          out = { ...HEALTH, chrome_procs_hint: chrome ? chrome.pid : null };
          break;
        }
        case 'quit': {
          // 优雅关闭浏览器并退出本服务 —— 必须用它而不是 Stop-Process -Force,
          // 强杀会让 Cookie/Session 来不及落盘, 导致下次重新登录
          shuttingDown = true;
          touch({ mode: 'shutting_down' });
          try { await send('Browser.close'); } catch {}
          // 等 Chrome 真正退出，最多 8s，让 Cookie/IndexedDB 落盘
          for (let i = 0; i < 16; i++) {
            if (!HEALTH.chrome_alive) break;
            await new Promise(r => setTimeout(r, 500));
          }
          out = '浏览器已优雅关闭, 登录态已落盘';
          clearSidecar();
          setTimeout(() => process.exit(0), 300);
          break;
        }
        case 'window': {
          // window show  —— 把离屏窗口拉回屏幕指定位置(需人工登录/验收时)
          // window hide  —— 收回屏幕外(平时不打扰用户)
          // window show x y  —— 自定义位置
          const mode = (args[0] || 'show').toLowerCase();
          if (!currentTargetId) { out = '无目标'; break; }
          const { windowId } = await send('Browser.getWindowForTarget', { targetId: currentTargetId });
          if (mode === 'hide') {
            await send('Browser.setWindowBounds', { windowId, bounds: { left: -32000, top: -32000, width: WIN_W, height: WIN_H } });
            out = '已移出屏幕';
          } else {
            const x = Number(args[1] || 60), y = Number(args[2] || 60);
            await send('Browser.setWindowBounds', { windowId, bounds: { left: x, top: y, width: WIN_W, height: WIN_H } });
            await send('Browser.setWindowBounds', { windowId, bounds: { left: x, top: y, width: WIN_W, height: WIN_H, windowState: 'normal' } });
            out = `已显示在 (${x},${y})`;
          }
          break;
        }
        case 'eval': {
          const r = await send('Runtime.evaluate', { expression: args[0], returnByValue: true, awaitPromise: true });
          out = r.exceptionDetails ? ('异常: ' + r.exceptionDetails.text) : (r.result?.value ?? '(undefined)');
          break;
        }
        case 'shot': {
          const r = await send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(args[0], Buffer.from(r.data, 'base64'));
          out = '已保存 ' + args[0];
          break;
        }
        case 'nav': {
          await send('Page.navigate', { url: args[0] });
          await new Promise(r => setTimeout(r, 2500));
          out = '已导航 ' + args[0];
          break;
        }
        case 'click': {
          const r = await send('Runtime.evaluate', {
            expression: `(function(){var el=document.querySelector(${JSON.stringify(args[0])});if(!el)return 'NOT_FOUND';el.scrollIntoView({block:'center'});var r2=el.getBoundingClientRect();return JSON.stringify({x:r2.x+r2.width/2,y:r2.y+r2.height/2,txt:(el.innerText||el.tagName).slice(0,80)});})()`,
            returnByValue: true });
          const pos = typeof r.result?.value === 'string' ? JSON.parse(r.result.value) : r.result?.value;
          if (!pos || pos === 'NOT_FOUND') { out = 'NOT_FOUND ' + args[0]; break; }
          await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y });
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
          out = 'CLICKED:' + pos.txt;
          break;
        }
        case 'clickxy': {
          const x = Math.round(args[0]), y = Math.round(args[1]);
          await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
          out = 'CLICKED_XY:' + x + ',' + y;
          break;
        }
        case 'clicktext': {
          const r = await send('Runtime.evaluate', {
            expression: `(function(){var t=${JSON.stringify(args[0])};var els=[...document.querySelectorAll('button,a,div[role=button],span,label')];var el=els.find(e=>e.innerText&&e.innerText.trim().includes(t)&&e.offsetParent!==null);if(!el)return 'NOT_FOUND';el.scrollIntoView({block:'center'});var r2=el.getBoundingClientRect();return JSON.stringify({x:r2.x+r2.width/2,y:r2.y+r2.height/2,txt:el.innerText.trim().slice(0,80)});})()`,
            returnByValue: true });
          const pos = typeof r.result?.value === 'string' ? JSON.parse(r.result.value) : r.result?.value;
          if (!pos || pos === 'NOT_FOUND') { out = 'NOT_FOUND ' + args[0]; break; }
          await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y });
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
          out = 'CLICKED:' + pos.txt;
          break;
        }
        case 'upload': {
          const { root } = await send('DOM.getDocument', { depth: -1, pierce: true });
          const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: args[0] });
          if (!nodeId) { out = 'NOT_FOUND ' + args[0]; break; }
          await send('DOM.setFileInputFiles', { files: [args[1]], nodeId });
          out = '已设置文件 ' + args[1];
          break;
        }
        case 'inputs': {
          const r = await send('Runtime.evaluate', {
            expression: `JSON.stringify([...document.querySelectorAll('input,button,[role=button],textarea')].map((e,i)=>({i,tag:e.tagName,type:e.type||'',ph:e.placeholder||'',txt:(e.innerText||'').trim().slice(0,50),cls:(e.className||'').toString().slice(0,60)})).slice(0,60))`,
            returnByValue: true });
          out = r.result?.value;
          break;
        }
        case 'url': {
          const r = await send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
          out = r.result?.value;
          break;
        }
        // 双 Provider Tab：新开标签页但不切换当前 target（切换用 switch）。
        case 'open': {
          const url = String(args[0] || 'about:blank');
          const r = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
          const txt = await r.text();
          if (!r.ok) throw new Error('OPEN_TAB_FAILED ' + txt.slice(0, 120));
          out = '已打开标签页 ' + url;
          break;
        }
        case 'tabs': {
          const list = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json())
            .filter(t => t.type === 'page')
            .map(t => ({ id: t.id, url: t.url || '', title: t.title || '' }));
          out = JSON.stringify(list);
          break;
        }
        // 检查 Google 账号登录态：打开 myaccount 页判断是账号页还是登录页
        case 'glogin': {
          await send('Page.navigate', { url: 'https://myaccount.google.com/' });
          await new Promise(r => setTimeout(r, 5000));
          const r = await send('Runtime.evaluate', {
            expression: `(function(){
              var h = location.href;
              var t = (document.title||'').trim();
              var b = (document.body?document.body.innerText:'').slice(0,400);
              var gmail = (b.match(/[\\w.+-]+@[\\w-]+\\.[\\w.]+/)||[])[0] || '';
              return JSON.stringify({url:h, title:t, email:gmail,
                logged: !/\\/v3\\/signin|accounts\\.google\\.com\\/(signin|v3)|ServiceLogin/i.test(h)});
            })()`,
            returnByValue: true, awaitPromise: true });
          out = r.result?.value ?? r.exceptionDetails?.text;
          break;
        }
        case 'wait':
          await new Promise(r => setTimeout(r, Number(args[0])));
          out = 'waited ' + args[0];
          break;
        case 'switch': {
          targetKeyword = args[0];
          if (ws) { try { ws.close(); } catch {} ws = null; }
          await ensure();
          const r = await send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
          out = '已切换到 ' + r.result?.value;
          break;
        }
        // 清理幽灵/恢复页面: {"cmd":"clean"}
        // 用途：关闭 Chrome 恢复会话产生的错误页（如 http://0.0.3.132/）、
        // 以及所有不含 targetKeyword 的无关标签页，只保留当前操作目标。
        case 'clean': {
          const list = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json())
            .filter(t => t.type === 'page');
          const keep = list.find(t => t.id === currentTargetId) || list.find(t => t.url.includes(targetKeyword));
          const junk = list.filter(t => t !== keep);
          const closed = [];
          for (const t of junk) {
            try { await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`); closed.push((t.url || '').slice(0, 60)); } catch {}
          }
          out = JSON.stringify({ kept: keep ? keep.url.slice(0, 80) : '无', closed }, null, 1);
          break;
        }
        // 从文件执行 JS，避开 shell 转义问题: {"cmd":"evalfile","args":["D:/x.js"]}
        // 可信输入文本（需先聚焦输入框）: {"cmd":"type","args":["文本"]}
        case 'type': {
          await send('Input.insertText', { text: args[0] });
          out = '已输入 ' + args[0].slice(0, 30);
          break;
        }
        // 模拟组合键（用于 Ctrl+V 粘贴）: {"cmd":"key","args":["ctrl+v"]}
        case 'key': {
          const parts = String(args[0] || '').toLowerCase().split('+');
          const m = { ctrl: parts.includes('ctrl'), alt: parts.includes('alt'), shift: parts.includes('shift') };
          const main = parts[parts.length - 1];
          const keyMap = { v: [86, 'KeyV'], c: [67, 'KeyC'], x: [88, 'KeyX'], a: [65, 'KeyA'], z: [90, 'KeyZ'], enter: [13, 'Enter'], backspace: [8, 'Backspace'] };
          const km = keyMap[main] || [main.toUpperCase().charCodeAt(0), (main[0].toUpperCase() + main.slice(1))];
          const mod = (m.ctrl ? 2 : 0) | (m.alt ? 1 : 0) | (m.shift ? 4 : 0);
          const press = async (vk, code, k, mm) => {
            await send('Input.dispatchKeyEvent', { type: 'keyDown', windowsVirtualKeyCode: vk, code, key: k, modifiers: mm });
            await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: vk, code, key: k, modifiers: mm });
          };
          if (m.ctrl) await send('Input.dispatchKeyEvent', { type: 'keyDown', windowsVirtualKeyCode: 17, code: 'ControlLeft', key: 'Control', modifiers: 0 });
          if (m.alt) await send('Input.dispatchKeyEvent', { type: 'keyDown', windowsVirtualKeyCode: 18, code: 'AltLeft', key: 'Alt', modifiers: m.ctrl ? 2 : 0 });
          if (m.shift) await send('Input.dispatchKeyEvent', { type: 'keyDown', windowsVirtualKeyCode: 16, code: 'ShiftLeft', key: 'Shift', modifiers: (m.ctrl ? 2 : 0) + (m.alt ? 1 : 0) });
          await press(km[0], km[1], main.length === 1 ? main : main, mod);
          if (m.shift) await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 16, code: 'ShiftLeft', key: 'Shift', modifiers: (m.ctrl ? 2 : 0) + (m.alt ? 1 : 0) });
          if (m.alt) await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 18, code: 'AltLeft', key: 'Alt', modifiers: m.ctrl ? 2 : 0 });
          if (m.ctrl) await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 17, code: 'ControlLeft', key: 'Control', modifiers: 0 });
          out = '已发送 ' + args[0];
          break;
        }
        case 'evalfile': {
          const code = fs.readFileSync(args[0], 'utf8');
          const r = await send('Runtime.evaluate', { expression: code, returnByValue: true, awaitPromise: true });
          out = r.exceptionDetails ? ('异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 500)) : JSON.stringify(r.result?.value ?? null);
          break;
        }
        default:
          out = '未知命令 ' + cmd;
      }
      res.end(JSON.stringify({ ok: true, result: out }));
    } catch (e) {
      res.end(JSON.stringify({ ok: false, error: String(e.message || e) }));
    }
  });
});

// 先监听 API，再拉起 Chrome：服务永远活着，任何启动失败都能被上层问到真实原因。
server.listen(API, '127.0.0.1', () => {
  log('API 就绪 http://127.0.0.1:' + API);
  bootPromise = bootstrap().catch((e) => {
    touch({ mode: 'bootstrap_error', fatal: 'BOOTSTRAP_ERROR', last_error: String(e.message || e) });
    log('bootstrap 异常:', e.message);
  });
});
process.on('SIGTERM', () => { shuttingDown = true; clearSidecar(); try { chrome?.kill(); } catch {} process.exit(0); });
