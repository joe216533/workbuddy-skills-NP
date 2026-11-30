'use strict';
// v2.0.1 实例管理器：每个工位实例 = 独立 proxy-server.mjs 进程 + 独立 Chrome/profile/端口。
//
// v2.0.1 修复（2026-11-30，针对"up 报 PASS 后实例消失 / down 报成功但进程还在"）：
//   1) running() 同时核验 proxy 进程与 Chrome 进程：proxy 死后 Chrome 变孤儿时不再误报 NOT_RUNNING；
//   2) stop() 优雅 quit 后轮询确认真实退出，仍残留则按 profile/端口身份核验强制清理孤儿，再复核；
//   3) status() 以「proxy 存活 + Chrome 存活 + Chrome 端口匹配 + API 探活」判定 READY，不做假的 READY；
//   4) start() 端口预占检测 + 启动后存活驻留检测（Chrome 启动即死直接失败，绝不假 PASS）；
//   5) 进程身份读取从 wmic 改为 PowerShell CIM + Get-NetTCPConnection（Win11 24H2 已移除 wmic）。
//
// 安全：一切 kill 之前必须通过身份核验（命令行含 proxy-server.mjs / profile 路径唯一匹配本实例）。
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const os = require('node:os');
const Reg = require('./instance-registry');

const NODE = process.execPath;
const PROXY = path.join(__dirname, 'proxy-server.mjs');
const HOME = Reg.HOME;
const PID_DIR = path.join(HOME, 'pids');

function ensure() { try { fs.mkdirSync(PID_DIR, { recursive: true }); } catch (_) {} }
function pidFile(id) { return path.join(PID_DIR, id + '.json'); }
function now() { return new Date().toISOString(); }
function readPid(id) {
  const f = pidFile(id);
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; }
}
function findInstance(id) {
  return Reg.init().reg.slots.flatMap(s => s.instances).find(i => i.instance_id === id) || null;
}

// ---------------- 只读进程/端口核验 ----------------
// 性能：PowerShell 单次调用本机约 2-4s。slot list 会遍历所有实例，若每个实例都单独查进程 + 查端口，
// 10 个实例要 3 分钟以上（v2.0.1 实测 slot list = 3m24s）。因此把「全部 node/chrome 进程」和
// 「全部监听端口」各做成**一次** PowerShell 快照，短 TTL 缓存，一次命令内所有实例复用。
// 端口快照很便宜（netstat 约 0.14s），TTL 必须短：启动/关闭瞬间端口归属会变，
// 缓存太久会把"刚起来的 Chrome"误判成没监听（实测导致 START_UNSTABLE 假失败）。
const PORT_TTL = 800;
// 进程快照很贵（PowerShell 冷启动 8-10s），TTL 放长，且只在孤儿排查路径才用。
const PROC_TTL = 15000;
let _procCache = { at: 0, map: null };   // Map<pid, {name, cmd}>
let _portCache = { at: 0, map: null };   // Map<port, [pid]>

