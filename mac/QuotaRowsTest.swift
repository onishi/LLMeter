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
        // 5h window, at the midpoint: 75% consumed is 1.5× uniform.
        let start = Date(timeIntervalSince1970: 100_000)
        let five = start.addingTimeInterval(5 * 3600).timeIntervalSince1970
        let half = start.addingTimeInterval(2.5 * 3600)
        let later = start.addingTimeInterval(3 * 3600)
        let pace = QuotaPace(metric("5時間", 25, five), observedAt: half, now: later)!
        precondition(pace.ratio == 1.5 && pace.label == "1.5×")
        precondition(pace.consumed == 0.75 && pace.elapsed == 0.5)
        // A stale quota observation is evaluated at its own time, never now.
        precondition(QuotaPace(metric("5時間", 75, five), observedAt: half, now: later)?.ratio == 0.5)
        precondition(QuotaPace(metric("5時間", 100, five), observedAt: half, now: later)?.ratio == 0)
        precondition(QuotaPace(metric("5時間", 0, five), observedAt: half, now: later)?.ratio == 2)
        precondition(QuotaPace(metric("5時間", 25, five), observedAt: nil, now: later) == nil)
        precondition(QuotaPace(metric("5時間", 25), observedAt: half, now: later) == nil)
        precondition(QuotaPace(metric("5時間", 25, five), observedAt: start, now: later) == nil)
        precondition(QuotaPace(metric("5時間", 25, five), observedAt: half, now: Date(timeIntervalSince1970: five)) == nil)
        precondition(QuotaPace(metric("5時間", 25, five), observedAt: later, now: half) == nil)
        precondition(QuotaPace(metric("利用枠", 25, five), observedAt: half, now: later) == nil)
        precondition(QuotaPace(metric("5時間", 101, five), observedAt: half, now: later) == nil)
        let week = start.addingTimeInterval(7 * 24 * 3600).timeIntervalSince1970
        let weekHalf = start.addingTimeInterval(3.5 * 24 * 3600)
        precondition(QuotaPace(metric("7日間", 50, week), observedAt: weekHalf, now: weekHalf)?.ratio == 1)
        precondition(QuotaPace.duration(for: "1440分") == 86400)
        let oauthJson = """
        {"id":"claude","name":"Default OAuth (実験)","observedAt":"2026-12-30T00:00:00Z","source":"oauth-experiment","cached":true,"auth":"connected","metrics":[{"label":"7日間","remainingPercent":0,"resetsAt":1798761600}]}
        """
        let oauth = try! JSONDecoder().decode(Report.Account.self, from: Data(oauthJson.utf8))
        precondition(oauth.source == "oauth-experiment" && oauth.cached == true && oauth.auth == "connected")
        precondition(QuotaRow(oauth, now: now).sevenDay?.remainingPercent == 0)
        print("QuotaRows: all checks passed")
    }
}
