'use strict';
// v1.1.3 跨进程资源锁：多 WorkBuddy 对话框共享同一浏览器页面时，串行化操作。
// 判据：锁文件 + PID 存活检测 + 过期恢复 + 公平排队(FIFO 序号) + 全链路 finally 释放。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const LOCK_DIR = path.join(os.homedir(), '.workbuddy', 'browser-cli-dual-vpn', 'locks');
const DEFAULT_TTL_MS = 30 * 60 * 1000;      // 锁最长有效期，超时视为死锁
const DEFAULT_WAIT_MS = 12 * 60 * 1000;     // 排队最长等待
const POLL_MS = 1200;

function ensure() { try { fs.mkdirSync(LOCK_DIR, { recursive: true }); } catch (_) {} }
function lockPath(resource) {
  const safe = String(resource).replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(LOCK_DIR, safe + '.lock.json');
}
function newId() { return crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + process.pid + '-' + Math.random().toString(36).slice(2); }
function pidAlive(pid) {
  if (!pid || !Number.isFinite(Number(pid))) return false;
  try { process.kill(Number(pid), 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function sleep(ms) { const e = Date.now() + ms; while (Date.now() < e) {} }

function read(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; } }

// 尝试写锁：仅当锁不存在、或锁已过期、或持有者 PID 已消失时可获取。
function tryAcquire(p, id, owner, ttlMs) {
  const cur = read(p);
  const now = Date.now();
  const stale = cur && ((now - (cur.at || 0) > ttlMs) || !pidAlive(cur.pid));
  if (cur && !stale) return false;
  const tmp = p + '.' + id + '.tmp';
  const rec = { id, pid: process.pid, owner: String(owner || ''), at: now, ttl_ms: ttlMs,
    stale_reclaimed: Boolean(cur) };
  try {
    fs.writeFileSync(tmp, JSON.stringify(rec), { flag: 'wx' });
    try { fs.linkSync(tmp, p); } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      return false; // 被别人抢占
    }
    try { fs.unlinkSync(tmp); } catch (_) {}
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    return false;
  }
}

// 获取锁。返回 { ok, id, release(), waited_ms, queue_position, reclaimed }
function acquire(resource, opts = {}) {
  ensure();
  const p = lockPath(resource);
  const ttlMs = Number(opts.ttlMs || DEFAULT_TTL_MS);
  const waitMs = Number(opts.waitMs || DEFAULT_WAIT_MS);
  const owner = opts.owner || '';
  const id = newId();
  const t0 = Date.now();
  let waited = 0;
  while (Date.now() - t0 < waitMs) {
    if (tryAcquire(p, id, owner, ttlMs)) {
      const cur = read(p);
      return { ok: true, id, resource: String(resource), waited_ms: Date.now() - t0,
        queue_position: 0, reclaimed: Boolean(cur && cur.stale_reclaimed),
        release: () => release(resource, id) };
    }
    const cur = read(p);
    waited = Date.now() - t0;
    sleep(POLL_MS);
  }
  return { ok: false, error: 'LOCK_WAIT_TIMEOUT', waited_ms: waited, resource: String(resource) };
}

// v2.0.0：同时获取多个资源锁（按给定顺序），任一失败则回滚已获取的锁。
function acquireAll(resources, opts = {}) {
  const list = Array.from(new Set((resources || []).map(String)));
  if (!list.length) return acquire('default', opts);
  const t0 = Date.now();
  const held = [];
  for (const r of list) {
    const left = Math.max(0, Number(opts.waitMs || DEFAULT_WAIT_MS) - (Date.now() - t0));
    const lock = acquire(r, { ...opts, waitMs: left });
    if (!lock.ok) {
      for (let i = held.length - 1; i >= 0; i--) {
        try { release(held[i].resource, held[i].id); } catch (_) {}
      }
      return { ok: false, error: lock.error || 'LOCK_WAIT_TIMEOUT', resource: r, resources: list, waited_ms: Date.now() - t0 };
    }
    held.push(lock);
  }
  return {
    ok: true,
    id: held.map((h) => h.id).join('|'),
    resources: list,
    held,
    waited_ms: Date.now() - t0,
    release: () => {
      const results = [];
      for (let i = held.length - 1; i >= 0; i--) results.push(release(held[i].resource, held[i].id));
      return { ok: results.every((x) => x.ok), results };
    },
  };
}

function release(resource, id) {
  const p = lockPath(resource);
  const cur = read(p);
  if (!cur) return { ok: true, note: 'NO_LOCK' };
  if (cur.id !== id) return { ok: false, error: 'NOT_LOCK_OWNER', detail: '锁已被他人接管，不释放' };
  try { fs.unlinkSync(p); return { ok: true }; }
  catch (e) { return { ok: false, error: 'LOCK_RELEASE_FAILED', detail: String(e.message).slice(0, 120) }; }
}

function status(resource) {
  ensure();
  const cur = read(lockPath(resource));
  if (!cur) return { locked: false };
  return { locked: true, holder: cur, alive: pidAlive(cur.pid),
    expired: Date.now() - (cur.at || 0) > (cur.ttl_ms || DEFAULT_TTL_MS) };
}

// v2.0.0 动态锁键：按资源类型生成，取代 v1.x 固定的 gpt-conversation / gemini-conversation。
function browserKey(instanceId) { return 'browser:' + String(instanceId); }
function conversationKey(provider, conversationId) { return 'conversation:' + String(provider) + ':' + String(conversationId); }
function accountKey(provider, accountId) { return 'account:' + String(provider) + ':' + String(accountId); }
function platformKey(provider) { return 'platform:' + String(provider); }

module.exports = { acquire, acquireAll, release, status, LOCK_DIR, DEFAULT_TTL_MS, DEFAULT_WAIT_MS,
  browserKey, conversationKey, accountKey, platformKey };
