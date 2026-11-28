'use strict';
// 飞书读写技能 · 统一入口
// 设计：本包 CLI 负责依赖检查、命令调用、回读验证、自检与错误报告；
//       官方 lark-cli 负责实际飞书 API 调用（外部依赖，不复制进包）。
const path = require('node:path');
const fs = require('node:fs');
const { call, findLarkCli, version, authStatus } = require('../lib/lark-cli.js');
const selfcheck = require('../lib/selfcheck.js');
const verify = require('../lib/verify.js');
const { STATUS, EXIT, classify, verdict } = require('../lib/errors.js');

function usage() {
  console.log(`feishu —— 飞书读写技能 v1.0.0

用法：
  node bin/feishu.js selfcheck                  F1–F8 自检（不假 PASS）
  node bin/feishu.js doctor                     依赖 + 鉴权 + 版本概览
  node bin/feishu.js cli <lark-cli 参数...>      官方命令透传（保留原退出码/输出，不做安全保证）
  node bin/feishu.js verify-doc <URL> <文本> [关键词]   文档写入回读
  node bin/feishu.js verify-cell <token> <range> <值...> 表格单元格回读
  node bin/feishu.js help                       本帮助

说明：lark-cli 是外部依赖，本包不复制、不重新实现飞书 API。`);
}

function report(items) {
  const v = verdict(items);
  const out = { verdict: v, items };
  console.log(JSON.stringify(out, null, 2));
  process.exitCode = EXIT[v] ?? 3;
}

(async () => {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case 'selfcheck': report(selfcheck.runAll()); break;
    case 'doctor': {
      const found = findLarkCli();
      const v = version();
      const a = authStatus();
      report([
        { id: 'D1', name: '官方 CLI 定位', status: found ? STATUS.PASS : STATUS.BLOCKED, path: found?.path },
        { id: 'D2', name: 'CLI 版本', status: v.ok ? STATUS.PASS : STATUS.BLOCKED, version: v.version },
        { id: 'D3', name: '鉴权', status: a.ok ? STATUS.PASS : STATUS.BLOCKED, data: a.data },
      ]);
      break;
    }
    case 'cli': {
      if (!args.length) { usage(); break; }
      const r = call(args);
      console.log(r.stdout);
      if (r.stderr) console.error(r.stderr);
      process.exitCode = r.exit;
      break;
    }
    case 'verify-doc': {
      const r = verify.verifyDocWrite(args[0], args[1], args[2] ? { keyword: args[2] } : {});
      report([{ id: 'V-DOC', name: '文档写入回读', ...r }]);
      break;
    }
    case 'verify-cell': {
      const r = verify.verifySheetCells(args[0], args[1], args.slice(2));
      report([{ id: 'V-CELL', name: '表格回读', ...r }]);
      break;
    }
    case 'help':
    case undefined: usage(); break;
    default:
      console.error('未知命令: ' + cmd); usage(); process.exitCode = 1;
  }
})();