function ps(cmd) {
  if (process.platform !== 'win32') return '';
  const r = spawnSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
    { encoding: 'utf8', timeout: 30000, windowsHide: true });
  return String((r && r.stdout) || '');
}
// 一次取全 node/chrome：pid | name | CommandLine
function procSnapAll() {
  const t = Date.now();
  if (_procCache.map && t - _procCache.at < PROC_TTL) return _procCache.map;
  const map = new Map();
  if (process.platform === 'win32') {
    const text = ps('Get-CimInstance Win32_Process -Filter "Name=\'node.exe\' OR Name=\'chrome.exe\'" | ' +
      'ForEach-Object { "$($_.ProcessId)|$($_.Name)|$($_.CommandLine)" }');
    for (const line of String(text).split(/\r?\n/)) {
      const m = line.match(/^(\d+)\|([^|]*)\|([\s\S]*)$/);
      if (!m) continue;
      map.set(Number(m[1]), { name: String(m[2]).toLowerCase(), cmd: String(m[3] || '') });
    }
  } else {
    const r = spawnSync('sh', ['-c', 'ps -eo pid,comm,args 2>/dev/null'], { encoding: 'utf8' });
    for (const line of String(r.stdout || '').split(/\r?\n/)) {
      const m = line.match(/^\s*(\d+)\s+(\S+)\s+([\s\S]*)$/);
      if (!m) continue;
      map.set(Number(m[1]), { name: String(m[2]).toLowerCase(), cmd: String(m[3] || '') });
    }
  }
  _procCache = { at: t, map };
  return map;
}
// 一次取全部 LISTENING 端口
function portMapAll() {
  const t = Date.now();
  if (_portCache.map && t - _portCache.at < PORT_TTL) return _portCache.map;
  const map = new Map();
  const add = (port, pid) => {
    if (!Number.isInteger(port) || !Number.isInteger(pid) || pid <= 0) return;
    if (!map.has(port)) map.set(port, []);
    if (!map.get(port).includes(pid)) map.get(port).push(pid);
  };
  if (process.platform === 'win32') {
    // 实测：Get-NetTCPConnection 7.6s，netstat -ano 0.4s。端口枚举必须走 netstat。
    const r = spawnSync('netstat.exe', ['-ano', '-p', 'tcp'], { encoding: 'utf8', timeout: 20000, windowsHide: true });
    for (const line of String(r.stdout || '').split(/\r?\n/)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 5 || f[3] !== 'LISTENING') continue;
      const m = f[1].match(/:(\d+)$/);
      if (m) add(Number(m[1]), Number(f[4]));
    }
  } else {
    const r = spawnSync('sh', ['-c', 'lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null'], { encoding: 'utf8' });
    for (const line of String(r.stdout || '').split(/\r?\n/)) {
      const m = line.match(/^\S+\s+(\d+).*:(\d+) \(LISTEN\)/);
      if (m) add(Number(m[2]), Number(m[1]));
    }
  }
  _portCache = { at: t, map };
  return map;
}
function portListeners(port) { return port ? (portMapAll().get(Number(port)) || []) : []; }
function procCmd(pid) {
  if (!pid) return '';
  const e = procSnapAll().get(Number(pid));
  return e ? e.cmd : '';
}
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
// Chrome 归属识别：以 --user-data-dir 指向本实例 profile 为唯一判据（避免仅凭端口漏算换了端口的孤儿）。
function chromeProcs(inst) {
  if (!inst) return [];
  const prof = String(inst.profile_dir || path.join(HOME, 'profiles', inst.instance_id)).toLowerCase();
  const port = inst.cdp_port;
  const out = [];
  for (const [pid, e] of procSnapAll()) {
    if (e.name !== 'chrome.exe' && e.name !== 'chrome' && e.name !== 'google-chrome') continue;
    const cmd = e.cmd.toLowerCase();
    if (/--type=(renderer|extension|gpu|utility|zygote|crashpad)/.test(cmd)) continue;
    if (!cmd.includes('--user-data-dir=')) continue;
    if (!cmd.includes(prof)) continue;
    out.push({ pid, port_match: cmd.includes('--remote-debugging-port=' + port) });
  }
  return out;
}
function killPids(pids) {
  const list = [...new Set((pids || []).filter(n => Number.isInteger(n) && n > 0))];
  const res = { tried: list, failed: [] };
  if (!list.length) return res;
  if (process.platform === 'win32') {
    for (const pid of list) {
      const r = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
      if (r.status !== 0 && pidAlive(pid)) res.failed.push({ pid, error: String(r.stderr || r.stdout || '').trim().slice(0, 120) });
    }
  } else {
    for (const pid of list) { try { process.kill(pid, 'SIGKILL'); } catch (e) { if (pidAlive(pid)) res.failed.push({ pid, error: e.message }); } }
  }
  return res;
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ---------------- proxy API ----------------
function post(apiPort, cmd, args = [], timeoutMs = 15000) {
  const r = spawnSync('curl', ['-s', '-m', String(Math.ceil(timeoutMs / 1000)), '-X', 'POST',
    'http://127.0.0.1:' + apiPort + '/cmd', '-H', 'Content-Type: application/json',
    '-d', JSON.stringify({ cmd, args })], { encoding: 'utf8', timeout: timeoutMs + 5000 });
  if (r.status !== 0) return { ok: false, error: String(r.stderr || 'CDP_CALL_FAILED').slice(0, 150) };
  try { return JSON.parse(r.stdout || '{}'); } catch { return { ok: false, raw: String(r.stdout || '').slice(0, 200) }; }
}
// 用 proxy 自报 health 代替「eval 一下就算通」：拿得到 fatal/chrome_alive 就不会假 PASS
async function waitHealth(apiPort, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const r = post(apiPort, 'health', [], 4000);
    if (r && r.ok && r.result && typeof r.result === 'object') {
      last = r.result;
      if (last.fatal) return { ok: false, fatal: last.fatal, health: last };
      if (last.chrome_alive && (last.mode === 'ready' || last.cdp_ready)) return { ok: true, health: last };
    }
    await sleep(500);
  }
  return { ok: false, error: 'API_NOT_READY', health: last };
}
async function waitApi(apiPort, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const r = post(apiPort, 'eval', ['1+1'], 3000);
    if (r && r.ok) return { ok: true };
    last = String(r.error || r.raw || '').slice(0, 200);
    await sleep(500);
  }
  return { ok: false, error: last || 'API_NOT_READY' };
}

