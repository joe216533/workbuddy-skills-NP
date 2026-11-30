---
name: browser-cli-dual-vpn
description: 浏览器CLI双开VPN（v1.0.2 按需双实例）。维护最多两个浏览器出口槽位——一个 VPN（境外，GPT/Gemini/GitHub）、一个 DIRECT（国内直连，小红书/夸克/百度）；按目标域名按需启动或复用，同出口复用不重复开，最多两个实例。含严格域名出口路由与未知域名拦截、独立 Profile/CDP/PID 身份核验、down 身份不符拒绝终止、公网出口实测、VPN 只读基线恢复；并提供 CDP 浏览器控制与 GPT/Gemini 信息包发送、回复抓取、顾问协作闭环。当需要按网络出口管理浏览器时，用 route 查出口、open 打开网站。 当用户发送「【全局技能自查】」时，必须转交 global-skill-check 全局自查入口，检查本机全部已安装自建技能，不得只检查当前技能。
display_name: "浏览器CLI双开VPN"
display_name_en: "Browser CLI Dual VPN"
description_zh: "按需维护最多两个浏览器出口实例（VPN 境外 + DIRECT 国内直连），同出口复用、按域名路由、未知域名拦截，含 PID 身份核验安全关闭、出口实测与基线恢复；提供 CDP 控制与 GPT/Gemini 顾问协作。"
description_en: "On-demand dual-instance browser egress manager: at most one VPN (overseas) and one DIRECT (domestic) Chrome, reuse by egress, strict domain routing with unknown-domain interception, PID-identity-verified down, egress IP checks and baseline restore; includes CDP control and GPT/Gemini consultant workflow."
version: 2.0.1
version_token: "3c1ed5f6c21e2271"
---

# 浏览器CLI双开VPN

## 定位

主体：**按需双实例 + 网络出口路由**。不是固定开两个浏览器，而是维护两个出口槽位：

| 槽位 | 出口 | 典型网站 | CDP | API | Profile | 代理 |
|-|-|-|-|-|-|-|
| vpn | 境外 | GPT / Gemini / GitHub | 9233 | 9342 | chrome-gpt-profile | `127.0.0.1:11719` |
| direct | 国内直连 | 小红书 / 夸克 / 百度 | 9231 | 9341 | chrome-xhs-profile | 无 |

**核心规则**：
- 一个出口最多一个实例，总数 0–2；不要求两个同时存在
- 同出口复用：GPT → Gemini → GitHub 都在同一个 vpn 实例，不新开
- 不同出口才新开：vpn 已开、要开小红书 → 另开 direct 实例
- 已满 2 个时按出口复用，绝不开第三个；也不为开新站关闭已有实例
- 未知域名不猜出口、不导航，问老板；跨域跳转重新判定
- 禁止用"把 vpn 窗临时关 VPN"当直连——不切代理、不共用 Profile
- 旧 `domestic`→`direct`、`overseas`→`vpn` 别名兼容；`overseas2`/9234 已退出实例池，调用返回 `SLOT_RETIRED_IN_V1_0_2`

域名映射见 `domain-routing.json`（严格边界匹配，`github.com.evil.example` 不会误匹配 `github.com`）。附属：CDP 浏览器控制、GPT/Gemini 信息包发送与回复抓取。

## 硬规则（违反即失败）

