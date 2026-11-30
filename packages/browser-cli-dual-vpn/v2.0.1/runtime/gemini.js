'use strict';
/**
 * browser-cli-dual-vpn runtime/gemini.js v1.1.1
 *
 * Gemini 文件上传识别（辅助识别，非自动批准）。
 * v1.1.1 基于老板真实实测优化：
 *  - 取消 3MB 小上限，采用官方限制（普通 100MB、视频 2GB、单次 ≤10 文件）
 *  - 进度监控 + 分级超时（图片 15min / 文档 20min / 视频 30min / 批量 60min）
 *  - 网络异常分类：UPLOAD_NETWORK_OR_SERVICE_ERROR，不误判文件过大
 *  - 空提示词允许直接发送
 *  - 视频授权弹窗检测：只检测不自动点同意，返回 USER_CONSENT_REQUIRED
 *  - 发送前三层门禁：文件数 / 附件状态 / 发送按钮
 *  - 默认建议单视频上传，批量给耗时提示
 *  - 不擅自改 VPN/GLOBAL/TUN，只检测并报告
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const RLock = require('./resource-lock');
const Reg = require('./instance-registry');

// v2.0.0：按显式 slot 解析 Gemini 实例代理端口；无 slot 时保留 env/旧默认兼容。
const SLOT = Reg.slotFromArgs(process.argv.slice(2));
let API = Number(process.env.GEMINI_API || 9342);
function resolveApi() {
  if (!SLOT) return { ok: true, legacy: true };
  const s = Reg.resolveSlot(SLOT);
  if (!s || s.error) return { ok: false, error: (s && s.error) || 'SLOT_NOT_FOUND', slot: SLOT };
  const inst = Reg.activeInstance(SLOT);
  if (!inst) return { ok: false, error: 'SLOT_NO_BROWSER_INSTANCE', slot: SLOT };
  API = inst.api_port;   // 5 slot 双 Tab：GPT/Gemini 共用该实例 API，靠 switch 选 Tab
  return { ok: true, slot: SLOT, instance_id: inst.instance_id };
}
const RESOLVED = resolveApi();
// GPT 2026-11-30：保留实例锁+会话锁；账号不强制互斥，仅记录归属。
function lockResources() {
  if (!SLOT || !RESOLVED.instance_id) return ['gemini-conversation'];
  return [RLock.browserKey(RESOLVED.instance_id), RLock.conversationKey('gemini', SLOT)];
}
const LOCK_RESOURCES = lockResources();
if (!RESOLVED.ok) { console.log(JSON.stringify({ provider: 'gemini', status: 'FAILED',
  error: RESOLVED.error, slot: RESOLVED.slot })); process.exit(4); }
const HOME_DIR = path.join(os.homedir(), '.workbuddy', 'browser-cli-dual-vpn', 'gemini-evidence');

const LIMITS = {
  maxFiles: 10,
  maxBytes: 100 * 1024 * 1024,           // 普通文件 100MB（官方）
  maxVideoBytes: 2 * 1024 * 1024 * 1024, // 视频 2GB（官方）
};
const TIMEOUTS = {
  stallImage: 3 * 60 * 1000, stallDoc: 3 * 60 * 1000, stallVideo: 5 * 60 * 1000,
  maxImage: 15 * 60 * 1000, maxDoc: 20 * 60 * 1000, maxVideo: 30 * 60 * 1000,
  maxBatch: 60 * 60 * 1000,
  consent: 5 * 60 * 1000,
  ready: 60 * 1000, send: 30 * 1000, response: 10 * 60 * 1000, longResponse: 15 * 60 * 1000,
};
const DENY_PARTS = ['\\windows\\', '\\program files', '\\system32', '\\.workbuddy\\',
  '\\.ssh\\', '\\.aws\\', '\\.git\\', 'browser-cli-dual-vpn', 'chrome-user-data',
  'chrome-gpt-profile', 'chrome-xhs-profile'];
const DENY_FILES = /^(config|storage|credentials?|tokens?|cookie[s]?|secret[s]?|\.env|id_rsa|id_ed25519)(\.|$)/i;

function now() { return new Date().toISOString(); }
function sleep(ms) { spawnSync('node', ['-e', 'setTimeout(()=>{},' + ms + ')']); }
function ensure() { try { fs.mkdirSync(HOME_DIR, { recursive: true }); } catch (_) {} }
function cmd(name, args = [], timeoutMs = 120000) {
  const r = spawnSync('curl', ['-s', '-m', String(Math.ceil(timeoutMs / 1000)),
    '-X', 'POST', 'http://127.0.0.1:' + API + '/cmd',
    '-H', 'Content-Type: application/json', '-d', JSON.stringify({ cmd: name, args })],
    { encoding: 'utf8', timeout: timeoutMs + 10000, maxBuffer: 20 * 1024 * 1024 });
  if (r.status !== 0) return { ok: false, error: 'CDP_CALL_FAILED ' + String(r.stderr || '').slice(0, 100) };
  try { return JSON.parse(r.stdout || '{}'); } catch { return { ok: false, raw: String(r.stdout || '').slice(0, 200) }; }
}
function ev(js) { return cmd('eval', [js]).result || ''; }
function parse(js) { try { return JSON.parse(ev(js)); } catch { return {}; } }
function selectProvider() {
  const keyword = 'gemini.google.com';
  const sw = cmd('switch', [keyword]);
  const url = String(cmd('url', []).result || '');
  const ok = /gemini\.google\.com/.test(url);
  return { ok, provider: 'gemini', keyword, url, switch_result: sw.result || sw.error || '' };
}
function sha256(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

// ---------- 思考等级 ----------
function thinkingLevel() {
  const label = String(parse("JSON.stringify((Array.from(document.querySelectorAll('button')).map(b=>b.getAttribute('aria-label')||'').filter(x=>/模式选择器/.test(x)))[0]||'')"));
  if (!label) return { ok: false, error: 'MODE_SELECTOR_NOT_FOUND', label };
  return { ok: true, high: /高|High/.test(label), label };
}
function ensureThinkingHigh() {
  const cur = thinkingLevel();
  if (!cur.ok) return { ok: false, error: cur.error };
  if (cur.high) return { ok: true, changed: false, label: cur.label };
  const open = ev("(function(){var b=Array.from(document.querySelectorAll('button')).find(x=>(x.getAttribute('aria-label')||'').includes('模式选择器'));if(!b)return 'NO_BTN';b.click();return 'CLICKED'})()");
  if (String(open) !== 'CLICKED') return { ok: false, error: 'MODE_MENU_OPEN_FAILED' };
  let lvl = 'NO_ITEM';
  for (let k = 0; k < 6; k++) {
    sleep(1000);
    lvl = ev("(function(){var m=Array.from(document.querySelectorAll('[role=menuitem]')).find(x=>(x.innerText||'').trim()==='思考等级');if(!m)return 'NO_ITEM';m.click();return 'CLICKED'})()");
    if (String(lvl) === 'CLICKED') break;
  }
  if (String(lvl) !== 'CLICKED') return { ok: false, error: 'THINKING_MENU_NOT_FOUND' };
  sleep(1500);
  const pick = ev("(function(){var sp=Array.from(document.querySelectorAll('span.label')).find(x=>(x.textContent||'').trim()==='高');if(!sp)return 'NO_HIGH';(sp.parentElement||sp).click();return 'CLICKED'})()");
  sleep(2000);
  const after = thinkingLevel();
  const picked = parse("JSON.stringify({h:Array.from(document.querySelectorAll('span.label')).filter(x=>(x.textContent||'').trim()==='高').map(x=>x.parentElement?.getAttribute('aria-checked')||'')})");
  const highSelected = after.high || /true/.test(JSON.stringify(picked));
  ev("document.body.click();'ok'"); sleep(500);
  if (!highSelected) return { ok: false, error: 'SET_HIGH_FAILED', pick, label: after.label };
  return { ok: true, changed: true, from: cur.label, to: after.label };
}

// ---------- 前置 ----------
function checkReady() {
  const url = String(ev('location.href'));
  if (!url.includes('gemini.google.com')) return { ok: false, error: 'NOT_ON_GEMINI', url, hint: '请先用 browser-cli.js open https://gemini.google.com（复用 vpn 槽）' };
  if (/chrome-error|ERR_/.test(url)) return { ok: false, error: 'BROWSER_NETWORK_ERROR', url, hint: '网络异常，请检查 VPN；技能不会擅自改动 GLOBAL/TUN' };
  const st = parse("JSON.stringify({rich:document.querySelectorAll('rich-textarea').length,editor:document.querySelectorAll('.ql-editor[contenteditable=true]').length,uploadBtn:Array.from(document.querySelectorAll('button')).some(b=>(b.getAttribute('aria-label')||'')==='上传和工具'),bodyLen:(document.body.innerText||'').length,failed:document.querySelectorAll('gem-attachment.gem-attachment-loading-error').length,url:location.href})");
  if (st.failed > 0) return { ok: false, error: 'FAILED_ATTACHMENTS_PRESENT', state: st,
    hint: '有 ' + st.failed + ' 个标红附件。请先运行 node runtime/gemini.js clean 清理，再重新上传。' };
  if (!st.rich || !st.editor || !st.uploadBtn) return { ok: false, error: 'GEMINI_NOT_READY', state: st };
  // 首页 /app 也有输入框和上传按钮，老板实测就是在首页直接上传的，不强制对话页。
  return { ok: true, state: st };
}

// ---------- 文件校验 ----------
function validateFiles(fileList) {
  if (!Array.isArray(fileList) || fileList.length === 0) return { ok: false, error: 'NO_FILES_SPECIFIED' };
  if (fileList.length > LIMITS.maxFiles) return { ok: false, error: 'TOO_MANY_FILES',
    max: LIMITS.maxFiles, got: fileList.length,
    hint: 'Gemini 单次最多 10 个文件。请删减或分成多轮；技能不会自动截取前 10 个。' };
  const out = [];
  for (const raw of fileList) {
    let abs;
    try { abs = fs.realpathSync(String(raw)); } catch { return { ok: false, error: 'FILE_NOT_FOUND', file: String(raw) }; }
    const lower = abs.toLowerCase().replace(/\//g, '\\');
    if (DENY_PARTS.some(p => lower.includes(p))) return { ok: false, error: 'PATH_DENIED', file: abs };
    if (DENY_FILES.test(path.basename(abs))) return { ok: false, error: 'SENSITIVE_FILENAME', file: abs };
    const ext = path.extname(abs).toLowerCase();
    const isVideo = ['.mp4', '.mov', '.webm', '.avi', '.mkv'].includes(ext);
    const allowed = ['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.gif', '.doc', '.docx',
      '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.csv', '.md', '.json',
      '.mp4', '.mov', '.webm', '.avi', '.mkv'];
    if (!allowed.includes(ext)) return { ok: false, error: 'FILE_TYPE_UNSUPPORTED', file: abs, ext };
    const st = fs.statSync(abs);
    const max = isVideo ? LIMITS.maxVideoBytes : LIMITS.maxBytes;
    if (st.size > max) return { ok: false, error: 'FILE_TOO_LARGE', file: abs, size: st.size, max, ext };
    out.push({ name: path.basename(abs), abs, ext, size: st.size, sha256: sha256(abs), isVideo });
  }
  return { ok: true, files: out };
}

// 批量建议（不阻断）
function batchAdvice(files) {
  const vids = files.filter(f => f.isVideo).length;
  const imgs = files.filter(f => !f.isVideo && /\.(jpg|jpeg|png|webp|gif)$/i.test(f.ext)).length;
  const docs = files.length - vids - imgs;
  const advice = { count: files.length, videos: vids, images: imgs, documents: docs,
    suggested_strategy: vids > 1 ? 'SEPARATE_VIDEOS' : 'BATCH_OK',
    estimated_minutes: null, note: '估算仅供参考，不是保证；实测图片可能比更小的视频快' };
  if (vids > 1) advice.note = '多个视频建议逐个上传：实测 10 文件混合批量约 30 分钟。是否继续本轮批量，请老板确认。';
  else if (files.length >= 5) advice.note = '文件较多，批量上传可能耗时较长（实测 10 文件约 30 分钟）。';
  return advice;
}

// ---------- 上传（进度监控 + 网络异常分类） ----------
function openUploadMenu() {
  // 幂等但必须确认菜单真的打开：input 可能残留在 DOM 里，菜单却已关闭。
  let menuCount = Number(parse("JSON.stringify({n:document.querySelectorAll('[role=menuitem]').length})").n || 0);
  if (!menuCount) {
    const open = ev("(function(){var b=Array.from(document.querySelectorAll('button')).find(x=>(x.getAttribute('aria-label')||'')==='上传和工具');if(!b)return 'NO_BTN';b.click();return 'CLICKED'})()");
    if (String(open) !== 'CLICKED') return { ok: false, error: 'UPLOAD_BTN_NOT_FOUND' };
    sleep(1200);
    menuCount = Number(parse("JSON.stringify({n:document.querySelectorAll('[role=menuitem]').length})").n || 0);
  }
  if (!menuCount) return { ok: false, error: 'UPLOAD_MENU_NOT_OPEN' };
  const pick = ev("(function(){var m=Array.from(document.querySelectorAll('[role=menuitem]')).find(x=>{var t=(x.innerText||'').trim();return t==='上传文件'||t.includes('上传文件')});if(!m)return 'NO_MENUITEM';m.click();return 'CLICKED'})()");
  if (String(pick) !== 'CLICKED') return { ok: false, error: 'UPLOAD_MENUITEM_NOT_FOUND' };
  sleep(1200);
  const inp = parse("JSON.stringify({n:document.querySelectorAll('input[type=file].hidden-file-input').length,accept:document.querySelector('input[type=file].hidden-file-input')?.getAttribute('accept')||''})");
  if (!inp.n) return { ok: false, error: 'FILE_INPUT_NOT_FOUND', state: inp };
  return { ok: true, state: inp };
}

// 附件/错误/进度综合状态
function attachmentState() {
  return parse("JSON.stringify({" +
    "netErr:/chrome-error|ERR_|连接失败|无法连接到/.test(location.href+(document.body.innerText||'').slice(0,300))," +
    // 红字只认明确的错误文案，不把附件名（可能带 error class）误判为错误
    "redErr:Array.from(document.querySelectorAll('body *')).filter(e=>e.children.length===0).map(e=>(e.textContent||'').trim()).filter(t=>/^(无法上传|上传失败|文件过大|超出配额|已达上限|too large|upload failed)/i.test(t)).slice(0,3)," +
    // 附件总数（不去重：(1) 后缀代表真的上传了第二份）
    "attachments:document.querySelectorAll('gem-attachment').length," +
    "dupNames:Array.from(document.querySelectorAll('gem-attachment')).map(e=>(e.textContent||'').trim()).filter(n=>/\\(\\d+\\)$/.test(n)).slice(0,5)," +
    // ★关键：标红 = 上传失败（实测 class 含 gem-attachment-loading-error）
    "failedAttachments:document.querySelectorAll('gem-attachment.gem-attachment-loading-error').length," +
    "okAttachments:Array.from(document.querySelectorAll('gem-attachment')).filter(e=>!e.className.includes('gem-attachment-loading-error')).length," +
    // 上传中：明确的进度条/spinner/loading（但排除 loading-error——它已经是失败）
    "uploading:Array.from(document.querySelectorAll('gem-attachment')).filter(e=>!e.className.includes('gem-attachment-loading-error')).some(e=>e.className.includes('loading')||e.querySelector('[class*=progress],[class*=spinner],[role=progressbar],[aria-busy=true]'))||/正在上传/.test((document.body.innerText||'').slice(-300))," +
    "tail:(document.body.innerText||'').slice(-300)," +
    "toast:/(?:文件|图片|视频)已上传/.test((document.body.innerText||'').slice(-300))," +
    "toastType:(function(){var t=(document.body.innerText||'').slice(-300);return /图片已上传/.test(t)?'IMAGE':/视频已上传/.test(t)?'VIDEO':/文件已上传/.test(t)?'FILE':''})()," +
    "textUploading:/正在上传/.test((document.body.innerText||'').slice(-300))," +
    "confirmed:Array.from(document.querySelectorAll('gem-attachment')).filter(e=>!e.className.includes('gem-attachment-loading-error')).length>0," +
    "consent:Array.from(document.querySelectorAll('[role=dialog]')).some(d=>(d.innerText||'').includes('有关视频创作的提醒'))," +
    "bodyLen:(document.body.innerText||'').length" +
    "})");
}

function fileInputSelector(file) {
  const media = file.isVideo || /\.(jpg|jpeg|png|webp|gif)$/i.test(file.ext);
  // Gemini 可能同时存在多个 hidden-file-input：文档 accept 与 image/*,video/* 分开。
  // 图片/视频必须显式选媒体 input，否则会静默投到文档 input 后无反应。
  return media
    ? 'input[type=file].hidden-file-input[accept*="image"], input[type=file].hidden-file-input[accept*="video"]'
    : 'input[type=file].hidden-file-input';
}
function uploadOne(file, expectedAttachments) {
  const t0 = Date.now();
  const baseline = attachmentState();
  const staleToast = baseline.toastType || '';
  const wantToast = file.isVideo ? 'VIDEO' : (/\.(jpg|jpeg|png|webp|gif)$/i.test(file.ext) ? 'IMAGE' : 'FILE');
  const toastOK = s => s.toastType === wantToast || (!staleToast && s.toastType === 'FILE');
  let r = cmd('upload', [fileInputSelector(file), file.abs], 120000);
  // cdpserver 对 NOT_FOUND 也返回 ok:true，必须看 result 文本。
  let setOk = r.ok && String(r.result || '').startsWith('已设置文件');
  if (!setOk && (file.isVideo || /\.(jpg|jpeg|png|webp|gif)$/i.test(file.ext))) {
    const alt = file.isVideo
      ? 'input[type=file].hidden-file-input[accept*="video"]'
      : 'input[type=file].hidden-file-input[accept*="image"]';
    r = cmd('upload', [alt, file.abs], 120000);
    setOk = r.ok && String(r.result || '').startsWith('已设置文件');
  }
  if (!setOk) return { ok: false, error: 'UPLOAD_CMD_FAILED', detail: String(r.error || r.raw || r.result || '').slice(0, 160), file: file.name };
  const stall = file.isVideo ? TIMEOUTS.stallVideo : TIMEOUTS.stallDoc;
  const max = file.isVideo ? TIMEOUTS.maxVideo : (/\.(jpg|jpeg|png|webp|gif)$/i.test(file.ext) ? TIMEOUTS.maxImage : TIMEOUTS.maxDoc);
  let lastChange = Date.now(), lastFinger = '';
  while (Date.now() - t0 < max) {
    const s = attachmentState();
    const fp = JSON.stringify([s.attachments, s.failedAttachments, s.okAttachments, s.uploading]);
    if (fp !== lastFinger) { lastFinger = fp; lastChange = Date.now(); }
    if (s.netErr) return { ok: false, error: 'BROWSER_NETWORK_ERROR', file: file.name,
      hint: '页面网络异常。请老板检查 VPN；技能不会擅自改 GLOBAL/TUN。恢复后可只重传未成功文件。', elapsed: Date.now() - t0 };
    // ★标红 = 失败。等 10 秒复检（网络抖动可能恢复），仍标红就 STOP。
    if (s.failedAttachments > 0) {
      sleep(10000);
      const s2 = attachmentState();
      if (s2.failedAttachments > 0) return { ok: false, error: 'UPLOAD_NETWORK_OR_SERVICE_ERROR', file: file.name,
        detail: '附件卡片标红（gem-attachment-loading-error）' + (s2.redErr.length ? ' | ' + s2.redErr.join(' ') : ''),
        hint: '附件标红=上传失败，不是文件过大。按老板实测多为网络问题：请检查/重开 VPN，并在重传前移除标红附件（否则会出现 (1) 重复文件）。技能不会擅自改 VPN。',
        failedAttachments: s2.failedAttachments, elapsed: Date.now() - t0 };
      lastChange = Date.now();
    }
    // 成功判据 A：gem-attachment 卡片（PDF 常见）
    if (s.failedAttachments === 0 && s.okAttachments >= expectedAttachments && !s.uploading) {
      return { ok: true, file: file.name, attachments: s.okAttachments, elapsed: Date.now() - t0, mode: 'CARD' };
    }
    // 成功判据 B：图片/视频可能无 gem-attachment，只出现"图片已上传/视频已上传"提示。
    // 复检一次，避免抓到上一轮残留 toast。
    if (s.failedAttachments === 0 && toastOK(s) && !s.textUploading) {
      sleep(2500);
      const s2 = attachmentState();
      if (s2.failedAttachments === 0 && !s2.textUploading && (toastOK(s2) || s2.okAttachments >= expectedAttachments)) {
        return { ok: true, file: file.name, attachments: s2.okAttachments, elapsed: Date.now() - t0, mode: 'TOAST' };
      }
    }
    if (Date.now() - lastChange > stall) return { ok: false, error: 'UPLOAD_STALLED', file: file.name,
      hint: '长时间无进度。请检查网络；如文件很大可继续等待。', elapsed: Date.now() - t0 };
    sleep(3000);
  }
  return { ok: false, error: 'UPLOAD_STALLED', file: file.name,
    hint: '达到自动等待上限（' + Math.round(max / 60000) + ' 分钟），请老板决定是否继续。', elapsed: Date.now() - t0 };
}

// ---------- 清理标红附件（移除失败文件，不涉及授权确认） ----------
function clearFailedAttachments() {
  const js = "(function(){var bad=Array.from(document.querySelectorAll('gem-attachment.gem-attachment-loading-error'));if(!bad.length)return 'NONE';var n=0;bad.forEach(function(a){var b=Array.from(a.querySelectorAll('button')).find(x=>(x.getAttribute('aria-label')||'').startsWith('close '));if(b){b.click();n++}});return 'CLOSED:'+n})()";
  const r = String(ev(js));
  sleep(1500);
  const left = Number((parse("JSON.stringify({n:document.querySelectorAll('gem-attachment.gem-attachment-loading-error').length})")).n || 0);
  return { ok: left === 0, result: r, left };
}

// ---------- 授权弹窗：只检测，绝不自动点 ----------
function consentState() {
  return parse("JSON.stringify((function(){" +
    "var d=Array.from(document.querySelectorAll('[role=dialog]')).find(x=>(x.innerText||'').includes('有关视频创作的提醒'));" +
    "return {present:!!d,title:d?(d.innerText||'').slice(0,120):''," +
    "buttons:d?Array.from(d.querySelectorAll('button')).map(b=>(b.innerText||'').trim()):[]," +
    "buttonsAgree:d?Array.from(d.querySelectorAll('button')).some(b=>(b.innerText||'').trim()==='同意'):false};" +
    "})())");
}
function waitConsent() {
  const t0 = Date.now();
  let reported = false;
  while (Date.now() - t0 < TIMEOUTS.consent) {
    const c = consentState();
    if (!c.present) return { ok: true, status: 'CONSENT_RESOLVED', reported };
    if (!reported) { reported = true; return { ok: false, error: 'USER_CONSENT_REQUIRED',
      status: 'CONSENT_DETECTED', title: c.title, buttons: c.buttons,
      hint: '出现"有关视频创作的提醒"：涉及素材权利与人物授权声明。请老板亲自点"同意"或"取消"；技能绝不代点。老板处理完后重新运行本任务，或在同一对话中继续。', elapsed: Date.now() - t0 }; }
    sleep(2000);
  }
  return { ok: false, error: 'CONSENT_TIMEOUT', status: 'CONSENT_TIMEOUT',
    hint: '等待 5 分钟未见老板处理弹窗，已停止。', reported };
}

// ---------- 提示词与发送 ----------
function insertPrompt(text) {
  if (!text || !String(text).trim()) return { ok: true, mode: 'EMPTY', note: '空提示词：跳过输入，直接发送（老板实测可行）' };
  const focus = ev("(function(){var p=document.querySelector('.ql-editor[contenteditable=true]');if(!p)return 'NO_EDITOR';p.focus();return 'OK'})()");
  if (String(focus) !== 'OK') return { ok: false, error: 'NO_EDITOR' };
  const t = cmd('type', [String(text)], TIMEOUTS.send);
  if (!t.ok) return { ok: false, error: 'TYPE_FAILED', detail: String(t.error || t.raw || '').slice(0, 150) };
  const chk = parse("JSON.stringify({len:(document.querySelector('.ql-editor')?.textContent||'').length})");
  if (!chk.len) return { ok: false, error: 'PROMPT_EMPTY_AFTER_TYPE', state: chk };
  return { ok: true, mode: 'PROVIDED', len: chk.len };
}

// 发送前三层门禁
function preSendGate(expectedFiles) {
  const s = parse("JSON.stringify({" +
    "inputFiles:Array.from(document.querySelectorAll('gem-attachment')).filter(e=>!e.className.includes('gem-attachment-loading-error')).length," +
    "dupNames:Array.from(document.querySelectorAll('gem-attachment')).map(e=>(e.textContent||'').trim()).filter(n=>/\\(\\d+\\)$/.test(n)).slice(0,5)," +
    "failedAttachments:document.querySelectorAll('gem-attachment.gem-attachment-loading-error').length," +
    "uploading:Array.from(document.querySelectorAll('gem-attachment')).filter(e=>!e.className.includes('gem-attachment-loading-error')).some(e=>e.className.includes('loading')||e.querySelector('[class*=progress],[class*=spinner],[role=progressbar],[aria-busy=true]'))||/正在上传/.test((document.body.innerText||'').slice(-300))," +
    "textUploading:/正在上传/.test((document.body.innerText||'').slice(-300))," +
    "toast:/(?:文件|图片|视频)已上传/.test((document.body.innerText||'').slice(-300))," +
    "failed:false," +
    "sendBtn:(function(){var b=Array.from(document.querySelectorAll('button')).find(x=>(x.getAttribute('aria-label')||'')==='发送');return !!b&&!b.disabled;})()," +
    "consent:Array.from(document.querySelectorAll('[role=dialog]')).some(d=>(d.innerText||'').includes('有关视频创作的提醒'))" +
    "})");
  if (s.consent) return { ok: false, error: 'USER_CONSENT_REQUIRED', state: s };
  if (s.failedAttachments > 0) return { ok: false, error: 'UPLOAD_FAILED_FILES_PRESENT', state: s,
    hint: '有 ' + s.failedAttachments + ' 个附件标红（上传失败）。请先移除标红附件并检查网络/VPN，再重传。不要在这些附件上直接发送。' };
  if (s.dupNames && s.dupNames.length) return { ok: false, error: 'DUPLICATE_ATTACHMENTS', state: s,
    hint: '检测到 ' + s.dupNames.join(',') + ' —— 同名 (1) 后缀说明重复上传。请清理后重试。' };
  if (s.uploading || s.textUploading) return { ok: false, error: 'UPLOAD_IN_PROGRESS', state: s,
    hint: '仍有附件上传中，此时点发送无反应（老板实测）。必须等全部完成。' };
  // 图片/视频可能无 gem-attachment，只用 toast 确认；卡片数只能用于发现"多传"，不能用于否定 toast。
  if (s.inputFiles > expectedFiles) return { ok: false, error: 'FILE_COUNT_MISMATCH', state: s, expected: expectedFiles };
  if (!s.sendBtn) return { ok: false, error: 'SEND_BUTTON_UNAVAILABLE', state: s };
  return { ok: true, state: s };
}

function sendPrompt() {
  const r = ev("(function(){var b=Array.from(document.querySelectorAll('button')).find(x=>(x.getAttribute('aria-label')||'')==='发送'&&!x.disabled);if(!b)return 'NO_SEND_BTN';b.click();return 'SENT'})()");
  if (String(r) !== 'SENT') return { ok: false, error: 'SEND_FAILED', raw: r };
  sleep(1200);
  // 发送后检查授权弹窗（老板实测点发送后才出现）
  const c = consentState();
  if (c.present) return { ok: false, error: 'USER_CONSENT_REQUIRED', title: c.title, buttons: c.buttons,
    status: 'CONSENT_DETECTED',
    hint: '点发送后出现"有关视频创作的提醒"。请老板亲自点同意/取消；技能不代点。' };
  return { ok: true };
}

// ---------- 回复抓取 ----------
const RESP_STATE_JS = "JSON.stringify({models:document.querySelectorAll('model-response').length,gen:!!document.querySelector('.generating')||/停止生成|生成中|Gemini 正在输入|立即回答/.test((document.body.innerText||'').slice(-800)),last:(Array.from(document.querySelectorAll('model-response')).pop()?.innerText||'').slice(-400),lastLen:(Array.from(document.querySelectorAll('model-response')).pop()?.innerText||'').length})";
function responseState() { return parse(RESP_STATE_JS); }
function fp(s) { return String(s.models || 0) + '|' + String(s.last || '').slice(0, 120); }
function waitResponse(longMode, before) {
  const timeout = longMode ? TIMEOUTS.longResponse : TIMEOUTS.response;
  const bf = fp(before);
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const s = responseState();
    if (fp(s) !== bf && (s.models || 0) > 0 && !s.gen && (s.lastLen || 0) >= 80) {
      let prev = -1, stable = 0;
      while (Date.now() - t0 < timeout) {
        const q = responseState();
        if (!q.gen && (q.lastLen || 0) >= 80 && q.lastLen === prev) stable++; else stable = 0;
        prev = q.lastLen;
        if (stable >= 3) return { ok: true, state: q, beforeFp: bf, newFp: fp(q) };
        sleep(3000);
      }
    }
    sleep(3000);
  }
  return { ok: false, error: 'RESPONSE_TIMEOUT', beforeFp: bf, elapsed: Date.now() - t0 };
}
function extractResponse() {
  const r = parse("(function(){var a=document.querySelectorAll('model-response');var m=a[a.length-1];if(!m)return '{}';return JSON.stringify({text:m.innerText||'',len:(m.innerText||'').length,modelCount:a.length})})()");
  if (!r.text) return { ok: false, error: 'PARSE_UNCERTAIN' };
  return { ok: true, text: r.text, len: r.len, modelCount: r.modelCount };
}

// ---------- 主流程 ----------
function recognize(fileList, promptText, outputDir, opts = {}) {
  ensure();
  const lock = RLock.acquireAll(LOCK_RESOURCES, { owner: 'gemini.recognize', waitMs: Number(opts.waitMs || 12 * 60 * 1000) });
  if (!lock.ok) return { provider: 'gemini', status: 'FAILED', error: 'RECOGNIZE_LOCK_WAIT_TIMEOUT', waited_ms: lock.waited_ms };
  const tab = selectProvider();
  if (!tab.ok) return { provider: 'gemini', status: 'FAILED', error: 'GEMINI_TAB_NOT_FOUND', tab };
  try {
  const result = {
    provider: 'gemini', status: 'PENDING', task_type: 'file_recognition', at: now(),
    requested_files: Array.isArray(fileList) ? fileList.length : 0,
    uploaded_files: 0, verified_files: 0, files: [], prompt_mode: 'EMPTY',
    recognition_text: '', raw_response_path: '', exceptions: [], batch_advice: null,
    human_confirmation_required: true, human_confirmed: false, business_approved: false,
  };
  const fail = (code, extra = {}) => { result.status = 'FAILED'; result.error = code; Object.assign(result, extra); saveEvidence(result, outputDir); return result; };

  const ready = checkReady();
  if (!ready.ok) return fail(ready.error, { state: ready.state, hint: ready.hint });
  const think = ensureThinkingHigh();
  if (!think.ok) return fail(think.error, { label: think.label });
  result.thinking_level = think.to || think.label;

  const vf = validateFiles(fileList);
  if (!vf.ok) return fail(vf.error, { file: vf.file, ext: vf.ext, size: vf.size, max: vf.max, hint: vf.hint, got: vf.got });
  result.batch_advice = batchAdvice(vf.files);
  result.files = vf.files.map(f => ({ name: f.name, size_bytes: f.size, sha256: f.sha256,
    kind: f.isVideo ? 'video' : (/\.(jpg|jpeg|png|webp|gif)$/i.test(f.ext) ? 'image' : 'document'),
    upload_status: 'PENDING' }));

  if (opts.requireBatchConfirm && result.batch_advice.suggested_strategy === 'SEPARATE_VIDEOS') {
    return fail('BATCH_CONFIRM_REQUIRED', { batch_advice: result.batch_advice,
      hint: '多个视频建议逐个上传。确认继续本轮批量请在调用时去掉 requireBatchConfirm 或明确确认。' });
  }

  let confirmed = 0;
  for (let fi = 0; fi < vf.files.length; fi++) {
    const f = vf.files[fi];
    // 每次上传都会关闭上传菜单；必须逐文件重新打开，否则后续文件投到不存在的 input。
    const menu = openUploadMenu();
    if (!menu.ok) return fail(menu.error, { state: menu.state });
    const up = uploadOne(f, fi + 1);
    const rec = result.files.find(x => x.name === f.name);
    rec.upload_status = up.ok ? 'CONFIRMED' : 'FAILED';
    if (up.ok) { rec.elapsed_ms = up.elapsed; confirmed++; }
    else {
      const ex = { file: f.name, error: up.error, size_bytes: f.size };
      if (up.detail) ex.detail = up.detail;
      if (up.hint) ex.hint = up.hint;
      result.exceptions.push(ex);
      // 网络类错误：停止自动流程，等老板恢复，不擅自改 VPN
      if (['BROWSER_NETWORK_ERROR', 'UPLOAD_NETWORK_OR_SERVICE_ERROR', 'UPLOAD_STALLED'].includes(up.error)) {
        result.uploaded_files = confirmed;
        return fail(up.error, { hint: up.hint,
          next_step: '请老板检查网络/VPN 后重新运行；只重传 FAILED 的文件，不要重复上传已 CONFIRMED 的附件。' });
      }
    }
  }
  result.uploaded_files = confirmed;
  result.verified_files = confirmed;
  if (confirmed !== result.requested_files) return fail('UPLOAD_COUNT_UNCERTAIN', {
    hint: '存在未成功上传的文件，已停止，不会误报成功。' });

  // 发送前门禁
  const gate = preSendGate(result.requested_files);
  if (!gate.ok) return fail(gate.error, { state: gate.state, hint: gate.hint });

  const ins = insertPrompt(promptText);
  if (!ins.ok) return fail(ins.error, { state: ins.state });
  result.prompt_mode = ins.mode;

  const before = responseState();
  const sent = sendPrompt();
  if (!sent.ok) return fail(sent.error, { title: sent.title, buttons: sent.buttons, hint: sent.hint, status: sent.status });

  const longMode = vf.files.some(f => f.isVideo);
  const waited = waitResponse(longMode, before);
  if (!waited.ok) {
    result.status = 'RESPONSE_UNCERTAIN'; result.error = waited.error;
    saveEvidence(result, outputDir); return result;
  }
  const ext = extractResponse();
  if (!ext.ok) {
    result.status = 'PARSE_UNCERTAIN'; result.error = ext.error;
    saveEvidence(result, outputDir); return result;
  }
  result.recognition_text = ext.text;

  // 漏收检测
  const t = ext.text;
  const says = (t.match(/只(?:收到|读取|识别)(?:了)?\s*(\d+)\s*个(?:文件)?/) || t.match(/共\s*(\d+)\s*个文件/) || [])[1];
  if (says && Number(says) < result.requested_files) result.exceptions.push({ error: 'MODEL_READ_COUNT_MISMATCH',
    requested: result.requested_files, model_reported: Number(says) });
  if (/未收到|没有收到|未传入|第二个文件未|漏读|只收到 1 个/.test(t) && result.requested_files > 1)
    result.exceptions.push({ error: 'POSSIBLE_MISSING_FILE', detail: '回复中出现未收到/未传入信号' });

  result.识别状态 = 'AI辅助识别，待人工核实';
  result.人工确认 = '未确认';
  result.业务批准 = '未批准';
  result.status = result.exceptions.length ? 'SUCCESS_WITH_EXCEPTIONS' : 'SUCCESS';
  saveEvidence(result, outputDir);
  return result;
  } finally { lock.release(); }
}

function saveEvidence(result, outputDir) {
  ensure();
  const dir = outputDir ? String(outputDir) : HOME_DIR;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const id = 'gemini-' + (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + process.pid + '-' + Math.random().toString(36).slice(2));
    const raw = path.join(dir, id + '-raw.txt');
    fs.writeFileSync(raw, result.recognition_text || JSON.stringify(result.exceptions), 'utf8');
    result.raw_response_path = raw;
    fs.writeFileSync(path.join(dir, id + '-result.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
  } catch (e) { result.exceptions.push({ error: 'EVIDENCE_SAVE_FAILED', detail: String(e.message).slice(0, 120) }); }
}

function main() {
  const args = process.argv.slice(2), sub = args[0];
  if (sub === 'recognize') {
    try {
      const files = JSON.parse(fs.readFileSync(args[1], 'utf8'));
      const prompt = fs.existsSync(args[2]) ? fs.readFileSync(args[2], 'utf8') : String(args[2] || '');
      const out = recognize(files, prompt, args[3]);
      console.log(JSON.stringify(out, null, 2));
      process.exitCode = ['SUCCESS', 'SUCCESS_WITH_EXCEPTIONS'].includes(out.status) ? 0 : 1;
    } catch (e) {
      console.log(JSON.stringify({ provider: 'gemini', status: 'FAILED', error: 'BAD_ARGUMENTS', detail: String(e.message).slice(0, 200) }, null, 2));
      process.exitCode = 2;
    }
    return;
  }
  if (sub === 'validate') {
    try { console.log(JSON.stringify(validateFiles(JSON.parse(fs.readFileSync(args[1], 'utf8'))), null, 2)); }
    catch (e) { console.log(JSON.stringify({ ok: false, error: 'BAD_ARGUMENTS', detail: String(e.message).slice(0, 150) }, null, 2)); }
    return;
  }
  if (sub === 'check') {
    const select = selectProvider();
    const r = checkReady(); r.select = select; r.thinking = thinkingLevel();
    console.log(JSON.stringify(r, null, 2)); return;
  }
  if (sub === 'consent') { console.log(JSON.stringify(consentState(), null, 2)); return; }
  if (sub === 'clean') { console.log(JSON.stringify(clearFailedAttachments(), null, 2)); return; }
  if (sub === 'newchat') {
    const r = String(ev("(function(){var a=Array.from(document.querySelectorAll('a')).find(x=>(x.getAttribute('aria-label')||'')==='发起新对话'&&(x.getAttribute('href')||'')==='/app');if(!a)return 'NO_LINK';a.click();return 'CLICKED'})()"));
    sleep(5000);
    console.log(JSON.stringify({ result: r, state: checkReady() }, null, 2)); return;
  }
  console.log(JSON.stringify({ version: '1.1.3', usage: [
    'node runtime/gemini.js check',
    'node runtime/gemini.js validate <files.json>',
    'node runtime/gemini.js consent',
    'node runtime/gemini.js recognize <files.json> <prompt.md|empty> <output-dir>',
  ] }, null, 2));
}
main();