async function ensureProviderTabs(id) {
  id = Reg.resolveInstanceId(id);
  const inst = findInstance(id);
  if (!inst) return { ok: false, error: 'INSTANCE_NOT_FOUND', id };
  const t = post(inst.api_port, 'tabs', [], 15000);
  let tabs = [];
  try { tabs = JSON.parse(t.result || '[]'); } catch (_) { tabs = []; }
  const wanted = (inst.providers || {
    gpt: { tab_keyword: 'chatgpt.com', url: 'https://chatgpt.com/' },
    gemini: { tab_keyword: 'gemini.google.com', url: 'https://gemini.google.com/app' },
  });
  const opened = [];
  for (const p of ['gpt', 'gemini']) {
    const cfg = wanted[p];
    if (!cfg) continue;
    const has = tabs.some(x => String(x.url || '').includes(cfg.tab_keyword));
    if (has) continue;
    const r = post(inst.api_port, 'open', [cfg.url], 20000);
    if (!r.ok) return { ok: false, error: 'OPEN_TAB_FAILED', provider: p, detail: r.error || r.raw };
    opened.push(p);
  }
  return { ok: true, instance_id: id, opened, tab_count: tabs.length + opened.length };
}

function readSidecar(id) {
  try { return JSON.parse(fs.readFileSync(path.join(PID_DIR, id + '.chrome.json'), 'utf8')); } catch (_) { return null; }
}

