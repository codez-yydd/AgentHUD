# AgentHUD · AI 编程助手用量与额度监控

[English](README.md) · **简体中文** · [GitHub 下载](https://github.com/codezwx/AgentHUD/releases/latest) · [Gitee 下载](https://gitee.com/codezwx/AgentHUD/releases) · [MIT](LICENSE)

**Codex 还剩多少额度？Claude 什么时候重置？** AgentHUD 把多个编程助手的套餐余量、Token 用量和估算花费放在桌面上。看一眼灵动岛就能决定下个任务用哪个 Agent，打开主窗口还能查到每次请求和每段会话。

<p align="center">
  <img src="doc/img/island-collapsed.png" width="560" alt="收起的灵动岛同时显示 Codex、Claude、Kimi 和 ZCode 的 5 小时及每周余量"/>
</p>

## 快速开始

[首次安装图解 · 从选择安装包到核对第一条请求](doc/first-run.zh-CN.md)

1. 从 [GitHub](https://github.com/codezwx/AgentHUD/releases) 或 [Gitee](https://gitee.com/codezwx/AgentHUD/releases) 下载 Windows x64 或 macOS 安装包。macOS 请按芯片选择 Apple Silicon 或 Intel，Linux 用户可[从源码构建](#从源码构建)。
2. 用你常用的 Agent 完成一次请求。点击系统托盘图标（macOS 菜单栏），或按 <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>Z</kbd> 打开面板。macOS 上用 <kbd>Option</kbd> 代替 <kbd>Alt</kbd>。
3. 右键点击托盘图标，在菜单中开启**灵动岛**，或选择**打开主窗口**。用量来自本机会话记录。要查订阅额度，请先登录对应服务，或在「凭证与账号」添加凭证。

> 截图来自当前源码，使用演示数据。[v2.1.6](.github/release-notes/v2.1.6.md) 发布后，主分支新增了会话标题、模型缓存率和输出占比，改进了上下文占用展示。灵动岛汇总多台设备时会先显示本机数据。已发布安装包的界面可能略有不同。

## 灵动岛与托盘

示例中，Codex 的 **5 小时额度剩 8%，18 分钟后重置**，但周额度还有 61%。把鼠标移到灵动岛上，就能同时看到 Claude 的 5 小时余量还有 74%。

| 悬停展开，比较套餐余量与重置时间 | 切到「用量与日志」，按来源查看近 7 天趋势 |
| --- | --- |
| ![灵动岛主页](doc/img/island-home.png) | ![灵动岛近七天用量统计](doc/img/island-usage.png) |

灵动岛可吸附在屏幕四边。切到[请求日志](doc/img/island-logs.png)可按时间、来源和设备筛选，查看缓存命中率、首字耗时、输出速度和请求状态。

[贴边效果](doc/img/island-side-combo.png) · [截图与录屏](doc/img/island-shot.png) · [灵动岛使用说明](doc/island-hud.md)

托盘面板可以切换今日、24 小时、7 天、30 天和自定义时间范围。汇总页按 Agent 列出估算花费占比，单个 Agent 页显示最近使用的模型、请求数、缓存率和 Token 构成。

<p align="center">
  <img src="doc/img/summary.png" width="330" alt="托盘汇总页，按 Agent 查看今日 Token 和估算花费"/>
  <img src="doc/img/tray-codex.png" width="330" alt="Codex Plus 套餐余量、当前模型、用量趋势和 Token 构成"/>
</p>

## 主窗口

### 套餐还能用多久？

**额度驾驶舱**按剩余比例排列账号，右侧时间线按重置时间排序。在设置中关闭来源后，驾驶舱的卡片、汇总、趋势、重置时间线和刷新请求都会跳过它。本地采集和设备同步不受影响。切换智谱账号后，驾驶舱只重读本机历史。点击「刷新」可以查询最新额度。

刷新 Claude Code 和 Kimi Code 的额度时，驾驶舱无需导入会话日志。刷新 Codex 时也会跳过用量趋势和费用计算，补齐当天额度历史和生成预测时仍会读取本机会话。网络暂时不可用时，驾驶舱保留历史读数，待再次确认实时额度后恢复预测。

刷新 Cursor 时，驾驶舱只读取个人套餐额度和账期，跳过账号资料与用量明细。若复用最近的套餐读数，卡片保留原采样时间。切换账号或退出登录后，回到窗口会重新核对本机登录状态，隐藏上一个账号的读数。

Cursor 与 Grok 的周额度默认在驾驶舱平均值中分别计算。如果两者共用同一份额度，可在 Cursor 周额度控件中选择对应的 Grok 账号，用 Grok 的周额度替代 Cursor 的周额度，让共用周额度只计一次。该选择仅保存在页面内存中，会在 Cursor 登录变化、所选 Grok 周额度过期或消失、Cursor 切离周额度或离开页面时清除。同一登录下刷新或重命名 Grok 账号会保留该选择。已过重置时间的 Grok 窗口仍保留在本机历史和趋势中，但不计入当前读数。

Cursor 托盘面板用独立的紧凑区块分别显示个人消费限额和团队共享额度。团队共享额度归团队共用，不会与个人限额相加。已停用的数值、零上限，以及没有正数依据的全零占位值不会显示；有真实正上限或其他正数读数时，真实的零已用或零剩余仍会保留。这两项金额只在本面板显示，不计入额度历史、灵动岛、按需余额或同步。

对于已登录的 Codex 订阅，同一份剩余额度可以分别按 Standard 和 Fast 模式估算还能使用多少 Token。两种预测不能相加，展开估算依据可查看区间和样本量。样本不足或过期时，界面会说明原因。

在 **Codex 额度变化与本机用量** 中，选择近 72 小时的一次降幅，查看同期能核对的本机会话、请求数和 Token，点击会话名可打开任务时间线。只比较同一账号、套餐和重置周期内相隔不超过 30 分钟的相邻读数。固定 30 天窗口从升级后开始记录，仅供回看。不同窗口可能覆盖同一批请求，不能相加。其他设备、并发任务和结算延迟都可能影响读数，无法据此确定单个任务扣了多少额度。

展开预测卡片中的 **近 7 天回测**，可以核对同一模型在 Standard 和 Fast 模式下的估算偏差。每次只用该时段开始前已结算的样本，按当前价格设置重算，再代入当时实际使用的 Token 数。每种模式、每个窗口最多检查最近 24 个降幅达到 2 个百分点的有效时段，满 3 次才显示平均绝对误差。回测只覆盖可核对的实测样本，官方倍率和日志参考估算不参与。

![额度驾驶舱，展示 Codex 订阅预测、各账号余量和重置时间线](doc/img/dashboard-quota.png)

### 哪个模型消耗最多？哪些请求变慢了？

在**用量总览**按时间和 Agent 筛选，切换 Token、请求数或估算花费。下方的模型表可以对比缓存率与输出占比。遇到尖峰时，打开**请求日志**查看模型、Codex 请求模式、耗时、重试和错误码。带有 `≈` 的数值是估算值，详见[速度与用量口径](doc/token-speed-accounting.md)。

用量总览仍统计所有来源的用量，额度列只展示已开启的来源。有额度但还没有本地会话时，也可以看到剩余额度。关闭某个来源或隐藏额度表后，总览会跳过对应的套餐查询，保留本机用量统计。这一行为适用于 Codex、Claude Code、Kimi Code、OpenCode Go 和 MiniMax。更换 OpenCode Go 或 MiniMax 凭证时只更新对应额度，无需重载用量历史。

用量报告直接读取 Codex、Claude Code 和 Kimi Code 的本机会话日志，不查询这三家的套餐额度。设备同步沿用现有设置。报告默认保留近 90 天，也可选择今天、近 7/30/90 天或最近 365 天内的本地自然日自定义区间；KPI、活动热力图、用量趋势、模型用量表、Markdown 导出和分享卡均使用所选范围。模型用量表复用总览的模型聚合口径且不额外取数，其折叠/展开偏好与总览模型表分开保存。

Cursor 用量仍需联网读取。用量报告和隐藏 Cursor 额度后的总览只查询用量事件，跳过账号资料和套餐查询。报告按天展示本机当前登录账号的模型用量和标价费用。单独选择其他设备时，不计入这些事件。打开报告会清理旧版报告缓存，新缓存不保存 Cursor 数据。

如果 Cursor 明细未取全，总览、悬浮窗汇总和报告会标明统计仅包含已读取的记录。Markdown 和分享卡也会保留提示。后台今日总量、账期对比和今日额度推算会跳过不完整的明细。重新刷新会再次尝试读取。

主窗口的用量报告还提供紧凑的**缓存命中率对比**：比较所选区间与紧邻的前一个等长本地自然日区间（支持跨年与夏令时），显示两段日期；若本期含今天，会提示本期尚未结束。命中率按每个来源先汇总缓存读取量与输入总量再求比：ZCode、Codex、DSH、OpenCode 和 MiniMax Code 的输入总量已含缓存读取；Claude 和 Kimi 的输入总量含普通输入、缓存读取和写入。每行列出两期命中率、变化百分点、有效请求样本量、缓存读取量和输入总量。对比在报告本机刷新完成后通过一次只读本地汇总获取，只查询可见或当前选中的来源，不影响导出、分享卡或窄窗。

限制：对比仅包含本机来源。其他远端设备不可用；Cursor 的远端事件汇总缺少完整可靠的缓存写入数据，会明确标为不可用。输入总量为 0、旧数据缺少缓存信息、数值异常、历史数据不足、没有上期样本或读取失败都会显示为不可比较，不会误报为下降。历史数据是否充足按各来源最早保存的记录判断，无法检测中间缺失，也不推断变化原因。

同一份本机汇总还会在紧邻位置显示当前区间的**失败与重试**分析：按来源列出总请求数、失败、取消、含重试请求数、记录的重试次数、失败/取消/重试并集去重后的相关请求数，以及相关请求的已知估算费用。失败、取消与重试是独立且可能重叠的记录；一条请求即使同时失败又重试，也只算一次。费用按共享的逐行计价规则和当前汇率估算，每行只计一次，不乘以重试次数，也不能据此单独算出重试多花了多少。它沿用同一日期区间、Agent 可见性筛选、只读本地汇总和币种；别的设备会显示不可用，Cursor 不提供可核对的状态/重试记录，因此也标为不可用；不进入 Markdown 导出、分享卡或窄窗。

限制：该分析同样只读本机来源与当前区间。某些来源（例如 DSH）本来就不提供状态或重试列，卡片只显示来源、总请求数和未提供记录的说明，不把它们显示为 0。某来源缺少其中一列、或某行状态未知/重试值为 NULL、负数或异常时，已确认的失败、取消或重试仍会计入（含 `*` 标记的不完整统计）；只要有已确认的相关行，就保留这些行的已知费用。若没有可确认的相关行且仍有未知记录，相关请求数和费用显示为 —，不显示假零。缺价、Token 记录不完整或无效不会被当作免费；部分计价时显示「已计价 x/y 条」并只汇总已知部分，明确零价才显示 $0.00/¥0.00。计价查询失败和价格缺失分开提示；很小的正费用显示为「<0.0001」而不是零。来源读取失败只影响对应来源的对应区块，不会抹掉另一个区块已取得的结果。

主窗口用量报告的工具栏还提供一个低干扰的手动**脱敏周报**入口。点击后才按需读取固定近 7 个本地自然日（含今天，提示尚未结束）与紧邻此前 7 天的本机汇总，独立于上方报告的日期范围和设备筛选；周报明确列出两段日期、当前可见 Agent、仅本机范围和 Cursor 不纳入的说明。它复用现有缓存命中率对比与失败/重试聚合 IPC（不新增后台任务、不读取明细）：保留可核对的样本量、两期缓存对比、失败与重试去重计数、相关请求估算费用和计价覆盖/缺失边界。失败与重试只覆盖本期；此前 7 天只有缓存对比。重复读取对比目前只在「会话 → 任务时间线」按单个会话提供，没有可靠的周范围聚合，因此周报明确注明未纳入、不扫描会话日志，需要时到任务时间线查看单个会话。

周报 Markdown 只由白名单固定来源名、数字、日期和已翻译的固定文案生成，始终不包含账号、设备、路径、项目、模型、会话或错误原文。只有用户手动点击才会打开预览、复制或保存；预览、复制与保存的内容完全一致，保存文件名为固定日期范围加保存时刻毫秒（避免同日切换筛选或币种后覆盖前一份），失败只显示固定文案而不暴露路径或错误详情。正文保持两段日期口径和隐私说明；预览在独立浮层中可用键盘 Esc 关闭，窄窗和矮窗仍可滚动内容并操作复制/保存按钮。此功能仅在桌面主窗口提供，不改变原有报告导出、分享卡和窄窗行为。

| 近 30 天趋势与活跃热力图 | 逐次请求的缓存、延迟、速度与状态 |
| --- | --- |
| ![用量总览](doc/img/dashboard-overview.png) | ![请求日志](doc/img/dashboard-logs.png) |

### 会话累计用了多少？上下文还剩多少？

**实时会话**按会话标题和项目列出最近活动。最近 3 分钟内有请求的会话标为「活跃」。时段总 Token 会逐次累加，包括重复读取的缓存。**上下文占用**跟踪每次请求的输入量，已知模型窗口大小时还能估算剩余空间。长会话的累计用量可能远高于单次上下文上限。

在**会话 → 任务时间线**里，可以查看本机 Codex 和 Claude Code 的主会话与子代理。只有日志明确记录归属关系时才会合并展示。时间条从第一条请求记录延伸到最后一条，包含等待时间，并行部分只算一次。点选一行可查看该会话最近 100 条请求的模型、输入、输出和状态，也可以跳到上下文曲线。每条请求还会按当前币种显示估算费用，以及缓存读取 Token 和重试次数。缓存读取已包含在输入中，不再重复累加；重试次数仅供核对，不会再次计费。

展开任务的**费用拆分**可以比较主会话和所有子代理的估算费用，按模型核对请求数、Token 和金额。还会列出整个任务时段估算费用最高的最多 3 条已知请求（含所有已关联子代理），显示所属会话、时间、模型和金额；点击可切换到该会话。分项可用时，每条榜单请求可单独展开，查看非缓存输入、缓存读取、缓存写入和输出估算；旧数据或无效分项只保留榜单、不提供展开。统计覆盖所选时段的全部请求。缺少模型单价或候选数据时仅比较已知费用并注明限制，缺少单价时隐藏子代理费用占比。有重试请求统计会按任务合计、主会话和子代理列出请求数、重试次数及这些请求的完整估算费用。每条请求的完整估算费用已计入任务总额，日志无法单独确定重试增加的费用。估算值不代表订阅额度消耗或实际账单。

选中会话后，打开**工具调用**可查看最近 100 次调用。时间条表示调用与返回记录之间的间隔。缺少一端时不估算耗时。「已返回」表示收到了结果，工具仍可能执行失败。该视图按需读取本机日志末尾最多 8 MiB 和 Codex 会话头。仅展示已识别的内置工具名，自定义工具归为 MCP 或其他工具，不展示参数和返回正文。

本机 **Claude Code** 会话的工具调用中还会显示紧凑的 **Read 返回内容对比**。只有同一会话内绝对路径相同、已确认的读取范围（offset/limit/pages）完全相同且成功完成的连续内置 Read 调用才参与比较，顺序按成功完成时间确定。只统计可靠的文本结果；失败、未配对、重复或歧义 ID、时间重叠、截断、二进制、占位提示或其他不完整结果会被排除并标为部分数据。仍沿用日志末尾最多 8 MiB、单行与时间范围限制。路径、工具/会话 ID、参数、返回正文和哈希都不会发给界面、写入日志或持久化：比较只在内存中进行，绝不打开目标文件。卡片展示可比样本、相同返回内容和返回内容变化。相同返回内容不代表源内容未变，也不推断浪费金额。仅本机 Claude Code 提供这项比较，其他来源不显示。

在**灵动岛 → 消息 → +** 中分别添加 Codex 或 Claude，也可以在灵动岛设置的「消息与邮件」里开启。两个模块默认关闭。开启后，灵动岛会根据本机主会话日志提示本轮回复结束、请求出错或需要回答问题。Codex 还支持中断提醒。消息只显示来源和状态。点击消息列表中的提醒或桌面弹窗，会在任务时间线中选中对应会话。日志还没导入、匹配不唯一或提醒过期时，界面会提示你刷新或浏览全部任务。只有客户端写入相应事件时才会提醒，无法判断整项工作是否完成。

| 实时会话与请求数 | 选中会话的输入量与缓存读取占比 |
| --- | --- |
| ![实时会话](doc/img/dashboard-sessions.png) | ![上下文占用曲线](doc/img/dashboard-context.png) |

## 支持的服务

| 来源 | 可以查看的内容 |
| --- | --- |
| Codex、Claude Code | 本机会话与模型用量，订阅的 5 小时和周额度。Codex 还会单列服务明确返回的固定 30 天额度。Claude 还可显示服务返回的独立模型额度和额外消费 |
| ZCode / Z.ai、Kimi Code | 本地用量、速度、套餐余量与重置时间。GLM Coding Plan 可查看 MCP 月额度，Kimi 可查看加油包 |
| Cursor | 套餐用量、模型明细与花费。有效的统一周额度与 Grok 共用，并替代旧版 Auto、API 或套餐总额度 |
| OpenCode、MiniMax Code、DeepSeek Harness | 本地请求与 Token 统计，另可查询 OpenCode Go、MiniMax 套餐或 DeepSeek 开放平台余额 |
| GitHub Copilot CLI（实验性） | 本机 Token 用量、模型、逐次请求与会话，可手动查询 Copilot 账号额度 |
| Gemini CLI | 本机会话用量（实验性），OAuth 登录后可按服务返回的数据查看 Pro、Flash 和 Flash Lite 额度 |
| Kilo Code、Synthetic（实验性） | Kilo 个人余额及 Kilo Pass 当期用量，Synthetic 订阅与搜索额度。需手动添加 API Key |
| Grok、Qoder、LongCat、MiMo、百炼、通义灵码、StepFun 等 | 通过本机登录态或手动凭证查询对应服务的额度、积分或余额 |

各服务提供的字段不同。使用 API 中转时，本地用量仍可统计，但订阅额度可能不可用。只想查套餐的用户也可通过「＋ 添加服务」接入支持手动凭证的服务。

## 更多功能

- **项目与报告**。按项目查会话，比较每周额度消耗，导出 Markdown 日报或周报。模型速度页还可对比输出速度和首字延迟。
- **Agent 资产**。扫描、预览和导出子代理、Skill、全局或项目提示词（如 `AGENTS.md` 和 `CLAUDE.md`）。支持 ZCode、Codex、Claude Code、Kimi Code、OpenCode、DeepSeek Harness 和 MiniMax Code。安装能力因工具而异，后两者的原生 Agent 定义需手动注册。
- **跨设备**。连接[自托管同步服务](server/README.md)，在主窗口和灵动岛汇总多台电脑的用量，也可通过 [iOS 应用与小组件](ios/README.md)查看。要同步 Codex 请求模式或删除远端资产，请同时更新服务端。
- **桌面工具**。灵动岛还提供剪贴板、媒体控制、通知、截图、滚动截图和录屏。Windows 和 macOS 支持本地截图 OCR，可用已配置的翻译服务翻译识别结果。另有会话悬浮窗、桌面宠物与 ZCode 动态壁纸，部分功能随系统而异。

## 配置与数据

在主窗口「设置」调整数据来源、币种、汇率、显示和快捷键。快捷键配置保存在 `~/.agenthud/shortcut.json`。「凭证与账号」可管理多组凭证、备注和支持的地区。默认配置目录是 `~/.agenthud/`，旧版 `~/.zbar/` 会在首次启动时尝试迁移。

<details>
<summary>用量来源、套餐凭证与账号</summary>

- **ZCode** 只读访问 `~/.zcode/cli/db/db.sqlite`，环境变量 `ZBAR_DB` 可指定其他数据库。Coding Plan 优先读取 `credentials.json` 中的账号级凭证，再回退到 `config.json` 的 provider。Z.ai 也支持手动 API Key。
- **Codex、Claude Code、Kimi Code** 分别从 `~/.codex/sessions`、`~/.claude/projects`、`~/.kimi-code/sessions` 等默认目录读取会话记录。Kimi 也支持 OAuth 登录或 API Key。Cursor 需要本机登录或受支持的 Cookie。
- **GitHub Copilot CLI** 自动读取 `~/.copilot/session-state/*/events.jsonl`，也支持将 `COPILOT_HOME` 指向配置根目录。使用后在「用量总览」或「请求日志」筛选 Copilot。若托盘中未出现，可在「设置」开启该来源。新版按调用去重，旧版按每次退出的增量归到退出当天，未记录的请求数不会补猜。只在本机保存统计字段、模型、会话标识和项目路径，不读取浏览器登录态、不上传明细。费用按本地价格表估算，不代表 GitHub 账单或订阅余量。不含编辑器内聊天与 OpenTelemetry 日志。
- **Copilot 订阅额度** 无需本地会话记录。在终端运行 `copilot login` 登录，在 Copilot 页或「额度驾驶舱」的 Copilot 卡片中点击「查询额度」。AgentHUD 通过本机 CLI 调用 [Copilot SDK 额度接口](https://github.com/github/copilot-sdk/blob/main/docs/features/usage-and-billing.md)。请使用 PATH 中支持此功能的 `copilot`，或用 `COPILOT_CLI_PATH` 指定可执行文件的绝对路径。点击查询时 CLI 才会向 GitHub 请求额度。根据当前账号返回的数据，分别展示高级请求、聊天和代码补全，区分不限量、缺少上限和超额用量，不推算组织预算或账单。CLI 提供匹配的账号信息时，卡片会标记套餐类别和按量计费状态。请求额度不能用于推算 AI 积分余额。整页刷新会跳过 Copilot。读数仅在当前页展示，不计入整体余量、历史或同步。
  - **本期 AI 积分** 仅在 CLI 返回与当前账号匹配的有效已用积分时显示。该字段可能缺失或延迟。AgentHUD 只读取一次高级交互的积分，不累加聊天和补全中的重复计数，也不根据请求数推算积分上限或余额。
  - 套餐标识只取自经本机账号核对的 Copilot CLI 返回字段，并按 [VS Code Copilot 权益映射](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/services/chat/common/chatEntitlementService.ts#L965-L1032) 显示。无法区分的个人 SKU 回退为个人版，无法识别的套餐值不展示。AgentHUD 不根据请求上限、AI 积分、计费方式或额度用量推测套餐。
  - 点击「在 GitHub.com 核对用量」可打开浏览器中的 Copilot 设置。请确认浏览器和 CLI 登录的是同一账号。个人套餐与组织席位的核对方法见 [GitHub AI 积分用量说明](https://docs.github.com/en/copilot/how-tos/manage-and-track-spending/monitor-ai-usage)。
  - 窗口重新显示或获得焦点时，AgentHUD 会用 [Copilot CLI 本机配置](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference) 核对上次查询的账号和主机。复核不会启动 CLI、访问钥匙串或联网。
  - 如果账号已切换、已退出，或本机配置不足以确认同一账号，卡片会隐藏旧额度。点击「查询额度」获取当前读数。
- **Gemini CLI** 从 `~/.gemini/tmp/*/chats/` 下的 JSON、JSONL 会话和下一级子代理目录读取用量。在「用量总览」和「请求日志」中选择 Gemini CLI 即可查看。用量按带 Token 统计和时间戳的模型回复计数。缓存读取包含在输入中，思考 Token 包含在输出中。项目路径来自 `.project_root`。本地索引不保存对话正文和工具结果，不上传明细。费用是本地价格表的估算值。官方额度单独查询，需要 Gemini CLI 的 Google OAuth 登录。使用自定义目录时，`ZBAR_GEMINI_HOME` 指向配置目录本身，优先于 `GEMINI_CLI_HOME/.gemini`。
- **Codex 订阅** 登录后即使没有本地会话也能查看 5 小时、周和固定 30 天额度。切换登录后请刷新。能确认账号 ID 和套餐时，切回同一账号或更新凭证后仍可查看本机对应的趋势。检测到套餐变化会重新分段，缺少账号或套餐标识时只展示本次连续登录的读数。当天的日志补录只使用可核对账号、套餐和额度池的记录。其他设备和无归属的旧样本不参与本机额度对比和增量计算。原有额度同步保留，随机历史标记仅存本机。Token 用量统计仍按来源汇总。
- **Codex 额度来源** 详情页和汇总页显示原始采样时间。实时查询暂时失败时，只显示当前账号仍未过期的本机日志读数，并标注来源。日志回退不会新增实时采样。预测需要先核对当前登录和套餐，查询恢复后点击「刷新」即可重新核对。
- **Claude Code 自定义目录** 优先使用 AgentHUD 进程收到的 `ZBAR_CLAUDE_HOME`，其次是 `CLAUDE_CONFIG_DIR`。两者都指向单个配置根目录，无需附加 `projects`。
- **Claude 订阅** 支持独立的 Opus 和 Sonnet 周额度。登录后即使本机还没有会话日志，也能查看订阅额度。只有月度预算的账号可查看美元消费和上限，缺少用量时只显示上限。
- **Kimi Code 订阅** 可分别显示 5 小时、周和月总额度，无需本机会话日志。主卡优先使用 CLI 登录，查询失败时不会切换到其他账号。没有 CLI 登录时，若只保存了一个账号，主卡会显示该账号的额度。保存了多个账号时，请在「其他账号」中分别查看。切回总览、对比页或额度驾驶舱时，AgentHUD 会在本机复核当前登录和区域。换号、切换区域或退出后，旧额度会隐藏，已统计的会话用量保留。历史检查不会触发钥匙串解锁或续期。额度和翻译只使用 CLI 剩余有效期超过 60 秒的 OAuth 访问令牌。请运行 `kimi` 完成续期，再刷新 AgentHUD。凭证和会话共用配置根目录，依次查找 `ZBAR_KIMI_HOME`、`KIMI_CODE_HOME` 和 `~/.kimi-code`。
- **Kimi 网页登录** 可从主窗口「凭证与账号」→「添加凭证」或悬浮窗进入。选择 Kimi 和账号所属区域，点击「网页登录」，再打开授权页面。等待确认时，返回手动填写或关闭弹层可取消本次登录。遇到限流时应用会自动放慢查询。
  - 网页登录使用独立凭证。额度查询和翻译会复用剩余有效期超过 60 秒的访问令牌，令牌仅保存在内存中。同一账号的并发请求共用一次续期。
  - 新的续期凭证会加密保存在本机，额度历史会保留。如果保存失败，新凭证只会暂存在内存中。请检查系统钥匙串或文件权限，在退出应用前再次刷新额度。
- **Gemini CLI 订阅** 无需本机会话日志。额度驾驶舱按服务返回的 Pro、Flash 和 Flash Lite 分别显示读数和重置时间。总览和对比页优先显示已耗尽的模型，否则按 Pro、Flash、Flash Lite 顺序选取首个可用读数。续期结果仅存于 AgentHUD 进程内，CLI 登录文件保持原样。模型额度历史只留在本机，不包含邮箱或项目 ID。
- **Gemini 配额项目** 可在启动 AgentHUD 的环境或当前 Gemini 配置目录的 `.env` 中指定。优先读取 `GOOGLE_CLOUD_PROJECT`，其次是 `GOOGLE_CLOUD_PROJECT_ID`，同名变量以启动环境为准。请直接填写项目 ID。AgentHUD 不展开变量，也不扫描工作区的 `.env`。切回额度驾驶舱、总览或对比页时会在本机检查账号和项目，退出或切换后隐藏旧读数。悬浮窗更新 Gemini 额度后，总览和对比页只重读本机 Gemini 额度，保留已加载的会话统计。选择其他单台设备时，对比页不显示本机额度。若仅在服务端变更项目，下次成功刷新额度后才会识别。
- **Cursor 订阅** 没有用量明细时仍可显示套餐额度，包括只有 API 额度的情况。已验证登录的用量摘要查询成功后，AgentHUD 会用同一账号 Cookie，向 Cursor 的周额度接口以及统一个人会员的月度用量状态接口分别发出可选请求。有效的统一周额度会显示为一条与 Grok 共用的周剩余额度及自己的重置时间，并隐藏旧版 Auto、API、套餐总额度和月账期读数。非统一个人会员不会发出月度请求。有效的月度读数会显示当前按需消费及其独立的重置时间。月度请求失败、数据无效、不可用或已过期时，保留摘要原有的按需数值和启用状态。周额度请求失败或没有有效统一周额度时，继续显示旧版套餐额度。此功能不新增 Grok 登录方式。手动账号有账单周期结束时间时会显示重置时间。切换登录后刷新，旧账号缓存将失效。
- **Claude、Kimi、Gemini CLI 和 Cursor 额度历史** 只对照本机本次连续登录期间的读数。切换账号后请刷新。重启 AgentHUD、更换套餐、更新凭证（包括 CLI 自动续签）、切换 Kimi 区域或更换 Gemini 配额项目后，额度历史会重新分段。旧记录按原有期限保留。5 小时额度、常规周额度和旧版 Cursor 账单周期额度仍可同步。Cursor 统一周额度只保留在本机，不参与同步，也不会重复记录为 Auto 或 API 历史。其他设备和无登录标记的旧记录不参与本机趋势及增量计算。随机登录标记、Claude 模型专属额度和预算、Kimi 月总额度只保留在本机。会话 Token 仍按来源统计。
- **OpenCode Go 和 MiniMax Code** 按服务实际返回的周期显示额度。总览和托盘汇总优先显示 OpenCode Go 官方读数，本地估算汇总这台设备上的 Go 会话，可能包含其他账号的用量。MiniMax Code 有有效登录态时，无需会话日志也能查询套餐。MiniMax 的当前窗口和周额度取自同一个模型。某个账号刷新失败时，仍可查看其他账号的有效读数。
- **百炼 Token Plan** 分开读取团队积分池与个人版额度。有有效团队积分读数时优先显示团队版。个人版支持单独或同时返回 5 小时、7 天和订阅月额度。套餐配置缺失时仍可查看百分比。同步个人版额度需要协议 14，升级后会补传本机仍保留的记录。
- **小米 MiMo** 可使用匹配中国大陆或新加坡站点的 Token Plan 专用 API Key 查看积分。使用控制台 Cookie 时，现金余额和套餐用量分别读取。一项暂时不可用时保留另一项，登录失效时提示更新凭证。多个项目仅使用服务返回的月度汇总。以上两项兼容改动均经过离线模拟验证。
- **LongCat** 优先查询当前生效的 Token 包。摘要不可用时回退到旧版用量。加油包单独显示余额和最早到期时间。主配额暂时不可用时，仍可查看有效的加油包读数。加油包到期不会计入额度重置时间线。
- **StepFun** 支持 5 小时和周额度，以及独立的订阅积分和充值积分。没有分项比例且每笔明细都有总量和余额时，按全部明细的总量计算积分合计。同步滚动额度和合计需要协议 15。两项兼容改动均使用模拟响应验证。
- **Qoder** 按各自的用量和上限合并成员积分与共享积分。成员用量和上限均为 0 时，桌面端会用同一站点的登录凭证再查询一次团队资源包。可用的团队积分单独标注，仅在本机记录。补查失败时保留成员读数，团队可用量保持未知。个人或共享积分查询不会跨区重试。
- **阿里云 Coding Plan** 优先读取生效套餐的 5 小时、周和账单月额度。多份套餐并存时，只展示选中套餐自己的读数。已过期的套餐不参与计算。两项兼容改动均通过模拟数据验证。
- **Grok** 支持 CLI 登录或手动 Token。可读取积分用量百分比和旧版月账单。服务提供完整周期时显示周额度或月额度，周期不明时显示「积分」。只有重置时间时提示缺少用量。托盘面板会在 Grok 额度达到重置时间后将其隐藏。条目下的额度全部过期时，面板会提示刷新。没有重置时间的积分仍然可见。新版响应已用模拟数据验证。
- **本机登录的额度历史** 涵盖 Grok、OpenCode Go、MiniMax Code 和 DeepSeek Harness。切换登录后刷新，驾驶舱会隐藏旧账号的曲线。更新登录凭证或重启应用会重新分段。Grok CLI 邮箱只用于当前卡片，新写入的快照使用通用名称。同步端仍按设备和显示备注分组，同一设备先后登录的本机账号可能共用一个分组。
- **手动凭证的额度历史** 在本机额度驾驶舱中按凭证分开显示。备注相同也能分别查看，改名保留趋势，更换密钥或区域后重新记录，删除凭证后隐藏对应读数。重启后需等应用核对凭证。无法确认归属的旧版采样留在本机，按原有周期清理。本机标记不上传。
- **多账号同步** 对支持同步的凭证型服务，桌面端为同名账号的显示备注追加编号，例如「工作」和「工作 (2)」。原备注保留。iOS 按设备和显示备注分别展示最近 24 小时内的最新读数。旧版已合并的记录无法拆分。改名或删除后，旧备注可能在手机上保留至最后一次采样满 24 小时。
- **Kilo Code 和 Synthetic** 在「＋ 添加服务」中选择对应服务，使用个人 API Key。新接入只做额度查询，历史仅在本机保存。Kilo 不含组织余额。Synthetic 的部分补充时间不作全部重置时间展示。当前使用离线样本验证，具体套餐仍需真实账号核对。
- **其他服务** 按应用内提示添加 API Key、Cookie 或 Token。Gemini 和 Grok 可读取本机 CLI 登录态。查询余额和订阅时，应用会访问对应服务。
- **手动凭证（主分支）** 在 `~/.agenthud/credentials/` 按服务加密。密钥由 macOS 钥匙串、Windows 凭据管理器或 Linux Secret Service 保存。Linux 构建需 D-Bus 开发库，运行时需可用的 Secret Service。旧版明文文件在首次读取成功时逐个迁移。凭据库不可用时保留原文件，解锁后可重新加载，新凭证不会回退到明文保存。
- **迁移与恢复** 旧客户端无法读取加密文件。迁移前请确认能重新取得密钥或登录服务。请勿用旧版客户端重置文件。单独复制文件无法在新设备上恢复凭证。若系统密钥永久丢失，需先将对应文件移到安全位置，再重新添加凭证。
- **保护范围** 以上只适用于本应用的通用凭证目录。其他工具的登录文件、旧版 Cursor 配置、ZCode 账号切换快照（`~/.agenthud/accounts/`）和已有备份不在迁移范围内。凭证与账号快照不参与用量同步，请勿随问题报告上传。

</details>

<details>
<summary>价格与花费怎么算？</summary>

主窗口「价格设置」使用每百万 Token 的美元单价，可检查参考价更新。配置保存在 `~/.agenthud/pricing.json`，示例如下。

```json
{
  "usd": {
    "example-model": { "input": 1, "output": 3, "cache_read": 0.1, "cache_write": 1.25 }
  }
}
```

应用按来源处理缓存。Codex 等来源的输入已包含缓存量，计算普通输入前要扣除缓存。Claude 和 Kimi 等来源单独报告缓存读写。四项分别乘单价后相加，再除以一百万。未设置缓存写入价时使用输入价，未定价模型可能导致合计偏低。**估算花费用来比较工作量，实际收费以服务商账单为准。**

</details>

<details>
<summary>同步哪些数据？</summary>

同步默认关闭。在仓库根目录运行以下命令启动匹配版本的[同步服务](server/README.md)。

```sh
cd server
python3 app.py
```

服务启动时自动检测并补齐依赖。升级时保留数据目录，覆盖服务端程序文件后按原方式重启。HTTP 和 WebSocket 共用原端口。

在主窗口「同步与设备」填写服务地址、Master Token 和设备名并注册，随后可手动或定时同步。设备配置保存在 `~/.agenthud/sync.json`。

同步可包含模型和 Token 统计、时间、设备、项目与会话标识、请求模式、耗时、状态、额度快照及价格配置。**资产上传是单独的操作**，会传输所选文件内容。删除远端资产会同时删除其全部历史版本，已安装到本机的副本保留。

</details>

<details>
<summary>ZCode 桌面扩展</summary>

在主窗口「皮肤中心 → ZCode」中可设置独立会话悬浮窗、桌面宠物、统计条和[动态壁纸](doc/img/zcode-skin.webp)。注入前会备份资源，升级 ZCode 后需重新安装。macOS 注入会影响 ZCode 内置更新，即使还原也可能需要从官网重新下载安装。

</details>

## 只读费用 CLI（开放核心预览）

独立的 [`crates/agenthud-core`](crates/agenthud-core/) crate 提供共享计费计算和只读命令 `agenthud-cli`。它从 stdin 或文件读取单个用量 JSON 对象或 JSONL 批量记录，使用你手动提供（内联或显式指定的只读价格表）的 **USD/百万 Token** 单价，输出估算费用的 JSON。它不使用 Tauri、凭据、网络、账号文件、设置或桌面数据库；不会自动获取、猜测或保存价格，CLI 不写文件。结果是估算，不是服务商账单。

首次检出时，先拉取独立 CLI 的锁定依赖一次（此命令需要访问软件源；依赖已缓存时可跳过）：

```sh
cargo fetch --locked --manifest-path crates/agenthud-core/Cargo.toml
```

随后在仓库根目录执行以下只读示例和检查；样本为合成数据：

```sh
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- cost --file crates/agenthud-core/fixtures/sample.json --fx 7.2
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- cost --jsonl --file crates/agenthud-core/fixtures/batch.jsonl --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- cost < crates/agenthud-core/fixtures/sample.json
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- cost --jsonl --pricing crates/agenthud-core/fixtures/pricing.json < crates/agenthud-core/fixtures/batch.jsonl
cargo build --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli
cargo test --manifest-path crates/agenthud-core/Cargo.toml --offline
```

[单条样本输入](crates/agenthud-core/fixtures/sample.json)和[预期输出](crates/agenthud-core/fixtures/sample.expected.json)由 CLI 集成测试与桌面计费测试共同使用。合成的[价格表](crates/agenthud-core/fixtures/pricing.json)、[批量输入](crates/agenthud-core/fixtures/batch.jsonl)和[批量预期输出](crates/agenthud-core/fixtures/batch.expected.json)覆盖 provider 前缀查价、内联价优先、未知模型和真实零价。`--fx RATE` 可选（USD→CNY）：美元字段始终为美元，`--fx` 另外添加 `fx_rate`，以及含换算后数值的 `cny` 对象。

输入与单位：

- 每条记录为一个 JSON **对象**：`source`、`input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_write_tokens`、`total_tokens`、可选 `model_id`；内联定价时提供 `price` 对象。Token 数为非负整数，单位为服务商 Token；单价单位为 USD/1,000,000 Token。
- `source` 可取 `zcode`、`codex`、`claude`、`kimi`、`dsh`、`opencode`、`minimaxcode`、`copilot`、`gemini`。Claude/Kimi 使用 **separate** 口径：`input_tokens` 是非缓存输入，缓存写 Token 为 `max(cache_write_tokens, total_tokens - input_tokens - output_tokens - cache_read_tokens, 0)`。其余来源使用 **included** 口径：`input_tokens` 已包含缓存读写，非缓存输入为 `max(input_tokens - cache_read_tokens - cache_write_tokens, 0)`。
- `price.input`、`price.output` 和 `price.cache_read` 必填；省略 `price.cache_write`（或设为 `null`）时回退到 `price.input`；显式零价有效。提供 `price` 时，顶层和 `price` 都必须是 JSON 对象。
- `--pricing PATH` 读取只读对象 `{"usd": {"<model_id>": {"input": 3.0, "output": 15.0, "cache_read": 0.3, "cache_write": 3.75}}}`。CLI 按 `model_id` 使用与单条 cost、桌面端相同的规则查价（原始 id，再试剥离 provider 前缀；先精确匹配，再做大小写不敏感与 `.`/`-` 归一）。**内联 `price` 始终优先。** 内置默认表或老表的 `version`、`note`、`hidden` 和旧 `cny` 元数据可读但忽略，绝不会被当成价格；其他未知顶层字段会被拒绝。重复的 `usd` 模型键（包括 JSON 转义后等价的键）会被拒绝。
- 不使用 `--pricing` 时每条记录都需要内联 `price`。使用 `--pricing` 时可以省略 `price` 并用 `model_id` 查价；此时缺失或空的 `model_id` 是错误，而**未知模型**在批量模式下保留为未计价记录。单条 cost 遇到无法查价的模型会非零退出，不会报成零。
- `--jsonl` 把输入按 JSON Lines 处理：每行一个用量对象。空行（空或仅空白）会跳过，但仍计入物理的从 1 开始的行号。空文件、空 stdin 或仅有空行的输入是合法的**零记录**批次，输出计数为零、总额为 null 的汇总并以 0 退出。
- 单条 `cost` 输出保持兼容：包含 `currency: "USD"`、`total`，以及 `parts` 下的 `non_cache_input`、`cache_read`、`cache_write`、`output`。`--jsonl` 在所有行成功后只打印一个汇总对象：`records`、`total_tokens`（每条记录 `total_tokens` 之和）、`priced_records`、`unpriced_records`、已知费用 `total` 与 `parts`，以及按来源名排序的 `sources` 数组；每个分组含同样字段和 `source`。只有已计价记录计入费用。某个范围没有任何已计价记录时，其 `total` 和 `parts` 为 `null` 而非零（带 `--fx` 时 `cny.total`/`cny.parts` 也为 `null`）；真实零价记录属于已计价，输出数值 `0`。所有数值均不做舍入，使用与桌面端相同的共享函数计算，属于估算值。
- JSON 格式错误、未知/拼错/重复字段、位置数组、未知来源、负数或非有限值、不支持的 Token 数、已计价费用溢出、total_tokens 溢出及价格表问题都会非零退出。批量错误会带物理输入行号，任一行失败时 **stdout 不输出任何内容**（不会输出半份汇总）。错误消息不回显输入 JSON 或输入值。完整字段说明见 `agenthud-cli cost --help`；在 `--` 之后，`--help` 这类名字按文件名处理。

### 只读本地用量汇总（`usage`）

`agenthud-cli usage` 读取一份**显式指定、已由 AgentHUD 导入**的 `codex`、`claude`、`dsh`、`opencode`、`kimi`、`minimaxcode`、`copilot` 或 `gemini` SQLite 数据库，或针对 `zcode` 显式指定的 ZCode 主库。它不会发现账号、读取真实凭据或设置、导入、迁移或写入源库。`--db` 若是符号链接会先解析到真实路径，再寻找旁文件。命令把主文件及已有的 `-wal` 或回滚日志复制到私有临时目录（Unix 创建时权限为 `0700`，其他平台直接使用系统临时目录），只在快照上打开 SQLite，结束后删除快照；源文件只按字节读取。`-shm` 只检查旁文件一致性元数据、不复制，由快照重建自己的。复制前后会比较源文件的存在性、长度和 mtime，若发生变化则失败并提示重试，不承诺与并发写入者强一致。尚未 checkpoint 的已提交 WAL 记录会被包含；缺少 `-shm` 的 WAL 可在私有快照中恢复。只有 `-shm` 而没有 `-wal` 时报错，不去猜主文件是否完整。正常 checkpoint 后无旁文件的 WAL 数据库仍可读取。所有来源（包括大体积 ZCode 主库）都使用完整文件快照：耗时和临时空间与完整主文件及 WAL/回滚日志大小成正比，不做部分或按行复制；请确保临时目录有足够空间。ZCode 校验仅依据仓库已知的 schema 标记、关键列与合成数据 fixture，未对真实用户库或所有历史 ZCode 版本作验证。

```sh
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source codex --db /path/to/codex.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source claude --db "/path with spaces/claude.sqlite" --from-ms 1700000000000 --to-ms 1700086400000 --pricing crates/agenthud-core/fixtures/pricing.json
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source opencode --db /path/to/opencode.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source dsh --db /path/to/dsh.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source kimi --db /path/to/kimi.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source minimaxcode --db /path/to/minimaxcode.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source copilot --db /path/to/copilot.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source gemini --db /path/to/gemini-usage-profile.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo run --manifest-path crates/agenthud-core/Cargo.toml --offline --bin agenthud-cli -- usage --source zcode --db /path/to/zcode-main-db.sqlite --pricing crates/agenthud-core/fixtures/pricing.json --fx 7.2 --by-model --by-day
cargo test --manifest-path crates/agenthud-core/Cargo.toml --offline
```

- 必填 `--source codex|claude|dsh|opencode|kimi|minimaxcode|copilot|gemini|zcode` 与 `--db PATH`。可选 `--from-ms N` 为闭下界、`--to-ms N` 为开上界，按 `started_at` 毫秒过滤（`started_at >= from AND started_at < to`）。两个时间都不给即全部；可只给一侧。两值相等是合法空范围；`from > to` 报错。任何一侧有界时 NULL `started_at` 都被排除。
- 来源只由 schema 证据识别，绝不按文件名、路径或行的业务内容猜测。桌面导入器在 `model_usage` 上创建的固定来源索引名是权威标记（`idx_codex_model_usage_started`/`idx_codex_mu_session`、`idx_claude_model_usage_started`/`idx_claude_model_usage_updated`/`idx_claude_mu_session`、`idx_dsh_mu_started`/`idx_dsh_mu_updated`/`idx_dsh_mu_session`、`idx_opencode_mu_started`/`idx_opencode_mu_updated`/`idx_opencode_mu_session`、`idx_kimi_model_usage_started`/`idx_kimi_model_usage_updated`/`idx_kimi_mu_session`、`idx_minimaxcode_mu_started`/`idx_minimaxcode_mu_updated`/`idx_minimaxcode_mu_session`），`event_seq` 是 Codex 的列标记；`dedupe_key` 为 Claude、DSH、OpenCode、Kimi 与 MiniMaxCode 共用，**不是** Claude 独有。真实 schema 若选择了另一个受支持的 `--source` 会失败；标记冲突，或带有明确的 zcode-sessions/其他不受支持来源索引标记，即使请求的是受支持来源也会拒绝。没有索引标记的旧 Codex/Claude 裸表（以及仅含 `dedupe_key` 的旧 Claude 表）保留显式 `--source` 兼容回退；无标记的 DSH/OpenCode/Kimi/MiniMaxCode 表，或只有歧义的其他来源列而无所属固定索引的表，无法识别并会拒绝。Copilot 与 Gemini 共用严格的**真实普通表** `events` 校验：`id INTEGER PRIMARY KEY`、已知列、非部分 `UNIQUE(file,event_key)` 身份约束、归属 `events` 的固定非部分索引，以及匹配已知 copilot.sqlite 或 gemini-usage-*.sqlite 定义的规范 `usage_total`/`model_usage` 视图；任意视图和伪造结构都会被拒绝。两者的固定查询直接读取 `events`，绝不执行这些视图。Copilot 要求 `cp_time`/`cp_session`/`cp_identity`，先按 `event_key` 在全库去重（owner `file=session_id` 优先，否则取 `file` 字典序最小），再过滤 `legacy=0` 与时间窗口；`usage_total` 包含 legacy 行，而 `model_usage` 与本 CLI 排除它们。Gemini 要求 `gem_time`/`gem_session`/`gem_identity` 及其独有的 `events` 列（没有 cache-write、requests 或 legacy 列）；它先按 `event_key` 在全库去重，优先以 SQLite `LIKE '%.jsonl'`（ASCII 不区分大小写）匹配的 `.jsonl` 文件，否则取 `file` 字典序最小，再只过滤时间窗口。Copilot 与 Gemini 的 schema 互选时会拒绝。ZCode 要求显式指定的主库（通常为 `~/.zcode/cli/db/db.sqlite`，但从不自动查找）中为普通实表 `model_usage`，并存在归属 `model_usage` 的固定非部分主库索引：`model_usage_started_model_idx` 以前缀 `(started_at, model_id)` 开头，`model_usage_session_turn_idx` 以前缀 `(session_id, turn_id)` 开头；允许相同已知前缀后带额外尾列，列序错误、归属错误和部分索引都会拒绝。必需 Token/时间关键列必须存在，较旧但兼容的主库表可以缺少较新的计时/状态/重试可选列。路径和文件名不作为证据；未标记表、`zcode_sessions` 镜像索引（`idx_zs_mu_*`）、其他来源或冲突标记以及不支持的旧结构都会拒绝。永远不会打开或连接 `zcode_sessions` 派生镜像。其他来源要求存在 `model_usage` 及列 `started_at`、`model_id`、`input_tokens`、`output_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`、`computed_total_tokens`；旧表缺少较新的会话/计时/状态/重试/项目可选列仍支持。数据库不存在、不是 SQLite、缺少表或缺少必需列都会非零退出，不会静默报零。
- 每条去重后的 Copilot/Gemini 事件（其他来源为每条匹配的 `model_usage` 行）只计一次记录；`requests`、`retry_count` 只是元数据，绝不乘进记录数、Token 或费用。全 0 Token 的失败行仍计入记录数。Token 沿用桌面 `session_inspect` 口径：输出的 `input_tokens` 是 prompt 侧——`zcode`、`codex`、`dsh`、`opencode`、`minimaxcode`（included 来源）为原始 input + cache write（原始 input 已含缓存读），`claude`、`kimi`（separate 来源）为非缓存 input + cache read + cache write；`copilot` 直接使用存储的 input（已同时包含缓存读写），绝不再加缓存列。`gemini` 直接使用已导入的 input 与 output：存储的 input 已包含 cached 与 tool Token，存储的 output 已包含 thoughts，缓存写始终为 `0`（其 schema 没有 cache-write 列）；绝不再叠加 cached、tool 或 thoughts。`output_tokens`、`cache_read_tokens`、`cache_write_tokens` 是各自夹取后的列汇总，不要再把它们加进 `input_tokens`。Copilot/Gemini 的 `reasoning_tokens` 已包含在 `output_tokens` 内，绝不再加 reasoning。`opencode`、`minimaxcode` 的总量始终重算为 prompt + output，因为旧版总量遗漏缓存写；`zcode`、`claude`、`codex`、`dsh`、`kimi`、`copilot`、`gemini` 每行优先取正的 `computed_total_tokens`，否则取 prompt + output。OpenCode 与 MiniMaxCode 的 `reported_cost_usd` 列会被忽略，绝不混入估算：费用只按提供的 `--pricing` 价格表计算。库中负计数值在进入 Token 汇总**和**计费前都会先归零，因此不会产生负费用；超过与 `cost` 相同安全上限的正计数会按不支持的数据拒绝，不送入计算。
- `--pricing FILE` 与单条 `cost` 使用同一只读 USD/百万 Token 价格表（`version`/`note`/`hidden`/旧 `cny` 元数据忽略；重复模型键拒绝）。不提供时仍汇总 Token，但所有记录都未计价。已知模型（含显式零价模型）计入 `priced_records`；未知/缺价模型保留为 `unpriced_records`（不报错，也不当零费用）。
- 只有显式 `--by-model` 才会增加 `models` 数组；默认输出保持原样且不包含模型 ID。分组使用原始 `model_id` 精确分组（保留大小写、前缀和点号）；共享查价规则仅用于取价，绝不用于合并分组。空串与 NULL 模型共用未标注的 `model_id: ""` 桶。分组按 `total_tokens` 降序、同值按 `model_id` 升序；空范围输出 `models: []`。每组重复汇总字段——记录数、已计价/未计价记录数、五种 Token 字段、已知费用 `total`/`parts` 与可选 `cny`——并附加 `model_id` 和 `cost_share`。`cost_share` 是占顶层已知正 USD 总额的比例，取值 `0..1` 的小数（不是百分数；乘 100 才是百分比）：该组没有已知价（`total` 为 null）或顶层总额不为正时为 `null`；真实零价组在分母为正时为数值 `0`。同一遍扫描中每行只取价一次并同时累加到总计与分组；分组保持时间范围、无价/空集总计语义，绝不输出原始行、会话 ID 或路径。
- 可选 `--by-day` 增加 `days` 数组，按每行 `started_at` 毫秒对应的系统本地自然日（`YYYY-MM-DD`）分组。日期升序，只返回有记录的日期；空范围输出 `days: []`。它与 `--by-model` 是两个独立维度，可以同时使用并分别输出两个数组，不生成日×模型矩阵；单独 `--by-day` 不暴露模型 ID。每组含 `date` 及与汇总相同的范围字段（记录数、已计价/未计价记录数、五种 Token 字段、已知费用 `total`/`parts` 与可选 `cny`），但没有 `cost_share`。本地日期按系统时区正确跨午夜与夏令时，也支持 1970 以前负毫秒；`--from-ms` 为闭下界、`--to-ms` 为开上界，过滤后再分组。只有开启 `--by-day` 时，无法解析或超出范围的时间才会清晰报错且 stdout 不输出半份 JSON；未开启时保持原有兼容行为。同一遍 checked 扫描每行只取价一次并复用到总计、模型组和日期组。
- 输出 JSON：`source`、`currency: "USD"`、`records`、`priced_records`、`unpriced_records`、`total_tokens`、`input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_write_tokens`、已知费用 `total` 与 `parts`（`non_cache_input`、`cache_read`、`cache_write`、`output`）。费用只含已计价记录；与 `cost` 一样，没有任何已计价记录时该费用为 null 而非零；真实零价记录已计价并输出数值 `0`。`--fx RATE` 添加 `fx_rate` 与 `cny`（无已计价记录时总额/分项为 null）；带 `--by-model` 时每组的 `cny` 遵循同一规则，即使总额为 null 也会保留该对象。默认输出绝不包含原始行、模型 ID、会话 ID 或数据库路径；`--by-model` 只在 `models[].model_id` 暴露原始模型 ID，仍不包含原始行、会话 ID 或路径。失败时不打印半份 JSON。
- `agenthud-core` 默认的 `cli` feature 启用 CLI 的可选 bundled-`rusqlite` 及与桌面一致的 `chrono`（clock）依赖。仅用库的调用方（包括桌面端 path 依赖）会关闭默认 features；价格与共享 Token 纯函数仍不依赖 SQLite 或 chrono。

### 九来源对账测试

默认离线测试使用同一份合成共享夹具（[JSON](crates/agenthud-core/fixtures/usage_reconciliation.json)、[建库/插入助手](crates/agenthud-core/tests/support/usage_reconciliation.rs)）对账九个用量来源。core 集成测试为每个来源启动真实 `agenthud-cli usage` 进程；桌面 `request_logs` 测试在相同的逐来源 SQLite 结构上运行真实的汇总、模型、日趋势与模型日趋势查询。静态预期合并为五个不同分组并列出适用来源（`zcode`/`codex`/`dsh`、`claude`/`kimi`、`opencode`/`minimaxcode`、Copilot events、Gemini events），同时每个来源仍单独创建自己的数据库和 schema。

断言覆盖记录数、总量、输出/缓存读写、无重复无遗漏的模型集合、每个 fixture 时间戳按系统时区推导的本地日期键、费用分项与 CNY、零价/缺价模型、Copilot legacy/去重、Gemini 去重、ZCode 主库索引、默认隐私与源文件字节不变。有意差异被明确核对：桌面查询保留原始 input，CLI 输出 prompt-side input；桌面模型列表/趋势过滤空模型名，CLI 保留 `""` 桶；Copilot `usage_total` 保留 legacy 行，而桌面 `request_logs` 与 CLI 都排除它们。测试仅使用合成数据，不读取真实用户数据库。

```sh
cargo test --manifest-path crates/agenthud-core/Cargo.toml --offline --test cli usage_nine_sources_reconcile_shared_fixture_with_desktop_contract -- --exact
cargo test --manifest-path src-tauri/Cargo.toml --offline request_logs::tests::nine_source_shared_fixture_matches_request_logs_summary_models_and_trends -- --exact
cargo test --manifest-path crates/agenthud-core/Cargo.toml --offline
cargo test --manifest-path crates/agenthud-core/Cargo.toml --offline --no-default-features --lib
```

两项对账测试不依赖固定日期标签：可用 `TZ=UTC`、`TZ=America/Los_Angeles`、`TZ=America/New_York`、`TZ=Europe/Berlin`、`TZ=Asia/Kolkata` 与 `TZ=Pacific/Kiritimati` 运行，核对系统时区对应的本地日期键。

## 从源码构建

桌面端使用 Tauri 2、Rust、React 19、TypeScript、Vite 7、Tailwind CSS 4 和 SQLite。准备 Node.js 20.19+（20.x）或 22.12+、npm、Rust stable 以及 [Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)。在仓库根目录执行以下命令。

```sh
npm ci
npm run tauri dev
```

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动前端，在 `http://localhost:1420/island.html` 预览带演示数据的灵动岛 |
| `npm run build` / `npm run preview` | 类型检查并构建前端 / 预览构建结果 |
| `npm run test:subscriptions` | 校验额度模拟样本和前端订阅逻辑 |
| `npm run test:reports` | 用脱敏合成数据校验缓存卡、失败重试卡、周报 Markdown 和跨界面一致性 |
| `npm run test:speed` | 验证速度统计 |
| `npm run tauri build` | 构建当前平台安装包，输出到 `src-tauri/target/release/bundle/` |

前端入口见 [托盘面板](src/App.tsx)、[主窗口](src/dashboard/) 和 [灵动岛](src/island/)。[Rust 后端](src-tauri/src/) 处理本地采集、额度查询、原生窗口和同步。

<details>
<summary>打包与更新发布</summary>

[发布工作流](.github/workflows/release.yml) 由 `v*` 标签触发。先同步并提交 `package.json`、`src-tauri/tauri.conf.json` 和 `src-tauri/Cargo.toml` 的版本号。更新签名使用仓库密钥 `TAURI_SIGNING_PRIVATE_KEY` 及可选的 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，公钥在 Tauri 配置中。

GitHub Actions 构建 Windows x64 NSIS 和 macOS 双架构安装包，发布签名和更新元数据。Gitee 由维护者在本地配置 `GITEE_TOKEN`，待 GitHub 产物齐全后运行 [scripts/publish_gitee.sh](scripts/publish_gitee.sh)。应用内更新按 GitHub、Gitee 的顺序尝试。

</details>

## 社区与许可

如果 AgentHUD 帮你省去了切换多个窗口查额度的麻烦，欢迎在 [GitHub 上点个 Star](https://github.com/codezwx/AgentHUD)。反馈问题时请附上系统、版本和 Agent 名称，并隐去账号与凭证。

[反馈额度或用量差异](https://github.com/codezwx/AgentHUD/issues/new?template=quota.yml) · [如何贡献模拟样本](CONTRIBUTING.md) · [安全问题联系](SECURITY.md)

[GitHub](https://github.com/codezwx/AgentHUD) · [Gitee](https://gitee.com/codezwx/AgentHUD) · [问题反馈](https://github.com/codezwx/AgentHUD/issues) · [发行说明](.github/release-notes/)

感谢 [wisland-zus](https://cnb.cool/shiroki.live/wisland-zus) 提供灵动岛交互和功能模块、[electron-liquid-glass](https://github.com/Meridius-Labs/electron-liquid-glass) 提供液态玻璃渲染代码，以及 [cc-switch](https://github.com/farion1231/cc-switch) 提供模型参考价格数据。

### 特别鸣谢

感谢 [ZipZipPipe](https://genderswapai.com/zh-CN/ai-gijinka) 绘制 AI 娘系列插画，感谢 zoefix 的 [Agent Speed](https://github.com/zoefix/agent-speed) 提供角色包、动画实现和测速参考。首次使用时仅从 AI-Character-Packs 下载，支持 [Gitee](https://gitee.com/codezwx/AI-Character-Packs) 和 [GitHub](https://github.com/codezwx/AI-Character-Packs) 切换。

「设置 → 桌面速度悬浮窗 → 内置角色库」支持检查更新、单独更新和全部更新。默认后台检查并更新已安装的官方角色，新角色按需下载。自定义目录和已修改的角色受保护。断网时继续使用本地角色。详见[角色更新维护说明](doc/character-updates.md)。

[DeepSeek 娘](https://genderswapai.com/zh-CN/ai-gijinka/deepseek) 的原角色作者为上善无形，插画由 ZipZipPipe 绘制，角色包标注 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)。首批收录的另外 16 个角色包注明 Agent Speed 经画师许可使用。每个角色的作品链接与授权原文可在「设置 → 桌面速度悬浮窗 → 内置角色库」查看。角色素材适用各自的授权声明，项目代码的 MIT 许可不涵盖这些素材。

[MIT License](LICENSE) · Copyright © 2026 小轩