1. **浏览器必须让用户看得见。** 启动参数永远 `CDP_OFFSCREEN=0`，禁止 `--window-position=-32000,-32000`。用户需要扫码登录、人工确认；看不见窗口等于功能不可用。启动后应确认窗口在可视区，不能只靠 CDP 能连通就算成功。
2. **只读 VPN 状态，不擅自改。** 当前基线 `GLOBAL=Pioneer`、`tun.enable=true`。技能启动和退出都不能改；切换 VPN 必须先经老板批准。
3. **不杀复用的浏览器，且 down 必须核验身份。** `down` 只停本轮启动并登记 PID 的进程；复用（老板原本在用的，如 9250）必须保留。禁止按进程名或数量杀 Chrome。v1.0.2 起 down 前必须逐项核对 PID / executablePath / creationDate / CDP 端口 / profile，任一项不符 → `SAFETY BLOCK`，一个 kill 都不执行（防 PID 复用误杀）。启动脚本 `launch-chrome.ps1` 按 CDP 端口 + profile 唯一定位真实 Chrome 主进程，登记 `pid = $w.ProcessId`（不是启动器 PID）；零匹配或多匹配都 fail closed。
3a. **实例数硬上限 2。** 异常恢复、重复调用、并发调用都不得突破；两个请求同时发现 VPN 不存在时只能创建一个实例。
4. **`--no-proxy-server` ≠ 绕过 TUN。** 必须实测公网出口 IP 才能判定隔离，不能只看 Chrome 启动参数。
5. **不把没测的写成已测。** 13.5.1 上下文接续在本技能首次封装时未真实触发，只能写"继承规程"。
6. **自检只用本包内代码**，禁止运行时依赖其他技能目录或 `work/` 下的临时脚本。

## 命令

```bash
node browser-cli.js route <url|host>                        # 查出口：vpn/direct/未知拦截
node browser-cli.js open <url>                              # 按出口按需启动或复用实例，并在该实例打开 URL
node browser-cli.js up [vpn|direct]                         # 启动/复用指定实例（不传=不自动开）
node browser-cli.js check [vpn|direct]                      # CDP + 代理参数硬证据
node browser-cli.js exit-ip [vpn|direct]                    # 公网出口实测
node browser-cli.js baseline [save|show]                    # 只读保存/显示 VPN 基线
node browser-cli.js down [vpn|direct|all]                   # 身份核验后仅停本轮登记实例
node browser-cli.js status                                  # 实例池登记状态
node browser-cli.js selfcheck                               # 按需双实例：初始0→VPN→DIRECT→2，第三个被拒
```

**典型用法**：问 GPT → `open https://chatgpt.com`（只起 vpn）；再发 Gemini → `open https://gemini.google.com`（复用 vpn）；再开小红书 → `open https://www.xiaohongshu.com`（另起 direct）；再回 GPT → 复用原 vpn。全程 2 个实例。

## v1.0.1 → v1.0.2 升级迁移

- 三个旧 Profile **全部保留**，不删、不改名、不合并；它们只是 `legacy_profiles`，逻辑实例按需分配，不硬绑定某个旧目录
- 旧 `state.json` **原样备份**（`state.legacy-<ts>.json`），**不直接复用**三窗登记；新建 schema_version 2 的 `instances: {}`，初始 0 个实例
- `baseline.json` 保留或按结构迁移，不直接重置
- 升级前若旧浏览器进程仍在运行，先正常关闭再迁移；只改 state 留旧进程继续跑是禁止的
- 未确认旧 Profile 与新实例的对应关系前，不自动启动浏览器

## 安装包下载渠道决策（自举）

安装本技能自身时，先查夸克 CLI **真实登录身份**，不得按文件名/分享者/缓存猜：

| 状态 | 动作 |
|-|-|
| 未登录夸克 | 不 saveas、不 download，直接 GitHub 直链，校验 SHA256 |
| 已登录且为分享创建者 159 | **直接 download**，不 saveas；失败报错，不自动 saveas |
| 已登录其他账号 | saveas 转存成功后再 download；失败报错，不自动切 GitHub |

**降级条件只有"未登录"**，不是"操作失败"。任何渠道下载后都校验 SHA256，不一致禁止安装。本规则写在此处是为了自举——技能三未安装时不能依赖技能一已安装。

## 状态机

`PASS / WARN / NEEDS_CONFIG / CLI_MISSING / PORT_CONFLICT / PROXY_UNAVAILABLE / ERROR`

退出码：有非 PASS/WARN 状态 → 4；正常 → 0。

## 协作规则（写在这里，不伪装成程序功能）

