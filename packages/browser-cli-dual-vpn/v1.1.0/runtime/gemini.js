'use strict';
/**
 * browser-cli-dual-vpn runtime/gemini.js v1.1.0
 *
 * Gemini 文件上传识别（辅助识别，非自动批准）。
 * 使用 vpn 槽：CDP 9233 / API 9342 / proxy 127.0.0.1:11719。
 * 不改动 consultant.js（GPT 顾问独立通道 9333）。
 *
 * 输出统一 JSON；原始证据写入用户指定输出目录，绝不写入技能包或 Git 仓库。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const API = Number(process.env.GEMINI_API || 9342);
const HOME_DIR = path.join(os.homedir(), '.workbuddy', 'browser-cli-dual-vpn', 'gemini-evidence');

// 第一版文件限制
// 注意：Gemini 官方标称普通文件 100MB，但本机 2026-11-29 实测 PDF 3MB 成功、4MB 上传超时。
// 因此采用保守本地上限 3MB，超出直接 FILE_TOO_LARGE，不把超时留给用户。
const LIMITS = {
  maxFiles: 10,
  maxBytes: 3 * 1024 * 1024,            // 实测上限：3 MB（官方标称 100MB，实测更严）
  maxVideoBytes: 3 * 1024 * 1024,       // 视频同样按实测保守上限，待后续实测再放宽
  allowedExt: ['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.gif',
               '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
               '.txt', '.csv', '.md', '.json',
               '.mp4', '.mov', '.webm', '.avi', '.mkv'],
  videoExt: ['.mp4', '.mov', '.webm', '.avi', '.mkv'],
};
// 安全门禁：拒绝的路径片段
const DENY_PARTS = ['\\windows\\', '\\program files', '\\system32',
  '\\.workbuddy\\', '\\.ssh\\', '\\.aws\\', '\\.git\\',
  'browser-cli-dual-vpn', 'chrome-user-data', 'chrome-gpt-profile', 'chrome-xhs-profile'];
const DENY_FILES = /^(config|storage|credentials?|tokens?|cookie[s]?|secret[s]?|\.env|id_rsa|id_ed25519)(\.|$)/i;

const TIMEOUTS = {
  ready: 60000, uploadEach: 180000, videoUpload: 600000,
  confirm: 60000, send: 30000, response: 180000, longResponse: 600000,
};

function now() { return new Date().toISOString(); }
function sleep(ms) { spawnSync('node', ['-e', 'setTimeout(()=>{},' + ms + ')']); }
function ensure() { try { fs.mkdirSync(HOME_DIR, { recursive: true }); } catch (_) {} }

function cmd(name, args = [], timeoutMs = 40000) {
  const body = JSON.stringify({ cmd: name, args });
  const r = spawnSync('curl', ['-s', '-m', String(Math.ceil(timeoutMs / 1000)),
    '-X', 'POST', 'http://127.0.0.1:' + API + '/cmd',
    '-H', 'Content-Type: application/json', '-d', body], { encoding: 'utf8', timeout: timeoutMs + 5000 });
  if (r.status !== 0) return { ok: false, error: 'CDP_CALL_FAILED ' + (r.stderr || '').slice(0, 120) };
  try { return JSON.parse(r.stdout || '{}'); } catch { return { ok: false, raw: (r.stdout || '').slice(0, 200) }; }
}
function ev(js) { const r = cmd('eval', [js]); return r.result || ''; }
function parse(js) { try { return JSON.parse(ev(js)); } catch { return {}; } }
function sha256(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function poll(label, js, predicate, timeoutMs, intervalMs = 2000) {
  const t0 = Date.now(); let last = null;
  while (Date.now() - t0 < timeoutMs) {
    last = parse(js);
    if (predicate(last)) return { ok: true, value: last, elapsed: Date.now() - t0 };
    sleep(intervalMs);
  }
  return { ok: false, error: label + '_TIMEOUT', last, elapsed: Date.now() - t0 };
}

// ---------- 0b. 思考等级：每次发送前必须确认为"高" ----------
function thinkingLevel() {
  const js = "JSON.stringify((Array.from(document.querySelectorAll('button')).map(b=>b.getAttribute('aria-label')||'').filter(x=>/模式选择器/.test(x)))[0]||'')";
  const label = String(parse(js));
  if (!label) return { ok: false, error: 'MODE_SELECTOR_NOT_FOUND', label };
  const high = /高|High/.test(label);
  return { ok: true, high, label };
}
function ensureThinkingHigh() {
  const cur = thinkingLevel();
  if (!cur.ok) return { ok: false, error: cur.error };
  if (cur.high) return { ok: true, changed: false, label: cur.label };
  // 不是高：点开模式选择器 → 思考等级 → 高
  const open = ev("(function(){var b=Array.from(document.querySelectorAll('button')).find(x=>(x.getAttribute('aria-label')||'').includes('模式选择器'));if(!b)return 'NO_BTN';b.click();return 'CLICKED'})()");
  if (String(open) !== 'CLICKED') return { ok: false, error: 'MODE_MENU_OPEN_FAILED' };
  // 菜单可能异步渲染：轮询等待"思考等级"出现，最多 6 秒
  let lvl = 'NO_ITEM';
  for (let k = 0; k < 6; k++) {
    sleep(1000);
    lvl = ev("(function(){var m=Array.from(document.querySelectorAll('[role=menuitem]')).find(x=>(x.innerText||'').trim()==='思考等级');if(!m)return 'NO_ITEM';m.click();return 'CLICKED'})()");
    if (String(lvl) === 'CLICKED') break;
  }
  if (String(lvl) !== 'CLICKED') return { ok: false, error: 'THINKING_MENU_NOT_FOUND' };
  sleep(1500);
  // 选择"高"：Gemini 用 span.label 显示等级文本，父 DIV 是点击项。
  const pick = ev("(function(){var sp=Array.from(document.querySelectorAll('span.label')).find(x=>(x.textContent||'').trim()==='高');if(!sp)return 'NO_HIGH';var t=sp.parentElement||sp;t.click();return 'CLICKED'})()");
  sleep(2000);
  // 判定：aria-label 从"Neon"变成"Neon 高"，或子菜单里"高"被选中（aria-checked=true / 高亮 class）
  const after = thinkingLevel();
  const picked = parse("JSON.stringify({checked:Array.from(document.querySelectorAll('span.label')).filter(x=>(x.textContent||'').trim()==='高').map(x=>({p:(x.parentElement?.getAttribute('aria-checked')||''),c:(x.parentElement?.className||'').slice(0,80)}))})");
  const highSelected = after.high || JSON.stringify(picked).includes('true') || /selected|active/i.test(JSON.stringify(picked));
  if (!highSelected) return { ok: false, error: 'SET_HIGH_FAILED', pick, label: after.label, picked };
  // 关闭菜单
  ev("document.body.click();'ok'"); sleep(500);
  return { ok: true, changed: true, from: cur.label, to: after.label, picked };
}

// ---------- 1. 前置：登录、出口、目标模块 ----------
function checkReady() {
  const url = String(ev('location.href'));
  if (!url.includes('gemini.google.com')) return { ok: false, error: 'NOT_ON_GEMINI', url };
  const st = parse("JSON.stringify({rich:document.querySelectorAll('rich-textarea').length,editor:document.querySelectorAll('.ql-editor[contenteditable=true]').length,uploadBtn:Array.from(document.querySelectorAll('button')).some(b=>(b.getAttribute('aria-label')||'')==='上传和工具'),bodyLen:(document.body.innerText||'').length})");
  if (!st.rich || !st.editor || !st.uploadBtn) return { ok: false, error: 'GEMINI_NOT_READY', state: st };
  return { ok: true, state: st };
}

// ---------- 2. 文件校验（本地安全门禁） ----------
function validateFiles(fileList) {
  if (!Array.isArray(fileList) || fileList.length === 0) return { ok: false, error: 'NO_FILES_SPECIFIED' };
  if (fileList.length > LIMITS.maxFiles) return { ok: false, error: 'TOO_MANY_FILES', max: LIMITS.maxFiles };
  const out = [];
  for (const raw of fileList) {
    let abs;
    try { abs = fs.realpathSync(String(raw)); } catch (e) { return { ok: false, error: 'FILE_NOT_FOUND', file: String(raw) }; }
    const lower = abs.toLowerCase().replace(/\//g, '\\');
    if (DENY_PARTS.some(p => lower.includes(p))) return { ok: false, error: 'PATH_DENIED', file: abs };
    if (DENY_FILES.test(path.basename(abs))) return { ok: false, error: 'SENSITIVE_FILENAME', file: abs };
    const ext = path.extname(abs).toLowerCase();
    if (!LIMITS.allowedExt.includes(ext)) return { ok: false, error: 'FILE_TYPE_UNSUPPORTED', file: abs, ext };
    const st = fs.statSync(abs);
    const isVideo = LIMITS.videoExt.includes(ext);
    const max = isVideo ? LIMITS.maxVideoBytes : LIMITS.maxBytes;
    if (st.size > max) return { ok: false, error: 'FILE_TOO_LARGE', file: abs, size: st.size, max };
    out.push({ name: path.basename(abs), abs, ext, size: st.size, sha256: sha256(abs), isVideo });
  }
  return { ok: true, files: out };
}

// ---------- 3. 上传 ----------
function openUploadMenu() {
  const js = "(function(){var b=Array.from(document.querySelectorAll('button')).find(x=>(x.getAttribute('aria-label')||'')==='上传和工具');if(!b)return 'NO_BTN';b.click();return 'CLICKED'})()";
  const r = ev(js);
  if (String(r) !== 'CLICKED') return { ok: false, error: 'UPLOAD_BTN_NOT_FOUND', raw: r };
  sleep(800);
  const pick = "(function(){var m=Array.from(document.querySelectorAll('[role=menuitem]')).find(x=>{var t=(x.innerText||'').trim();return t==='上传文件'||t.includes('上传文件')});if(!m)return 'NO_MENUITEM';m.click();return 'CLICKED'})()";
  if (String(ev(pick)) !== 'CLICKED') return { ok: false, error: 'UPLOAD_MENUITEM_NOT_FOUND' };
  sleep(800);
  const inp = parse("JSON.stringify({n:document.querySelectorAll('input[type=file].hidden-file-input').length,accept:document.querySelector('input[type=file].hidden-file-input')?.getAttribute('accept')||''})");
  if (!inp.n) return { ok: false, error: 'FILE_INPUT_NOT_FOUND', state: inp };
  return { ok: true, state: inp };
}

function uploadOne(file) {
  const r = cmd('upload', ['input[type=file].hidden-file-input', file.abs], TIMEOUTS.videoUpload);
  if (!r.ok) return { ok: false, error: 'UPLOAD_CMD_FAILED', raw: String(r.error || r.raw || '').slice(0, 200), file: file.name };
  // 不凭 upload 返回成功就继续——轮询界面确认；同时检测红色错误提示。
  // Gemini 上传失败/超限会在附件区显示红字（如"无法上传"），应立刻阻断而非超时。
  const timeout = file.isVideo ? TIMEOUTS.videoUpload : TIMEOUTS.uploadEach;
  const js = "JSON.stringify({txt:(document.body.innerText||'').slice(-3000),err:Array.from(document.querySelectorAll('[role=alert],[class*=error],[class*=Error]')).map(e=>(e.innerText||'').trim()).filter(t=>/无法上传|上传失败|不支持|太大|too large|failed/i.test(t)).slice(0,3),inputs:document.querySelectorAll('input[type=file]').length})";
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const s = parse(js);
    if (s.err && s.err.length) {
      return { ok: false, error: 'UPLOAD_REJECTED_BY_GEMINI', detail: s.err.join(' | ').slice(0, 200),
               file: file.name, elapsed: Date.now() - t0 };
    }
    if (/文件已上传|已上传|上传成功/.test(s.txt || '')) {
      return { ok: true, file: file.name, elapsed: Date.now() - t0 };
    }
    sleep(2000);
  }
  return { ok: false, error: 'UPLOAD_TIMEOUT', file: file.name, elapsed: Date.now() - t0,
           hint: '未看到"已上传"确认，可能文件过大或网络问题；页面若有红字请人工核实' };
}

// ---------- 4. 提示词输入与发送 ----------
function insertPrompt(text) {
  const focus = "(function(){var p=document.querySelector('.ql-editor[contenteditable=true]');if(!p)return 'NO_EDITOR';p.focus();return 'OK'})()";
  if (String(ev(focus)) !== 'OK') return { ok: false, error: 'NO_EDITOR' };
  // 用 Input.insertText（CDP type），不用剪贴板
  const t = cmd('type', [text], TIMEOUTS.send);
  if (!t.ok) return { ok: false, error: 'TYPE_FAILED', raw: String(t.error || t.raw || '').slice(0, 150) };
  const chk = parse("JSON.stringify({len:(document.querySelector('.ql-editor')?.textContent||'').length,send:Array.from(document.querySelectorAll('button')).filter(b=>!b.disabled&&(b.getAttribute('aria-label')||'')==='发送').length})");
  if (!chk.len) return { ok: false, error: 'PROMPT_EMPTY', state: chk };
  return { ok: true, state: chk };
}

function sendPrompt() {
  const js = "(function(){var b=Array.from(document.querySelectorAll('button')).find(x=>(x.getAttribute('aria-label')||'')==='发送'&&!x.disabled);if(!b)return 'NO_SEND_BTN';b.click();return 'SENT'})()";
  const r = ev(js);
  if (String(r) !== 'SENT') return { ok: false, error: 'SEND_FAILED', raw: r };
  sleep(1000);
  return { ok: true };
}

// ---------- 5. 等待与抓取 ----------
// 关键：必须先记录发送前的最后一条 model-response 指纹，
// 只有出现"新回复"才算本轮回答；否则会误抓上一轮的旧回答。
const RESP_STATE_JS = "JSON.stringify({models:document.querySelectorAll('model-response').length,gen:!!document.querySelector('.generating')||/停止生成|生成中/.test((document.body.innerText||'').slice(-800)),last:(Array.from(document.querySelectorAll('model-response')).pop()?.innerText||'').slice(-400),lastLen:(Array.from(document.querySelectorAll('model-response')).pop()?.innerText||'').length})";
function responseState() { return parse(RESP_STATE_JS); }
function fingerprint(s) { return String(s.models || 0) + '|' + String(s.last || '').slice(0, 120); }

function waitResponse(longMode, before) {
  const timeout = longMode ? TIMEOUTS.longResponse : TIMEOUTS.response;
  const beforeFp = fingerprint(before);
  // 阶段1：等"最后一条回复指纹变化"或"回复数量增加"——确保是新回答
  const waitNew = poll('RESPONSE_NEW', RESP_STATE_JS,
    x => fingerprint(x) !== beforeFp && (x.models || 0) > 0, timeout, 3000);
  if (!waitNew.ok) return { ok: false, error: 'RESPONSE_NEW_TIMEOUT', last: waitNew.last, beforeFp };
  // 阶段2：生成结束后，连续三次采样稳定
  let prev = -1, stable = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const s = responseState();
    if (!s.gen && s.lastLen === prev && fingerprint(s) !== beforeFp) stable++; else stable = 0;
    prev = s.lastLen;
    if (stable >= 3) return { ok: true, state: s, beforeFp, newFp: fingerprint(s) };
    sleep(3000);
  }
  return { ok: false, error: 'COMPLETION_UNCERTAIN', last: { len: prev }, beforeFp };
}

// 只抓最后一条 model-response（本轮新回答），不用 querySelector 取第一条
function extractResponse() {
  const js = "(function(){var all=document.querySelectorAll('model-response');var m=all[all.length-1];if(!m)return 'NO_MODEL';return JSON.stringify({text:m.innerText||'',len:(m.innerText||'').length,modelCount:all.length})})()";
  const r = parse(js);
  if (!r.text) return { ok: false, error: 'PARSE_UNCERTAIN', raw: String(ev('(document.body.innerText||"").slice(0,500)')).slice(0, 500) };
  return { ok: true, text: r.text, len: r.len, modelCount: r.modelCount };
}

// ---------- 主流程 ----------
function recognize(fileList, promptText, outputDir, opts = {}) {
  ensure();
  const result = {
    provider: 'gemini', status: 'PENDING', task_type: 'file_recognition',
    at: now(), requested_files: Array.isArray(fileList) ? fileList.length : 0,
    uploaded_files: 0, verified_files: 0, files: [],
    recognition_text: '', raw_response_path: '', exceptions: [],
    human_confirmation_required: true, human_confirmed: false, business_approved: false,
  };
  const fail = (code, extra = {}) => {
    result.status = 'FAILED'; result.error = code; Object.assign(result, extra);
    return result;
  };

  // 0. 前置
  const ready = checkReady();
  if (!ready.ok) return fail(ready.error, { state: ready.state });
  // 0b. 思考等级必须为高（每次发送前检查）
  const think = ensureThinkingHigh();
  if (!think.ok) return fail(think.error, { label: think.label });
  result.thinking_level = think.to || think.label;

  // 1. 文件校验
  const vf = validateFiles(fileList);
  if (!vf.ok) return fail(vf.error, { file: vf.file, ext: vf.ext, size: vf.size, max: vf.max });
  result.files = vf.files.map(f => ({ name: f.name, size_bytes: f.size, sha256: f.sha256, upload_status: 'PENDING' }));

  // 2. 打开上传菜单
  const menu = openUploadMenu();
  if (!menu.ok) return fail(menu.error, { state: menu.state });

  // 3. 逐个上传 + 交叉核对
  let confirmed = 0;
  for (const f of vf.files) {
    const up = uploadOne(f);
    const rec = result.files.find(x => x.name === f.name);
    rec.upload_status = up.ok ? 'CONFIRMED' : 'FAILED';
    if (!up.ok) {
      const ex = { file: f.name, error: up.error, file_size: f.size };
      if (up.detail) ex.detail = up.detail;
      if (up.hint) ex.hint = up.hint;
      result.exceptions.push(ex);
      continue;
    }
    confirmed++;
  }
  result.uploaded_files = confirmed;
  // input.files.length 交叉验证
  const inputCount = Number((parse("JSON.stringify({n:document.querySelector('input[type=file].hidden-file-input')?.files?.length||0})")).n || 0);
  result.verified_files = Math.min(confirmed, inputCount || confirmed);
  if (confirmed !== result.requested_files || (inputCount && inputCount !== result.requested_files)) {
    result.exceptions.push({ error: 'UPLOAD_COUNT_MISMATCH', requested: result.requested_files,
      uploaded: confirmed, browser_input: inputCount });
    // 优先报具体的上传失败原因，而不是笼统的 COUNT_UNCERTAIN
    const firstErr = result.exceptions.find(e => e.file && e.error);
    return fail(firstErr ? firstErr.error : 'UPLOAD_COUNT_UNCERTAIN');
  }
  if (confirmed === 0) return fail('ALL_UPLOADS_FAILED');

  // 4. 输入提示词（长文本用 Input.insertText）
  const ins = insertPrompt(String(promptText || ''));
  if (!ins.ok) return fail(ins.error, { state: ins.state });

  // 5. 发送前固定"上一轮回复"指纹（防止误抓旧回答）
  const before = responseState();
  const sent = sendPrompt();
  if (!sent.ok) return fail(sent.error);

  // 等待 + 抓取
  const longMode = vf.files.some(f => f.isVideo);
  const waited = waitResponse(longMode, before);
  if (!waited.ok) {
    result.status = 'RESPONSE_UNCERTAIN'; result.error = waited.error; result.last = waited.last;
    saveEvidence(result, outputDir); return result;
  }
  const ext = extractResponse();
  if (!ext.ok) {
    result.status = 'PARSE_UNCERTAIN'; result.error = ext.error; result.evidence_hint = ext.raw;
    saveEvidence(result, outputDir); return result;
  }
  result.recognition_text = ext.text;

  // 5b. 漏收/冲突检测：界面确认数量与 Gemini 实际读取数量不一致时，不能报 SUCCESS。
  // 不能依赖文件名里的 (2)(1) 判断；以模型自述的"收到几个"为准。
  const text = ext.text;
  const modelSaysCount = (() => {
    let m = text.match(/只(?:收到|读取|识别)(?:了)?\s*(\d+)\s*个(?:文件)?/);
    if (m) return Number(m[1]);
    m = text.match(/共\s*(\d+)\s*个文件/);
    if (m) return Number(m[1]);
    m = text.match(/本次(?:仅|只)\s*收到\s*(\d+)/);
    if (m) return Number(m[1]);
    return null;
  })();
  if (modelSaysCount !== null && modelSaysCount < result.requested_files) {
    result.exceptions.push({ error: 'MODEL_READ_COUNT_MISMATCH',
      requested: result.requested_files, model_reported: modelSaysCount,
      detail: 'Gemini 自述读取文件数少于本轮指定数，疑似漏收' });
  }
  const missingSignals = /未收到|没有收到|未传入|第二个文件未|漏读|只收到 1 个/.test(text);
  if (missingSignals && result.requested_files > 1) {
    result.exceptions.push({ error: 'POSSIBLE_MISSING_FILE',
      detail: '回复中出现"未收到/未传入"等信号，需人工核实' });
  }

  // 6. 固定边界标记
  result.识别状态 = 'AI辅助识别，待人工核实';
  result.人工确认 = '未确认';
  result.业务批准 = '未批准';
  result.status = result.exceptions.length ? 'SUCCESS_WITH_EXCEPTIONS' : 'SUCCESS';
  saveEvidence(result, outputDir);
  return result;
}

function saveEvidence(result, outputDir) {
  ensure();
  const dir = outputDir ? String(outputDir) : HOME_DIR;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const id = 'gemini-' + Date.now();
    const raw = path.join(dir, id + '-raw.txt');
    fs.writeFileSync(raw, result.recognition_text || JSON.stringify(result.exceptions), 'utf8');
    result.raw_response_path = raw;
    fs.writeFileSync(path.join(dir, id + '-result.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
  } catch (e) { result.exceptions.push({ error: 'EVIDENCE_SAVE_FAILED', detail: String(e.message).slice(0, 120) }); }
}

function main() {
  const args = process.argv.slice(2);
  const sub = args[0];
  if (sub === 'recognize') {
    // node gemini.js recognize <files-json> <prompt-file> <output-dir>
    try {
      const files = JSON.parse(fs.readFileSync(args[1], 'utf8'));
      const prompt = fs.readFileSync(args[2], 'utf8');
      const out = recognize(files, prompt, args[3]);
      console.log(JSON.stringify(out, null, 2));
      process.exitCode = ['SUCCESS', 'SUCCESS_WITH_EXCEPTIONS'].includes(out.status) ? 0 : 1;
    } catch (e) {
      console.log(JSON.stringify({ provider: 'gemini', status: 'FAILED', error: 'BAD_ARGUMENTS', detail: String(e.message).slice(0, 200) }, null, 2));
      process.exitCode = 2;
    }
    return;
  }
  if (sub === 'check') {
    const r = checkReady(); r.thinking = thinkingLevel();
    console.log(JSON.stringify(r, null, 2)); return;
  }
  console.log(JSON.stringify({ usage: [
    'node runtime/gemini.js check',
    'node runtime/gemini.js recognize <files.json> <prompt.md> <output-dir>',
  ] }, null, 2));
}
main();
