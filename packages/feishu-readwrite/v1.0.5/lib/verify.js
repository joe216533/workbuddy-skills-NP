'use strict';
// 操作后回读验证：写完必须回读，不能只看 CLI 返回成功。
const { call } = require('./lark-cli.js');
const { STATUS } = require('./errors.js');

// 文档写入回读：按 block-id 或关键词取回内容，核对期望文本是否存在
function verifyDocWrite(docUrl, expectText, opts = {}) {
  const args = ['docs', '+fetch', '--doc', docUrl, '--doc-format', 'markdown'];
  if (opts.keyword) args.push('--scope', 'keyword', '--keyword', opts.keyword);
  const r = call(args);
  if (!r.ok) return { status: STATUS.FAIL, code: 'READBACK_FAILED', raw: r.stderr.slice(0, 300) };
  const ok = r.stdout.includes(expectText);
  return { status: ok ? STATUS.PASS : STATUS.FAIL,
    code: ok ? null : 'READBACK_MISMATCH',
    expect: expectText.slice(0, 80), found: ok, len: r.stdout.length };
}

// Base 记录回读：按记录 ID 或过滤条件取回，逐字段核对
function verifyBaseRecord(baseToken, tableId, recordId, expectFields) {
  const args = ['base', '+record-get', '--base-token', baseToken, '--table-id', tableId, '--record-id', recordId, '--json'];
  const r = call(args);
  if (!r.ok) return { status: STATUS.FAIL, code: 'READBACK_FAILED', raw: r.stderr.slice(0, 300) };
  let data = null;
  try { data = JSON.parse(r.stdout); } catch {}
  const record = data && data.data && (data.data.record || data.data.records?.[0]);
  if (!record) return { status: STATUS.FAIL, code: 'RECORD_NOT_FOUND' };
  const fields = record.fields || {};
  const mismatches = [];
  for (const [k, v] of Object.entries(expectFields || {})) {
    const actual = JSON.stringify(fields[k]);
    const expected = JSON.stringify(v);
    if (actual !== expected && !String(actual || '').includes(String(v))) mismatches.push({ k, expected, actual });
  }
  return { status: mismatches.length ? STATUS.FAIL : STATUS.PASS,
    code: mismatches.length ? 'FIELD_MISMATCH' : null, mismatches };
}

// Sheets 单元格回读
function verifySheetCells(spreadsheetToken, range, expectValues) {
  const args = ['sheets', '+cells-get', '--spreadsheet-token', spreadsheetToken, '--range', range, '--json'];
  const r = call(args);
  if (!r.ok) return { status: STATUS.FAIL, code: 'READBACK_FAILED', raw: r.stderr.slice(0, 300) };
  const ok = expectValues.every((v) => r.stdout.includes(String(v)));
  return { status: ok ? STATUS.PASS : STATUS.FAIL,
    code: ok ? null : 'CELL_MISMATCH', range, expect: expectValues };
}

module.exports = { verifyDocWrite, verifyBaseRecord, verifySheetCells };
