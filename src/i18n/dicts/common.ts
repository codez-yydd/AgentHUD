/**
 * 通用词典：跨页面复用的基础文案（加载、保存、剩余、Token 构成等）与时间范围预设。
 */

export const common = {
  // 基础状态
  "common.loading": "加载中…",
  "common.loadingUsage": "加载{name}用量…",
  "common.retryingUsage": "正在重试远端用量查询（{name}）…",
  "common.failedUsage": "{name} 的远端用量查询失败，合计可能偏低。请刷新后再对账。",
  "common.retryFailedUsage": "重试失败来源",
  "common.retryIncompleteUsage": "重新核对用量",
  "common.usagePendingIncomplete": "{names} 的本机待上传用量未能完整核对，已保留确认的云端用量。",
  "common.usageExportIncomplete": "{names} 的跨设备用量不完整，合计可能偏低。",
  "common.retryUsageSource": "重试 {name}",
  "common.retry": "重试",
  "common.retryInProgress": "重试中…",
  "common.retryProgress": "重试进度 {done}/{total}",
  "common.retryFinished": "重试完成（{total}）",
  "common.retryRecovered": "已恢复 {names}",
  "common.retryIncomplete": "数据仍不完整 {names}",
  "common.retryStillFailed": "仍失败 {names}",
  "common.dismissRetry": "关闭重试结果",
  "common.retryReadyUsage": "重试可用来源（{n}）",
  "common.usageSeconds": "还需等待 {s} 秒",
  "common.usageMinutes": "还需等待 {m} 分 {s} 秒",
  "common.usageHours": "还需等待 {h} 小时 {m} 分",
  "common.usageRetryAt": "预计 {time} 可重试",
  "common.usageAuth": "{name} 的远端访问被拒绝。请检查同步凭证和设备权限。",
  "common.usageLimited": "{name} 的远端查询触发限流。请稍后重试。",
  "common.usageTimeout": "{name} 的远端查询超时。请检查网络后重试。",
  "common.usageNetwork": "{name} 无法连接同步服务。请检查网络和服务器地址。",
  "common.usageService": "{name} 的同步服务暂时不可用。请稍后重试。",
  "common.switchLanguage": "切换语言",
  "common.refresh": "刷新",
  "common.cancel": "取消",
  "common.confirm": "确认",
  "common.delete": "删除",
  "common.show": "显示",
  "common.hide": "隐藏",

  // 保存动作（多页面按钮复用）
  "common.save": "保存",
  "common.saving": "保存中…",
  "common.saved": "已保存 ✓",
  "common.deleting": "删除中…",

  // 额度 / 指标通用
  "common.refreshIn": "{time} 后刷新",
  "common.remaining": "剩 {pct}%",
  "common.cacheHit": "缓存命中 {pct}",
  "common.hour5": "5小时",
  "common.weekly": "本周",
  "common.resetAt": "重置于 {time}",

  // 用量页通用指标
  "common.totalCost": "总花费",
  "common.totalTokens": "总 Token",
  "common.cost": "花费",
  "common.requests": "请求",
  "common.requestCount": "请求次数",
  "common.output": "输出",
  "common.cacheRate": "缓存率",
  "common.tokenComposition": "Token 构成",
  "common.input": "输入",
  "common.cache": "缓存",
  "common.reasoning": "推理",
  "common.modelUsage": "模型用量",
  "common.noPrice": "未配置价格",

  // 速度 / 当前模型
  "common.avgSpeed": "平均速度",
  // 设备筛选合并远端数据时速度只代表本机（远端无耗时数据）的可见标注
  "common.avgSpeedLocal": "本机平均速度",
  // 行内简称（来源行第三行胶囊）；全称仍用 avgSpeedLocal（悬浮提示）
  "common.avgSpeedLocalShort": "本机均速",
  "common.fastestRequest": "单请求最快",
  "common.ttft": "首字延迟",
  "common.currentModel": "当前模型",
  "common.justNow": "刚刚",
  "common.minutesAgo": "{n}分钟前",
  "common.hoursAgo": "{n}小时前",
  "common.daysAgo": "{n}天前",

  // 趋势图
  "common.usageTrend": "用量趋势",
  "common.trendFlat": "持平",
  "common.trendNew": "新增",
  "common.trendVsHour": "最新小时 vs 上一小时",
  "common.trendVsDay": "最新日 vs 上一日",

  // 设备下拉选项
  "common.deviceOption": "{name}（{id}）",

  // 时间范围预设
  "range.today": "今日",
  "range.24h": "24h",
  "range.7d": "7天",
  "range.30d": "30天",
  "range.custom": "自定义",

  // 日期选择器星期表头（空格分隔，渲染时 split）
  "date.weekdays": "日 一 二 三 四 五 六",

  // 日期选择器上/下月图标按钮（无文字，读屏用）
  "date.prevMonth": "上一月",
  "date.nextMonth": "下一月",
};
