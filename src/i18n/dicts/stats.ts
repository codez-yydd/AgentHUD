/**
 * 统计域词典：统计面板（标签/工具栏/设备筛选）、Coding Plan 额度面板、
 * 各 Agent 用量面板（Codex / Claude / Cursor）的文案。
 */

export const stats = {
  // ===== 统计面板顶栏 =====
  "stats.tab.summary": "汇总",
  "stats.tab.speed": "速度",
  "stats.reports": "报表",
  "stats.syncOn": "设备同步",
  "stats.syncOff": "配置设备同步",
  "stats.settings": "设置",
  "stats.pin": "常驻置顶",
  "stats.unpin": "取消常驻",
  "stats.github": "GitHub 仓库",
  // 顶栏「更多」菜单（视图 / 布局 / 通用 三组）
  "stats.more": "更多",
  // 改版后的底栏更新胶囊与「更多」菜单：菜单头部版本行（有新版本时用
  // updateReadyShort 并以强调色显示，取不到版本号时 v 为「—」）、深色
  // 外观开关行
  "stats.newVersionShort": "新版本 {v}",
  "stats.updateReadyShort": "有新版本 {v}",
  "stats.appVersion": "版本 {v}",
  "stats.menuDark": "深色外观",
  // 底栏同步状态：未开启同步 = 只看本机库
  "stats.footLocal": "本地数据",
  "stats.footSynced": "已同步 {count} 台设备",
  // 底栏窄容器（英文窄窗 / 特大字号档）放不下整句时的短文案
  "stats.footSyncedShort": "已同步",
  // HUD 停靠条开关按钮（点击托盘图标弹出的悬浮面板顶部）
  "stats.hudBar": "灵动岛",
  "stats.hudBarOn": "灵动岛已开启（点击关闭）",
  "stats.hudBarOff": "灵动岛已关闭（点击开启）",
  "stats.priceSettings": "价格设置",
  // 底部「价格设置」按钮的 title/aria：窄窗二期减负后价格页移到主窗口
  "stats.priceSettingsHint": "价格设置（将在主窗口打开）",
  "stats.sourcesAria": "统计来源",

  // ===== 设备筛选 =====
  "stats.deviceFilter": "筛选设备",
  "stats.deviceAll": "全部",
  "stats.deviceLocal": "本机",
  "stats.deviceLocalName": "本机（{name}）",

  // ===== Coding Plan 额度面板 =====
  "quota.title": "Coding Plan 额度监控",
  "quota.configHint": "请在 ZCode 客户端登录 Coding Plan 订阅，登录后自动读取额度",
  "quota.refresh": "刷新额度",
  "quota.todayDelta": "↑今日 {pct}%",
  // 无多账号快照、仅 live 额度可用（或整体失败 / 加载中占位）时的账号条目标题
  "quota.currentAccount": "当前账号",
  "quota.quotaFail": "额度查询失败",
  "quota.weekShort": "周剩",
  "quota.hour5Short": "5h",
  // 悬浮面板改版：来源详情页额度卡（QuotaCard）与「其他账号」单行卡
  "quota.windowRemaining": "{name}剩余",
  "quota.extraUsedOf": "已用 {used} / {limit}",
  "quota.extraLimitOnly": "上限 {limit}",
  "stats.claudeMonthlySpend": "月度预算",
  "stats.codexSample": "采样 {time}",
  "stats.codexLocalSample": "本机日志 {time}",
  "stats.codexLocalOnly": "本机日志",
  "stats.codexFallback": "实时查询失败 · 本机日志 {time}",
  "stats.codexFallbackUnknown": "实时查询失败，显示本机会话记录，采样时间未知。",
  "stats.subscriptionNoLogs": "本机还没有 {name} 会话日志",
  "stats.subscriptionNoLogsHint": "订阅额度可以单独查看。首次使用 {name} 后刷新，即可查看本机用量。",
  "quota.extraUsedOnly": "已用 {used}",
  "quota.expand": "展开",
  "quota.collapse": "收起",

  // ===== Agent 用量面板（Codex / Claude / Cursor 共用结构）=====
  "stats.rateLimits": "额度",
  "stats.noDataFor": "未获取到 {name} 数据",
  "stats.codexNotFound": "未检测到 Codex",
  "stats.codexNotFoundHint":
    "请安装并使用 OpenAI Codex CLI 产生本地会话记录\n（~/.codex/sessions）后再查看",
  "stats.claudeNotFound": "未检测到 Claude Code",
  "stats.claudeNotFoundHint":
    "请安装并使用 Anthropic Claude Code 产生本地会话记录\n（~/.claude/projects）后再查看",
  "stats.geminiQuota": "Gemini 官方额度",
  "stats.geminiEmpty": "暂无 Gemini CLI 本机用量",
  "stats.geminiHint": "在 Gemini CLI 中完成一次任务，确认已开启会话记录。",
  "stats.copilotQuota.title": "Copilot 订阅额度",
  "stats.copilotQuota.query": "查询额度",
  "stats.copilotQuota.refresh": "刷新额度",
  "stats.copilotQuota.loading": "正在查询…",
  "stats.copilotQuota.intro": "通过本机已登录的 Copilot CLI 查询，无需本地会话记录。",
  "stats.copilotQuota.free": "免费版",
  "stats.copilotQuota.individual": "个人版",
  "stats.copilotQuota.pro": "Pro",
  "stats.copilotQuota.proPlus": "Pro+",
  "stats.copilotQuota.max": "Max",
  "stats.copilotQuota.student": "学生版",
  "stats.copilotQuota.business": "Business",
  "stats.copilotQuota.enterprise": "Enterprise",
  "stats.copilotQuota.usageBased": "按量计费。此处显示请求额度，AI 积分余额请在 GitHub 核对。",
  "stats.copilotQuota.credits": "本期 AI 积分",
  "stats.copilotQuota.creditSource": "积分用量来自 CLI 账号快照，可能有延迟。",
  "stats.copilotQuota.openUsage": "在 GitHub.com 核对用量",
  "stats.copilotQuota.browserAccount": "请确认浏览器和 Copilot CLI 登录的是同一账号。",
  "stats.copilotQuota.noRequestCap": "未设个人请求上限",
  "stats.copilotQuota.seat": "仅显示当前账号额度，组织共享预算请向管理员确认。",
  "stats.copilotQuota.scope": "单独查询，仅在本页显示，不计入整体余量和历史趋势。",
  "stats.copilotQuota.left": "剩余 {pct}%",
  "stats.copilotQuota.account": "本机 CLI 账号",
  "stats.copilotQuota.sample": "查询于 {time}",
  "stats.copilotQuota.note": "切换账号后请刷新额度。",
  "stats.copilotQuota.verifying": "正在核对本机 Copilot 账号…",
  "stats.copilotQuota.recheck": "无法确认当前账号与上次查询一致，已隐藏旧额度。请重新查询。",
  "stats.copilotQuota.premium_interactions": "高级请求",
  "stats.copilotQuota.chat": "聊天",
  "stats.copilotQuota.completions": "代码补全",
  "stats.copilotQuota.unlimited": "不限量",
  "stats.copilotQuota.used": "已用 {n}",
  "stats.copilotQuota.overage": "超额 {n}",
  "stats.copilotQuota.canContinue": "仍可使用",
  "stats.copilotQuota.paused": "已暂停使用",
  "stats.copilotQuota.overageOn": "允许超额请求",
  "stats.copilotQuota.overageOff": "不允许超额请求",
  "stats.copilotQuota.reset": "重置于 {time}",
  "stats.copilotQuota.notInstalled": "未找到 Copilot CLI。请安装后重启 AgentHUD，或用 COPILOT_CLI_PATH 指定可执行文件的绝对路径。",
  "stats.copilotQuota.startFailed": "无法启动 Copilot CLI，请检查安装路径和执行权限。",
  "stats.copilotQuota.signIn": "请在终端运行 copilot login 登录，再查询额度。",
  "stats.copilotQuota.unsupported": "当前 Copilot CLI 不支持此查询，请更新后重试。",
  "stats.copilotQuota.changed": "查询时账号发生变化，请重新查询。",
  "stats.copilotQuota.timeout": "查询超时，请检查网络后重试。",
  "stats.copilotQuota.busy": "已有查询正在进行，请稍后重试。",
  "stats.copilotQuota.unavailable": "暂时无法获取此账号的额度，请稍后重试。",
  "stats.copilotEmpty": "暂无 Copilot CLI 用量",
  "stats.copilotHint": "请在 GitHub Copilot CLI 中完成一次任务。旧版可能要退出会话后才会写入统计。",
  "stats.dshNotFound": "未找到 DSH 会话数据",
  "stats.dshNotFoundHint":
    "请确认 DeepSeek Harness 已安装并使用过；数据读取自 ~/.dsh 会话目录。",
  // OpenCode 面板：本地用量（opencode.db 导入库）+ Go 套餐额度板块
  "stats.opencodeQuota": "Go 套餐额度",
  "stats.opencodeNotFound": "未找到 OpenCode 会话数据",
  "stats.opencodeNotFoundHint":
    "请确认 OpenCode 已安装并使用过；数据读取自本地库\n（~/.local/share/opencode/opencode.db）。",
  // MiniMax Code 面板：本地用量（~/.minimax 本地库）+ 套餐额度板块
  "stats.minimaxQuota": "套餐额度",
  "stats.minimaxcodeNotFound": "未找到 MiniMax Code 会话数据",
  "stats.minimaxcodeNotFoundHint":
    "请确认 MiniMax Code 已安装并使用过；数据读取自本地库\n（~/.minimax）。",
  // Claude 订阅额度增量窗口（API 返回该窗口才有值，缺省不渲染）
  "stats.claudeOpusWeekly": "Opus 周额度",
  "stats.claudeSonnetWeekly": "Sonnet 周额度",
  "stats.claudeExtraUsage": "超额消费",
  "stats.claudeOtherAccounts": "其他账号",
  "stats.cursorOtherAccounts": "其他账号",
  "stats.kimiOtherAccounts": "其他账号",
  // OpenCode / MiniMax Code 底部的手动 API Key 管理区（ProviderAccountsSection）：
  // 额度卡由各面板顶部额度块渲染，本区只放凭证管理，故沿用「其他账号」口径
  "stats.opencodeOtherAccounts": "其他账号",
  "stats.minimaxOtherAccounts": "其他账号",
  // DeepSeek Harness 底部：手动 DeepSeek 开放平台 API Key → 账户余额。
  // 底部凭证区标题用「其他账号」（stats.dshOtherAccounts），与页顶「平台余额」
  // 板块（stats.dshPlatformBalance，仍在用）区分开，不再两处同名
  "stats.dshPlatformBalance": "DeepSeek 平台余额",
  "stats.dshOtherAccounts": "其他账号",
  // Z.ai 页底部的手动 API Key 管理区：除 ZCode 登录态卡外，手动凭证额度卡
  // 只在该区渲染（renderQuotaCards），对齐 kimi/dsh 口径
  "stats.zaiOtherAccounts": "其他账号",
  "stats.kimiNotFound": "未检测到 Kimi Code",
  "stats.kimiNotFoundHint":
    "请安装并使用 Kimi Code CLI 产生本地会话记录\n（~/.kimi-code/sessions）后再查看",
  "stats.boosterBalance": "加油包余额",
  "stats.boosterMonthlyUsed": "本月已用 ¥{amount}",
  "stats.codex30d": "30 天",
  "stats.kimiMonthlyQuota": "月总额度",
  "stats.kimiMonthlyExhausted": "月总额度已用完。即使短周期仍有余量，当前套餐也可能暂时无法使用。",

  // ===== Cursor 面板 =====
  "cursor.notLoggedIn": "未检测到 Cursor 登录",
  "cursor.loginHint": "请在 Cursor 应用中登录，登录后自动读取本地用量",
  "cursor.unknown": "未知",
  "cursor.planTotal": "套餐总额度",
  "cursor.planQuota": "套餐额度",
  "cursor.sharedWeekly": "共享周额度",
  "cursor.sharedWeeklyWithGrok": "与 Grok 共用",
  "cursor.sharedWeeklyRemaining": "共享周额度剩余",
  "cursor.sharedWeeklyNote": "此周额度与 Grok 共用。",
  "cursor.sharedWeeklyUnavailable": "与 Grok 共用的周额度已过期或暂不可用，请刷新后重试。",
  // 额度卡卡头主行文案（QuotaCardRow.headLabel）：英文窗口名直接拼「剩余」
  // 会挤成「Auto剩余」，改带空格的专用文案（英文是「X left」语序）
  "cursor.autoRemaining": "Auto 剩余",
  "cursor.apiRemaining": "API 剩余",
  "cursor.noQuotaData": "暂无额度数据",
  "cursor.onDemand": "按需用量",
  "cursor.budgets": "消费预算与共享额度",
  "cursor.personalBudget": "个人消费限额",
  "cursor.teamPool": "团队共享额度",
  "cursor.teamPoolNote": "团队共享额度由团队成员共同使用，与个人限额分开显示。",
  "cursor.budgetUsed": "已用 {amount}",
  "cursor.budgetLimit": "上限 {amount}",
  "cursor.budgetRemaining": "剩余 {amount}",
  "cursor.planDisabled": "个人套餐额度已停用",
  "cursor.cycle": "周期 {date}",
  "cursor.resetDate": "重置 {date}",
  "cursor.tokenSpend": "Token 花费",
  "cursor.selectedRange": "所选时间范围",
  "cursor.byModel": "按模型",
  "cursor.eventsFailed": "Token 明细拉取失败：{msg}",
  "cursor.eventsIncomplete": "Cursor 用量明细不完整，统计仅包含已读取的记录。",
  "cursor.noEvents": "所选时间范围内暂无 Token 使用明细",
};

