import Foundation

// Don't redirect localhost dashboard requests to an unrelated server.
final class LocalSessionDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum ServerHealth: Equatable {
    case dashboard
    case absent
    case incompatible

    func shouldStartStandalone(agentInstalled: Bool) -> Bool {
        self == .absent && !agentInstalled
    }

    private struct Identity: Decodable {
        let service: String
        let mode: String
    }

    static func classify(_ data: Data, status: Int) -> ServerHealth {
        guard status == 200, let identity = try? JSONDecoder().decode(Identity.self, from: data),
              identity.service == "llmeter-dashboard", identity.mode == "local" else {
            return .incompatible
        }
        return .dashboard
    }

    static func probe(home: URL, session: URLSession) async -> ServerHealth {
        do {
            var request = URLRequest(url: home.appendingPathComponent("api/health"))
            request.cachePolicy = .reloadIgnoringLocalCacheData
            request.timeoutInterval = 2
            let (data, response) = try await session.data(for: request)
            return classify(data, status: (response as? HTTPURLResponse)?.statusCode ?? 0)
        } catch let error as URLError where error.code == .cannotConnectToHost {
            return .absent
        } catch {
            return .incompatible
        }
    }
}
