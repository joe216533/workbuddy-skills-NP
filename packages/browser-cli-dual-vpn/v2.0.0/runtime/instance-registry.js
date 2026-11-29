'use strict';
// v2.0.0 多工位实例注册表：5 工位 × 最多 2 出口实例 + 独立代理 + 动态端口池。
// 关键约束：WorkBuddy 不提供稳定对话框ID，因此采用显式绑定：
//   首次调用 → 分配一个空闲 slot → 用户在该 slot 的浏览器手动登录并确认账号 → 写入绑定。
//   后续调用必须显式传 --slot <slot_id>（或环境变量 WB_SLOT），不猜归属。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');
const RLock = require('./resource-lock');

const HOME = path.join(os.homedir(), '.workbuddy', 'browser-cli-dual-vpn');
const REG_FILE = path.join(HOME, 'instance-registry.json');
const PORT_FILE = path.join(HOME, 'port-registry.json');
const CONFIG_FILE = path.join(HOME, 'runtime-config.json');

// GPT 2026-11-30 裁决：扩展池 + 三类端口独立分配；不因同组某个端口被旧版占用而浪费整组。
const POOL = {
  cdp: { start: 9231, end: 9250 },
  api: { start: 9341, end: 9360 },
  proxy: { start: 9361, end: 9380 },
};
const LEGACY_PORTS = new Set([9233, 9342]);

function now() { return new Date().toISOString(); }
function ensure() { try { fs.mkdirSync(HOME, { recursive: true }); } catch (_) {} }
function read(p, fb) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fb; } }
function write(p, o) { ensure(); const t = p + '.tmp'; fs.writeFileSync(t, JSON.stringify(o, null, 2) + '\n', 'utf8'); fs.renameSync(t, p); }
function mid() { return 'machine-' + (crypto.randomUUID ? crypto.randomUUID().slice(0, 8) : Date.now().toString(36)); }

function defaultConfig() {
  return { schema_version: 1, machine_id: mid(), max_slots: 5, max_browsers_per_slot: 2,
    max_browser_instances: 10, max_active_chrome: 10, account_concurrency: { gpt: 5, gemini: 5 },
    auto_recover: true, allow_full_ten: true, created_at: now() };
}
function defaultPorts() {
  const allocations = [];
  for (let i = 0; i < POOL.cdp.end - POOL.cdp.start + 1; i++) allocations.push({
    instance_id: null, cdp_port: POOL.cdp.start + i, api_port: POOL.api.start + i,
    proxy_port: POOL.proxy.start + i, status: 'FREE',
    cdp_status: 'FREE', api_status: 'FREE', proxy_status: 'FREE' });
  return { schema_version: 2, allocations, aliases: { 'slot-001-gpt': 'slot-001-vpn' }, updated_at: now() };
}
function defaultRegistry(cfg) {
  const slots = [];
  for (let i = 1; i <= cfg.max_slots; i++) slots.push({
    slot_id: 'slot-' + String(i).padStart(3, '0'),
    bound_context: null, account_id: null, account_ids: { gpt: null, gemini: null },
    status: 'FREE', instances: [], created_at: now() });
  return { schema_version: 2, architecture: 'single-browser-dual-tab', machine_id: cfg.machine_id,
    aliases: {}, slots, updated_at: now() };
}