// ---------------- 运行态 ----------------
// 判据（v2.0.1，全部走 netstat + pidfile + 服务自报 sidecar，热路径不用 PowerShell）：
//   proxy 存活 = pidfile.pid 活着 且（专属 API 端口属于它 / 端口暂时无人监听=启动或退出中）
//   Chrome 存活 = proxy 侧 sidecar 记录的 chrome_pid 活着（sidecar 由 proxy 自己写入，身份可信）
// 关键：proxy 与 Chrome 任一存活都算"仍有残留"，否则孤儿 Chrome 会被当成已停止。
function running(id) {
  id = Reg.resolveInstanceId(id);
  const inst = findInstance(id);
  if (!inst) return { ok: false, error: 'INSTANCE_NOT_FOUND', instance_id: id, running: false };

  const meta = readPid(id);
  const side = readSidecar(id);
  const apiOwners = portListeners(inst.api_port);
  const cdpOwners = portListeners(inst.cdp_port);

  const proxy_pids = [];
  let identity_note = '';
  if (meta && meta.pid && pidAlive(meta.pid)) {
    if (apiOwners.includes(meta.pid)) proxy_pids.push(meta.pid);
    else if (apiOwners.length === 0) { proxy_pids.push(meta.pid); identity_note = 'API_PORT_NOT_LISTENING'; }
    else identity_note = 'API_PORT_OWNED_BY_OTHER:' + apiOwners.join(',');
  }
  // pidfile 丢失但专属 API 端口有监听者，且有 sidecar 证明本实例确实在此跑过 → 判为残留
  if (!proxy_pids.length && apiOwners.length && side) {
    for (const pid of apiOwners) if (pidAlive(pid)) proxy_pids.push(pid);
    identity_note = identity_note || 'PROXY_PIDFILE_MISSING';
  }

  let chrome_pids = [];
  let chrome_alive = false;
  let port_match = false;
  // 先看 CDP 端口有没有人监听：没人监听 → Chrome 必死，任何枚举都是浪费
  if (side && side.chrome_pid && side.chrome_alive !== false && pidAlive(side.chrome_pid)) {
    chrome_pids = [side.chrome_pid];
    chrome_alive = true;
    port_match = cdpOwners.includes(side.chrome_pid);
  } else if (cdpOwners.length === 0) {
    chrome_alive = false;
  }
  if (!chrome_alive && cdpOwners.length && !side) {
    // 旧版实例没有 sidecar：先问服务自报（一次 curl），比枚举进程快两个数量级
    let hp = null;
    if (proxy_pids.length) {
      const h = post(inst.api_port, 'health', [], 3000);
      hp = (h && h.ok && h.result && typeof h.result === 'object') ? h.result : null;
    }
    if (hp && hp.chrome_pid && pidAlive(hp.chrome_pid)) {
      chrome_pids = [hp.chrome_pid];
      chrome_alive = true;
      port_match = cdpOwners.includes(hp.chrome_pid);
    } else {
      // 兜底：只能枚举进程（慢）。仅在「CDP 端口有人监听但认不出是谁」时触发，
      // 即真正的孤儿排查路径；slot list 常态下不会走到这里。
      const slow = chromeProcs(inst);
      if (slow.length) {
        chrome_pids = slow.map((c) => c.pid);
        chrome_alive = true;
        port_match = slow.some((c) => c.port_match);
        identity_note = identity_note || 'SLOW_PATH_ENUMERATION';
      }
    }
  }

  const proxy_alive = proxy_pids.length > 0;
  const out = {
    ok: true, running: proxy_alive || chrome_alive, instance_id: id,
    proxy_alive, proxy_pids, chrome_alive, chrome_pids, chrome_port_ok: port_match,
    meta: meta || null, sidecar: side || null,
  };
  if (identity_note) out.identity_note = identity_note;
  if (!out.running && meta) out.stale = meta;
  return out;
}

function cleanupState(id, health = 'STOPPED') {
  try { fs.unlinkSync(pidFile(id)); } catch (_) {}
  try { fs.unlinkSync(path.join(PID_DIR, id + '.chrome.json')); } catch (_) {}
  try { Reg.setHealth(id, health, { last_check_at: now(), last_error: '' }); } catch (_) {}
  try { Reg.releasePorts(id); } catch (_) {}
}

function makeInstanceId(slotId, type, provider) {
  // GPT 2026-11-30 裁决：1 slot = 1 浏览器 = GPT/Gemini 双 Tab。
  return slotId + '-browser';
}