// ===== 模型速度统计面板（ModelSpeedPanel，"速度"tab）=====
// V5 行块骨架 + 明细平铺：常态每行 = 模型名 + 速度值 + 相对速度条 + 3 行 ×
// 2 列明细网格（速度/首字/耗时/输入/输出/请求，全部数值直接可见、无需悬停
// 依赖）。明细格 = 11px 灰标签 + 12px 黑值，统计口径直接写进值串。速度分位
// 在 UI 中使用“慢 / 平均 / 快”直白标签（p50 是中位数、非总体加权均速；
// 文案按用户习惯用“平均”）。键集与 en 保持
// 一致（satisfies 约束）。
export const speed = {
  "speed.subtitle": "按平均速度比较模型的流式输出表现",
  // 数据口径切换（本机 / 全部设备，scope 参数）
  "speed.scopeLocal": "本机",
  "speed.scopeAll": "全部",
  "speed.scopeLabel": "数据范围",
  "speed.scopeAllTitle": "全部设备：并入其他设备同步的明细，保留来源设备的速度口径；旧记录按请求均速展示",
  // 全部设备口径下远端拉取失败的弱提示（本机数据照常）
  "speed.remoteUnavailable": "远端数据不可用，当前仅显示本机",
  "speed.fastest": "最快平均速度",
  "speed.fastestHint": "当前范围内",
  "speed.autoRefresh": "每 30 秒自动更新",
  // 30 秒静默刷新失败时顶部卡底行的弱提示（成功后恢复「每 30 秒自动更新」）
  "speed.autoRefreshFailed": "自动刷新失败",
  "speed.overviewModels": "模型",
  "speed.overviewRequests": "请求",
  "speed.overviewMean": "平均速度",
  // 均值格 title：全部设备口径下各分组的 P50 可能混合精确（generation）
  // 与近似（request_average）两种口径，简单平均无单一口径归属，故只加
  // 说明不加 ≈ 前缀
  "speed.overviewMeanHint": "各组 P50 的简单平均：优先使用流式速度组，无流式组时使用请求平均组；不是整体吞吐量",
  "speed.overviewSuccess": "成功率",
  "speed.ranking": "模型排行",
  "speed.modelCount": "{n} 个模型",
  "speed.speedSamples": "速度样本 {n}",
  "speed.samplesNone": "暂无速度样本",
  // 近似速度口径提示（speedQuality = request_average 时挂在数值 title 上：
  // 导入库缺事件时刻，按请求总耗时折算）
  "speed.approxHint": "请求平均速度：缺少可信流式时间，按输出 Token ÷ 请求总耗时计算（含首字等待）；有流式样本时仅统计流式样本",
  "speed.streamHint": "客户端流式观测速度：输出 Token ÷ 首个非空输出至请求完成耗时，输出含正文、思考及工具参数；受分块和供应商缓冲影响，不代表服务端解码速度",
  // 未知来源兜底标签（后端新增来源未及更新 SOURCE_META 时显示）
  "speed.sourceUnknown": "未知来源",
  "speed.relativeSpeed": "相对最快模型 {pct}%",
  "speed.relativeLabel": "相对最快模型",
  "speed.averagePeak": "平均 {avg} · 峰值 {max}",
  "speed.averageSlower": "平均 {avg} · 较慢 {slow}",
  "speed.requestSummary": "{n} 次 · 成功率 {pct}",
  "speed.p10": "慢",
  "speed.p50": "平均",
  "speed.p90": "快",
  "speed.ttft": "首字",
  "speed.latency": "耗时",
  "speed.inputShort": "输入",
  "speed.outputShort": "输出",
  "speed.latencyShort": "耗时",
  "speed.samplesShort": "请求",
  "speed.waitingData": "等待本地请求数据",
  "speed.live": "实时",
  "speed.loadFailed": "速度数据加载失败",
  "speed.retry": "重试",
  "speed.empty": "所选时间范围内暂无模型请求",
  "speed.emptyHint": "在 ZCode、Codex、Claude 等 Agent 中发起对话后自动统计",
  "speed.fail": "模型速度统计查询失败：{msg}",
  // 数据截至标识（每次查询成功后更新，Ns 随时间自走）；行内用短文案
  //（300 宽下与左侧「每 30 秒自动更新」放不下一行），完整句进悬浮提示
  "speed.updatedAt": "数据截至 {time} · {ago}s 前",
  "speed.updatedShort": "{time} · {ago}s 前",
  // 模型行成功率低于 95% 的琥珀色小圆点说明（圆点本体放不下文字）
  "speed.lowSuccessTip": "成功率低于 95%",
  "speed.updatedHint": "最近一次查询成功时刻；每 30 秒自动刷新",
  "speed.refresh": "立即刷新",
};