- **S3 信息包六块**：背景与前置、本轮做了什么（含真实数字）、没做到什么、自曝、反对至少 1 条（无实质反对就写"本轮未发现"，不许编造）、提问。由大模型结合上下文填写，脚本只提供模板。
- **S6 终态判定**：只有设计方明确输出"验收通过"才算；"有条件通过/待验收/先做这几项"一律未到终态。语义由大模型判断，脚本只提供清单。
- **S8 回报四块**：做了什么、没做到什么、反对、提问。顺序固定，内容由执行方填写，脚本不得编造。
- **A/B/C/D 任务路由**：模型判断任务类型，脚本执行路由结果；不让代码仅凭 URL 决定开几个窗。
- **GPT 是唯一主设计方**（能宣布验收）；Gemini 副审只在方案成型前、连续 3 轮不收敛、终态认定前三个节点介入，不能宣布验收。
- **13.5.1 上下文接续**：GPT 达上下文上限时，点页面内「新聊天」，确认出现"接续自 <原对话名>"，重发自包含信息包；不得新开窗口/普通空白对话冒充。

## 本对话踩过的坑（已纳入容错）

- ChatGPT 页面选择器会变：`.ProseMirror`、aria-label「发送」集中配置，失效时报明确错误，不要静默改用旧选择器。
- 中文长文本不要走 shell 参数，用文件传递。
- Python 调 bash 包装的 CLI（lark-cli）会失败，要明确运行环境和退出码。
- 文本长度稳定判回复完成会误判长停顿，必须结合"回答已完成"标记 + 停止按钮 + 角色 + 尾部指纹。
- 发送成功 ≠ 已回复 ≠ 验收通过。
- `down` 必须登记 Chrome 主进程 PID（按 profile + CDP 端口精确匹配），否则只停 Node 服务、Chrome 留着占端口。

## 顾问协作自动化（老板 2026-11-27 规则）

GPT 不是"老板叫才问"。有两个场景，必须分清：

| 场景 | 流程 | 要不要请示老板 |
|-|-|-|
| 场景 1 · 老板发起 | 老板给任务 → 执行方整理信息问 GPT → 回复老板 → 老板批准 → 执行 | 问之前不用，执行前必须批准 |
| 场景 2 · 失败触发 | 老板已批准执行 → 同一方法失败即可提前问 GPT；反复失败达 3 次必须自动问 GPT → **执行方自动开浏览器问 GPT** → 带方案继续执行成功 → 回复老板 | **自动问 GPT 不用再请示**（已授权） |

### "失败 3 次"的可执行定义

- **同一方法重试不重复计数**（第一次失败后同一方法再试 2 次，仍算 1 次尝试）
- **换一种实质不同的方法才算新的一次尝试**
- 由代码计数，不让执行方凭感觉判断：`node runtime/consultant.js fail <taskId> <method> <reason>`
- 计数存 `~/.workbuddy/browser-cli-dual-vpn/failures.json`
- 返回 `shouldConsult: true` 时，**必须**自动进入下面的咨询流程，不得跳过
- 失败 3 次是强制下限，不是等待门槛；第 1 次失败后也可以问 GPT，不得为了凑满 3 次重复无效尝试
- 执行方自行判断"无解 / 事实无解 / 平台没有 / 机制不存在"时，禁止直接下结论；必须先问 GPT，只有 GPT 也确认才算真的无解

### 自动咨询流程（场景 2）

1. 写自包含信息包到文件（背景 / 已批准的方案 / 做了什么 / **三次失败的真实报错与已排除项** / 需要 GPT 裁决什么）。中文长文本走文件，不走 shell 参数。
2. 若上下文已满 → 执行 `node runtime/consultant.js continuation-check`：
   - 它点页面内「新聊天」并硬判据检查是否出现 **"接续自 <原对话名>"**
   - `ok:false` 时**禁止声称接续成功**，如实报告并停止（不得用普通空白对话冒充）
3. `node runtime/consultant.js ask <信息包文件> [超时秒]`
   - 精确锁定 `form div.ProseMirror[contenteditable="true"]`（页面上可能有历史消息编辑框，选错就发不出去）
   - 输入字数 ≥ 信息包 90% 才点 form 内的「发送」按钮
   - 轮询"回答已完成"标记 + 停止按钮 + 尾部指纹
   - 页面报"未收到 ChatGPT 的回复"立即判失败，不假装成功
4. 拿 GPT 方案后继续执行；**若方案涉及改代码/删文件/外部写操作，仍回到老板批准**（自动授权只覆盖"问 GPT"这个动作本身）
5. 成功后回复老板，附证据路径

