/**
 * 汇总页词典：多 Agent 合计卡片、额度监控区、模型排行的文案。
 */

export const summary = {
  "summary.totalCost": "合计花费",
  "summary.sources": "{count} 来源",
  // 花费卡占比环中心的单位（不带数字，数字单独渲染）
  "summary.sourcesShort": "来源",
  "summary.totalTokens": "合计 Token",
  "summary.costDist": "花费分布",
  "summary.quotaMonitor": "额度监控",
  "summary.resetDate": "重置 {date}",
  "summary.noToken": "未登录 Coding Plan",
  "summary.quotaFailed": "额度获取失败",
  "summary.noData": "暂无数据",
  "summary.loadFailed": "数据获取失败",
  "summary.notLoggedIn": "未登录",
  "summary.noQuotaData": "暂无额度数据",
  // OpenCode Go 额度口径标记：官方 API 返回的是权威值；本地库是按常量推算的
  // 估算值，两者不可混同（徽章上必须区分，否则用户会误以为都是官方额度）
  "summary.opencodeOfficial": "官方",
  "summary.opencodeEstimated": "本地估算",
  // DSH 无订阅额度上限，汇总页额度区改展示「今日实际用量」摘要
  // （DSH has no subscription cap; the summary quota row shows today's actual usage）
  "summary.dshTodayUsage": "今日 {tokens} Token · {cost}",
  // DSH 今日无用量但拉到平台余额时，展示余额 + 累计消费摘要；
  // granted 为可选尾段（有赠送值时传「 · 赠送 ¥X」，否则传空串）
  "summary.dshBalanceSummary": "余额 {balance} · 累计消费 {cost}{granted}",
};
