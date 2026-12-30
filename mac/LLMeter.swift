import SwiftUI
import AppKit

@MainActor
final class Monitor: NSObject, ObservableObject, NSApplicationDelegate {
    @Published var accounts: [Report.Account] = []
    @Published var snapshotAt: Date?
    @Published var status = "起動中…"
    @Published var busy = false
    @Published var dashboardAvailable = false
    let home = URL(string: "http://127.0.0.1:49321/")!
    private var ownedServer: Process?
    private var polling: Task<Void, Never>?
    private var ready = false
    private let session = URLSession(configuration: .ephemeral, delegate: LocalSessionDelegate(), delegateQueue: nil)
    private var installedAgent: Bool {
        FileManager.default.fileExists(atPath: NSHomeDirectory() + "/Library/LaunchAgents/dev.llmeter.dashboard.server.plist")
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        polling = Task {
            let health = await ServerHealth.probe(home: home, session: session)
            // A manually started server or launchd agent has its own lifetime.
            // When an agent is installed, let launchd handle restarts instead of
            // starting a competing copy during the restart interval.
            if health.shouldStartStandalone(agentInstalled: installedAgent) {
                let resources = Bundle.main.resourceURL!
                let server = Process()
                server.executableURL = resources.appendingPathComponent("run")
                server.currentDirectoryURL = resources
                server.environment = ["HOME": NSHomeDirectory(), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]
                do {
                    try server.run()
                    ownedServer = server
                    for _ in 0..<10 {
                        if Task.isCancelled || !server.isRunning { break }
                        try? await Task.sleep(nanoseconds: 300_000_000)
                        if await ServerHealth.probe(home: home, session: session) == .dashboard { break }
                    }
                } catch { status = "Web サーバーを起動できません" }
            }
            ready = true
            while !Task.isCancelled {
                await reload()
                try? await Task.sleep(nanoseconds: 30_000_000_000)
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        polling?.cancel()
        if let ownedServer, ownedServer.isRunning { ownedServer.terminate() }
    }

    func reload(force: Bool = false) async {
        guard ready, !busy else { return }
        busy = true
        defer { busy = false }
        let health = await ServerHealth.probe(home: home, session: session)
        dashboardAvailable = health == .dashboard
        guard health == .dashboard else {
            if health == .incompatible {
                status = "ポート 49321: 対応する LLMeter サーバーではありません"
            } else {
                status = installedAgent ? "常駐サーバーの起動待ち" : "サーバーに接続できません"
            }
            return
        }
        do {
            var request = URLRequest(url: home.appendingPathComponent("api/usage"))
            if force {
                request.httpMethod = "POST"
                request.setValue("refresh", forHTTPHeaderField: "X-LLMeter")
            }
            let (data, response) = try await session.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else {
                status = "サーバーに接続できません"
                return
            }
            let report = try JSONDecoder().decode(Report.self, from: data)
            accounts = report.services ?? []
            snapshotAt = observedDate(report.updatedAt)
            let parser = ISO8601DateFormatter()
            parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            let stamp = parser.date(from: report.updatedAt ?? "")?.formatted(date: .omitted, time: .shortened)
            status = report.error ?? ((stamp ?? "—") + " 更新" + (report.sync == "error" ? " ・ 同期失敗" : ""))
        } catch { status = "サーバーに接続できません" }
    }
}

private func compactTime(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "ja_JP")
    formatter.dateFormat = Calendar.current.isDateInToday(date) ? "HH:mm" : "M/d HH:mm"
    return formatter.string(from: date)
}

private func observedDate(_ value: String?) -> Date? {
    guard let value else { return nil }
    let parser = ISO8601DateFormatter()
    parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = parser.date(from: value) { return date }
    parser.formatOptions = [.withInternetDateTime]
    return parser.date(from: value)
}

private struct QuotaCell: View {
    let metric: Report.Account.Window?
    let label: String
    let tint: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            if let metric {
                let remaining = max(0, min(100, metric.remainingPercent))
                let low = remaining <= 10
                Text("\(metric.remainingPercent)%")
                    .font(.system(size: 16, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .foregroundStyle(low ? Color.red : Color.primary)
                GeometryReader { geometry in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.secondary.opacity(0.17))
                        Capsule().fill(low ? Color.red : tint)
                            .frame(width: geometry.size.width * CGFloat(remaining) / 100)
                    }
                }.frame(height: 4)
                if let reset = metric.resetsAt {
                    let date = Date(timeIntervalSince1970: reset)
                    Text("↻ " + compactTime(date))
                        .font(.system(size: 10)).monospacedDigit().foregroundStyle(.secondary)
                        .lineLimit(1).help(date.formatted(date: .abbreviated, time: .shortened))
                } else {
                    Text("リセット時刻不明").font(.system(size: 10)).foregroundStyle(.secondary)
                }
            } else {
                Text("—").font(.system(size: 16, weight: .medium)).foregroundStyle(.secondary)
                Text("未取得").font(.system(size: 10)).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(label + (metric.map { " 残り \($0.remainingPercent)%" } ?? " 未取得") + (metric?.resetsAt.map { " リセット " + Date(timeIntervalSince1970: $0).formatted(date: .abbreviated, time: .shortened) } ?? ""))
    }
}

private enum QuotaDisplayMode: String {
    case remaining, pace
}

private struct PaceCell: View {
    @Environment(\.colorScheme) private var colorScheme
    let metric: Report.Account.Window?
    let observation: Date?
    let title: String
    let tint: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            if let metric, let pace = QuotaPace(metric, observedAt: observation) {
                let fast = pace.ratio > 1.05
                let slow = pace.ratio < 0.95
                let fastColor = colorScheme == .dark ? Color.red : Color(red: 0.75, green: 0.10, blue: 0.15)
                let slowColor = colorScheme == .dark ? Color.teal : Color(red: 0.0, green: 0.37, blue: 0.40)
                let color = fast ? fastColor : slow ? slowColor : Color.primary
                Text(pace.label)
                    .font(.system(size: 16, weight: .semibold, design: .rounded))
                    .monospacedDigit().foregroundStyle(color)
                GeometryReader { geometry in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.secondary.opacity(0.17))
                        Capsule().fill(fast ? Color.red : tint)
                            .frame(width: geometry.size.width * CGFloat(pace.consumed))
                        Rectangle().fill(Color.primary)
                            .frame(width: 2, height: 8)
                            .offset(x: min(geometry.size.width - 2, max(0, geometry.size.width * CGFloat(pace.elapsed) - 1)))
                    }
                }.frame(height: 4)
                Text("\(Int((pace.consumed * 100).rounded()))% / \(Int((pace.elapsed * 100).rounded()))%")
                    .font(.system(size: 10)).monospacedDigit().foregroundStyle(.secondary)
                    .lineLimit(1)
            } else {
                Text("—").font(.system(size: 16, weight: .medium)).foregroundStyle(.secondary)
                Text(metric == nil ? "未取得" : "推定不可").font(.system(size: 10)).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .help("観測時の消費率 ÷ 時間経過率。1.0×が均等消費。棒は消費、線は経過時間。開始直後・不明な期間は推定しません。")
        .accessibilityElement(children: .combine)
        .accessibilityLabel(title + " 平均消費ペース")
        .accessibilityValue(metric.flatMap { QuotaPace($0, observedAt: observation) }.map {
            $0.label + "、消費 \(Int(($0.consumed * 100).rounded()))%、経過 \(Int(($0.elapsed * 100).rounded()))%"
        } ?? "推定不可")
    }
}

