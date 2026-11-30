'use strict';
// 顾问协作自动化（老板 2026-11-27 规则）：
// 场景1：老板让问 GPT → 得到回复 → 老板批准 → 执行。
// 场景2：老板批准后执行，失败 1 次即可问 GPT；反复失败 3 次必须问 GPT。
// 执行方自认为无解时也必须先问 GPT；只有 GPT 也确认无解才算真的无解。
// 本模块实现"自动问 + 自动接续 + 可回读证据"，不实现业务判断。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const RLock = require('./resource-lock');
const Reg = require('./instance-registry');

// v2.0.0：不再写死 9333。必须显式指定 --slot <slot_id> 或环境变量 WB_SLOT。
const SLOT = Reg.slotFromArgs(process.argv.slice(2));
let API = Number(process.env.GPT_API || 9333); // 旧版默认 9333；可用 GPT_API 显式指向某工位 API，正式多槽由注册表解析覆盖
function resolveApi() {
  if (!SLOT) return { ok: true, api: API, legacy: true };
  const s = Reg.resolveSlot(SLOT);
  if (!s || s.error) return { ok: false, error: (s && s.error) || 'SLOT_NOT_FOUND', slot: SLOT };
  const inst = Reg.activeInstance(SLOT);
  if (!inst) return { ok: false, error: 'SLOT_NO_BROWSER_INSTANCE', slot: SLOT };
  API = inst.api_port;    // 5 slot 双 Tab：GPT/Gemini 共用该实例 API，靠 switch 选 Tab
  return { ok: true, api: API, slot: SLOT, instance_id: inst.instance_id };
}
const RESOLVED = resolveApi();
// GPT 2026-11-30：保留实例锁+会话锁；账号不强制互斥，仅记录归属。
function lockResources() {
  if (!SLOT || !RESOLVED.instance_id) return ['gpt-conversation'];
  return [RLock.browserKey(RESOLVED.instance_id), RLock.conversationKey('gpt', SLOT)];
}
const LOCK_RESOURCES = lockResources();
if (!RESOLVED.ok) { console.log(JSON.stringify({ ok: false, error: RESOLVED.error, slot: RESOLVED.slot,
  hint: '请先启动该工位浏览器实例并手动登录账号，或启动 ask 时传 --slot <slot_id>' })); process.exit(4); }
const HOME = path.join(os.homedir(), '.workbuddy', 'browser-cli-dual-vpn');
const EVID_DIR = path.join(HOME, 'consult-evidence');
const FAIL_LOG = path.join(HOME, 'failures.json');

