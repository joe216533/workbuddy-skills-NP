'use strict';
// 官方 lark-cli 定位与调用封装。
// 边界：lark-cli 是全局安装的外部依赖，允许调用；不复制进包，不借用其他技能目录，
// 不重新实现飞书 API。保留原始退出码、stdout、stderr。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

function findLarkCli() {
  if (process.env.LARK_CLI) return { path: process.env.LARK_CLI, source: 'env' };
  const candidates = [
    path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'cli-connector-packages', 'lark-cli'),
    '/c/Users/2019joe/.workbuddy/binaries/node/cli-connector-packages/lark-cli',
  ];
  // PATH 上查找（bash 环境）
  try {
    const r = spawnSync('which', ['lark-cli'], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) candidates.unshift(r.stdout.trim());
  } catch {}
  for (const c of candidates) {
    try { if (c && fs.existsSync(c)) return { path: c, source: 'found' }; } catch {}
  }
  return null;
}

function call(args, opts = {}) {
  const found = findLarkCli();
  if (!found) return { ok: false, error: 'CLI_MISSING', exit: 127, stdout: '', stderr: '找不到 lark-cli' };
  // lark-cli 是 bash 脚本，必须用 bash 调；直接 spawn 会 FileNotFoundError
  const argv = ['bash', found.path, ...args];
  const r = spawnSync(argv[0], argv.slice(1), {
    encoding: 'utf8', timeout: opts.timeout || 60000,
    maxBuffer: opts.maxBuffer || 20 * 1024 * 1024,
    env: { ...process.env },
  });
  const out = {
    ok: r.status === 0,
    exit: r.status == null ? -1 : r.status,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    cliPath: found.path,
    cliSource: found.source,
    args,
  };
  if (r.error) out.spawnError = String(r.error.message);
  return out;
}

function version() {
  const r = call(['--version']);
  const m = (r.stdout || '').match(/(\d+\.\d+\.\d+)/);
  return { ok: r.ok, version: m ? m[1] : null, raw: r.stdout.slice(0, 100) };
}

function authStatus() {
  const r = call(['auth', 'status', '--json']);
  let data = null;
  try { data = JSON.parse(r.stdout); } catch {}
  return { ok: r.ok, data, raw: r.stdout.slice(0, 300), stderr: r.stderr.slice(0, 200) };
}

module.exports = { findLarkCli, call, version, authStatus };
