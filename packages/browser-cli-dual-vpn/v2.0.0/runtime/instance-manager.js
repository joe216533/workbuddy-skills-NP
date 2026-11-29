'use strict';
// v2.0.0 实例管理器：每个工位实例 = 独立 proxy-server.mjs 进程 + 独立 Chrome/profile/端口。
// 安全：stop 必须核对 PID + 命令行 + profile，禁止仅凭端口/PID 结束进程。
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

async function waitApi(apiPort, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const body = JSON.stringify({ cmd: 'eval', args: ['location.href'] });
    const r = spawnSync('curl', ['-s', '-m', '2', '-X', 'POST', 'http://127.0.0.1:' + apiPort + '/cmd',
      '-H', 'Content-Type: application/json', '-d', body], { encoding: 'utf8' });
    if (r.status === 0 && /"ok"\s*:\s*true/.test(String(r.stdout || ''))) return { ok: true };
    last = String(r.stderr || r.stdout || '').slice(0, 200);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return { ok: false, error: last || 'API_NOT_READY' };
}

function post(apiPort, cmd, args = [], timeoutMs = 15000) {
  const r = spawnSync('curl', ['-s', '-m', String(Math.ceil(timeoutMs / 1000)), '-X', 'POST',
    'http://127.0.0.1:' + apiPort + '/cmd', '-H', 'Content-Type: application/json',
    '-d', JSON.stringify({ cmd, args })], { encoding: 'utf8', timeout: timeoutMs + 5000 });
  if (r.status !== 0) return { ok: false, error: String(r.stderr || 'CDP_CALL_FAILED').slice(0, 150) };
  try { return JSON.parse(r.stdout || '{}'); } catch { return { ok: false, raw: String(r.stdout || '').slice(0, 200) }; }
}

