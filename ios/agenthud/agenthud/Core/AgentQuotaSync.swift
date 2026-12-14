//
//  AgentQuotaSync.swift
//  agenthud
//
//  只读同步型额度（Codex / Claude / Cursor / Kimi + 全部 provider）：
//  从自托管 server 拉桌面端已上传的额度快照（GET /agent-quota-snapshots），
//  CLI 采样沿用同秒取高。凭证型额度按设备和备注分开，整条使用最近读数，
//  避免把其他设备的错误、余额或上一轮的窗口拼进当前账号。
//  服务端缺少 device_id 的旧记录仍按服务和备注展示。
//

import Foundation

/// 合并后的单条采样（已按展示形状归一）。
public struct AgentQuotaSample: Hashable {
    public var source: String
    public var deviceID: String? = nil
    public var label: String
    public var ts: Int
    public var planType: String?
    public var planName: String?
    public var windows: [QuotaWindow]
    public var balance: QuotaBalance?
    /// 查询失败原因（错误态快照；nil = 正常态）
    public var message: String?
}

/// 只读同步型的一个展示分组。
public struct SyncedAgentQuotaGroup: Identifiable {
    public var agent: AgentKind
    /// 展示名：多凭证拆分条目的账号名（空 → agent 显示名）
    public var label: String
    public var planType: String?
    /// 套餐展示名（provider 通道的 plan_name）
    public var planName: String?
    /// 最近一次采样时间（ms）
    public var updatedAtMs: Int
    public var windows: [QuotaWindow]
    /// 按量余额（余额型 provider）
    public var balance: QuotaBalance?
    /// 查询失败原因（错误态）
    public var message: String?

    /// Stable even when another device joins or a device is renamed.
    var syncID: String? = nil
    public var id: String { syncID ?? "\(agent.rawValue)|\(label)" }
    public var widgetID: String { "sync:" + id }

    /// CLI and GLM retain their existing selection rules.
    public var isProvider: Bool { AgentQuotaSync.isProvider(agent.rawValue) }

    public static func selected(_ id: String, in groups: [Self]) -> Self? {
        if let exact = groups.first(where: { $0.widgetID == id }) { return exact }
        // Old widgets pinned a service rather than an individual account.
        return groups.first { "sync:" + $0.agent.rawValue == id }
    }

    /// 错误态：快照带失败原因（进度条/余额都不展示，卡片显示原因）
    public var isError: Bool { message != nil }

    /// 套餐徽标：planType（CLI 通道）优先，plan_name（provider 通道）兜底
    public var planBadge: String? {
        if let p = planType, !p.isEmpty {
            if agent == .codex {
                switch p.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
                case "prolite": return "Pro"
                case "pro": return "Pro (More)"
                case "promax": return "Pro (Max)"
                default: break
                }
            }
            return p
        }
        if let p = planName, !p.isEmpty { return p }
        return nil
    }

    /// 卡片标题：多凭证时「服务名 · 账号名」，单凭证时服务名。
    public var displayTitle: String {
        label.isEmpty ? agent.displayName : "\(agent.displayName) · \(label)"
    }
}

public enum AgentQuotaSync {

    /// 各 source 允许的窗口 key（对齐桌面 AGENT_QUOTA_WINDOWS + 各 provider
    /// 归一后的稳定键；服务端已按白名单过滤，这里做展示前的第二道防线）。
    private static let validKeys: Set<String> = [
        "hour5", "weekly", "monthly", "interval", "cursor_auto", "cursor_api", "cursor_total", "codex_30d",
        "credits", "quota", "fuel", "sub_credits", "topup_credits",
    ]

    /// iOS 侧消费的同步型 source → AgentKind（GLM 走 /snapshots 通道，
    /// 不在此表——由 RefreshService 单独拼装为 .zai 分组）。
    public static let syncAgents: [String: AgentKind] = [
        "codex": .codex,
        "claude": .claude,
        "cursor": .cursor,
        "kimi": .kimi,
        "deepseek": .deepseek,
        "moonshot": .moonshot,
        "minimax": .minimax,
        "opencodego": .opencodego,
        "alibaba": .alibaba,
        "qoder": .qoder,
        "longcat": .longcat,
        "mimo": .mimo,
        "stepfun": .stepfun,
        "grok": .grok,
        "alibabatoken": .alibabatoken,
    ]

    /// 展示顺序：CLI 同步型 → 双形态 provider → 纯同步 provider。
    private static let sourceOrder: [String] = [
        "codex", "claude", "cursor", "kimi",
        "deepseek", "moonshot", "minimax", "opencodego", "alibaba",
        "qoder", "longcat", "mimo", "stepfun", "grok", "alibabatoken",
    ]

    private static let cliSources: Set<String> = ["codex", "claude", "cursor", "kimi"]

    static func isProvider(_ source: String) -> Bool {
        syncAgents[source] != nil && !cliSources.contains(source)
    }

    private struct Account: Hashable {
        let source: String
        let device: String?
        let label: String

        var id: String {
            guard let device else { return "\(source)|\(label)" }
            return "\(source)#\(device.utf8.count):\(device)|\(label)"
        }
    }

