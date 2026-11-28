'use strict';
// 错误分类：不把异常包装成成功，也不把"未执行/无权限"说成 PASS。
const STATUS = {
  PASS: 'PASS', PARTIAL: 'PARTIAL', FAIL: 'FAIL', BLOCKED: 'BLOCKED', UNKNOWN: 'UNKNOWN',
};
const EXIT = { PASS: 0, FAIL: 1, BLOCKED: 2, PARTIAL: 3, UNKNOWN: 3 };

const RULES = [
  { re: /CLI_MISSING|找不到 lark-cli/, status: STATUS.BLOCKED, code: 'CLI_MISSING' },
  { re: /not_authorize|unauthorized|401|invalid.*token|auth.*fail/i, status: STATUS.BLOCKED, code: 'AUTH_INVALID' },
  { re: /not_installed/i, status: STATUS.UNKNOWN, code: 'POSSIBLE_FALSE_NEGATIVE' },
  { re: /permission|forbidden|981004|99991672|99991679/i, status: STATUS.BLOCKED, code: 'NO_PERMISSION' },
  { re: /not found|981003|does not exist/i, status: STATUS.FAIL, code: 'NOT_FOUND' },
  { re: /rate.?limit|99991400|too many/i, status: STATUS.PARTIAL, code: 'RATE_LIMITED' },
  { re: /timeout|ETIMEDOUT/i, status: STATUS.PARTIAL, code: 'TIMEOUT' },
];

function classify(errText, exitCode) {
  const t = String(errText || '');
  for (const r of RULES) if (r.re.test(t)) return { status: r.status, code: r.code };
  if (exitCode === 0) return { status: STATUS.PASS, code: null };
  return { status: STATUS.FAIL, code: 'UNCLASSIFIED' };
}

function verdict(items) {
  const statuses = items.map((x) => x.status);
  if (statuses.includes(STATUS.FAIL)) return STATUS.FAIL;
  if (statuses.includes(STATUS.BLOCKED)) return STATUS.BLOCKED;
  if (statuses.includes(STATUS.UNKNOWN) || statuses.includes(STATUS.PARTIAL)) return STATUS.PARTIAL;
  if (statuses.every((s) => s === STATUS.PASS)) return STATUS.PASS;
  return STATUS.UNKNOWN;
}

module.exports = { STATUS, EXIT, classify, verdict };