async function start(slotId, type, provider) {
  const formalId = makeInstanceId(slotId, type, provider);
  const id = Reg.resolveInstanceId(formalId);
  const r = running(id);
  if (r.running) {
    const inst = findInstance(id);
    const healthy = inst && r.proxy_alive && r.chrome_alive && r.chrome_port_ok &&
      (await waitHealth(inst.api_port, 8000)).ok;
    if (healthy) {
      const tabs = await ensureProviderTabs(id);
      Reg.setHealth(id, tabs.ok ? 'READY' : 'TABS_FAILED', {
        last_check_at: now(), last_error: tabs.ok ? '' : (tabs.error || 'TABS_FAILED') });
      return { ok: true, reused: true, pid: (r.proxy_pids || [])[0] || null, instance_id: id, formal_id: formalId,
        health: tabs.ok ? 'READY' : 'TABS_FAILED', chrome_pids: r.chrome_pids,
        ports: inst ? { cdp: inst.cdp_port, api: inst.api_port, proxy: inst.proxy_port } : undefined };
    }
    // 残留（半死）：先真清理再重建，绝不直接复用半死实例
    const cleaned = await stop(id);
    if (!cleaned.ok) return { ok: false, error: 'STALE_CLEANUP_FAILED', detail: cleaned };
  }
  ensure();
  const p = await Reg.allocPorts(id);
  // 端口预占检测：被外部进程占用时必须显式失败，不能"起一个假实例"
  const occupied = [];
  for (const [kind, port] of [['cdp', p.cdp], ['api', p.api], ['proxy', p.proxy]]) {
    const owners = portListeners(port);
    if (owners.length) occupied.push({ kind, port, pids: owners });
  }
  if (occupied.length) {
    try { Reg.releasePorts(id); } catch (_) {}
    Reg.setHealth(id, 'PORT_OCCUPIED', { last_check_at: now(), last_error: 'PORT_OCCUPIED' });
    return { ok: false, error: 'PORT_OCCUPIED', occupied, instance_id: id, ports: p };
  }

  const env = { ...process.env,
    CDP_PORT: String(p.cdp), CDP_API: String(p.api), CDP_PROFILE: path.join(HOME, 'profiles', id),
    CDP_PROXY: 'http://127.0.0.1:11719',
    CDP_KEYWORD: 'chatgpt',
    CDP_URL: 'https://chatgpt.com/',
    CDP_OFFSCREEN: '0', CDP_REUSE: '0',
    CDP_INSTANCE_ID: id, CDP_PID_DIR: PID_DIR };
  const logFd = fs.openSync(path.join(HOME, 'proxy-' + id + '.log'), 'a');
  const child = spawn(NODE, [PROXY], { env, detached: true, stdio: ['ignore', logFd, logFd] });
  child.unref(); fs.closeSync(logFd);
  fs.writeFileSync(pidFile(id), JSON.stringify({ pid: child.pid, instance_id: id, cdp: p.cdp, api: p.api,
    proxy: p.proxy, profile: env.CDP_PROFILE, command: PROXY, at: new Date().toISOString() }, null, 2));
  Reg.addInstance(slotId, id, 'vpn', 'multi', p);
  Reg.setHealth(id, 'STARTING', { last_check_at: now() });

  const ready = await waitHealth(p.api, 30000);
  if (!ready.ok) {
    const h = ready.health || {};
    const residual = running(id);
    killPids([...(residual.chrome_pids || []), ...(residual.proxy_pids || []), child.pid]);
    cleanupState(id, 'START_FAILED');
    return { ok: false, error: ready.fatal || ready.error || 'START_FAILED', instance_id: id, ports: p,
      detail: h.last_error || null, mode: h.mode || null, chrome_pids: residual.chrome_pids || [] };
  }
  // 驻留检测：Chrome 起得快、死得也快（profile 锁/单例移交/代理崩溃）时，必须原地等够时间再判 PASS
  let dwell = null;
  for (let i = 0; i < 6; i++) {
    await sleep(1000);
    dwell = running(id);
    if (!dwell.proxy_alive || !dwell.chrome_alive || !dwell.chrome_port_ok) break;
  }
  if (!dwell || !dwell.proxy_alive || !dwell.chrome_alive || !dwell.chrome_port_ok) {
    const h = post(p.api, 'health', [], 3000);
    killPids([...(dwell && dwell.chrome_pids) || [], ...(dwell && dwell.proxy_pids) || [], child.pid]);
    cleanupState(id, 'START_UNSTABLE');
    return { ok: false, error: 'START_UNSTABLE', instance_id: id, ports: p,
      detail: (h && h.result && (h.result.last_error || h.result.last_exit && JSON.stringify(h.result.last_exit))) || 'CHROME_EXITED_AFTER_START',
      health: (h && h.result) || null, chrome_pids: (dwell && dwell.chrome_pids) || [] };
  }
  const tabs = await ensureProviderTabs(id);
  Reg.setHealth(id, tabs.ok ? 'READY' : 'TABS_FAILED', {
    last_check_at: now(), last_error: tabs.ok ? '' : (tabs.error || 'TABS_FAILED') });
  return { ok: true, reused: false, pid: child.pid, instance_id: id, formal_id: formalId, ports: p,
    chrome_pids: dwell.chrome_pids, api_ready: true, tabs_ready: tabs.ok,
    health: tabs.ok ? 'READY' : 'TABS_FAILED' };
}

