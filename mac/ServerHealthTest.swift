import Foundation

@main
struct ServerHealthTest {
    static func main() {
        func classify(_ text: String, _ status: Int = 200) -> ServerHealth {
            ServerHealth.classify(Data(text.utf8), status: status)
        }
        precondition(classify(#"{"service":"llmeter-dashboard","mode":"local"}"#) == .dashboard)
        precondition(classify(#"{"service":"llmeter-dashboard","mode":"receiver"}"#) == .incompatible)
        precondition(classify(#"{"service":"llmeter-dashboard","mode":"local"}"#, 302) == .incompatible)
        precondition(classify("<html>other service</html>") == .incompatible)
        precondition(classify("{}") == .incompatible)
        precondition(ServerHealth.absent.shouldStartStandalone(agentInstalled: false))
        precondition(!ServerHealth.absent.shouldStartStandalone(agentInstalled: true))
        precondition(!ServerHealth.dashboard.shouldStartStandalone(agentInstalled: false))
        precondition(!ServerHealth.incompatible.shouldStartStandalone(agentInstalled: false))
        print("health classification and ownership policy OK")
    }
}
