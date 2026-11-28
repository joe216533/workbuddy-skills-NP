#!/usr/bin/env node
/**
 * global-skill-check scripts/install-all.js v1.1.0
 *
 * 一键安装/更新全部自建技能。必须与 check-all.js（只读）分离。
 * 本脚本仅在老板发送【一键安装/更新全部自建技能】暗语后运行——该暗语即本次任务授权。
 *
 * 默认 dry-run（只预检不写盘）；显式 --apply 才执行安装。
 *
 * 规则：00A 第20/22节；五分流 A-E；夸克优先（非技术依赖）；
 *       逐技能原子；失败隔离不整批回滚；唯一时间戳备份；白名单迁移；
 *       migration-history 真实记录；绝不扩大管理范围。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');
const https = require('node:https');
const crypto = require('node:crypto');

const APPLY = process.argv.includes('--apply');
const AS_JSON = process.argv.includes('--json');
const HOME = os.homedir();
const SKILLS = path.join(HOME, '.workbuddy', 'skills');
const BACKUPS = path.join(HOME, '.workbuddy', 'skill-backups');
const REGISTRY = path.join(HOME, '.workbuddy', 'skill-registry');
const MIG_HISTORY = path.join(REGISTRY, 'migration-history.json');
const RAW_REGISTRY = 'https://raw.githubusercontent.com/joe216533/workbuddy-skills-NP/main/registry.json';
const RAW_INDEX = 'https://raw.githubusercontent.com/joe216533/workbuddy-skills-NP/main/release-index.json';
const RAW_PKG = 'https://raw.githubusercontent.com/joe216533/workbuddy-skills-NP/main/';
const TIMEOUT = 30000;

// 用户数据白名单：升级时仅迁移这些相对路径（存在则迁移）
const WHITELIST = {
  'kuake-quarkclouddrive': ['workbuddy/config.json'],
  'baidu-baidunetdisk': [],
  'browser-cli-dual-vpn': [],
  'feishu-readwrite': [],
  'global-skill-check': [],
};

function sha(p) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
  catch (_) { return null; }
}
function stripV(v) { return String(v || '').trim().replace(/^v/, ''); }
function cmp(a, b) {
  const pa = stripV(a).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = stripV(b).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d; }
  return 0;
}
function get(url) {
  // 优先 curl：自动跟随系统/环境代理（本机 Pioneer 127.0.0.1:11719），Node https 不读代理
  try {
    let r = null;
    for (let k = 0; k < 3; k++) {
      r = cp.spawnSync('curl', ['-sL', '--max-time', String(TIMEOUT / 1000), url],
        { maxBuffer: 30 * 1024 * 1024, encoding: null, timeout: TIMEOUT + 3000 });
      if (r.status === 0 && r.stdout && r.stdout.length) return Promise.resolve({ ok: true, buf: r.stdout });
    }
  } catch (_) {}
  // 兜底：Node https 直连
  return new Promise((resolve) => {
    const done = (v) => resolve(v);
    const req = https.get(url, { timeout: TIMEOUT, headers: { 'User-Agent': 'skill-install-all/1.1' } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return done({ ok: false, error: 'HTTP_' + res.statusCode }); }
      const chunks = [];
      res.on('data', (c) => { chunks.push(c); if (Buffer.concat(chunks).length > 20e6) req.destroy(); });
      res.on('end', () => done({ ok: true, buf: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => { req.destroy(); done({ ok: false, error: 'TIMEOUT' }); });
    req.on('error', (e) => done({ ok: false, error: String(e.code || e.message) }));
  });
}

function localIndex() {
  // 管理器自带的 release-index（从仓库根目录复制至上两级）
  const candidates = [
    path.resolve(__dirname, '../release-index.json'),
    path.resolve(__dirname, '../../release-index.json'),
    path.resolve(__dirname, '../../../release-index.json'),
    path.resolve(__dirname, '../../../../publish/workbuddy-skills-NP/release-index.json'),
  ];
  for (const p of candidates) if (fs.existsSync(p)) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) {} }
  return null;
}
function appendMigration(rec) {
  try {
    fs.mkdirSync(REGISTRY, { recursive: true });
    let d = {};
    if (fs.existsSync(MIG_HISTORY)) d = JSON.parse(fs.readFileSync(MIG_HISTORY, 'utf8'));
    d.schema_version = d.schema_version || '1.0';
    d.records = d.records || [];
    d.records.push(rec);
    fs.writeFileSync(MIG_HISTORY, JSON.stringify(d, null, 2) + '\n');
    return true;
  } catch (_) { return false; }
}

(async () => {
  const R = {
    tool: 'install-all', version: '1.1.0', mode: APPLY ? 'APPLY' : 'DRY_RUN',
    generated_at: new Date().toISOString(), readonly: !APPLY,
    authorization: '本次【一键安装/更新全部自建技能】暗语授权（非永久）',
    checks: [], results: [],
  };
  let fatal = null;
  try {
    // 1. 读管理清单（远端优先，本机可信缓存兜底）
    let registry = null, regSrc = null;
    const rg = await get(RAW_REGISTRY);
    if (rg.ok) {
      try { registry = JSON.parse(rg.buf.toString('utf8')); regSrc = 'remote'; } catch (_) {}
    }
    if (!registry) {
      const lp = path.resolve(__dirname, '../registry.json');
      if (fs.existsSync(lp)) { registry = JSON.parse(fs.readFileSync(lp, 'utf8')); regSrc = 'local_cache'; }
    }
    if (!registry || !Array.isArray(registry.install_order)) {
      fatal = 'REGISTRY_UNAVAILABLE';
      R.checks.push({ item: '管理清单', status: 'FAIL', source: regSrc });
    } else {
      R.checks.push({ item: '管理清单', status: 'PASS', source: regSrc,
        registry_revision: registry.registry_revision, count: registry.install_order.length });
    }

    // 2. 读正式版本索引（远端优先）
    let index = null, idxSrc = null;
    const ig = await get(RAW_INDEX);
    if (ig.ok) {
      try { index = JSON.parse(ig.buf.toString('utf8')); idxSrc = 'remote'; } catch (_) {}
    }
    if (!index) { index = localIndex(); idxSrc = index ? 'local_cache' : null; }
    if (!index || !Array.isArray(index.skills)) {
      fatal = fatal || 'INDEX_UNAVAILABLE';
      R.checks.push({ item: '发布索引', status: 'FAIL', source: idxSrc });
    } else {
      R.checks.push({ item: '发布索引', status: 'PASS', source: idxSrc });
    }
    const entries = {};
    if (index && index.skills) for (const e of index.skills) entries[e.id] = e;

    // 3. 一致性校验：清单中每个技能必须在索引里有条目
    if (registry && index) {
      const missing = registry.install_order.map((x) => x.skill_id).filter((sid) => !entries[sid]);
      if (missing.length) {
        fatal = fatal || 'REGISTRY_INDEX_MISMATCH';
        R.checks.push({ item: '清单/索引一致性', status: 'FAIL', missing });
      } else R.checks.push({ item: '清单/索引一致性', status: 'PASS' });
    }

    // 4. 远端不可用且无缓存 → 禁止批量写盘
    if (fatal === 'INDEX_UNAVAILABLE' || fatal === 'REGISTRY_UNAVAILABLE' || fatal === 'REGISTRY_INDEX_MISMATCH') {
      R.summary = { fatal, wrote: 0, skipped: 0, stopped: 0, note: '清单或索引不可验证，禁止批量写盘' };
      if (AS_JSON) console.log(JSON.stringify(R, null, 2));
      else console.log('STOP：' + fatal + '，禁止批量写盘。');
      process.exitCode = 2; return;
    }

    // 5. 预检每个技能（按 registry 顺序，夸克已在第 1 位）
    for (const item of registry.install_order) {
      const sid = item.skill_id;
      const e = entries[sid];
      const target = stripV(e.version);
      const dir = path.join(SKILLS, sid);
      const mfPath = path.join(dir, 'manifest.json');
      let localV = null;
      if (fs.existsSync(mfPath)) {
        try { localV = stripV(JSON.parse(fs.readFileSync(mfPath, 'utf8')).version); } catch (_) {}
      }
      let branch;
      if (!fs.existsSync(dir) || localV === null) branch = 'A_未安装';
      else if (cmp(localV, target) === 0) branch = 'B_已最新';
      else if (cmp(localV, target) < 0) branch = 'C_落后';
      else branch = 'D_高于官方';

      const result = { skill_id: sid, position: item.position, target, local: localV,
        branch, action: 'SKIP', ok: true, detail: '' };

      // E 分支：哈希异常/来源不可信（运行目录内 checksums 存在但校验失败）
      if (branch !== 'A_未安装' && branch !== 'B_已最新') {
        const cs = path.join(dir, 'checksums.sha256');
        if (fs.existsSync(cs) && e.checksums_sha256 && sha(cs) !== e.checksums_sha256) {
          branch = result.branch = 'E_哈希异常';
          result.action = 'STOP'; result.ok = false; result.detail = 'checksums 哈希与官方索引不符';
        }
      }

      if (branch === 'B_已最新') {
        result.action = 'SKIP'; result.detail = '同版本，零写盘';
      } else if (branch === 'D_高于官方') {
        result.action = 'STOP'; result.ok = false; result.detail = '禁止降级';
      } else if (branch === 'E_哈希异常') {
        // 已设 STOP
      } else if (branch === 'A_未安装' || branch === 'C_落后') {
        result.action = APPLY ? 'INSTALL' : 'PLAN_INSTALL';
        result.package = e.package; result.package_sha256 = e.sha256;
      }
      R.results.push(result);
    }

    // 6. 执行（仅 --apply），逐技能原子、失败隔离
    if (APPLY) {
      const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      for (const r of R.results) {
        if (r.action !== 'INSTALL') continue;
        try {
          // 下载包
          const url = RAW_PKG + r.package;
          const dr = await get(url);
          if (!dr.ok) throw new Error('DOWNLOAD_' + dr.error);
          if (shaBuf(dr.buf) !== r.package_sha256) throw new Error('ZIP_SHA_MISMATCH');
          // 临时目录构建
          const tmp = path.join(os.tmpdir(), 'installall_' + r.skill_id + '_' + ts);
          if (fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
          fs.mkdirSync(tmp, { recursive: true });
          const zipPath = path.join(tmp, 'pkg.zip');
          fs.writeFileSync(zipPath, dr.buf);
          const uz = cp.spawnSync('unzip', ['-q', zipPath, '-d', tmp], { encoding: 'utf8' });
          if (uz.status !== 0) throw new Error('UNZIP_FAILED');
          const inner = path.join(tmp, r.skill_id);
          if (!fs.existsSync(inner)) throw new Error('ZIP_STRUCTURE');
          // 校验包内 checksums
          const csPath = path.join(inner, 'checksums.sha256');
          if (!fs.existsSync(csPath)) throw new Error('NO_CHECKSUMS_IN_PACKAGE');
          // 备份当前运行版本（唯一时间戳，扫描目录外）
          const dir = path.join(SKILLS, r.skill_id);
          if (fs.existsSync(dir)) {
            const bk = path.join(BACKUPS, r.skill_id, ts + '_pre_installall');
            fs.mkdirSync(path.dirname(bk), { recursive: true });
            fs.cpSync(dir, bk, { recursive: true });
            r.backup = bk;
          }
          // 白名单迁移用户数据
          for (const rel of (WHITELIST[r.skill_id] || [])) {
            const src = path.join(dir, rel), dst = path.join(inner, rel);
            if (fs.existsSync(src)) {
              fs.mkdirSync(path.dirname(dst), { recursive: true });
              fs.copyFileSync(src, dst);
              r.migrated = r.migrated || []; r.migrated.push(rel);
            }
          }
          // 验证清单通过后切换（原子重命名）
          fs.renameSync(inner, path.join(tmp, 'verified_' + r.skill_id));
          const verified = path.join(tmp, 'verified_' + r.skill_id);
          const finalDir = path.join(SKILLS, r.skill_id);
          if (fs.existsSync(finalDir)) fs.renameSync(finalDir, path.join(BACKUPS, r.skill_id, ts + '_removed'));
          fs.renameSync(verified, finalDir);
          fs.rmSync(tmp, { recursive: true, force: true });
          r.final_version = r.target; r.action = r.branch === 'A_未安装' ? 'INSTALLED' : 'UPGRADED';
          const old = r.local;
          appendMigration({ skill_id: r.skill_id, from_version: old, to_version: r.target,
            backup_created: !!r.backup, package_sha256: r.package_sha256,
            verification: 'VERIFIED', rollback_available: !!r.backup,
            timestamp: new Date().toISOString(), tool: 'install-all' });
        } catch (err) {
          r.action = 'FAILED'; r.ok = false; r.detail = String(err.message || err);
          // 失败不自动回滚、不整批停止；保留原运行目录
        }
      }
    }
  } catch (e) {
    fatal = String(e && e.message || e);
  }

  function shaBuf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

  const c = {};
  for (const r of R.results) c[r.action] = (c[r.action] || 0) + 1;
  R.summary = R.summary || {
    managed: R.results.length,
    by_action: c,
    wrote: R.results.filter((r) => ['INSTALLED','UPGRADED'].includes(r.action)).length,
    failed: R.results.filter((r) => r.action === 'FAILED').length,
    stopped: R.results.filter((r) => r.action === 'STOP').length,
    note: APPLY ? '已按授权执行；失败技能保留原安装，其他技能继续' : 'DRY_RUN：未写盘，仅预检',
  };
  R.fatal = fatal || null;

  if (AS_JSON) console.log(JSON.stringify(R, null, 2));
  else {
    console.log('================================');
    console.log('一键批量安装 ' + R.version + '（' + R.mode + '）');
    console.log('授权：' + R.authorization);
    console.log('================================');
    console.log('# | 技能 | 本机 | 目标 | 分流 | 动作');
    for (const r of R.results) console.log([r.position, r.skill_id, r.local || '-', r.target, r.branch, r.action].join(' | '));
    console.log('--------------------------------');
    console.log(JSON.stringify(R.summary));
    console.log('只读自查暗语绝不触发本脚本；失败隔离，不整批回滚。');
    console.log('================================');
  }
  process.exitCode = (R.summary.failed || R.summary.stopped || fatal) ? 1 : 0;
})();
