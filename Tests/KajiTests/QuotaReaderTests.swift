// brook 2026-12-14: "Kaji app: run the TS CLI instead of quota.py (bundle it the way the app ships quota.py today;
// node is at /opt/homebrew/bin/node, also check the app's own fallback)".
import XCTest
@testable import Kaji

final class QuotaReaderTests: XCTestCase {
    /// The dev fallback (no bundle under `swift test`) is the package's committed CLI, and the real runner decodes it.
    func testRunnerDecodesTheKajiQuotaCLI() throws {
        XCTAssertTrue(Config.defaultQuotaScriptPath.hasSuffix("packages/quota/dist/cli.js"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: Config.defaultQuotaScriptPath))
        guard Config.nodeCandidates.contains(where: { FileManager.default.isExecutableFile(atPath: $0) }) else {
            throw XCTSkip("no node at the probed paths")
        }
        setenv("HELM_QUOTA_OFFLINE", "1", 1)
        defer { unsetenv("HELM_QUOTA_OFFLINE") }
        switch QuotaStore.runScript(path: Config.defaultQuotaScriptPath) {
        case .success(let snap): XCTAssertNotNil(snap.providers["claude"])
        case .failure(let msg): XCTFail("kaji-quota failed: \(msg)")
        }
    }

    func testNodeCandidatesCoverHomebrew() {
        XCTAssertEqual(Array(Config.nodeCandidates.prefix(2)), ["/opt/homebrew/bin/node", "/usr/local/bin/node"])
    }
}