### 可回读证据（防假阳性）

每次咨询自动在 `~/.workbuddy/browser-cli-dual-vpn/consult-evidence/` 留下：
- `<id>-packet.md` 信息包原文
- `<id>-reply.md` GPT 回复原文
- `<id>-evidence.json` 时间戳 / 输入字数 / 发送结果 / 回复字数 / 耗时 / 是否报错

**没有这三份文件，不得说"已问过 GPT"。** 执行方写一句"已咨询"不算证据。

### 命令速查（补充）

```bash
node runtime/consultant.js fail <taskId> <method> <reason>   # 记一次失败，返回 shouldConsult
node runtime/consultant.js continuation-check                # 上下文接续检查（硬判据）
node runtime/consultant.js ask <信息包文件> [超时秒]          # 问GPT并留证据
node runtime/consultant.js evidence                          # 列出所有证据文件
```


## 版本检查（只读，独立于自检）

本技能带统一只读版本检查器。按 00A 第21节，版本唯一权威是 GitHub 正式发布 Tag，manifest.json / SKILL.md / 00C / 安装语言 / 包名都是镜像。

```bash
node scripts/check-version.js            # 本地 + 远程（网络失败自动降级）
node scripts/check-version.js --offline  # 仅本地，主动离线
node scripts/check-version.js --json     # JSON 输出
```

退出码：0=通过；1=版本不一致或本地落后；2=本地文件异常；3=本地通过但远程不可用（主动离线不返回 3）；4=检查器异常。

硬边界：检查器**只读**，不修改/下载/覆盖任何文件，不启动 VPN、不改代理。发现新版只提示，绝不自行升级。升级必须走 00A 第20节（用户确认 + 备份 + 迁移 + 回滚）。远程不可用时只做本地检查，不得误判技能损坏或已最新。版本检查不改变原有 verify/selfcheck 行为与退出码。


## 调用版本门禁（强制）

本技能内置只读版本门禁检查器。**每次技能调用开始时，必须先执行一次：**

```bash
node scripts/check-version.js
```

门禁判定（`EXECUTION_ALLOWED`）：
- `YES`（VERSION_STATUS=CURRENT 且 INTEGRITY_STATUS=PASS）→ 允许执行业务操作
- `NO` → **STOP，禁止执行任何业务操作**，按提示升级或修复后再试

STOP 情形：本地版本落后 / 本地版本高于最新 Tag（异常）/ manifest 与 SKILL.md 版本不一致 / 关键文件缺失 / 远程查询不可用（含主动离线）。

规则：
- 检查器只读，不改文件、不下载、不启动 VPN、不改代理
- 一次技能调用只查一次，本轮多个子步骤共用结果；网络超时 8 秒，失败不无限重试
- 远程不可用时**不允许默默使用旧版**
- 门禁是协议级约束（SKILL.md 指令），不是平台底层不可绕过的锁；执行方必须如实遵守


## 技能版本主动检查与老对话热升级（00A 第22节）

### 触发条件
老板明确发出以下固定指令时，启动本技能版本检查：
- **检查本技能版本**（推荐固定口令）
- 检查技能更新 / 技能版本检查 / 是否有最新版 / "技能更新了，检查一下"
- `/技能检查`（仅当平台支持该命令时）

判定意图：只在老板**明确要求检查或升级**时触发。若老板只是讨论技能更新、询问方案，或明确说"先不要动"，**不得自动启动安装或升级**。只要求检查时，只检查不安装。

### 执行动作
收到指令后：①确认当前技能 ID；②确认当前对话已加载的技能身份及可读版本；③运行 `node scripts/check-version.js`；④检查本机版本、远程版本、完整性、门禁；⑤输出统一报告；⑥发现新版进入"等待老板审批"状态。

### 结果处理
- 同版本且完整 → 报告无需升级，不下载、不备份、不覆盖
- 发现新版 → 报告差异，等待老板批准（**发现新版 ≠ 获得升级授权**）
- 本机版本高于目标 → STOP，禁止降级
- 版本不明 / 网络失败 / 完整性异常 → STOP
- 检查脚本无法运行 → 报告检查未完成，不得猜测结果

