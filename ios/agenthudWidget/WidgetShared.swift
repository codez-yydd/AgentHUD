//
//  WidgetShared.swift
//  agenthudWidget
//
//  ⚠️ 本文件【只加入 Widget target】，不要加入主 App target。
//  主 App 的对应类型在 Settings.swift / Format.swift / Types.swift 中定义，
//  字段与本文件保持一致，通过 App Group 的 JSON 序列化互通。
//
//  如果两个 target 都包含本文件，会出现"重复定义"编译错误。
//

import Foundation

/// Widget 内单个额度窗口（从主 App 的 QuotaWindow 精简，供轮播/圆环渲染）。
public struct WidgetQuotaWindow: Codable, Hashable, Identifiable {
    public var key: String
    public var title: String
    public var pct: Int?
    public var used: Double?
    public var total: Double?
    public var unit: String?
    public var resetsAt: Int?

    public var id: String { key }

    public init(key: String, title: String, pct: Int? = nil,
                used: Double? = nil, total: Double? = nil,
                unit: String? = nil, resetsAt: Int? = nil) {
        self.key = key
        self.title = title
        self.pct = pct
        self.used = used
        self.total = total
        self.unit = unit
        self.resetsAt = resetsAt
    }
}

/// Widget 内一个账号/服务商的额度（主屏小组件展示全部账号）。
public struct WidgetQuotaItem: Codable, Hashable, Identifiable {
    public var id: String
    /// 服务简称（Codex / Claude / GLM Coding Plan ...）
    public var label: String
    /// 账号/套餐补充说明（可空）
    public var detail: String?
    /// 原始账号/凭证备注名（区分同服务的多账号/多档案；空=默认账号）
    public var account: String?
    public var agent: String
    public var planName: String?
    public var isSynced: Bool
    /// "ok" / "error" / "expired" / "pending"
    public var status: String?
    public var message: String?
    public var windows: [WidgetQuotaWindow]
    public var balanceAmount: Double?
    public var balanceCurrency: String?
    public var balanceGranted: Double?
    public var balanceToppedUp: Double?
    public var updatedAt: Double

    public init(id: String, label: String, detail: String? = nil,
                account: String? = nil,
                agent: String, planName: String? = nil,
                isSynced: Bool, status: String? = nil, message: String? = nil,
                windows: [WidgetQuotaWindow] = [],
                balanceAmount: Double? = nil, balanceCurrency: String? = nil,
                balanceGranted: Double? = nil, balanceToppedUp: Double? = nil,
                updatedAt: Double = 0) {
        self.id = id
        self.label = label
        self.detail = detail
        self.account = account
        self.agent = agent
        self.planName = planName
        self.isSynced = isSynced
        self.status = status
        self.message = message
        self.windows = windows
        self.balanceAmount = balanceAmount
        self.balanceCurrency = balanceCurrency
        self.balanceGranted = balanceGranted
        self.balanceToppedUp = balanceToppedUp
        self.updatedAt = updatedAt
    }
}

/// Widget 专用：从 App Group 读取的数据快照（字段与主 App 的 WidgetSnapshot 对齐）。
/// 批2 扩展字段全部 Optional：Codable 合成解码对 Optional 走 decodeIfPresent，
/// 旧版主 App 写入的 JSON 缺这些字段时解码为 nil（向后兼容）。
public struct WidgetSnapshot: Codable, Hashable {
    public var todayCostCny: Double
    public var todayCostUsd: Double
    public var todayTokens: Int
    public var todayRequests: Int
    public var hour5Pct: Int?
    public var weeklyPct: Int?
    public var mcpPct: Int?
    public var mcpUsed: Int?
    public var mcpTotal: Int?
    public var weeklyResetMs: Int?
    public var hour5ResetMs: Int?
    public var level: String
    public var deviceName: String
    public var updatedAt: Double
    // ===== 批2 新增（全部可选，旧 JSON 缺省可解）=====
    /// 本快照额度数据所属账号 id（"primary"/UUID/"sync:<agent>"）
    public var accountId: String?
    /// 账号展示名（余额型/同步型卡片标题）
    public var accountLabel: String?
    /// AgentKind rawValue（决定渲染形态：zai=三档、余额型=余额、sync=同步百分比）
    public var agentKind: String?
    /// 只读同步型标记（渲染「桌面同步」小标）
    public var isSynced: Bool?
    public var balanceAmount: Double?
    public var balanceCurrency: String?
    public var balanceGranted: Double?
    public var balanceToppedUp: Double?
    /// 全部账号/服务商的额度（新版主 App 写入；旧快照为 nil，Widget 回退单账号）
    public var quotaItems: [WidgetQuotaItem]? = nil

