import Foundation

struct Report: Decodable {
    struct Account: Decodable {
        struct Window: Decodable {
            let label: String
            let remainingPercent: Int
            let resetsAt: Double?
        }
        let id, name: String
        let observedAt: String?
        let metrics: [Window]
        var key: String { id + ":" + name }
    }
    let services: [Account]?
    let updatedAt, error, sync: String?
}

// Keep the familiar Personal pair above the Work pair. Custom accounts
// follow in their original order, without changing the Web or sync ordering.
func orderedAccounts(_ accounts: [Report.Account]) -> [Report.Account] {
    func rank(_ account: Report.Account) -> Int {
        switch (account.id.lowercased(), account.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) {
        case ("claude", "personal"): return 0
        case ("codex", "personal"): return 1
        case ("claude", "work"): return 2
        case ("codex", "work"): return 3
        default: return 4
        }
    }
    return accounts.enumerated().sorted { lhs, rhs in
        let left = rank(lhs.element)
        let right = rank(rhs.element)
        return left == right ? lhs.offset < rhs.offset : left < right
    }.map(\.element)
}

// Quotas are grouped by duration, not the order returned by a provider. A missing
// window is unknown (not zero); additional/duplicate windows remain visible.
struct QuotaRow: Identifiable {
    let account: Report.Account
    let fiveHour, sevenDay: Report.Account.Window?
    let extra: [Report.Account.Window]
    var id: String { account.key }

    init(_ account: Report.Account, now: Date = Date()) {
        self.account = account
        var active = account.metrics.filter { ($0.resetsAt ?? .infinity) > now.timeIntervalSince1970 }
        func take(_ label: String) -> Report.Account.Window? {
            guard let index = active.firstIndex(where: { $0.label == label }) else { return nil }
            return active.remove(at: index)
        }
        fiveHour = take("5時間")
        sevenDay = take("7日間")
        extra = active
    }
}