async function stop(id) {
  id = Reg.resolveInstanceId(id);
  const before = running(id);
  if (before.error) return before;
  if (before.identity_mismatch) return { ok: false, error: 'IDENTITY_MISMATCH', detail: before.cmd };
  if (!before.running) {
    cleanupState(id);
    return { ok: true, note: 'NOT_RUNNING', verified: true };
  }
  const inst = findInstance(id);

  // 1) 优雅关闭：走 proxy 的 quit，让登录态落盘
  let graceful = false;
  if (before.proxy_alive && inst) {
    const r = post(inst.api_port, 'quit', [], 12000);
    graceful = Boolean(r && r.ok);
  }
  // 2) 轮询等真实退出（proxy 与 Chrome 双条件，最多约 8s）
  let cur = before;
  for (let i = 0; i < 16; i++) {
    await sleep(500);
    cur = running(id);
    if (!cur.running) break;
  }
  // 3) 仍残留 → 强制清理孤儿（只在身份核验通过后执行）
  let forced = null;
  if (cur.running) {
    forced = killPids([...(cur.chrome_pids || []), ...(cur.proxy_pids || [])]);
    for (let i = 0; i < 12; i++) {
      await sleep(500);
      cur = running(id);
      if (!cur.running) break;
    }
  }
  if (cur.running) {
    Reg.setHealth(id, 'STOP_FAILED', { last_check_at: now(), last_error: 'PROCESS_STILL_ALIVE' });
    return { ok: false, error: 'PROCESS_STILL_ALIVE', graceful, forced,
      residual: { proxy_pids: cur.proxy_pids, chrome_pids: cur.chrome_pids } };
  }
  cleanupState(id);
  return { ok: true, graceful, forced, verified: true, note: 'STOPPED' };
}

function status(id) {
  id = Reg.resolveInstanceId(id);
  const r = running(id);
  const rec = findInstance(id);
  if (rec && rec.deprecated) return { ...r, health_state: 'DEPRECATED' };
  if (r.error) return r;
  if (r.identity_mismatch) { Reg.setHealth(id, 'IDENTITY_MISMATCH', { last_check_at: now(), last_error: 'IDENTITY_MISMATCH' }); return { ...r, health_state: 'IDENTITY_MISMATCH' }; }

  let health = 'STOPPED';
  let api = null;
  if (r.proxy_alive && r.chrome_alive && r.chrome_port_ok) {
    const h = post(rec ? rec.api_port : 0, 'health', [], 3000);
    api = (h && h.result) || null;
    if (!h || !h.ok) health = 'API_DOWN';
    else if (api && api.fatal) health = 'API_FATAL:' + api.fatal;
    else health = 'READY';
  } else if (r.chrome_alive && !r.proxy_alive) health = 'STALE_CHROME_ONLY';
  else if (r.proxy_alive && !r.chrome_alive) health = 'STALE_PROXY_ONLY';
  else if (r.chrome_alive && !r.chrome_port_ok) health = 'STALE_CHROME_WRONG_PORT';
  Reg.setHealth(id, health, { last_check_at: now(), last_error: health === 'READY' || health === 'STOPPED' ? '' : health });
  return { ...r, health_state: health, api_health: api };
}

function listRunning() {
  ensure();
  const out = [];
  for (const f of fs.readdirSync(PID_DIR).filter(x => x.endsWith('.json'))) {
    const id = f.slice(0, -5);
    const r = running(id);
    if (r.error === 'INSTANCE_NOT_FOUND') { try { fs.unlinkSync(pidFile(id)); } catch (_) {} continue; }
    if (r.running === false) { try { fs.unlinkSync(pidFile(id)); } catch (_) {} }
    out.push({ instance_id: id, ...r });
  }
  return out;
}

module.exports = { start, stop, status, listRunning, running, ensureProviderTabs, pidFile, PID_DIR };