### 老对话热升级衔接
老板批准升级后：按正式 SOP 执行 → 不得自动覆盖当前对话上下文 → 本机升级完成后**重新读取最新版 SKILL.md 及必要参考文件** → 重新执行调用门禁 → 分别报告三个独立状态：【本机升级成功】【当前对话已加载】【业务验证成功】。

平台边界：若当前对话无法重新读取最新版技能说明，必须明确报告"本机已升级，但当前对话尚未完成新版加载"，**不得谎称热升级成功**。SKILL.md 只能要求智能体执行这些动作，不能保证 WorkBuddy 一定清空旧上下文或自动刷新技能定义——这一能力须经实际平台测试确认。

### 权限限制
本规则只授权检查和报告。任何覆盖安装、恢复、降级均须老板明确批准，且批准必须对应具体技能 ID 和目标版本。


## 版本自报（L1 间接验证，00A 第24节）

收到【全局技能自查】时，除运行本机检查外，必须独立执行本对话的版本自报：

1. 只从**当前对话实际可用的技能定义**（本 SKILL.md frontmatter）读取 `version` 与 `version_token`，不得从磁盘 manifest、release-index、暗语中的目标版本或历史聊天记录取值。
2. 报告：官方目标版本（暗语给出）｜当前对话自报版本｜版本标记是否匹配｜证据来源（当前可访问的 SKILL.md）｜L1 状态。
3. 无法读取当前实际可用技能定义时，报 `UNKNOWN`，不得猜测、不得用磁盘版本代替。
4. L1 是间接证据。不得把 L1 MATCH 说成平台已确认加载最新版（L2）。

本技能版本标记 `version_token` 随正式版本发布；发新版时必须同步更新 frontmatter、release-index、checksums 与 00C 暗语。

## v1.1.0 新增：Gemini 文件上传识别（辅助识别，非自动批准）

复用 vpn 槽（CDP 9233 / API 9342 / proxy 127.0.0.1:11719），不新开实例、不关复用实例。

```bash
node runtime/gemini.js check                                   # 检查登录/输入框/思考等级
node runtime/gemini.js recognize <files.json> <prompt.md> <output-dir>
node browser-cli.js gemini check                               # 统一入口
```

- `<files.json>` 是老板明确指定的文件绝对路径数组。程序**绝不自动扫描目录选文件**。
- 每次发送前检查思考等级；不是"高"则自动切到高再发送。
- 上传用 CDP `DOM.setFileInputFiles`；提示词用 `Input.insertText`（不用剪贴板）。
- 上传后三重核对：本轮指定数 / 浏览器 input.files.length / 界面确认数；不一致返回 `UPLOAD_COUNT_UNCERTAIN`。
- 回复抓取只取最后一条 `model-response`；必须确认是"发送后新出现的回答"，防止误抓旧回复。
- 模型自述漏收（如"只收到 1 个文件"）会写入 exceptions，状态降级，不报 SUCCESS。
- 输出结构化 JSON，含 `requested_files/uploaded_files/verified_files/recognition_text/exceptions/raw_response_path`。
- 固定边界标记：`识别状态：AI辅助识别，待人工核实` / `人工确认：未确认` / `业务批准：未批准`。即使 Gemini 说"全部正确"也不改变。
- 第一版支持 PDF/图片/Office/文本/视频。按官方限制预检：普通文件 ≤100MB/个、视频 ≤2GB/个、单次 ≤10 文件。ZIP/音频暂不纳入。（v1.0 曾用 3MB 上限，那是网络波动误判，已废除。）
- 安全门禁：拒绝 Windows 目录、用户配置目录、技能目录、浏览器 Profile、凭据文件名；不记录文件内容到日志。
- GPT 顾问通道（consultant.js / API 9333）保持不变，两条通道互不干扰。

## v1.1.0 新增：Gemini 文件上传识别（辅助识别，非自动批准）

复用 vpn 槽（CDP 9233 / API 9342 / proxy 127.0.0.1:11719），不新开实例、不关复用实例。

```bash
node runtime/gemini.js check                                   # 检查登录/输入框/思考等级
node runtime/gemini.js recognize <files.json> <prompt.md> <output-dir>
node browser-cli.js gemini check                               # 统一入口
```