function init() {
  ensure();
  let cfg = read(CONFIG_FILE, null);
  if (!cfg || cfg.schema_version !== 1) { cfg = defaultConfig(); write(CONFIG_FILE, cfg); }
  let ports = read(PORT_FILE, null);
  if (!ports || !Array.isArray(ports.allocations) || ports.allocations.length === 0 ||
      ports.schema_version !== 2 || ports.allocations.length < 20) {
    const old = ports && Array.isArray(ports.allocations) ? ports.allocations : [];
    ports = defaultPorts();
    for (const a of old) {
      const n = ports.allocations.find(x => x.cdp_port === a.cdp_port || x.api_port === a.api_port || x.proxy_port === a.proxy_port);
      if (!n || !a.instance_id) continue;
      n.instance_id = a.instance_id; n.status = 'ALLOCATED';
      n.cdp_status = 'ALLOCATED'; n.api_status = 'ALLOCATED'; n.proxy_status = 'ALLOCATED';
      n.cdp_instance = a.instance_id; n.api_instance = a.instance_id; n.proxy_instance = a.instance_id;
    }
    write(PORT_FILE, ports);
  }
  if (!ports.aliases) { ports.aliases = { 'slot-001-gpt': 'slot-001-vpn' }; write(PORT_FILE, ports); }
  let reg = read(REG_FILE, null);
  if (!reg || !Array.isArray(reg.slots) || reg.slots.length === 0) { reg = defaultRegistry(cfg); write(REG_FILE, reg); }
  if (reg.architecture !== 'single-browser-dual-tab') {
    // 10 实例 → 5 slot 双 Tab：保留 GPT 实例为正式浏览器，Gemini 独立实例标 DEPRECATED（不停止、不删 Profile）。
    reg.aliases = reg.aliases || {};
    for (const s of reg.slots) {
      s.account_ids = s.account_ids || { gpt: s.account_id || null, gemini: null };
      const gpt = (s.instances || []).find(i => i.provider === 'gpt' && !i.deprecated);
      if (gpt) {
        gpt.provider = 'multi';
        gpt.slot_type = 'vpn';
        gpt.providers = {
          gpt: { tab_keyword: 'chatgpt.com', url: 'https://chatgpt.com/' },
          gemini: { tab_keyword: 'gemini.google.com', url: 'https://gemini.google.com/app' },
        };
        gpt.deprecated = false;
        reg.aliases[s.slot_id + '-browser'] = gpt.instance_id;
        reg.aliases[s.slot_id + '-gpt'] = gpt.instance_id;
      }
      for (const i of (s.instances || [])) {
        if (i.provider === 'gemini') {
          i.deprecated = true;
          i.health_state = 'DEPRECATED';
          i.deprecated_at = now();
          i.deprecated_reason = 'single-browser-dual-tab: Gemini tab moves into the slot browser profile';
        }
      }
    }
    reg.architecture = 'single-browser-dual-tab';
    reg.schema_version = 2;
    reg.updated_at = now();
    write(REG_FILE, reg);
    ports.aliases = Object.assign({}, ports.aliases || {}, reg.aliases);
    write(PORT_FILE, ports);
  }
  return { cfg, ports, reg };
}

function portAvailable(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}
function classifyOccupied(port) {
  return LEGACY_PORTS.has(port) ? 'LEGACY_OCCUPIED' : 'EXTERNAL_OCCUPIED';
}
async function refreshPortStatus(ports) {
  for (const a of ports.allocations) {
    for (const kind of ['cdp', 'api', 'proxy']) {
      const key = kind + '_status';
      const ownerKey = kind + '_instance';
      if (a[key] === 'ALLOCATED') continue;
      const ok = await portAvailable(a[kind + '_port']);
      a[key] = ok ? 'FREE' : classifyOccupied(a[kind + '_port']);
      if (ok) delete a[ownerKey];
    }
  }
  write(PORT_FILE, ports);
}
async function allocPorts(instanceId) {
  const lock = RLock.acquire('port-allocation', { owner: 'instance-registry.alloc:' + instanceId, waitMs: 60000 });
  if (!lock.ok) throw new Error('PORT_ALLOC_LOCK_TIMEOUT');
  try {
    const { ports } = init();
    await refreshPortStatus(ports);
    const pick = async (kind) => {
      for (const a of ports.allocations) {
        if (a[kind + '_status'] !== 'FREE') continue;
        if (!(await portAvailable(a[kind + '_port']))) { a[kind + '_status'] = classifyOccupied(a[kind + '_port']); continue; }
        return a;
      }
      return null;
    };
    const cdp = await pick('cdp');
    const api = await pick('api');
    const proxy = await pick('proxy');
    if (!cdp || !api || !proxy) throw new Error('PORT_POOL_EXHAUSTED');
    cdp.cdp_status = 'ALLOCATED'; cdp.cdp_instance = instanceId;
    api.api_status = 'ALLOCATED'; api.api_instance = instanceId;
    proxy.proxy_status = 'ALLOCATED'; proxy.proxy_instance = instanceId;
    if (cdp === api && api === proxy) cdp.instance_id = instanceId;
    cdp.status = 'ALLOCATED'; cdp.allocated_at = now();
    write(PORT_FILE, ports);
    return { cdp: cdp.cdp_port, api: api.api_port, proxy: proxy.proxy_port };
  } finally { try { lock.release(); } catch (_) {} }
}
function releasePorts(instanceId) {
  const { ports } = init();
  for (const a of ports.allocations) {
    let touched = false;
    for (const kind of ['cdp', 'api', 'proxy']) {
      if (a[kind + '_instance'] === instanceId || a.instance_id === instanceId) {
        a[kind + '_status'] = 'FREE'; delete a[kind + '_instance']; touched = true;
      }
    }
    if (a.instance_id === instanceId) { a.instance_id = null; delete a.allocated_at; }
    if (touched && !ports.allocations.some(x => x.instance_id === instanceId ||
        x.cdp_instance === instanceId || x.api_instance === instanceId || x.proxy_instance === instanceId)) a.status = 'FREE';
  }
  ports.updated_at = now(); write(PORT_FILE, ports);
}

