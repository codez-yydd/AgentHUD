// WidgetShared.swift belongs to the widget target and is compiled separately.
import Foundation

@main
enum VerifyLockQuota {
    static func main() {
        var snapshot = WidgetSnapshot.empty
        snapshot.weeklyPct = 85
        precondition(snapshot.lockReading?.title == "周")
        let monthly = WidgetQuotaWindow(key: "monthly", title: "本月", pct: 0)
        let interval = WidgetQuotaWindow(key: "interval", title: "当前", pct: 30)
        let weekly = WidgetQuotaWindow(key: "weekly", title: "本周", pct: 55)
        let other = WidgetQuotaItem(id: "one", label: "Work", agent: "minimax",
                                    isSynced: true, windows: [weekly])
        var selected = WidgetQuotaItem(id: "two", label: "Work (2)", agent: "opencodego",
                                       isSynced: true, windows: [monthly])
        snapshot.accountId = selected.id
        snapshot.quotaItems = [other, selected]
        precondition(snapshot.lockReading?.title == "月" && snapshot.lockReading?.pct == 0)
        selected.windows = [interval]
        snapshot.quotaItems = [other, selected]
        precondition(snapshot.lockReading?.title == "5h" && snapshot.lockReading?.pct == 30)
        selected.windows.append(weekly)
        snapshot.quotaItems = [other, selected]
        precondition(snapshot.lockReading?.pct == 55)
        selected.message = "expired"
        snapshot.quotaItems = [other, selected]
        precondition(snapshot.lockReading == nil)
        print("Lock screen account, fallback windows and errors passed.")
    }
}