- `<files.json>` 是老板明确指定的文件绝对路径数组。程序**绝不自动扫描目录选文件**。
- 每次发送前检查思考等级；不是"高"则自动切到高再发送。
- 上传用 CDP `DOM.setFileInputFiles`；提示词用 `Input.insertText`（不用剪贴板）。
- 上传后三重核对：本轮指定数 / 浏览器 input.files.length / 界面确认数；不一致返回 `UPLOAD_COUNT_UNCERTAIN`。
- 回复抓取只取最后一条 `model-response`；必须确认是"发送后新出现的回答"，防止误抓旧回复。
- 模型自述漏收（如"只收到 1 个文件"）会写入 exceptions，状态降级，不报 SUCCESS。
- 输出结构化 JSON，含 `requested_files/uploaded_files/verified_files/recognition_text/exceptions/raw_response_path`。
- 固定边界标记：`识别状态：AI辅助识别，待人工核实` / `人工确认：未确认` / `业务批准：未批准`。即使 Gemini 说"全部正确"也不改变。
- 第一版支持 PDF/图片/Office/文本/视频。按官方限制预检：普通文件 ≤100MB/个、视频 ≤2GB/个、单次 ≤10 文件。ZIP/音频暂不纳入。（v1.0 曾用 3MB 上限，那是网络波动误判，已废除。）
- 安全门禁：拒绝 Windows 目录、用户配置目录、技能目录、浏览器 Profile、凭据文件名；不记录文件内容到日志。
- GPT 顾问通道（consultant.js / API 9333）保持不变，两条通道互不干扰。

## v1.1.1 上传可靠性修订（基于老板真实实测 2026-11-29）

- 标红 = 上传失败：附件卡片 class 含 gem-attachment-loading-error 即失败，不是成功。检测到返回 UPLOAD_NETWORK_OR_SERVICE_ERROR，不误判文件过大、不重复上传、不误报成功。
- 失败多为网络/VPN 问题（老板实测关开 VPN 后重传成功）。技能不会擅自改 GLOBAL/TUN/VPN，只提示老板检查。
- 失败附件可用 node runtime/gemini.js clean 移除（避免同名 (1) 重复）。重跑前先 clean。
- 空提示词允许直接发送（老板实测），结果 prompt_mode: EMPTY。
- 发送前门禁：无标红、无上传中、附件数正确、发送按钮可用；任一不满足禁止发送。
- 单次最多 10 文件；超过本地 TOO_MANY_FILES 拒绝，不自动截断。
- 视频授权弹窗「有关视频创作的提醒」：只检测不代点，返回 USER_CONSENT_REQUIRED，由老板亲自同意。
- 新增命令：node runtime/gemini.js clean / validate <files.json> / consent。

## v1.1.2 上传确认修复（2026-11-29 真实素材验收）

- 图片/视频上传成功时 Gemini 可能只显示"图片已上传/视频已上传"提示，不生成 `gem-attachment` 卡片；v1.1.1 误判为 UPLOAD_STALLED，导致重复上传。v1.1.2 同时接受卡片确认与提示确认。
- Gemini 同时存在多个 hidden file input：文档 accept 与 `image/*,video/*` 分开。图片/视频必须选媒体 input，否则静默无反应。v1.1.2 按文件类型选择正确 input。
- 发送前门禁同步识别"正在上传"文本；多个附件时不再用卡片数否定提示确认。
- 回复抓取要求正文长度达标，避免只抓到 `Gemini 说` 标题就报成功。
- 不改变安全边界：仍不自动改 VPN，不代点视频授权弹窗，不把识别结果写成人工确认。

## v1.1.3 多对话框串行化 + 完成判据修复（2026-11-29）