function getSlot(slotId) {
  const { reg } = init();
  return reg.slots.find(s => s.slot_id === slotId) || null;
}
function bindSlot(slotId, contextHint) {
  const { reg } = init();
  const s = reg.slots.find(x => x.slot_id === slotId);
  if (!s) return { ok: false, error: 'SLOT_NOT_FOUND' };
  if (s.bound_context && contextHint && s.bound_context !== contextHint)
    return { ok: false, error: 'SLOT_ALREADY_BOUND', bound_context: s.bound_context };
  if (contextHint) s.bound_context = String(contextHint);
  if (s.status === 'FREE') s.status = 'BINDING';
  reg.updated_at = now(); write(REG_FILE, reg);
  return { ok: true, slot: s };
}
function confirmAccount(slotId, accountId, provider = 'gpt') {
  const { reg } = init();
  const s = reg.slots.find(x => x.slot_id === slotId);
  if (!s) return { ok: false, error: 'SLOT_NOT_FOUND' };
  const p = provider === 'gemini' ? 'gemini' : 'gpt';
  s.account_ids = s.account_ids || { gpt: null, gemini: null };
  s.account_ids[p] = String(accountId);
  s.account_id = s.account_ids.gpt || s.account_ids.gemini || null;
  s.status = 'READY'; reg.updated_at = now(); write(REG_FILE, reg);
  return { ok: true, slot: s };
}
function addInstance(slotId, instanceId, type, provider, p) {
  const { reg } = init();
  const s = reg.slots.find(x => x.slot_id === slotId);
  if (!s) return { ok: false, error: 'SLOT_NOT_FOUND' };
  const inst = { instance_id: instanceId, slot_type: type, provider: provider === 'multi' ? 'multi' : provider,
    profile_dir: path.join(HOME, 'profiles', instanceId),
    providers: {
      gpt: { tab_keyword: 'chatgpt.com', url: 'https://chatgpt.com/' },
      gemini: { tab_keyword: 'gemini.google.com', url: 'https://gemini.google.com/app' },
    },
    deprecated: false,
    cdp_port: p.cdp, api_port: p.api, proxy_port: p.proxy, health_state: 'STOPPED', created_at: now() };
  s.instances = s.instances.filter(x => x.instance_id !== instanceId);
  s.instances.push(inst); s.status = 'READY'; reg.updated_at = now(); write(REG_FILE, reg);
  return { ok: true, instance: inst };
}
function setHealth(instanceId, state, extra = {}) {
  const { reg } = init();
  for (const s of reg.slots) for (const i of s.instances) if (i.instance_id === instanceId) {
    i.health_state = state; Object.assign(i, extra);
  }
  reg.updated_at = now(); write(REG_FILE, reg);
}
function resolveSlot(slotId) {
  const s = getSlot(slotId);
  if (!s) return null;
  // 发布阶段允许账号为空；使用时由 slot account 首次确认，不阻塞路由。
  return s;
}
function list() { return init().reg.slots; }

// 从参数或环境变量解析 slot。要求显式指定；不猜。
function slotFromArgs(argv) {
  const i = argv.indexOf('--slot');
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  return process.env.WB_SLOT || null;
}

// GPT 裁决：正式 ID 为 slot-00X-gpt/gemini；旧 slot-001-vpn(gpt) 仅作别名，禁止重复建实例。
function resolveInstanceId(id) {
  const { ports, reg } = init();
  const key = String(id);
  return (reg.aliases && reg.aliases[key]) || (ports.aliases && ports.aliases[key]) || key;
}
function aliases() { const { ports, reg } = init(); return Object.assign({}, ports.aliases || {}, reg.aliases || {}); }
function activeInstance(slotId) {
  const s = getSlot(slotId);
  if (!s) return null;
  return (s.instances || []).find(i => !i.deprecated && (i.provider === 'multi' || i.provider === 'gpt' || i.provider === 'gemini')) || null;
}

module.exports = { init, allocPorts, releasePorts, getSlot, bindSlot, confirmAccount,
  addInstance, setHealth, resolveSlot, list, slotFromArgs, resolveInstanceId, aliases, activeInstance,
  HOME, REG_FILE, PORT_FILE, CONFIG_FILE, POOL };