    /// Use the pinned account's actual window when there is no weekly reading.
    /// Legacy snapshots carry only weeklyPct and hour5Pct.
    var lockReading: (title: String, pct: Int)? {
        if let accountId, let item = quotaItems?.first(where: { $0.id == accountId }) {
            guard item.message == nil, item.status == nil || item.status == "ok" else { return nil }
            let valid = item.windows.filter { $0.pct != nil && $0.key != "mcp" }
            let preferred = valid.first { $0.key == "weekly" }
                ?? valid.first { $0.key == "hour5" || $0.key == "interval" }
                ?? valid.first
            guard let window = preferred, let pct = window.pct else { return nil }
            switch window.key {
            case "weekly": return ("周", pct)
            case "interval", "hour5": return ("5h", pct)
            case "monthly": return ("月", pct)
            default: return (window.title, pct)
            }
        }
        if let weeklyPct { return (agentKind == "cursor" ? "Auto" : "周", weeklyPct) }
        return hour5Pct.map { ("5h", $0) }
    }

    public static let placeholder = WidgetSnapshot(
        todayCostCny: 12.34, todayCostUsd: 1.73,
        todayTokens: 370000, todayRequests: 42,
        hour5Pct: 35, weeklyPct: 58, mcpPct: nil,
        mcpUsed: nil, mcpTotal: nil,
        weeklyResetMs: Int(Date().addingTimeInterval(2*24*3600).timeIntervalSince1970 * 1000),
        hour5ResetMs: Int(Date().addingTimeInterval(3*3600).timeIntervalSince1970 * 1000),
        level: "PRO", deviceName: "iPhone", updatedAt: Date().timeIntervalSince1970,
        accountId: "primary", accountLabel: "默认 GLM 账号", agentKind: "zai",
        isSynced: nil,
        balanceAmount: nil, balanceCurrency: nil,
        balanceGranted: nil, balanceToppedUp: nil)

    public static let preview = placeholder

    /// 数据为空时的占位
    public static let empty = WidgetSnapshot(
        todayCostCny: 0, todayCostUsd: 0, todayTokens: 0, todayRequests: 0,
        hour5Pct: nil, weeklyPct: nil, mcpPct: nil, mcpUsed: nil, mcpTotal: nil,
        weeklyResetMs: nil, hour5ResetMs: nil, level: "", deviceName: "",
        updatedAt: 0,
        accountId: nil, accountLabel: nil, agentKind: nil, isSynced: nil,
        balanceAmount: nil, balanceCurrency: nil,
        balanceGranted: nil, balanceToppedUp: nil)
}

public enum Currency: String, Codable {
    case cny, usd
}

/// Widget 端精简格式化（避免引入主 App 的 Format.swift 全部代码）。
/// 字段含义与主 App Format 一致。
public enum Format {
    public static func tokens(_ n: Int) -> String {
        let abs = Double(n)
        if abs >= 1_000_000_000 { return String(format: "%.2fB", abs / 1_000_000_000) }
        if abs >= 1_000_000 { return String(format: "%.2fM", abs / 1_000_000) }
        if abs >= 1_000 { return String(format: "%.1fK", abs / 1_000) }
        return String(n)
    }
    public static func cost(_ n: Double, _ currency: Currency) -> String {
        let sym = currency == .cny ? "¥" : "$"
        if n == 0 { return "\(sym)0.00" }
        if n < 0.01 { return "\(sym)\(String(format: "%.4f", n))" }
        return "\(sym)\(String(format: "%.2f", n))"
    }
    public static func countdown(to resetMs: Int?, now: Date = Date()) -> String {
        guard let r = resetMs else { return "—" }
        let diff = TimeInterval(r) / 1000 - now.timeIntervalSince1970
        if diff <= 0 { return "即将重置" }
        let h = Int(diff) / 3600
        let m = (Int(diff) % 3600) / 60
        if h > 24 { return "\(h/24)d\(h%24)h" }
        if h > 0 { return "\(h)h\(m)m" }
        return "\(m)m"
    }
}
