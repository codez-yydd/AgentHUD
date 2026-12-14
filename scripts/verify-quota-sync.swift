// Compile alongside Types.swift and AgentQuotaSync.swift. No app or network required.
import Foundation

@main
enum VerifyQuotaSync {
    static func main() throws {
        let json = #"""
        [
          {"source":"minimax","device_id":"mac-a","label":"工作","ts":1200,"windows":[{"key":"weekly","used_pct":95}]},
          {"source":"minimax","device_id":"mac-b","label":"工作","ts":1200,"windows":[{"key":"weekly","used_pct":79}]},
          {"source":"minimax","device_id":"mac-a","label":"工作","ts":1300,"windows":[],"message":"expired"},
          {"source":"minimax","device_id":"mac-a","label":"工作","ts":1400,"windows":[{"key":"interval","used_pct":0}]},
          {"source":"minimax","device_id":"mac-a","label":"工作 (2)","ts":1200,"windows":[],"message":"expired"},
          {"source":"deepseek","device_id":"mac-a","label":"A|B","ts":1100,"windows":[],"balance":{"amount":25}},
          {"source":"deepseek","device_id":"mac-a","label":"A|B","ts":1150,"windows":[],"balance":{"amount":0}},
          {"source":"deepseek","device_id":"mac-b","label":"A|B","ts":1150,"windows":[],"balance":{"amount":20}},
          {"source":"codex","device_id":"mac-a","ts":1500,"windows":[{"key":"weekly","used_pct":17}]},
          {"source":"codex","device_id":"mac-b","ts":1400,"windows":[{"key":"weekly","used_pct":80}]},
          {"source":"opencodego","label":"旧记录","ts":1000,"windows":[{"key":"monthly","used_pct":0.5}]}
        ]
        """#
        let rows = try JSONDecoder().decode([RemoteAgentQuotaSnapshotDTO].self, from: Data(json.utf8))
        let devices = ["mac-a", "mac-b"].map { DeviceInfo(device_id: $0, device_name: "Mac", created_at: 1) }
        let merged = AgentQuotaSync.mergeSnapshots(rows.reversed())
        let groups = AgentQuotaSync.buildGroups(from: merged, devices: devices)
        precondition(groups.count == 7)
        precondition(Set(groups.map(\.widgetID)).count == groups.count)
        precondition(Set(groups.map(\.displayTitle)).count == groups.count)
        precondition(!groups.contains { $0.displayTitle.contains("mac-") })
        let mini = groups.filter { $0.agent == .minimax }
        precondition(mini.count == 3)
        let first = mini[0]
        precondition(!first.isError && first.updatedAtMs == 1400)
        precondition(first.windows.map(\.key) == ["interval"] && first.windows[0].usedPercent == 0)
        precondition(mini[1].windows.first?.usedPercent == 79)
        precondition(mini[2].isError && mini[2].windows.isEmpty)
        let balances = groups.filter { $0.agent == .deepseek }.compactMap { $0.balance?.amount }
        precondition(balances == [0, 20])
        let codex = groups.filter { $0.agent == .codex }
        precondition(codex.count == 1 && codex.first?.windows.first?.usedPercent == 80)
        precondition(groups.last?.windows.first?.usedPercent == 0.5)
        let noNames = AgentQuotaSync.buildGroups(from: AgentQuotaSync.mergeSnapshots(rows))
        precondition(groups.map(\.id) == noNames.map(\.id))
        precondition(SyncedAgentQuotaGroup.selected(first.widgetID, in: noNames)?.updatedAtMs == 1400)
        precondition(SyncedAgentQuotaGroup.selected(first.widgetID, in: [mini[1]]) == nil)
        precondition(SyncedAgentQuotaGroup.selected("sync:codex", in: groups)?.agent == .codex)
        print("Synced provider accounts, retries, balances, legacy data and widget selections passed.")
    }
}
