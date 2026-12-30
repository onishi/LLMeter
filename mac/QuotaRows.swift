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
        var source: String? = nil
        var cached: Bool? = nil
        var auth: String? = nil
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


// Period-average pace at the quota observation, not an instantaneous rate.
// The reset minus the advertised window duration is the estimated start;
// a stale observation must never be divided by the time elapsed *now*.
struct QuotaPace {
    let consumed: Double
    let elapsed: Double
    var ratio: Double { consumed / elapsed }

    static func duration(for label: String) -> TimeInterval? {
        switch label {
        case "5時間": return 5 * 60 * 60
        case "7日間": return 7 * 24 * 60 * 60
        default:
            guard label.hasSuffix("分"), let minutes = Int(label.dropLast()),
                  minutes > 0 else { return nil }
            let duration = Double(minutes) * 60
            return duration.isFinite ? duration : nil
        }
    }

    init?(_ metric: Report.Account.Window, observedAt: Date?, now: Date = Date()) {
        guard let duration = Self.duration(for: metric.label),
              let reset = metric.resetsAt, reset.isFinite,
              let observation = observedAt?.timeIntervalSince1970, observation.isFinite,
              observation <= now.timeIntervalSince1970, reset > now.timeIntervalSince1970,
              (0...100).contains(metric.remainingPercent) else { return nil }
        let seconds = observation - (reset - duration)
        // Extremely early values are dominated by 1% quota rounding.
        guard seconds >= 60, seconds < duration else { return nil }
        consumed = Double(100 - metric.remainingPercent) / 100
        elapsed = seconds / duration
    }

    var label: String {
        ratio >= 100 ? "99+×" : String(format: "%.1f×", ratio)
    }
}