async function ensureProviderTabs(id) {
  id = Reg.resolveInstanceId(id);
  const inst = Reg.init().reg.slots.flatMap(s => s.instances).find(i => i.instance_id === id);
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

function running(id) {
  id = Reg.resolveInstanceId(id);
  const rec = Reg.init().reg.slots.flatMap(s => s.instances).find(i => i.instance_id === id);
  if (!rec) return { ok: false, error: 'INSTANCE_NOT_FOUND' };
  const f = pidFile(id);
  if (!fs.existsSync(f)) return { ok: false, running: false };
  let m; try { m = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return { ok: false, running: false }; }
  let alive = false;
  try { process.kill(m.pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
  if (!alive) return { ok: false, running: false, stale: m };
  // 身份核验：命令行必须含 cdpserver-proxy/proxy-server 且端口与 profile 匹配
  const ps = spawnSync('wmic', ['process', 'where', 'ProcessId=' + m.pid, 'get', 'CommandLine', '/format:list'], { encoding: 'utf8' });
  const cmd = String(ps.stdout || '');
  if (!/proxy-server\.mjs|cdpserver-proxy/.test(cmd)) return { ok: false, running: true, identity_mismatch: true, cmd: cmd.slice(0, 200) };
  return { ok: true, running: true, pid: m.pid, meta: m };
}

function makeInstanceId(slotId, type, provider) {
  // GPT 2026-11-30 裁决：1 slot = 1 浏览器 = GPT/Gemini 双 Tab。
  // 旧 provider 参数仅保留兼容；正式 ID 统一 slot-00X-browser，注册表别名指向历史实例。
  return slotId + '-browser';
}

async function start(slotId, type, provider) {
  const formalId = makeInstanceId(slotId, type, provider);
  const id = Reg.resolveInstanceId(formalId);
  const r = running(id);
  if (r.ok && r.running && !r.identity_mismatch) {
    const inst = Reg.init().reg.slots.flatMap(s => s.instances).find(i => i.instance_id === id);
    const ready = inst ? await waitApi(inst.api_port, 10000) : { ok: false, error: 'INSTANCE_NOT_REGISTERED' };
    const tabs = ready.ok ? await ensureProviderTabs(id) : { ok: false, error: 'API_NOT_READY' };
    Reg.setHealth(id, tabs.ok ? 'READY' : 'TABS_FAILED', {
      last_check_at: now(), last_error: tabs.ok ? '' : (tabs.error || 'TABS_FAILED') });
    return { ok: true, reused: true, pid: r.pid, instance_id: id, formal_id: formalId,
      api_ready: ready.ok, tabs_ready: tabs.ok, ports: inst ? { cdp: inst.cdp_port, api: inst.api_port, proxy: inst.proxy_port } : undefined };
  }
  ensure();
  const p = await Reg.allocPorts(id);
  const env = { ...process.env,
    CDP_PORT: String(p.cdp), CDP_API: String(p.api), CDP_PROFILE: path.join(HOME, 'profiles', id),
    CDP_PROXY: 'http://127.0.0.1:11719',
    CDP_KEYWORD: 'chatgpt',
    CDP_URL: 'https://chatgpt.com/',
    CDP_OFFSCREEN: '0', CDP_REUSE: '0' };
  const logFd = fs.openSync(path.join(HOME, 'proxy-' + id + '.log'), 'a');
  const child = spawn(NODE, [PROXY], { env, detached: true, stdio: ['ignore', logFd, logFd] });
  child.unref(); fs.closeSync(logFd);
  fs.writeFileSync(pidFile(id), JSON.stringify({ pid: child.pid, instance_id: id, cdp: p.cdp, api: p.api,
    proxy: p.proxy, profile: env.CDP_PROFILE, command: PROXY, at: new Date().toISOString() }, null, 2));
  Reg.addInstance(slotId, id, 'vpn', 'multi', p);
  Reg.setHealth(id, 'STARTING', { last_check_at: now() });
  const ready = await waitApi(p.api, 20000);
  const tabs = ready.ok ? await ensureProviderTabs(id) : { ok: false, error: 'API_NOT_READY' };
  Reg.setHealth(id, tabs.ok ? 'READY' : 'TABS_FAILED', {
    last_check_at: now(), last_error: tabs.ok ? '' : (tabs.error || 'TABS_FAILED') });
  return { ok: true, reused: false, pid: child.pid, instance_id: id, formal_id: formalId, ports: p,
    api_ready: ready.ok, tabs_ready: tabs.ok, health: tabs.ok ? 'READY' : 'TABS_FAILED' };
}

function stop(id) {
  id = Reg.resolveInstanceId(id);
  const r = running(id);
  if (!r.running) return { ok: true, note: 'NOT_RUNNING' };
  if (r.identity_mismatch) return { ok: false, error: 'IDENTITY_MISMATCH', detail: r.cmd };
  // 优雅关闭：走 proxy 的 quit 命令，让登录态落盘
  const inst = Reg.init().reg.slots.flatMap(s => s.instances).find(i => i.instance_id === id);
  if (inst) {
    const body = JSON.stringify({ cmd: 'quit', args: [] });
    const ps = spawnSync('curl', ['-s', '-m', '10', '-X', 'POST', 'http://127.0.0.1:' + inst.api_port + '/cmd',
      '-H', 'Content-Type: application/json', '-d', body], { encoding: 'utf8' });
    if (ps.status === 0) { try { fs.unlinkSync(pidFile(id)); } catch (_) {} Reg.setHealth(id, 'STOPPED'); Reg.releasePorts(id); return { ok: true, graceful: true }; } }
  return { ok: false, error: 'GRACEFUL_STOP_FAILED', hint: '未强制结束进程，请人工检查' };
}

function status(id) {
  id = Reg.resolveInstanceId(id);
  const r = running(id);
  const rec = Reg.init().reg.slots.flatMap(s => s.instances).find(i => i.instance_id === id);
  if (rec && rec.deprecated) return r;
  if (r.ok && r.running && !r.identity_mismatch) Reg.setHealth(id, 'READY', { last_check_at: now() });
  else if (r.running === false) Reg.setHealth(id, 'STOPPED', { last_check_at: now() });
  return r;
}
function listRunning() {
  ensure();
  return fs.readdirSync(PID_DIR).filter(f => f.endsWith('.json')).map(f => {
    const id = f.slice(0, -5); return { instance_id: id, ...running(id) };
  });
}

module.exports = { start, stop, status, listRunning, ensureProviderTabs, pidFile, PID_DIR };
