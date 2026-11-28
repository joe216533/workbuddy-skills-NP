'use strict';
// 自检 F1–F8：只检查能真实证明的能力，未配置测试资源或权限不足时如实标 BLOCKED/UNKNOWN。
const fs = require('node:fs');
const path = require('node:path');
const { call, version, authStatus } = require('./lark-cli.js');
const { STATUS } = require('./errors.js');

const PKG = path.join(__dirname, '..');
const REQUIRED = ['SKILL.md', 'README.md', 'manifest.json', 'bin/feishu.js',
  'lib/lark-cli.js', 'lib/selfcheck.js', 'lib/verify.js', 'lib/errors.js',
  'references/command-map.md', 'references/operation-rules.md'];

function item(id, name, status, detail = {}) { return { id, name, status, ...detail }; }

function f1() {
  const missing = REQUIRED.filter((f) => !fs.existsSync(path.join(PKG, f)));
  return item('F1', '本包完整性', missing.length ? STATUS.FAIL : STATUS.PASS,
    missing.length ? { missing } : { files: REQUIRED.length });
}
function f2() {
  const major = Number(process.versions.node.split('.')[0]);
  return item('F2', 'Node 环境', major >= 18 ? STATUS.PASS : STATUS.FAIL,
    { node: process.versions.node, need: '>=18' });
}
function f3() {
  const v = version();
  return item('F3', '官方 lark-cli', v.ok && v.version ? STATUS.PASS : STATUS.BLOCKED,
    { version: v.version, raw: v.raw, cliPath: v.ok ? require('./lark-cli.js').findLarkCli()?.path : null });
}
function f4() {
  const a = authStatus();
  return item('F4', '鉴权状态', a.ok ? STATUS.PASS : STATUS.BLOCKED,
    { data: a.data, raw: a.raw, stderr: a.stderr });
}

// 命令域可达：用 --help 存在性判断；注意"帮助可达 ≠ 读写成功"
function domainHelp(domain) {
  const r = call([domain, '--help']);
  return r.ok && r.stdout.length > 200;
}
function f5() {
  const ok = domainHelp('docs');
  return item('F5', 'Docs 命令域', ok ? STATUS.PASS : STATUS.FAIL, { helpReachable: ok });
}
function f6() {
  const ok = domainHelp('base');
  return item('F6', 'Base 命令域', ok ? STATUS.PASS : STATUS.FAIL, { helpReachable: ok });
}
function f7() {
  const ok = domainHelp('sheets');
  return item('F7', 'Sheets 命令域', ok ? STATUS.PASS : STATUS.FAIL, { helpReachable: ok });
}

// F8 写入闭环：必须配置专用测试资源，否则不假 PASS
function f8() {
  const cfgPath = process.env.FEISHU_TEST_CONFIG || path.join(PKG, 'tests', 'test-resources.json');
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch {}
  if (!cfg || !cfg.writeTestUrl) {
    return item('F8', '写入闭环', STATUS.BLOCKED,
      { reason: '未配置专用测试资源（tests/test-resources.json 或 FEISHU_TEST_CONFIG）',
        note: '不得拿正式业务资料做自检；读权限可单独验证但整体不得标 PASS' });
  }
  // 真实写入闭环：用唯一标识改测试文档 → 回读比对。
  // 不删测试数据（清理策略由老板定），但报告标记位置。
  const marker = 'FSRW-SELFCHECK-' + Date.now();
  const { call } = require('./lark-cli.js');
  // 用 append 而非 str_replace：自检必须幂等，可反复运行；str_replace 会因旧标记被替换而失败。
  const w = call(['docs', '+update', '--doc', cfg.writeTestUrl,
    '--command', 'append', '--content', '<p>自检标记 ' + marker + '</p>'], { timeout: 30000 });
  if (!w.ok) return item('F8', '写入闭环', STATUS.FAIL,
    { reason: '写入失败', raw: w.stderr.slice(0, 200) });
  const r = call(['docs', '+fetch', '--doc', cfg.writeTestUrl, '--doc-format', 'markdown'], { timeout: 30000 });
  if (!r.ok) return item('F8', '写入闭环', STATUS.FAIL,
    { reason: '回读失败', raw: r.stderr.slice(0, 200) });
  const ok = r.stdout.includes(marker);
  return item('F8', '写入闭环', ok ? STATUS.PASS : STATUS.FAIL,
    { marker, found: ok, note: ok ? '写入并回读一致；测试数据保留在专用测试资源中' : '回读未找到写入标记' });
}

function runAll() {
  return [f1(), f2(), f3(), f4(), f5(), f6(), f7(), f8()];
}

module.exports = { runAll, f1, f2, f3, f4, f5, f6, f7, f8 };