function ensure() { fs.mkdirSync(EVID_DIR, { recursive: true }); }
function now() { return new Date().toISOString(); }
function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } }
function writeJson(p, o) { ensure(); fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n', 'utf8'); }

function cmd(name, args = []) {
  const body = JSON.stringify({ cmd: name, args });
  const r = spawnSync('curl', ['-s', '-m', '30', '-X', 'POST', 'http://127.0.0.1:' + API + '/cmd',
    '-H', 'Content-Type: application/json', '-d', body], { encoding: 'utf8' });
  if (r.status !== 0) return { ok: false, error: r.stderr };
  try { return JSON.parse(r.stdout || '{}'); } catch { return { ok: false, raw: r.stdout }; }
}
function ev(js) { const r = cmd('eval', [js]); return r.result || ''; }
function sleep(ms) { spawnSync('node', ['-e', 'setTimeout(()=>{},' + ms + ')']); }
function selectProvider(provider) {
  const keyword = provider === 'gemini' ? 'gemini.google.com' : 'chatgpt.com';
  const sw = cmd('switch', [keyword]);
  const url = String(cmd('url', []).result || '');
  const ok = provider === 'gemini' ? /gemini\.google\.com/.test(url) : /chatgpt\.com/.test(url);
  return { ok, provider, keyword, url, switch_result: sw.result || sw.error || '' };
}

// 失败计数：同一问题同一方法重试不重复计数；换方法算新的一次尝试。
function recordFailure(taskId, method, reason) {
  const data = readJson(FAIL_LOG, { tasks: {} });
  const t = data.tasks[taskId] || { attempts: [], createdAt: now() };
  const last = t.attempts[t.attempts.length - 1];
  if (last && last.method === method) last.retries = (last.retries || 0) + 1;
  else t.attempts.push({ method, reason, at: now(), retries: 0 });
  t.updatedAt = now();
  data.tasks[taskId] = t;
  writeJson(FAIL_LOG, data);
  return { taskId, methodsTried: t.attempts.length, shouldConsult: t.attempts.length >= 3 };
}

// 精确锁定 form 内的编辑器（页面上可能有多个 ProseMirror，历史消息编辑态是陷阱）
const FOCUS_JS = "(function(){var p=document.querySelector('form div.ProseMirror[contenteditable=\"true\"]')||document.querySelector('form .ProseMirror');if(!p)return 'NO_EDITOR';p.focus();return 'OK'})()";
const CLEAR_JS = "(function(){var p=document.querySelector('form div.ProseMirror[contenteditable=\"true\"]')||document.querySelector('form .ProseMirror');p.focus();document.execCommand('selectAll',false,null);return 'CLEAR'})()";
const TYPED_JS = "(function(){var p=document.querySelector('form div.ProseMirror[contenteditable=\"true\"]')||document.querySelector('form .ProseMirror');var b=Array.from((document.querySelector('form')||document).querySelectorAll('button')).find(x=>(x.getAttribute('aria-label')||'')==='发送');return JSON.stringify({len:p?p.innerText.length:0,btn:!!b,btnEnabled:b?!b.disabled:false})})()";
const SEND_JS = "(function(){var f=document.querySelector('form');if(!f)return 'NO_FORM';var b=Array.from(f.querySelectorAll('button')).find(x=>(x.getAttribute('aria-label')||'')==='发送');if(!b)return 'NO_BTN';b.click();return 'SENT'})()";
// v1.1.3 完成判据：以最后一条 assistant 容器为单位，不读页面尾部"回答已完成"（旧回复会误导）。
// 容器 key 带序号 :n:assistant，新回复出现时 key 变化或正文变长；gen 为生成中标记。
const ASSISTANT_JS = "Array.from(document.querySelectorAll('[data-chatgpt-search-unit-key$=\":assistant\"]')).pop()";
const MIN_REPLY_LEN = 8;   // 短回复（如 ACK-A-xxxx）也应判完成；关键判据是连续两次指纹稳定
const STATE_JS = "(function(){var a=" + ASSISTANT_JS + ";var t=(a&&a.innerText)||'';var b=document.body.innerText||'';return JSON.stringify({key:a?(a.getAttribute('data-chatgpt-search-unit-key')||''):'',len:t.length,head:t.slice(0,4000),tail:t.slice(-12000),gen:!!document.querySelector('button[data-testid=\"stop-button\"]')||/停止生成|正在思考|正在生成/.test(b.slice(-800)),err:b.includes('未收到 ChatGPT 的回复'),ctx:/上下文.*上限/.test(b)})})()";

function parse(js) { try { return JSON.parse(ev(js)); } catch { return {}; } }

// 上下文接续：点页面内「新聊天」，硬判据 = 出现"接续自 <原对话名>"
function continuationCheck() {
  const lock = RLock.acquireAll(LOCK_RESOURCES, { owner: 'consultant.continuation', waitMs: 12 * 60 * 1000 });
  if (!lock.ok) return { needed: true, clicked: 'NO', ok: false, error: 'LOCK_WAIT_TIMEOUT' };
  const _release = lock.release;
  const tab = selectProvider('gpt');
  if (!tab.ok) { _release(); return { needed: true, clicked: 'NO', ok: false, error: 'GPT_TAB_NOT_FOUND', tab }; }
  const before = parse("JSON.stringify({title:document.title,ctx:/上下文.*上限/.test(document.body.innerText)})");
  if (!before.ctx) { _release(); return { needed: false }; }
  const clicked = ev("(function(){var b=Array.from(document.querySelectorAll('button')).find(x=>(x.getAttribute('aria-label')||x.textContent||'').trim()==='新聊天');if(!b)return 'NO_BTN';b.click();return 'CLICKED'})()");
  sleep(4000);
  const after = parse("JSON.stringify({continuation:/接续自/.test(document.body.innerText),head:document.body.innerText.slice(0,400),url:location.href})");
  const ok = after.continuation === true;
  _release();
  return { needed: true, clicked, ok, after,
    note: ok ? '接续成功' : '接续失败：未出现"接续自"标识，禁止冒充接续' };
}

// 问 GPT：返回可回读证据；失败时不假装成功
function uniqueId() { return crypto.randomUUID ? crypto.randomUUID() : 'q-' + Date.now() + '-' + process.pid + '-' + Math.random().toString(36).slice(2); }

// v1.1.3：ask 全生命周期持有跨进程锁；完成判据基于 assistant 容器指纹；证据 ID 唯一。
function ask(packetFile, timeoutSec = 180, opts = {}) {
  ensure();
  const text = fs.readFileSync(packetFile, 'utf8');
  const id = 'q-' + uniqueId();
  const packetCopy = path.join(EVID_DIR, id + '-packet.md');
  fs.copyFileSync(packetFile, packetCopy);

  const lock = RLock.acquireAll(LOCK_RESOURCES, { owner: 'consultant.ask:' + id, waitMs: Number(opts.waitMs || 12 * 60 * 1000) });
  if (!lock.ok) {
    const evidence = { id, at: now(), packetFile: packetCopy, status: 'LOCK_TIMEOUT',
      error: 'ASK_LOCK_WAIT_TIMEOUT', waited_ms: lock.waited_ms, replyFile: '' };
    writeJson(path.join(EVID_DIR, id + '-evidence.json'), evidence);
    return { ok: false, error: 'ASK_LOCK_WAIT_TIMEOUT', evidence };
  }

  const finish = (out) => { try { const r = lock.release(); if (!r.ok) out.lock_release = r; } catch (_) {} return out; };
  try {
    const tab = selectProvider('gpt');
    if (!tab.ok) return finish({ ok: false, error: 'GPT_TAB_NOT_FOUND', tab });
    const focus = ev(FOCUS_JS);
    if (String(focus).includes('NO_EDITOR')) return finish({ ok: false, error: 'NO_EDITOR' });
    ev(CLEAR_JS);
    cmd('type', [text]);
    sleep(1200);
    const typed = parse(TYPED_JS);
    if (!typed.len || typed.len < text.length * 0.9)
      return finish({ ok: false, error: 'TYPED_TOO_SHORT', expected: Math.round(text.length * 0.9), actual: typed.len });

    const before = parse(STATE_JS);
    const sent = ev(SEND_JS);
    if (!String(sent).includes('SENT')) return finish({ ok: false, error: 'SEND_FAILED', detail: String(sent) });

    const t0 = Date.now();
    let last = {}, stable = 0, prevSig = '';
    while ((Date.now() - t0) / 1000 < timeoutSec) {
      sleep(4000);
      last = parse(STATE_JS);
      if (last.err) break;
      if (!last.key) continue;                       // 还没有 assistant 容器
      const changed = last.key !== before.key || last.len > (before.len || 0) + 40;
      if (!changed || last.gen || last.len < MIN_REPLY_LEN) { stable = 0; continue; }
      const sig = last.key + '|' + last.len;
      stable = (sig === prevSig) ? stable + 1 : 0;   // 连续 2 次指纹相同才算生成结束
      prevSig = sig;
      if (stable >= 2) break;
    }
    const changed = last.key && (last.key !== before.key || last.len > (before.len || 0) + 40);
    const ok = Boolean(changed && !last.err && !last.gen && last.len >= MIN_REPLY_LEN && stable >= 2);
    const body = String(last.tail || last.head || '');
    const replyFile = path.join(EVID_DIR, id + '-reply.md');
    fs.writeFileSync(replyFile, (last.tail || '') + '\n', 'utf8');
    const evidence = { id, at: now(), packetFile: packetCopy, packetChars: text.length,
      typedChars: typed.len, sendResult: String(sent), replyFile,
      replyChars: (last.tail || '').length, elapsedSec: Math.round((Date.now() - t0) / 1000),
      err: Boolean(last.err), ctx: Boolean(last.ctx),
      before_key: before.key || '', after_key: last.key || '', before_len: before.len || 0, after_len: last.len || 0,
      generation_active: Boolean(last.gen), changed: Boolean(changed),
      lock_waited_ms: lock.waited_ms, lock_reclaimed: lock.reclaimed,
      status: ok ? 'OK' : (last.err ? 'GPT_ERROR' : (last.ctx ? 'CONTEXT_LIMIT' : 'RESPONSE_UNCERTAIN')) };
    writeJson(path.join(EVID_DIR, id + '-evidence.json'), evidence);
    return finish({ ok, evidence, reply: body, error: ok ? undefined : evidence.status });
  } catch (e) {
    return finish({ ok: false, error: 'ASK_EXCEPTION', detail: String(e.message).slice(0, 200) });
  }
}

function usage() {
  console.log(`consultant.js —— 顾问协作自动化

  node consultant.js fail <taskId> <method> <reason>   记录一次失败，返回是否达到3次
  node consultant.js continuation-check                 检查/执行上下文接续（硬判据：接续自）
  node consultant.js ask <信息包文件> [超时秒]          问GPT并留可回读证据
  node consultant.js evidence                          列出所有咨询证据
  node consultant.js lock-status                        查看 GPT 对话锁状态
  node consultant.js ask <信息包> [超时秒] --slot slot-001   指定工位
`);
}

(async () => {
  const [a, ...rest] = process.argv.slice(2);
  let out;
  switch (a) {
    case 'fail': out = recordFailure(rest[0], rest[1], rest[2] || ''); break;
    case 'continuation-check': out = continuationCheck(); break;
    case 'ask': out = ask(rest[0], Number(rest[1] || 180)); break;
    case 'evidence': ensure(); out = fs.readdirSync(EVID_DIR).map(f => path.join(EVID_DIR, f)); break;
    case 'lock-status': out = { resources: LOCK_RESOURCES, locks: LOCK_RESOURCES.map(r => Object.assign({ resource: r }, RLock.status(r))) }; break;
    default: usage(); return;
  }
  console.log(JSON.stringify(out, null, 2));
  if (out && out.ok === false) process.exitCode = 4;
})();
