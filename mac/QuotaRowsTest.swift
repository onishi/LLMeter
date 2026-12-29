import Foundation

@main
struct QuotaRowsTest {
    static func main() {
        let now = Date(timeIntervalSince1970: 1000)
        func metric(_ label: String, _ remaining: Int, _ reset: Double? = nil) -> Report.Account.Window {
            .init(label: label, remainingPercent: remaining, resetsAt: reset)
        }
        func row(_ metrics: [Report.Account.Window]) -> QuotaRow {
            QuotaRow(.init(id: "codex", name: "test", observedAt: nil, metrics: metrics), now: now)
        }
        // Provider order must not affect the standard columns; 0% is real data.
        let standard = row([metric("7日間", 0, 2000), metric("5時間", 42)])
        precondition(standard.fiveHour?.remainingPercent == 42)
        precondition(standard.sevenDay?.remainingPercent == 0)
        precondition(standard.extra.isEmpty)
        // Missing or expired windows must not be displayed as 0%.
        let partial = row([metric("5時間", 100, 999), metric("7日間", 85, 2000)])
        precondition(partial.fiveHour == nil)
        precondition(partial.sevenDay?.remainingPercent == 85)
        let other = row([metric("1440分", 77), metric("7日間", 40), metric("7日間", 30)])
        precondition(other.fiveHour == nil && other.sevenDay?.remainingPercent == 40)
        precondition(other.extra.map(\.remainingPercent) == [77, 30])
        precondition(row([]).fiveHour == nil && row([]).sevenDay == nil)
        // Personal Claude/Codex first, then Work Claude/Codex, irrespective
        // of provider response order. Preserve custom accounts in input order.
        func account(_ id: String, _ name: String) -> Report.Account {
            .init(id: id, name: name, observedAt: nil, metrics: [])
        }
        let accounts = [
            account("claude", "Personal"), account("claude", "Work"),
            account("codex", "Personal"), account("codex", "Work"),
            account("codex", "Extra"), account("claude", "Other")
        ]
        precondition(orderedAccounts(accounts).map(\.key) == [
            "claude:Personal", "codex:Personal", "claude:Work",
            "codex:Work", "codex:Extra", "claude:Other"
        ])
        precondition(orderedAccounts(Array(accounts.reversed())).map(\.key) == [
            "claude:Personal", "codex:Personal", "claude:Work",
            "codex:Work", "claude:Other", "codex:Extra"
        ])
        precondition(orderedAccounts([account("codex", " WORK "), account("claude", "personal")]).map(\.key) == ["claude:personal", "codex: WORK "])
        precondition(orderedAccounts([]).isEmpty)
        print("QuotaRows: all checks passed")
    }
}