struct Panel: View {
    @ObservedObject var monitor: Monitor
    @AppStorage("quotaDisplayMode") private var displayMode: QuotaDisplayMode = .remaining
    private let accountWidth: CGFloat = 124
    private let quotaWidth: CGFloat = 105
    private let gap: CGFloat = 12

    @ViewBuilder
    private func quotaCell(_ metric: Report.Account.Window?, label: String, observation: Date?, tint: Color) -> some View {
        if displayMode == .pace {
            PaceCell(metric: metric, observation: observation, title: label, tint: tint)
        } else {
            QuotaCell(metric: metric, label: label, tint: tint)
        }
    }

    private func row(_ row: QuotaRow) -> some View {
        // Claude's cached status line has its own observation time. Codex is
        // queried when the snapshot is collected; only it may use that fallback.
        let observation = observedDate(row.account.observedAt) ?? (row.account.id == "codex" ? monitor.snapshotAt : nil)
        let tint: Color = row.account.id == "claude" ? .orange : .blue
        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .top, spacing: gap) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.account.source == "oauth-experiment" ? "Claude · OAuth" : row.account.id.capitalized)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(tint)
                    Text(row.account.name).font(.system(size: 13, weight: .semibold))
                        .lineLimit(1).help(row.account.name)
                    if let date = displayMode == .pace ? observation : observedDate(row.account.observedAt) {
                        Text("観測 " + compactTime(date) + (row.account.cached == true ? " (キャッシュ)" : ""))
                            .font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1)
                            .help(date.formatted(date: .abbreviated, time: .shortened))
                    }
                    if row.account.source == "oauth-experiment" && row.account.auth == "required" {
                        Text("認証確認が必要").font(.system(size: 10)).foregroundStyle(.secondary)
                    }
                }.frame(width: accountWidth, alignment: .leading)
                quotaCell(row.fiveHour, label: "5時間", observation: observation, tint: tint).frame(width: quotaWidth)
                quotaCell(row.sevenDay, label: "7日間", observation: observation, tint: tint).frame(width: quotaWidth)
            }.frame(minHeight: 42, alignment: .topLeading)
            // Codex can return windows other than the two standard durations.
            ForEach(row.extra.indices, id: \.self) { index in
                let metric = row.extra[index]
                HStack(alignment: .top, spacing: gap) {
                    Text(metric.label).font(.system(size: 11)).foregroundStyle(.secondary)
                        .lineLimit(1).help(metric.label)
                        .frame(width: accountWidth, alignment: .trailing)
                    quotaCell(metric, label: metric.label, observation: observation, tint: tint)
                        .frame(width: quotaWidth * 2 + gap)
                }
            }
        }.padding(.vertical, 6)
    }

    private func modeButton(_ mode: QuotaDisplayMode, _ title: String) -> some View {
        Button {
            displayMode = mode
        } label: {
            Text(title).font(.system(size: 11, weight: displayMode == mode ? .semibold : .regular))
                .foregroundStyle(displayMode == mode ? Color.primary : Color.secondary)
                .frame(maxWidth: .infinity).padding(.vertical, 4)
                .background {
                    if displayMode == mode {
                        RoundedRectangle(cornerRadius: 5).fill(Color(nsColor: .controlBackgroundColor))
                            .shadow(color: .black.opacity(0.10), radius: 1, y: 1)
                    }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(displayMode == mode ? .isSelected : [])
    }

    private func tableRows(_ rows: [QuotaRow]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(rows) { entry in
                row(entry)
                if entry.id != rows.last?.id { Divider() }
            }
        }
    }

    var body: some View {
        let rows = orderedAccounts(monitor.accounts).map { QuotaRow($0) }
        let estimatedHeight = rows.count * 58 + rows.reduce(0) { $0 + $1.extra.count * 47 }
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text("LLMeter").font(.system(size: 16, weight: .bold))
                Spacer()
                Text(monitor.status).font(.caption).foregroundStyle(.secondary)
                    .lineLimit(1).help(monitor.status)
                Button { Task { await monitor.reload(force: true) } } label: {
                    Image(systemName: "arrow.clockwise")
                }.disabled(monitor.busy).help("利用枠を更新")
            }
            if rows.isEmpty {
                Text("Web 画面からアカウントを追加できます。")
                    .font(.callout).foregroundStyle(.secondary).padding(.vertical, 12)
            } else {
                HStack(spacing: 8) {
                    HStack(spacing: 2) {
                        modeButton(.remaining, "残量")
                        modeButton(.pace, "ペース")
                    }
                    .padding(2)
                    .background(RoundedRectangle(cornerRadius: 7).fill(Color.secondary.opacity(0.13)))
                    .frame(width: 146)
                    .accessibilityElement(children: .contain)
                    .accessibilityLabel("表示モード")
                    Spacer()
                    if displayMode == .pace {
                        Text("1.0× = 均等｜消費 / 経過")
                            .font(.system(size: 10)).foregroundStyle(.secondary)
                            .help("期間の平均ペース。1.0×を超えるとリセットまでに枠を使い切るペースです。")
                    }
                }
                HStack(spacing: gap) {
                    Text("アカウント").frame(width: accountWidth, alignment: .leading)
                    Text("5時間").frame(width: quotaWidth, alignment: .leading)
                    Text("7日間").frame(width: quotaWidth, alignment: .leading)
                }.font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
                Divider()
                if estimatedHeight > 350 {
                    ScrollView { tableRows(rows) }.frame(height: 350)
                } else {
                    tableRows(rows)
                }
                Divider()
            }
            HStack {
                Button("Web で表示・アカウント追加") { NSWorkspace.shared.open(monitor.home) }
                    .disabled(!monitor.dashboardAvailable)
                Spacer()
                Button("終了") { NSApp.terminate(nil) }
            }.font(.system(size: 12))
        }.padding(14).frame(width: accountWidth + quotaWidth * 2 + gap * 2 + 32)
    }
}

@main
struct LLMeter: App {
    @NSApplicationDelegateAdaptor(Monitor.self) var monitor
    var body: some Scene {
        MenuBarExtra("LLMeter", systemImage: "gauge.medium") {
            Panel(monitor: monitor)
        }.menuBarExtraStyle(.window)
    }
}
