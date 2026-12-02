# AgentHUD · 多 Agent 用量监控

[English](README.md) | [简体中文](README.zh-CN.md)

AgentHUD 是一个面向 AI 编程 Agent 的开源可观测性看板，统一监控 Codex、Claude、Cursor、ZCode、Kimi Code 等多家的用量、额度、花费与性能。

![Tauri](https://img.shields.io/badge/Tauri-2.0-orange) ![React](https://img.shields.io/badge/React-19-blue) ![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178c6) ![TailwindCSS](https://img.shields.io/badge/Tailwind-v4-38bdf8) ![Rust](https://img.shields.io/badge/Rust-edition%202021-dea584) ![License](https://img.shields.io/badge/License-MIT-yellow) ![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey) [![GitHub Repo](https://img.shields.io/badge/GitHub-codez--yydd%2FAgentHUD-181717?logo=github)](https://github.com/codez-yydd/AgentHUD) [![Gitee Repo](https://img.shields.io/badge/Gitee-codezwx%2FAgentHUD-C71D23?logo=gitee)](https://gitee.com/codezwx/AgentHUD)

一个常驻系统托盘的轻量监控伴侣，实时统计 [Z.ai（ZCode）](https://z.ai)、Codex、Claude、Cursor、Kimi Code 等多个 CLI Agent 的 Token 用量、订阅额度与花费。托盘唤出毛玻璃悬浮面板查看今日 / 7 天 / 30 天明细并按模型分组；另有主窗口大屏（用量总览 / 请求日志 / 周额度对比 / 价格设置）、灵动岛 HUD、会话 Token 悬浮窗、桌面宠物与跨设备同步。

> macOS 上的形态：菜单栏只显示一个图标（不挂文字，给菜单栏省宽度），点击图标弹出贴近菜单栏的 popover 面板；Dock 不显示图标，失焦自动收起。

---

## 📍 仓库地址

- **GitHub**：[codez-yydd/AgentHUD](https://github.com/codez-yydd/AgentHUD)
- **Gitee**：[codezwx/AgentHUD](https://gitee.com/codezwx/AgentHUD)

两个仓库内容完全一致，任一仓库均可获取最新版本；GitHub / Gitee 双仓库自动降级的更新源也基于此配置。

---

## 🎬 动态壁纸效果

![ZCode 动态壁纸演示](doc/img/zcode-skin.webp)

> 一键把动态视频壁纸注入 ZCode 桌面应用，作为对话背景——安装前自动备份，可随时还原。

---

## 📑 目录

- [📍 仓库地址](#-仓库地址)
- [🎬 动态壁纸效果](#-动态壁纸效果)
- [📸 界面截图](#-界面截图)
- [✨ 功能特性](#-功能特性)
- [🧱 技术栈](#-技术栈)
- [📁 项目结构](#-项目结构)
- [📋 环境要求](#-环境要求)
- [🚀 快速开始](#-快速开始)
- [📜 常用脚本](#-常用脚本)
- [📦 打包发布](#-打包发布)
  - [🔄 应用内自动更新（双仓库）](#-应用内自动更新双仓库)
- [⚙️ 配置说明](#️-配置说明)
  - [数据库路径](#数据库路径)
  - [价格配置](#价格配置)
  - [Coding Plan 额度监控](#coding-plan-额度监控)
  - [全局快捷键](#全局快捷键)
  - [动态壁纸](#动态壁纸)
  - [Cursor 统计](#cursor-统计)
  - [Kimi Code 统计](#kimi-code-统计)
  - [凭证管理](#凭证管理)
  - [周额度对比与报表](#周额度对比与报表)
  - [多设备同步](#多设备同步)
- [🧮 计费规则](#-计费规则)
- [🔒 数据安全](#-数据安全)
- [📄 License](#-license)

---

## 📸 界面截图

<table>
  <tr>
    <td width="50%" align="center"><img src="doc/img/island-home.png" width="320" alt="灵动岛 · 展开主页"/><br/><b>灵动岛 · 展开主页</b> — 天气、额度环、今日 Token / 花费与启动器</td>
    <td width="50%" align="center"><img src="doc/img/island-collapsed.png" width="320" alt="灵动岛 · 收起额度环"/><br/><b>灵动岛 · 收起额度环</b> — 同心额度环 + 今日 Token / 预估花费</td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="doc/img/island-side-combo.png" width="320" alt="灵动岛 · 贴边竖排"/><br/><b>灵动岛 · 贴边竖排</b> — 左右贴边 48px 竖排，悬停 / 点击展开</td>
    <td width="50%" align="center"><img src="doc/img/dashboard-overview.png" width="320" alt="主窗口 · 用量总览"/><br/><b>主窗口 · 用量总览</b> — 跨服务 Token / 花费 / 趋势与活跃热力图</td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="doc/img/dashboard-logs.png" width="320" alt="主窗口 · 请求日志"/><br/><b>主窗口 · 请求日志</b> — 逐请求明细、Token 构成、缓存与花费</td>
    <td width="50%" align="center"><img src="doc/img/island-shot.png" width="320" alt="灵动岛 · 截图工作台"/><br/><b>灵动岛 · 截图工作台</b> — 区域 / 窗口 / 全屏 / 滚动、GIF 与最近截图</td>
  </tr>
</table>

---

## ✨ 功能特性

**🖥 核心体验**

- **纯图标菜单栏入口** — 常驻 macOS 顶部菜单栏，只显示应用图标；今日花费 / Token / 额度明细在点开的悬浮面板里看（后台仍每 30 秒采集一次，供灵动岛收起态使用）。
- **浮动统计面板** — 点击托盘图标唤出，支持 **今日 / 24h / 7天 / 30天 / 自定义** 时间范围切换。
- **🖥 主窗口 Dashboard** — 独立大窗形态，侧边栏分页管理：用量总览（跨服务 Token / 花费 / 趋势 / 活跃热力图）、请求日志、周额度对比与价格设置。
- **📜 请求日志** — 逐请求明细（时间、来源、模型、Token 构成、花费、耗时与速度），支持按来源 / 模型筛选与自动刷新。
- **原生体验** — macOS 使用 `popover` 毛玻璃材质 + 透明窗口；Windows/Linux 面板贴近任务栏展开。
- **自动刷新** — 面板数据每 30 秒自动拉取一次。
- **⌨️ 全局快捷键** — 默认 `alt+shift+z` 唤起 / 隐藏面板，可在设置中自定义或停用。
- **🎨 动态壁纸** — 一键把动态视频壁纸注入 ZCode 桌面应用，作为对话背景；安装前自动备份原版、可随时还原。ZCode 升级后壁纸会失效，需重新安装；macOS 上注入后 ZCode 内置更新将不可用（还原也无法恢复），需前往官网重新下载。
- **🖥 会话 Token 悬浮窗** — 免注入的桌面悬浮窗：按 agent 分组（ZCode / Claude / Codex / Kimi Code / DeepSeek Harness / OpenCode / MiniMax Code / Cursor）实时展示各会话累计 Token（输入 / 输出 / 缓存 / 请求数）、流式生成速度（t/s 与首字延迟）与实时状态点（有运行中信号的来源显示生成中 / 空闲，其余为中性灰点），底部按「来源 × 模型」给出窗口速度行（真生成窗口口径不带 ≈，整请求耗时口径带 ≈）。活跃窗口内无会话的 agent 回退展示「今日最近会话」并淡显标注，组头仍为该 agent 今日合计。支持拖拽边缘 / 四角自由调整大小（尺寸与位置自动记忆），标题栏内置设置面板（字体大小 / 窗口透明度）与一键关闭；语言、主题跟随主面板。在「皮肤」页开启。
- **🫧 灵动岛 HUD（新增）** — 液态毛玻璃胶囊，自带屏幕交互、液态轮廓和主题色，运行于 **Tauri 2 + React**。透明画布 780×632（面板 640），支持上 / 下 / 左 / 右四边吸附（bottom 时导航在面板底部）；悬停 120ms / 离开 320ms 可配、单击延迟展开 + 600ms pin、双击切长关、展开方式 hover/always/never；收起态四视图（额度环 54 / 时钟 34 / 特效眼 34 / 音乐 36，rings 每 agent 单环 + 5h 百分比；滚轮切换，宽度按内容公式自适应）+ 消息 / 音量 / 股票 activity（40）+ 彩色未读角标 + 30s 自动轮换（clock↔pet），音乐播放自动切视图、暂停 8s 回原视图、律动条读真实音频峰值；主题 auto/light/dark/rouge/sky（auto 按桌面亮度 0.64/0.42 + 3s 滞回）；主页额度卡 3 列 / 每页 3 张，余额卡独立全宽一行，四动作单行；按住胶囊或展开面板的导航空白区拖动可拉出液桥，离边超过 64 逻辑像素后断开并留下回缩的残滴，松手向加权最近边回弹吸附；消息页磁贴化（84px 模块磁贴、`+` 添加 / 右键移除 / 全部已读 / 清空、30 行历史），来源含 Windows toast 库、任务栏闪烁 `HSHELL_FLASH`、飞书 / 钉钉右下角浮窗 UIA，**Thunderbird mbox 未实现**；新消息还会在独立置顶小窗（`notify-popup`，透明、不抢焦点、空闲隐藏且尺寸紧贴卡片堆叠）里浮出 360×84 玻璃提示框：位置六选一（以岛所在屏工作区为基准、边距 16px，`center_*` 是贴上下沿 + 水平居中）、尺寸 70–160% 等比缩放、最多 5 条（超限秒删贴边最旧那条）、与岛端「惊讶 → 呼吸灯 + 活动卡」共用 1200ms 延迟（窗口内到达的合并成一批）、180ms 淡入、每条独立 3s、悬停暂停移出重新计满 3s、点击秒关并打开来源应用、到期 260ms 退场（朝贴边位移 10px + 缩到 86%）+ 其余条目 180ms 让位；可穿透（Windows `WS_EX_TRANSPARENT` + 低级鼠标钩子，右键菜单 / 滚轮事件 + 2s grace）与全屏隐藏、默认热键 `Ctrl+Alt+Shift+I`。设置仍在独立的 920×660「灵动岛设置」玻璃窗（草稿态 + 保存并应用，14 页：外观与交互 / 排序 / 全局热键 / 快捷操作 / 媒体与歌词 / 消息与邮件 / 股票 / 天气 / 翻译 / 实时字幕 / 剪贴板与启动器 / 系统与控制 / 高级 / 关于；支持取消、Ctrl+S、Esc 确认、恢复本页默认、导入导出与恢复出厂），岛内齿轮不再切页；配置以可手改的 `~/.agenthud/settings.json` 为权威文档（原子写、只写 patch 键），与运行时 `island.db` 双向同步。翻译可使用已配置的平台和模型，也可开启自定义接口。支持剪贴板翻译热键。实时字幕已上线（系统声音 / 麦克风 → Silero VAD → 日语 Parakeet 识别 → 流式中文翻译），IMAP 邮件、Clash、DSH 也已接线；设置窗只剩非 Windows 平台的差异项标「未接入」。数据链路与未实现项见 [doc/island-hud.md](doc/island-hud.md)。
- **📸 截图工作台** — 截图页支持区域/窗口/全屏/延时截图、滚动长截图（逐帧滚动并按行签名拼接）、标注器（矩形/椭圆/箭头/画笔/高亮/文字/序号/马赛克/模糊）、贴图窗口、本地 OCR（Windows.Media.Ocr）、本地二维码（`rqrr`）与 8 秒 GIF 录制。保存 PNG/JPG 到 `图片/AgentHUD Screenshots`，可自动复制/贴图；最近截图支持打开、重新标注、复制、贴图和二次确认删除。抓屏用 GDI/PrintWindow，PNG 原始字节走 raw IPC，不上传任何图片。
- **🐶 桌面宠物** — 内置智谱娘默认形象，支持 Petdex 自定义形象导入；七状态任务联动动画随 ZCode 任务状态实时切换；注入版（嵌入 ZCode 界面，可拖拽）与悬浮窗双形态按需选择，按屏幕比例提供尺寸档位，皮肤页统一管理。
- **🖼 皮肤中心** — 从 Agent 卡片进入 ZCode 皮肤设置，在「免注入」和「注入」标签间切换。前者管理会话悬浮窗和桌面宠物，后者管理动态壁纸和注入统计条。切到「注入」时才检测 ZCode 安装环境。

**🤖 多服务用量统计**

- **Coding Plan 额度监控** — 订阅用户可在面板顶部查看 **5 小时窗口**、**每周额度**与 **MCP 月度额度**的用量进度条，颜色随用量警示（绿→琥珀→红），并显示下次重置倒计时。凭证与接口端点**自动读取**本机 ZCode 客户端登录态（`~/.zcode/v2/config.json`），零配置。
- **🖥 Cursor 用量统计** — 自动读取本机 Cursor 应用的登录凭据，统计 Pro / Auto / API 套餐额度与 Token 花费明细，美元花费按汇率折算后并入汇总视图；旧版设置页手动填写的 Cookie 会**自动迁移**为凭证（老用户无感升级），支持添加多个 Cookie 实现多账号堆叠显示。
- **🟢 Codex 用量统计** — 解析本机 `~/.codex/sessions` 会话记录统计 Token 用量与花费；ChatGPT 订阅登录的机器上还可实时拉取 **5 小时 / 每周**额度进度条（API 中转模式自动隐藏额度块）。
- **🟠 Claude 用量统计** — 解析本机 `~/.claude/projects` 会话记录统计 Token 用量与花费（含子代理会话，按 message 去重防重复计数）；claude.ai 订阅登录的机器上实时拉取 **5 小时会话 / 每周**额度（第三方中转模式自动隐藏额度块）。订阅增强：**模型专属周额度窗口**（Opus / Sonnet 独立额度池）、**超额消费（extra usage）金额行**、凭证失效时给出明确报错并引导重新授权、套餐名识别（Max 5x / Max 20x），支持手动粘贴 `sk-ant-oat` Token 添加多账号（「其他账号」堆叠区）。
- **🖥️ Kimi Code 用量统计** — 解析本机 `~/.kimi-code/sessions` 会话记录（`wire.jsonl`）统计 Token 用量、花费与 **Token 输出速度**；已登录 Kimi Code CLI 的机器上自动探测本地凭据（OAuth 过期时后台自动续期，无需配置），实时拉取订阅额度：**5 小时滚动窗口 / 周期额度**进度条与重置倒计时、加油包余额、官方会员档位名；面板底部「其他账号」区支持 **OAuth 网页登录**（设备码流程，无需安装 CLI）或手动粘贴 API Key / OAuth 令牌，多账号堆叠显示（区域分中国站 / 国际站）。
- **🟢 MiniMax Code 用量统计** — 解析本机 MiniMax Code 的本地数据（`~/.minimax`）统计 Token 用量与花费；同一页面顶部展示 MiniMax Coding Plan 订阅额度（**5 小时 / 周**双窗口进度条与重置倒计时），额度由面板底部手动添加的 `sk-cp-` API Key 查询（没装 MiniMax Code、把订阅用在别的 agent 里也能查；未配置时只展示本地用量，不占位空标题）。
- **🐋 DeepSeek Harness 用量统计** — 解析本机 `~/.dsh` 会话事件日志统计 Token 用量、花费与**真生成速度（含 TTFT）**；面板底部「DeepSeek 平台余额」区可手动添加 **DeepSeek 开放平台 API Key**，实时展示账户余额与赠送 / 充值拆分（DSH 自身按量计费，没有订阅额度窗口）。
- **🔑 通用凭证管理** — 各 Agent 面板页内置凭证入口（设置页不提供凭证配置）：每个服务可添加**多个凭证**（多账号 / 多订阅堆叠显示），支持备注（区分订阅等级）、编辑与删除，部分服务支持选择 **region**（中国站 / 国际站）。凭证明文保存在本地 `~/.agenthud/credentials/`（目录权限 700、文件 600，仅存本机）。详见[凭证管理](#凭证管理)。
- **🧩 新增 10 个订阅 / 额度服务** — 凭证驱动，默认隐藏，添加凭证或启用后显示，按凭证类型分组：
  - **API Key 型**（服务控制台创建 Key 后粘贴）：MiniMax（5h + 周双窗口）、通义灵码 Coding Plan（5h / 周 / 月三窗口）
  - **手动 Cookie 型**（浏览器 F12 复制 Cookie 粘贴）：Qoder（大模型积分）、LongCat 美团（Token 配额 + 加油包）、小米 MiMo（余额 + 积分）、百炼 Token 包（5h / 7 天窗口，Team / Personal 双形态）
  - **手动 Token 型**（控制台获取 Token 后粘贴）：StepFun 阶跃星辰（速率 / 积分双套餐形态，Oasis-Token）
  - **本地读取型**（零凭证即可用，面板底部也有 API Key 录入区）：Gemini（读取 Gemini CLI 登录态，自动刷新 token）、Grok（读取 grok CLI 登录态，支持多 token）、OpenCode Go（本地 SQLite 用量估算，或手动 API Key 直连官方用量接口）、MiniMax Code（本地 `~/.minimax` 用量，或手动 `sk-cp-` Coding Plan Key 查套餐额度）
- **🫘 火山引擎（Volcengine 火山方舟）** — 已预留入口，额度查询即将上线。
- **🧭 多服务汇总视图** — 「汇总 / Z.ai / Codex / Claude / Cursor / Kimi Code」标签切换：多服务合计花费与 Token、订阅额度卡片、分时趋势图与模型排行。
- **⚡ 速度与首字延迟** — 基于调用耗时统计**平均输出速度（tok/s）**与**首字延迟（TTFT）**，含噪声过滤口径（整块下发识别、计时异常剔除）。ZCode / Claude 面板可用；Kimi Code 面板可用 TPS（由请求耗时推算的输出速度口径、无 TTFT，首字延迟与 Claude 一样隐藏）；Codex / Cursor 数据源无耗时字段，自动隐藏。平均速度统一按「首 Token → 完成」的真实生成区间加权计算（带 ≈ 的为含等待时间的请求近似值）；注入 ZCode 界面的皮肤注入版同样在每轮 / 会话条展示「均 / 快 / 慢」聚合与模型分组速度行，与悬浮窗口径一致。
- **🏎 模型速度排行** — 统计面板「速度」标签页按模型比较流式输出表现：平均速度与「慢 / 平均 / 快」分位（p10/p50/p90）、首字延迟、输入 / 输出 / 耗时明细、请求数与成功率，支持今日 / 7 天切换与 30 秒自动刷新，并区分展示真实「速度样本」数（与总请求数区分）。
- **🎯 当前模型** — 各 Agent 面板显示「当前模型」（口径：最近一次调用使用的模型 + 相对时间），汇总页各服务分组同步展示。

**💰 价格与计费**

- **价格配置** — 为每个模型设置「输入 / 输出 / 缓存读」三项**美元**单价（每百万 Token），配置持久化到 `~/.agenthud/pricing.json`，人民币花费按当前汇率自动折算；支持一键「检查价格更新」，与内置参考表离线对比（定价数据源自 [cc-switch](https://github.com/farion1231/cc-switch) 开源项目，不联网）。
- **缓存感知计费** — `input_tokens` 已包含缓存读部分，计费时缓存读按缓存价单独计算，非缓存输入按输入价计算，避免重复计费。
- **💱 汇率自动更新** — USD→CNY 汇率默认每日自动联网更新（也可改为手动填写），用于各服务的美元花费折算与人民币参考价换算。

**📊 数据与报表**

- **Token 明细** — 输入、输出、缓存读、缓存写、推理 Token 分类统计，并按占比可视化。
- **按模型分组** — 列出每个模型的请求数、Token、花费；未配置价格的模型会标记 ⚠ 提示。
- **📈 周额度对比** — 基于本地额度快照（90 天滚动保留）对比每个重置周期的额度用量，支持跨设备合并。
- **📝 日报 / 周报** — 一键生成 Markdown 日报（今日）/ 周报（近 7 天）并保存到本地。

**🔄 同步与更新**

- **🔄 多设备同步** — 自托管同步服务（`server/`），让公司 / 家里等多台电脑汇总查看全量用量。明细增量上传 + `(device, rowid)` 去重，支持**设备筛选**（全部 / 本机 / 指定设备）和**数据清理**（按设备 / 按时间 / 全清 + 可配置自动定时清理）。已上传的来源（ZCode / Codex / Claude / Kimi Code / DeepSeek Harness / OpenCode / MiniMax Code）在汇总页、对比页、报告页都会按同一设备筛选口径合并本机与其它设备的用量；其它设备在用而本机没装对应 CLI 时，也会自动显示该来源的卡片与页签。详见 [server/README.md](./server/README.md)。
- **🏷️ 桌面端统一维护模型价格** — 桌面端保存的价格与汇率随同步下发，多台桌面按模型合并收敛到同一张表，iOS 端只读展示，无需在手机上逐项录入。
- **⬆️ 应用内自动更新** — 设置 →「关于与更新」检查 / 下载 / 静默安装新版本，更新源 **GitHub / Gitee 双仓库自动降级**，更新包签名校验；启动静默检查，有新版时设置入口亮红点。

---

## 🧱 技术栈

| 层 | 技术 |
| --- | --- |
| 桌面框架 | [Tauri 2](https://tauri.app/)（Rust 后端 + WebView 前端） |
| 前端 | React 19 + TypeScript + Vite 7 |
| 样式 | Tailwind CSS v4（`@tailwindcss/vite`） |
| 数据库 | SQLite（`rusqlite`，只读访问 ZCode / OpenCode 等本地数据库） |
| macOS 原生 | `objc2` / `objc2-app-kit`（毛玻璃透明度调优、Accessory 模式隐藏 Dock） |

---

## 📁 项目结构

```
AgentHUD/
├── src/                      # 前端（React）
│   ├── App.tsx               # 视图路由：统计 / 价格设置 / 设备同步 / 周额度对比 / 报表
│   ├── StatsPanel.tsx        # 统计面板（含设备筛选器 + 本地/远端数据合并）
│   ├── SummaryTab.tsx        # 汇总视图（多服务合计 / 趋势 / 模型排行）
│   ├── CursorPanel.tsx       # Cursor 视图（额度 + 用量统计）
│   ├── AgentUsagePanel.tsx   # 单 CLI Agent 通用用量面板（Codex / Claude 共用）
│   ├── CodexPanel.tsx        # Codex 视图（AgentUsagePanel 品牌皮肤）
│   ├── ClaudePanel.tsx       # Claude 视图（AgentUsagePanel 品牌皮肤）
│   ├── KimiPanel.tsx         # Kimi Code 视图（AgentUsagePanel 品牌皮肤）
│   ├── dashboard/SkinPage.tsx # 皮肤中心（Agent 卡片、免注入 / 注入标签）
│   ├── PricingPanel.tsx      # 价格配置面板
│   ├── SettingsPanel.tsx     # 设置页（透明度 / 语言 / 开机自启 / 数据来源 / 汇率 / 快捷键）
│   ├── QuotaPanel.tsx        # Coding Plan 额度监控
│   ├── ComparePanel.tsx      # 周额度对比
│   ├── ReportPanel.tsx       # 日报 / 周报（Markdown 导出）
│   ├── SyncPanel.tsx         # 设备同步设置面板（注册 / 数据管理）
│   ├── RangePicker.tsx       # 时间范围选择器
│   ├── session-hud-main.ts    # 会话 Token 悬浮窗入口（免注入独立页）
│   ├── island-main.tsx        # 灵动岛 HUD 入口（顶部毛玻璃胶囊）
│   ├── island/                # 灵动岛界面：外壳 / 页面 / 收起态四视图 / 小形象 / 截图页 / 拖拽 / CSS
│   ├── island-settings-main.tsx # 灵动岛设置独立窗口入口（920×660 透明圆角小窗）
│   ├── shot-main.tsx          # 截图框选 + 标注器入口
│   ├── shot/                  # 截图 API / 标注 canvas / 区域选择 / 样式 / mock
│   ├── pin-main.tsx           # 截图贴图窗口入口
│   ├── pin/                   # 贴图窗口（拖动/缩放/复制/保存）
│   ├── pet-main.ts            # 桌面宠物悬浮形态入口
│   ├── api.ts                # invoke 封装（调用 Rust 命令）
│   ├── types.ts              # 与 Rust 结构一一对应的 TS 类型
│   ├── format.ts             # Token / 金额 / 百分比格式化
│   └── main.tsx              # 入口
├── src-tauri/                # Rust 后端（客户端）
│   ├── src/
│   │   ├── lib.rs            # 应用入口、托盘、面板逻辑、Tauri 命令
│   │   ├── db.rs             # SQLite 只读查询（统计 / 模型列表 / 增量查询）
│   │   ├── pricing.rs        # 价格配置读写 + 内置参考表差异检查
│   │   ├── quota.rs          # Coding Plan 额度查询（自动读取 ZCode 客户端凭证；5 小时 / 每周 / MCP）
│   │   ├── quota_history.rs  # 额度快照历史（JSONL，90 天滚动保留）
│   │   ├── cursor.rs         # Cursor 用量统计（自动凭据 / Cookie / API）
│   │   ├── codex.rs          # Codex 用量统计（sessions 解析 + 实时订阅额度）
│   │   ├── claude.rs         # Claude 用量统计（projects 解析 + OAuth 实时额度）
│   │   ├── kimi.rs           # Kimi Code 用量统计（wire.jsonl 解析 + OAuth 内存续期额度）
│   │   ├── session_hud.rs     # 会话 Token 悬浮窗（配置 / 建关窗 / 缩放记忆）
│   │   ├── island/            # 灵动岛 HUD（窗口/拖拽吸附/内部配置 + 天气/股票/媒体/系统/剪贴板/通知/歌词/音频峰值/可穿透/截图）
│   │   ├── pets.rs            # 桌面宠物（内置形象 / Petdex 导入）
│   │   ├── agent_theme/       # ZCode 界面注入（动态壁纸 / 注入版速度聚合）
│   │   ├── shortcut.rs       # 全局快捷键配置
│   │   ├── sync.rs           # 多设备同步（配置 / 增量上传 / 远端查询 / 清理）
│   │   └── main.rs
│   ├── capabilities/         # Tauri 权限配置
│   └── tauri.conf.json       # 窗口 / 打包配置
├── server/                   # 自托管同步服务（Python + Flask）
│   ├── app.py                # Flask 应用 + 所有接口
│   ├── db.py                 # SQLite 操作（自动建库建表）
│   ├── auth.py               # 鉴权（master token / device token）
│   ├── config.py             # 配置（端口 / 数据目录）
│   └── README.md             # 部署文档
├── session-hud.html           # 会话 Token 悬浮窗页面
├── pet.html                   # 桌面宠物页面
├── index.html
└── vite.config.ts
```

---

## 📋 环境要求

1. **Node.js** ≥ 18（推荐 20+）及 npm
2. **Rust**（stable 工具链）—— 通过 [rustup](https://rustup.rs/) 安装
3. Tauri 2 的系统依赖：
   - **macOS**：Xcode Command Line Tools（`xcode-select --install`）
   - **Windows**：Microsoft Edge WebView2 + MSVC 构建工具
   - **Linux**：`webkit2gtk`、`libayatana-appindicator` 等（详见 [Tauri 文档](https://v2.tauri.app/start/prerequisites/)）

4. 至少一个受支持的 CLI Agent 已安装并已产生使用记录（如 **ZCode CLI**，数据库位于 `~/.zcode/cli/db/db.sqlite`；Codex / Claude / Cursor / Kimi Code 等来源可选）

---

## 🚀 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 开发模式（同时启动 Vite 与 Tauri 窗口，热重载）
npm run tauri dev
```

开发服务器运行在 `http://localhost:1420`，Tauri 会加载它并打开原生窗口。

---

## 📜 常用脚本

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 仅启动 Vite 前端开发服务器（浏览器调试，无 Tauri 原生能力） |
| `npm run tauri dev` | **开发模式**：启动前端 + Tauri 原生窗口，支持热重载 |
| `npm run build` | 类型检查 + 构建前端产物到 `dist/` |
| `npm run tauri build` | **打包**：生成可分发的安装包（`.app` / `.dmg` / `.msi` / `.AppImage`） |
| `npm run preview` | 本地预览已构建的前端产物 |

---

## 📦 打包发布

```bash
# 生成当前平台的安装包，输出在 src-tauri/target/release/bundle/
npm run tauri build
```

- **macOS**：`AgentHUD.app`、`.dmg`
- **Windows**：`.msi`、NSIS `.exe`
- **Linux**：`.deb`、`.AppImage`、`.rpm`

如需指定目标：

```bash
npm run tauri build -- --target aarch64-apple-darwin
```

### 🔄 应用内自动更新（双仓库）

应用内置自动更新：设置 →「关于与更新」检查新版本、下载并静默安装；启动时会静默检查一次，有新版本时设置入口按钮显示红点。更新源为 **GitHub / Gitee 双 endpoint**，依次自动降级，任一仓库可达即可完成更新。

**首次发版准备**（一次性）：

1. 生成更新签名密钥对（私钥丢失将**永远无法**再推送更新，务必备份到安全位置）：

   ```bash
   npx tauri signer generate -w ~/.tauri/zbar-updater.key
   ```

2. 公钥（`~/.tauri/zbar-updater.key.pub` 内容）写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`（本项目已配置）。
3. 在仓库 **Settings → Secrets and variables → Actions** 添加 Secrets：
   - `TAURI_SIGNING_PRIVATE_KEY`：私钥文件 `~/.tauri/zbar-updater.key` 的**完整内容**
   - `GITEE_TOKEN`（可选）：Gitee 私人令牌（设置 → 私人令牌，勾选 projects）；缺失时自动跳过 Gitee 更新源，仅发布 GitHub 源

**发布新版本**（GitHub Actions 云端构建双平台，本地无需任何工具链）：

```bash
# 版本号已在 package.json / src-tauri/tauri.conf.json / src-tauri/Cargo.toml 三处同步并提交后：
git tag v0.2.0
git push origin v0.2.0
```

流水线（`.github/workflows/release.yml`）自动完成：三平台并行签名构建（Windows x64 / macOS Apple Silicon / macOS Intel，产物带 `.sig`）→ 生成两份 `latest.json`（安装包下载地址分别指向 GitHub / Gitee 各自仓库）→ 创建 GitHub Release（tag `v{版本}`，自动标记 latest）→ 重建 Gitee 固定 tag `latest` 的 Release（作为更新元数据源）。Gitee 源上传失败或未配置 token 时，在 Actions 页面重跑 `release` job 即可单独补发。

> macOS 安装包未做开发者证书签名与公证，首次打开需右键安装包 →「打开」，或在系统设置中允许。

---

## ⚙️ 配置说明

### 数据目录

AgentHUD 的全部本地数据（价格配置、凭证、账号快照、宠物库等）保存在 **`~/.agenthud/`**。更名前版本的数据目录为 `~/.zbar/`——新版本首次启动会自动把 `~/.zbar` 无感迁移到 `~/.agenthud`（失败时继续使用旧目录、下次启动自动重试），无需手动搬移。

### 数据库路径

AgentHUD 以 **只读** 方式访问 ZCode 的 SQLite 数据库，不会干扰 ZCode 的写入。

定位优先级：

1. 环境变量 **`ZBAR_DB`**（指向自定义的 `.sqlite` 文件）
2. 默认路径：**`~/.zcode/cli/db/db.sqlite`**

### 价格配置

通过面板内的「价格设置」可视化编辑，或直接编辑文件：

**路径：`~/.agenthud/pricing.json`**（只存美元价；人民币花费按当前汇率自动折算，无需单独维护）

```json
{
  "usd": {
    "glm-4.6": { "input": 0.6, "output": 2.2, "cache_read": 0.11 }
  }
}
```

- 单位：**每百万 Token** 的美元价格
- 三个字段：`input`（非缓存输入）、`output`（输出）、`cache_read`（缓存读）
- 只需填写需要计费的模型；未填的模型在面板中显示 `—` 并标记 ⚠
- 汇率在「设置 → 汇率」中统一配置（每日自动更新），人民币花费 = 美元花费 × 汇率

面板内支持一键「检查价格更新」：与内置参考表离线对比（不联网），内置表定价数据源自 [cc-switch](https://github.com/farion1231/cc-switch) 开源项目的成本定价模块（另补充了 Z.ai 特有模型），确认差异后合并进本地价格表；有新模型发布时在 `public/pricing-defaults.json` 中补充发布即可。

### Coding Plan 额度监控

订阅 GLM Coding Plan 的用户可在统计面板顶部查看 5 小时窗口、每周额度与 MCP 月度额度的实时用量。

**零配置**：凭证自动只读本机 ZCode 客户端的登录态——`~/.zcode/v2/config.json` 中内置 Coding Plan provider 的 apiKey（**只读，绝不写回**），接口端点按该 provider 的 baseURL 自动推断（`open.bigmodel.cn` / `api.z.ai`）。前提是本机 ZCode 客户端已登录 Coding Plan 订阅；未登录时面板显示登录引导，不影响其他功能。

额度数据通过 `GET /api/monitor/usage/quota/limit` 接口实时获取，每 30 秒自动刷新。

### 全局快捷键

默认 `alt+shift+z` 唤起 / 隐藏面板，可在「设置 → 全局快捷键」中修改或停用，配置持久化到 `~/.agenthud/shortcut.json`：

```json
{
  "enabled": true,
  "accelerator": "alt+shift+z"
}
```

### 动态壁纸

点击工具栏的 🎨 按钮即可打开「动态壁纸」，把动态视频注入 ZCode 桌面应用作为对话背景。安装前会自动备份原版资源，随时可一键还原。

注意事项：

- ZCode 升级后壁纸会失效，需要重新安装一次。
- macOS 上注入后，ZCode 自带的内置更新将不可用（还原也无法恢复），升级 ZCode 请前往官网重新下载。

### Cursor 统计

自动读取本机 Cursor 应用的本地登录凭据（需已安装并登录 Cursor），无需配置。

**汇率**（设置 → 汇率）：USD→CNY 默认每日自动联网更新，也可取消勾选后手动填写；各服务的美元花费按此汇率折算成人民币。配置保存在 `~/.agenthud/cursor.json`（仅存于本机）。

### Kimi Code 统计

解析本机 `~/.kimi-code/sessions` 会话记录（`wire.jsonl`）统计用量与速度，前置条件是已安装并登录 Kimi Code CLI 且产生过本地会话；订阅额度接口通过本地凭据自动拉取（OAuth 过期时后台自动续期，无需配置），也可在面板底部「其他账号」区手动添加凭证（OAuth 网页登录或 API Key）。

### 凭证管理

除自动读取本机登录态的服务（ZCode / Codex / Claude / Kimi Code / Cursor 等）外，其余订阅 / 额度服务通过**凭证**接入。凭证入口在各 Agent 面板页内（设置页不提供凭证配置）。

**Kimi 开放平台余额（月之暗面）** 已下架：其语义已被 Kimi Code 面板的凭证通道覆盖（同一件事不再在界面里出现两遍），已存在的凭证文件不会被删除，只是不再有界面入口。

**不装 CLI 也能看额度**：Kimi Code / MiniMax Code / OpenCode / DeepSeek Harness 四个面板底部各有一个手动 API Key 录入区（有凭证时自动展开）——把订阅用在别的 agent、本机没装对应官方 CLI 时，粘一个 Key 就能直连官方接口读订阅额度 / 账户余额。其中 OpenCode 与 MiniMax Code 另可在 tab 栏「＋添加服务」浮层直接录入（录完 tab 自动出现）；DeepSeek 平台余额的入口只在 DeepSeek Harness 面板内（该 tab 可在设置页手动开启，有 Key 后会自动保持显示）。

- **多凭证堆叠** — 每个服务可添加多个凭证（多账号 / 多订阅），面板中堆叠显示；支持备注（如区分订阅等级）、编辑与删除。
- **region 选择** — 部分服务支持选择中国站 / 国际站。
- **本地存储** — 每个服务一个 JSON 文件，明文保存在 `~/.agenthud/credentials/`（目录权限 700、文件 600），仅存本机、不参与多设备同步。

按凭证类型：

| 类型 | 获取方式 | 服务 |
| --- | --- | --- |
| API Key | 服务控制台创建 Key 后粘贴 | MiniMax（5h + 周双窗口）、通义灵码 Coding Plan（5h / 周 / 月三窗口）、OpenCode Go（5h / 周 / 月三窗口）、DeepSeek 平台余额、Kimi Code |
| Cookie | 浏览器 F12 复制 Cookie 粘贴 | Qoder（大模型积分）、LongCat 美团（Token 配额 + 加油包）、小米 MiMo（余额 + 积分）、百炼 Token 包（5h / 7 天窗口，Team / Personal 双形态） |
| Token | 控制台获取 Token 后粘贴 | StepFun 阶跃星辰（速率 / 积分双套餐形态，Oasis-Token）、Kimi Code（OAuth 令牌，也可用设备码网页登录） |

另有四个**本地读取型**服务零凭证即可使用：Gemini（读取 Gemini CLI 登录态，自动刷新 token）、Grok（读取 grok CLI 登录态，支持多 token）、OpenCode Go（本地 SQLite 用量估算）、MiniMax Code（本地 `~/.minimax` 用量与花费）。其中 OpenCode Go / MiniMax Code 以及 Kimi Code / DeepSeek Harness 同时支持手动录入 API Key（见上），按「本地数据 + 手动凭证」双源并列查询。

各类型凭证的具体获取步骤，以应用内添加凭证时的引导文案为准。

### 周额度对比与报表

- **周额度对比** — 以额度快照历史为数据源（`~/.agenthud/quota_history.jsonl`，append-only，90 天滚动保留），按重置周期对比额度用量，支持跨设备合并。
- **日报 / 周报** — 面板内一键生成 Markdown 报表（日报 = 今日，周报 = 近 7 天）并保存为 `.md` 文件。

### 多设备同步

多台电脑（公司 / 家里）汇总查看全量用量。通过自托管同步服务实现，数据存在你自己的服务器上。

**部署服务端**（Python + Flask，装个依赖直接跑）：

```bash
cd server
pip3 install -r requirements.txt   # 只需 Flask
python3 app.py                      # 启动后日志会打印 Master Token
```

详见 [server/README.md](./server/README.md)。

**客户端配置**：点击面板顶部 **⇅** 图标进入「设备同步」设置，填写服务器地址 + Master Token + 设备名称（如 `work` / `home`），点「连接并注册」。

注册成功后：

- **设备筛选器** — 统计面板顶部出现设备下拉，可选「全部（汇总）」「本机」或指定设备。
- **同步模式** — 手动（点「立即同步」）或自动（按间隔自动上传）。
- **数据管理** — 按设备 / 按时间 / 全部清空，可配置服务端自动定时清理。

配置保存在 **`~/.agenthud/sync.json`**（Master Token 不持久化，注册后即丢弃）：

```json
{
  "enabled": true,
  "mode": "auto",
  "interval_seconds": 60,
  "server_url": "http://192.168.1.100:3838",
  "device_id": "uuid-xxx",
  "device_name": "work",
  "device_token": "...",
  "last_uploaded_rowid": 12345
}
```

**同步原理**：各 Agent 的本地用量记录是只增不删的，客户端按 `rowid` 增量上传，服务端用 `(device_id, local_rowid)` 去重。查询时本机数据查本地、其他设备数据查远端，合并展示，避免重复计算。

---

## 🧮 计费规则

为避免重复计费，输入类 Token 拆分计算：

```
非缓存输入 = input_tokens - cache_read_tokens

花费 = 非缓存输入 × input价
     + output_tokens   × output价
     + cache_read      × cache_read价
        （单位：每百万 Token，结果以货币计）
```

面板与灵动岛收起态共用同一套 Rust 今日用量计算逻辑，保证数字一致。

---

## 🔒 数据安全

- 数据库连接使用 `SQLITE_OPEN_READ_ONLY`，**只读不写**，绝不影响各 Agent 本地数据。
- 价格配置仅保存在用户本地 `~/.agenthud/` 目录，不上传任何数据。
- **账号切换**会把 ZCode 登录态快照保存在 `~/.agenthud/accounts/`（目录权限 700、文件 600）用于一键切换，**仅存本机、不参与多设备同步**；本应用为非官方社区工具，与智谱 AI 官方无关。
- **服务凭证**保存在 `~/.agenthud/credentials/`（目录权限 700、文件 600），仅存本机、不参与多设备同步。
- **多设备同步**为可选功能，默认关闭。启用后仅同步模型名、Token 数量、时间戳，**不含代码和对话内容**。服务端自托管，数据存在你自己的服务器上。
- 面板失焦自动隐藏，窗口常驻不销毁，点击托盘即可重新唤出。

---

## 🌟 致谢
  
<a title="wisland-zus" target="_blank" href="https://cnb.cool/shiroki.live/wisland-zus">
    <img alt="提供了灵动岛交互UI与功能模块" src="https://img.shields.io/github/v/release/Misaka273/wisland?logo=github">
</a> ▶️ 提供了灵动岛交互UI与功能模块

<p></p>

<a title="electron-liquid-glass" target="_blank" href="https://github.com/Meridius-Labs/electron-liquid-glass">
    <img alt="提供了 liquid 效果的渲染代码，用于模拟 liquid 效果" src="https://img.shields.io/github/v/release/Meridius-Labs/electron-liquid-glass?logo=github">
</a> ▶️ 提供了 liquid 效果的渲染代码，用于模拟 liquid 效果


## 📄 License

[MIT License](./LICENSE) · Copyright © 2026 小轩