- 一台电脑多个 WorkBuddy 对话框同时调用本技能会争用同一个浏览器页面。v1.1.3 在 `runtime/resource-lock.js` 提供跨进程文件锁：
  - GPT 对话锁 `gpt-conversation` 覆盖 `consultant.js ask` 与 `continuation-check` 全生命周期（输入→发送→等待→抓取→写证据）。
  - Gemini 对话锁 `gemini-conversation` 覆盖 `gemini.js recognize` 全生命周期。
  - 锁带 PID 存活检测、TTL 过期回收、最长等待与 finally 释放；排队超时明确报 `ASK_LOCK_WAIT_TIMEOUT` / `RECOGNIZE_LOCK_WAIT_TIMEOUT`。
  - 排队不等于失败：请求安全串行并最终各自拿到正确回复，即视为通过。
- 修复 `ask()` 完成判据 bug：旧版用页面尾部"回答已完成"判断，会被上一条回复误导，5 秒误判完成并只抓到"正在思考"。新版以最后一条 assistant 容器 `[data-chatgpt-search-unit-key$=":assistant"]` 的指纹（key + 正文长度）为准，要求新回复出现、生成标记消失、连续两次指纹稳定、正文长度达标。
- 证据 ID 改为唯一值（UUID / 时间戳+PID+随机），避免并发同毫秒覆盖文件。证据新增 `before_key/after_key/before_len/after_len/lock_waited_ms/lock_reclaimed` 字段便于复核。
- 新增命令：`node runtime/consultant.js lock-status` 查看 GPT 对话锁状态。
- 不变量：不改端口语义（9333=GPT 顾问，9342=主浏览器/VPN 槽，11719=共用代理出口）；不自动改 VPN；不代点授权弹窗；不把识别结果写成人工确认。

## v2.0.0 五工位双 Tab 浏览器架构（2026-11-30 GPT 裁决）

- 一台电脑最多 5 个长期工作槽（slot-001..slot-005）。**1 slot = 1 Chrome Profile = 1 个 `proxy-server.mjs` 进程 = GPT Tab + Gemini Tab**。GPT/Gemini 是不同平台，不抢同一页面；不再为两者各开一个浏览器。
- 每个 slot 浏览器走 11719 VPN 出口，拥有独立 CDP/API/预留代理端口。旧 10 实例迁移时：5 个 GPT 实例作为正式 slot 浏览器，5 个 Gemini 独立实例标 `DEPRECATED`，不停止、不删 Profile。
- 端口池：CDP 9231-9250 / API 9341-9360 / 预留代理端口 9361-9380，三类端口独立非连续分配 + 冲突检测 + 注册表持久化。旧版占用登记 `LEGACY_OCCUPIED`，不得为凑端口擅自停旧进程。控制 API 监听 934x/935x；936x/937x 不用于连接。
- `proxy-server.mjs` 支持 `tabs` 列出标签页、`open` 新开标签页、`switch <keyword>` 切换当前 target。GPT Tab 关键词 `chatgpt.com`，Gemini Tab 关键词 `gemini.google.com`。
- 同 slot 内 GPT/Gemini 的 CDP 操作必须串行：先拿实例锁 → 切 Provider Tab → 操作 → 校验页面 → 释放锁。不同 slot 可并行。远程生成等待阶段不占 CDP 锁，但不得并发读写同页面。
- 显式槽绑定：当前环境没有稳定 WorkBuddy 对话框 ID（GPT 裁决：不是无解）；调用必须显式 `--slot <slot_id>` 或 `WB_SLOT`。不猜归属。
- 正式实例 ID 为 `slot-00X-browser`；历史 `slot-001-vpn` / `slot-00X-gpt` 保留为别名，指向同一实例，禁止创建第 11 个实例。
- `slot account <slot_id> <逻辑账号ID> [gpt|gemini]`：发布阶段账号可为空；首次使用时用户登录 → 确认登录状态 → 用户确认账号归属 → 记录 `provider + slot + account_id`。切换账号需重新确认。技能不读取 Cookie/Token/密码，不导出凭据。
- 锁：保留 `browser:<instance_id>` 与 `conversation:<provider>:<slot>`；取消 `account:<provider>:<account_id>` 强制互斥。账号信息仅用于归属、审计、限流监控。
- 新命令：`slot list / bind / account / up / down / status`。
- 安全不变：`slot down` 走优雅 quit（登录态落盘），PID+命令行+Profile 身份核验，禁止强杀；不存密码、不读 Cookie、不绕验证码。