    public static func mergeSnapshots(_ input: [RemoteAgentQuotaSnapshotDTO]) -> [AgentQuotaSample] {
        struct Key: Hashable { let account: Account; let second: Int }

        var byKey: [Key: AgentQuotaSample] = [:]
        for snap in input {
            guard syncAgents[snap.source] != nil else { continue }
            // 空白串归一（对齐桌面 previous.plan_type ||= snapshot.plan_type
            // 的语义——空串同样视为"无值"，让补值逻辑生效）
            let planType = normalized(snap.plan_type)
            let planName = normalized(snap.plan_name)
            let label = normalized(snap.label) ?? ""
            let balance = snap.balance?.toLocal()
            let message = normalized(snap.message)
            let windows = snap.windows
                .filter { window in
                    guard validKeys.contains(window.key), isValidPct(window.used_pct) else { return false }
                    switch window.key {
                    case "codex_30d": return snap.source == "codex"
                    case "cursor_total": return snap.source == "cursor"
                    default: return true
                    }
                }
                .map { w in
                    QuotaWindow(key: w.key,
                                title: title(for: w.key),
                                usedPercent: w.used_pct,
                                resetsAt: w.reset_at)
                }
            // 无窗口且无任何扩展载荷的快照跳过（旧服务端/脏数据防御）
            guard !windows.isEmpty || balance != nil || planName != nil || message != nil else {
                continue
            }
            let cli = !isProvider(snap.source)
            let device = cli ? nil : normalized(snap.device_id)
            let account = Account(source: snap.source, device: device, label: label)
            let key = Key(account: account, second: snap.ts / 1000)
            let sample = AgentQuotaSample(source: snap.source, deviceID: device,
                                          label: label, ts: snap.ts, planType: planType,
                                          planName: planName, windows: windows,
                                          balance: balance, message: message)
            guard var previous = byKey[key] else {
                byKey[key] = sample
                continue
            }
            if !cli {
                if sample.ts >= previous.ts { byKey[key] = sample }
                continue
            }
            // 同一轮多设备采样：百分比取高，plan 空则补，ts 取小，
            // 余额取较大者（保守展示），错误原因空则补
            var map: [String: QuotaWindow] = [:]
            for w in previous.windows { map[w.key] = w }
            for w in windows where isValidPct(w.usedPercent ?? -1) {
                if let old = map[w.key] {
                    if (w.usedPercent ?? 0) > (old.usedPercent ?? 0) {
                        map[w.key] = w
                    }
                } else {
                    map[w.key] = w
                }
            }
            previous.windows = map.values.sorted { $0.key < $1.key }
            if previous.planType == nil { previous.planType = planType }
            if previous.planName == nil { previous.planName = planName }
            if previous.balance == nil
                || (balance?.amount ?? 0) > (previous.balance?.amount ?? 0) {
                previous.balance = balance ?? previous.balance
            }
            if previous.message == nil { previous.message = message }
            previous.ts = min(previous.ts, snap.ts)
            byKey[key] = previous
        }
        return byKey.values.sorted { $0.ts < $1.ts }
    }

    /// Same-name accounts on different devices get readable device names.
    /// Never use a raw device ID as a display fallback.
    public static func buildGroups(from merged: [AgentQuotaSample],
                                   devices: [DeviceInfo] = []) -> [SyncedAgentQuotaGroup] {
        var latest: [Account: AgentQuotaSample] = [:]
        for sample in merged {
            let account = Account(source: sample.source, device: sample.deviceID, label: sample.label)
            if let old = latest[account], old.ts > sample.ts { continue }
            latest[account] = sample
        }
        var names: [String: String] = [:]
        for device in devices { names[device.device_id] = normalized(device.device_name) }
        var out: [SyncedAgentQuotaGroup] = []
        for source in sourceOrder {
            guard let agent = syncAgents[source] else { continue }
            let accounts = latest.keys.filter { $0.source == source }.sorted {
                if $0.label != $1.label { return $0.label < $1.label }
                return ($0.device ?? "") < ($1.device ?? "")
            }
            let groups = Dictionary(grouping: accounts, by: { $0.label })
            var reserved = Set(groups.keys)
            for account in accounts {
                guard let sample = latest[account] else { continue }
                var label = account.label
                if (groups[label]?.count ?? 0) > 1 {
                    let device = account.device.flatMap { names[$0] } ?? "设备"
                    let base = label.isEmpty ? device : "\(label) · \(device)"
                    label = base
                    var number = 1
                    while !reserved.insert(label).inserted {
                        number += 1
                        label = "\(base) (\(number))"
                    }
                }
                out.append(SyncedAgentQuotaGroup(agent: agent, label: label,
                                                 planType: sample.planType, planName: sample.planName,
                                                 updatedAtMs: sample.ts, windows: sample.windows,
                                                 balance: sample.balance, message: sample.message,
                                                 syncID: account.id))
            }
        }
        return out
    }

    /// 空白串归一为 nil。
    private static func normalized(_ value: String?) -> String? {
        guard let v = value?.trimmingCharacters(in: .whitespaces), !v.isEmpty else {
            return nil
        }
        return v
    }

    /// 百分比合法性（对齐 isValidUsedPct：有限且 0-100）。
    private static func isValidPct(_ v: Double) -> Bool {
        v.isFinite && v >= 0 && v <= 100
    }

    /// 窗口展示标题（对齐桌面各 provider 模块的窗口词表）。
    private static func title(for key: String) -> String {
        switch key {
        case "hour5": return "5h"
        case "weekly": return "本周"
        case "monthly": return "本月"
        case "interval": return "当前窗口"
        case "cursor_auto": return "Auto 用量"
        case "cursor_api": return "API 用量"
        case "cursor_total": return "套餐总额度"
        case "codex_30d": return "30 天"
        case "credits": return "积分"
        case "quota": return "Token 配额"
        case "fuel": return "加油包"
        case "sub_credits": return "订阅积分"
        case "topup_credits": return "充值积分"
        default: return key
        }
    }
}
