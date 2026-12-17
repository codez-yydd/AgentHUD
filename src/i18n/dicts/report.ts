/**
 * 用量报告页词典：页内展示（ZCode 深色玻璃体系）、活跃度、热力图与趋势
 * 图表，以及导出 Markdown 与文件名（报告语言跟随 UI 语言，无独立选项）。
 */

export const report = {
  // ===== 页面框架 =====
  "report.title": "用量报告",
  "report.refresh": "刷新报告",
  // 时间范围选择复用共享 RangePicker（range.* 词典）
  "report.allDevices": "全部设备",
  "report.deviceUnavailable": "暂时无法读取所选设备的用量，请刷新重试或选择其他设备。",
  "report.unavailableDeviceOption": "所选设备（暂不可用）",
  "report.emptyTitle": "当前范围暂无用量",
  "report.emptyHint": "请确认 Agent 已开启，并在所选时间范围内产生过请求。",

  // ===== 分项加载提示（本地与远端解耦后分别提示慢在哪个环节） =====
  "report.loadingLocal": "正在加载本地数据…",
  "report.loadingRemote": "正在同步远端数据…",
  "report.cachedHint": "展示缓存数据，正在后台刷新…",

  // ===== Agent 筛选（胶囊分段，纯前端过滤不发请求；仅列出实际有数据的 agent） =====
  "report.filter.all": "全部",

  // ===== KPI 指标卡（数值上、标签下） =====
  "report.kpi.tokens": "总消耗 Token",
  "report.kpi.cost": "总花费",
  "report.kpi.requests": "总请求数",
  "report.kpi.activeDays": "活跃天数",

  // ===== 活跃度汇总条（五项；英文用短文案避免窄窗截断） =====
  "report.activity": "活跃度",
  "report.act.total": "累计 Token",
  // 活跃度首项（替代与 KPI 总消耗 Token 重复的累计 Token）：范围内总请求数 ÷ 范围日历天数
  "report.act.dailyRequests": "日均请求",
  "report.act.peakDay": "峰值 Token",
  // ⓘ 悬浮说明：峰值口径
  "report.act.peakTip": "范围内单日 Token 最高的一天",
  "report.act.dailyAvg": "日均 Token",
  "report.act.streakCurrent": "连续天数",
  "report.act.streakLongest": "最长连续",
  // 连续天数的单位后缀（zh "5天"、en "5d"）
  "report.act.daysUnit": "天",

  // ===== Token 活动热力图 =====
  "report.tokenActivity": "Token 活动",
  // 热力图列与数据覆盖当前报告范围（标题旁小字明示）
  "report.heat.window": "所选范围",
  "report.heat.daily": "每日",
  "report.heat.weekly": "每周",
  "report.heat.cum": "累计",
  "report.heat.empty": "暂无 Token 活动",
  "report.heat.less": "少",
  "report.heat.more": "多",
  // 悬浮提示两行：日期（+周范围 / 累计口径）/ token 与请求数
  "report.heat.tooltipWeek": "{date} 当周",
  "report.heat.tooltipCum": "截至 {date} 累计",
  "report.heat.tooltipLine": "{tokens} Token · {n} 次请求",

  // ===== 用量趋势柱状图 =====
  "report.trend.days7": "近 7 天",
  "report.trend.days30": "近 30 天",
  "report.trend.other": "其他",
  "report.trend.allHidden": "已隐藏全部系列，点击图例恢复",
  "report.trend.noDaily": "当前数据源不含按模型的每日明细，无法绘制分组柱状图。",

  // ===== 区块 =====
  "report.noTrend": "当前来源没有可绘制的趋势数据",
  "report.agentDist": "Agent 分布",

  // ===== 底部操作 =====
  "report.copy": "复制",
  "report.copied": "已复制到剪贴板 ✓",
  "report.savedOpened": "已保存并在文件夹打开 ✓",

  // ===== 数据说明 =====
  "report.noteCursorDaily":
    "Cursor 官方明细按日返回，小时趋势未混入 Cursor，Agent 汇总仍包含它。",

  // ===== 导出文件名 =====
  "report.file.custom": "用量报告-",

  // ===== 导出 Markdown 全文 =====
  "report.md.custom": "用量报告",
  "report.md.noData": "（暂无数据）",
  "report.md.summaryLine": "总花费 {cost}｜Token {tokens}｜请求 {requests} 次",
  "report.md.agentLine": "{label}：{cost}｜{tokens} Token｜{requests} 次请求",
  "report.md.top5": "模型 TOP5",
  "report.md.modelLine": "{agent} / {model}：{cost}｜{tokens} Token",
  "report.md.tokenPeak": "Token 峰值：{label}，{tokens} Token",
  "report.md.notes": "说明",
  "report.md.footer": "由 AgentHUD 自动生成 · {date}",

  // ===== 缓存命中率对比（仅主窗口本机本地来源） =====
  "report.cacheCompare.title": "缓存命中率对比",
  "report.cacheCompare.current": "本期",
  "report.cacheCompare.previous": "上期",
  "report.cacheCompare.localScope": "仅本机来源",
  "report.cacheCompare.localScopeRemote": "仅本机来源，不含其他设备",
  "report.cacheCompare.includesToday": "含今天，本期尚未结束",
  "report.cacheCompare.loading": "正在核对本机缓存数据…",
  "report.cacheCompare.loadError":
    "缓存命中率对比加载失败，不影响报告其他内容",
  "report.cacheCompare.empty":
    "当前来源与区间没有可用的缓存数据",
  "report.cacheCompare.deviceUnavailable":
    "选择「本机」可查看缓存命中率对比。",
  "report.cacheCompare.sample": "有效请求 {known}/{requests}",
  "report.cacheCompare.readLabel": "缓存读取",
  "report.cacheCompare.inputTotalLabel": "输入总量",
  "report.cacheCompare.tokenUnit": "Token",
  "report.cacheCompare.basisIncluded": "输入总量含缓存读取",
  "report.cacheCompare.basisSeparate":
    "输入总量含普通输入、缓存读取和写入",
  "report.cacheCompare.deltaDown": "下降 {delta} 个百分点",
  "report.cacheCompare.deltaUp": "上升 {delta} 个百分点",
  "report.cacheCompare.deltaFlat": "持平",
  "report.cacheCompare.deltaUnknown": "不可比较",
  "report.cacheCompare.status.comparable": "可比较",
  "report.cacheCompare.status.noCurrent": "本期没有有效请求",
  "report.cacheCompare.status.noPrevious": "上期没有有效请求",
  "report.cacheCompare.status.noData": "没有可用样本",
  "report.cacheCompare.status.insufficientHistory":
    "历史数据不足（最早记录 {date}）",
  "report.cacheCompare.status.missingFields":
    "旧数据缺少缓存信息，未计算命中率",
  "report.cacheCompare.status.invalidTokens":
    "缓存数据异常，未比较",
  "report.cacheCompare.status.zeroDenominator":
    "输入总量为 0，无法计算命中率",
  "report.cacheCompare.status.error": "读取失败",
  "report.cacheCompare.cursorUnavailable":
    "不可用：Cursor 只提供远端事件汇总，缺少完整且可靠的缓存写入数据",
  "report.cacheCompare.footnote":
    "命中率按每个来源的缓存读取量占输入总量计算。历史数据可能有缺失。仅展示统计，不推断变化原因。",

  // ===== 失败与重试（仅主窗口本机来源、当前期） =====
  "report.requestOutcomes.title": "失败与重试",
  "report.requestOutcomes.range": "本期 {range}",
  "report.requestOutcomes.rangeEmpty": "本期 —",
  "report.requestOutcomes.loading": "正在核对该本机来源的状态与重试记录…",
  "report.requestOutcomes.loadError":
    "失败与重试分析加载失败，不影响报告其他内容",
  "report.requestOutcomes.empty":
    "当前来源与区间没有可用的失败或重试记录",
  "report.requestOutcomes.deviceUnavailable":
    "选择「本机」可查看失败与重试记录。",
  "report.requestOutcomes.total": "总请求数",
  "report.requestOutcomes.failed": "失败",
  "report.requestOutcomes.cancelled": "取消",
  "report.requestOutcomes.retryRequests": "含重试请求数",
  "report.requestOutcomes.retryAttempts": "记录的重试次数",
  "report.requestOutcomes.related": "相关请求（去重）",
  "report.requestOutcomes.cost": "相关请求估算费用",
  "report.requestOutcomes.noData": "本期没有请求记录。",
  "report.requestOutcomes.readError": "状态与重试记录读取失败。",
  "report.requestOutcomes.unavailable":
    "当前数据未包含失败与重试汇总，无法判断状态或重试情况。",
  "report.requestOutcomes.missingStatus":
    "该来源未提供状态记录，失败和取消显示为 —。",
  "report.requestOutcomes.missingRetry":
    "该来源未提供重试记录，重试统计显示为 —。",
  "report.requestOutcomes.unknownStatus":
    "状态未知 {n} 行，未计入失败或取消。",
  "report.requestOutcomes.unknownRetry":
    "重试值缺失或异常 {n} 行，未计入重试。",
  "report.requestOutcomes.partialConfirmed":
    "只要确认失败、取消或发生过重试，就计入相关请求。* 表示统计不完整。",
  "report.requestOutcomes.noConfirmed":
    "没有任何记录确认失败、取消或重试，且部分记录无法确认，因此不显示为 0。",
  "report.requestOutcomes.sourceUnavailable":
    "该来源未提供状态和重试记录。",
  "report.requestOutcomes.costError":
    "费用暂时无法计价（计价查询失败）；状态与重试统计仍可参考。",
  "report.requestOutcomes.partialPricing":
    "部分相关请求缺价或 Token 数据不完整，费用仅含已计价部分。",
  "report.requestOutcomes.noPricing":
    "相关请求缺价或 Token 数据不完整，无法估算费用。",
  "report.requestOutcomes.cursorUnavailable":
    "不可用：Cursor 仅提供远端事件汇总，无法核对失败、取消与重试记录。",
  "report.requestOutcomes.footnote":
    "同一请求可能既重试又失败或取消。费用按当前价格和汇率估算，每条请求只算一次，无法单独算出重试多花了多少。",
  "report.requestOutcomes.pricedCoverage": "已计价 {priced}/{related} 条",
  // ===== 脱敏周报（固定近 7 天与此前 7 天，仅本机） =====
  "report.weekly.title": "脱敏周报",
  "report.weekly.entry": "脱敏周报",
  "report.weekly.openHint":
    "打开脱敏周报预览（固定近 7 天与此前 7 天，仅本机）",
  "report.weekly.previewTitle": "脱敏周报预览",
  "report.weekly.previewLabel": "Markdown 预览",
  "report.weekly.close": "关闭",
  "report.weekly.copy": "复制 Markdown",
  "report.weekly.save": "保存 .md",
  "report.weekly.copied": "已复制脱敏周报 Markdown",
  "report.weekly.copyError": "复制失败，请稍后重试",
  "report.weekly.saved": "已保存脱敏周报",
  "report.weekly.saveError": "保存失败，请稍后重试",
  "report.weekly.waiting": "正在等待本机报告刷新完成…",
  "report.weekly.loading": "正在读取近 7 天与此前 7 天的本机汇总…",
  "report.weekly.loadError": "脱敏周报加载失败，未生成预览。",
  "report.weekly.currentRange":
    "本期（近 7 个本地自然日，含今天，尚未结束）：{range}",
  "report.weekly.previousRange": "此前 7 天：{range}",
  "report.weekly.scopeLocal": "仅本机范围，不含其他设备",
  "report.weekly.scopeAgents": "当前可见 Agent：{agents}",
  "report.weekly.noLocalAgents": "无可用的本机来源",
  "report.weekly.cursorExcluded":
    "Cursor 不纳入：没有可核对的本机缓存与状态/重试记录。",
  "report.weekly.independent":
    "固定区间，独立于上方报告范围与设备筛选。",
  "report.weekly.privacy":
    "仅包含固定来源名、数字、日期与固定文案；不含账号、设备、路径、项目、模型、会话或错误原文。",
  "report.weekly.md.basis": "口径",
  "report.weekly.md.change": "变化",
  "report.weekly.md.currentLabel": "本期",
  "report.weekly.md.previousLabel": "此前 7 天",
  "report.weekly.md.outcomesTitle": "失败与重试（仅本期）",
  "report.weekly.md.outcomesCurrentOnly":
    "失败与重试只覆盖本期（近 7 天）；此前 7 天仅有缓存对比。",
  "report.weekly.md.readComparisonOmitted":
    "重复读取对比目前仅在“会话 → 任务时间线”按单个会话提供；没有可靠的周范围聚合，因此未纳入本周报，也未扫描会话日志。",
  "report.weekly.md.footer": "由 AgentHUD 在本地生成 · {date}",

};