## v2.0.1 进程真实性修复（2026-11-30 异机故障复盘）

**故障现象（异机实测）**：`up vpn` 返回 PASS 后 10-60 秒内 Chrome 消失，CDP 9233 与 API 9342 全部 ECONNREFUSED，但 `status` 仍显示 STARTED；`down` 报成功但进程还在。direct 槽位同时刻稳定。

**根因（三条，全部已修）**：
1. **两套实现分叉**：legacy `up/down` 走 `cdpserver.mjs`（PowerShell Start-Process 起 Chrome，顶层 `throw` 启动，无健康检查），slot 架构走 `runtime/proxy-server.mjs`。两条路径行为不一致，且 `cdpserver.mjs` 启动失败时进程直接退出，API 端口 ECONNREFUSED 而调用方无从得知。→ **`cdpserver.mjs` 改为转发 shim，全技能只有一份 Chrome 拉起与存活核验实现**。
2. **假 PASS**：`up` 只验证「CDP 端口通了」就报 PASS，没有驻留核验；Chrome 起得快、死得也快（profile 单例移交 / 强杀残留 `SingletonLock` / 代理崩溃）时必然误报。→ **新增 12 秒驻留核验**：逐轮复核 CDP + Chrome 进程 + 服务存活 + `health`，任一缺失即 `CDP_LOST_AFTER_START` / `CHROME_PROCESS_GONE` / `SERVER_EXITED_AFTER_START` / `FATAL:*`，并当场清理，绝不留半死实例。
3. **假 STOPPED / 假 STARTED**：`running()` 只看 pidfile 里的 proxy 进程，不查 Chrome —— proxy 死后 Chrome 变孤儿仍报 NOT_RUNNING；`status` 直接读 `state.json`，登记过 STARTED 就永远 STARTED。→ **`running()` 同时核验 proxy 与 Chrome**；`status` 每轮核验真实进程并双向纠正登记。

**新增硬机制**：
- **服务自报身份 sidecar**：`proxy-server.mjs` 拉起 Chrome 后写 `pids/<instance>.chrome.json`（`chrome_pid` / `cdp_port` / `profile` / `chrome_alive`），退出时清除。上层据此判定存活与回收孤儿，**不再依赖 `wmic`**（Win11 24H2 已移除 `wmic`，旧实现在该环境下身份核验必然失败）。
- **`health` 命令**：`POST /cmd {"cmd":"health"}` 返回 `mode / fatal / chrome_alive / chrome_pid / chrome_restarts / last_exit / proxy_reachable`。服务**先监听 API 再拉起 Chrome**，因此任何启动失败都能被问到真实原因，而不是 ECONNREFUSED。
- **Chrome 看门狗**：Chrome 意外退出时控制性重启 1 次；仍失败标记 `chrome_dead` + `CHROME_EXITED_TWICE`，不再假装存活。
- **`SingletonLock` 清理**：启动前清理本实例 profile 的残留锁（强杀过 Chrome 后该锁会让新 Chrome 立刻退出，表现为"起完就消失"）。
- **孤儿回收**：`stop()` 优雅 quit → 轮询确认真实退出 → 仍残留则按 sidecar/端口身份核验后强制清理 → 再复核；仍活则返回 `PROCESS_STILL_ALIVE` 且保留登记，绝不报假成功。
- **端口预占检测**：`slot up` 前检测 cdp/api/proxy 三个端口，被外部占用直接 `PORT_OCCUPIED`，不再起假实例。
- **进程/端口枚举性能**：端口走 `netstat -ano`（0.14s），不用 `Get-NetTCPConnection`（7.6s）；`slot list` 由 3m24s 降到秒级。

**行为契约（升级后必须成立）**：
- `up` 返回 PASS ⇒ 12 秒驻留核验通过，`health.chrome_alive=true` 且 Chrome 进程存在。
- `down` 返回 `verified: true` ⇒ proxy 与 Chrome 均不在，端口已释放。
- `status` 的 `verified.real_state` 为 `READY` 才代表实例真的可用；`STALE` / `UNIDENTIFIED` 需处理。
- 任何失败都必须带具体 reason，禁止 `ok:true` 掩盖失败。
