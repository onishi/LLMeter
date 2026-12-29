import SwiftUI
import AppKit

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

@MainActor
final class Monitor: NSObject, ObservableObject, NSApplicationDelegate {
    @Published var accounts: [Report.Account] = []
    @Published var status = "起動中…"
    @Published var busy = false
    let home = URL(string: "http://127.0.0.1:49321/")!
    let server = Process()

    func applicationDidFinishLaunching(_ notification: Notification) {
        let resources = Bundle.main.resourceURL!
        server.executableURL = resources.appendingPathComponent("run")
        server.currentDirectoryURL = resources
        server.environment = ["HOME": NSHomeDirectory(), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]
        do { try server.run() }
        catch { status = "Web サーバーを起動できません"; return }
        Task {
            try? await Task.sleep(nanoseconds: 800_000_000)
            while server.isRunning {
                await reload()
                try? await Task.sleep(nanoseconds: 30_000_000_000)
            }
            status = "起動失敗。ポート 49321 を確認してください"
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        if server.isRunning { server.terminate() }
    }

    func reload(force: Bool = false) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            var request = URLRequest(url: home.appendingPathComponent("api/usage"))
            if force {
                request.httpMethod = "POST"
                request.setValue("refresh", forHTTPHeaderField: "X-LLMeter")
            }
            let (data, _) = try await URLSession.shared.data(for: request)
            let report = try JSONDecoder().decode(Report.self, from: data)
            accounts = report.services ?? []
            let parser = ISO8601DateFormatter()
            parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            let stamp = parser.date(from: report.updatedAt ?? "")?.formatted(date: .omitted, time: .shortened)
            status = report.error ?? ((stamp ?? "—") + " 更新" + (report.sync == "error" ? " ・ 同期失敗" : ""))
        } catch { status = "サーバーに接続できません" }
    }
}

struct Panel: View {
    @ObservedObject var monitor: Monitor

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("LLMeter").font(.title2.bold())
                Spacer()
                Text(monitor.status).font(.caption).foregroundStyle(.secondary)
                Button { Task { await monitor.reload(force: true) } } label: {
                    Image(systemName: "arrow.clockwise")
                }.disabled(monitor.busy)
            }
            if monitor.accounts.isEmpty { Text("Web 画面からアカウントを追加できます。") }
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(monitor.accounts, id: \.key) { account in
                        Text(account.id.capitalized + "  ·  " + account.name).bold()
                        if let stamp = account.observedAt {
                            Text("観測 " + stamp).font(.caption).foregroundStyle(.secondary)
                        }
                        let active = account.metrics.filter { ($0.resetsAt ?? .infinity) > Date().timeIntervalSince1970 }
                        if active.isEmpty { Text("利用枠のデータなし").foregroundStyle(.secondary) }
                        ForEach(active.indices, id: \.self) { index in
                            let metric = active[index]
                            HStack {
                                Text(metric.label)
                                Spacer()
                                if let reset = metric.resetsAt {
                                    Text(Date(timeIntervalSince1970: reset).formatted(date: .abbreviated, time: .shortened) + " ↻")
                                        .font(.caption).foregroundStyle(.secondary)
                                }
                                Text("\(metric.remainingPercent)%").monospacedDigit()
                            }
                            ProgressView(value: Double(metric.remainingPercent), total: 100)
                                .tint(account.id == "claude" ? .orange : .blue)
                        }
                        Divider()
                    }
                }
            }.frame(height: min(360, CGFloat(monitor.accounts.count) * 180))
            HStack {
                Button("Web で表示・アカウント追加") { NSWorkspace.shared.open(monitor.home) }
                Spacer()
                Button("終了") { NSApp.terminate(nil) }
            }
        }.padding(18).frame(width: 370)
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
