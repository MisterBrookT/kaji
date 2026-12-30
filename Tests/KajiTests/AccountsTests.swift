import XCTest
@testable import Kaji

final class AccountsTests: XCTestCase {
    private func account(_ id: String, _ provider: String = "claude", ready: Bool? = true) -> AccountQuota {
        AccountQuota(id: id, provider: provider, label: id, ready: ready, limits: nil)
    }

    func testSnapshotDecodesProvidersAndAccounts() throws {
        let json = #"{"claude":{"limits":{"five_hour_used_percent":40}},"accounts":[{"id":"own","provider":"claude","label":"brook","ready":true,"limits":{"seven_day_used_percent":70,"seven_day_resets_at":1781774199}},{"id":"codex","provider":"codex","label":"codex"}]}"#
        let snap = try JSONDecoder().decode(QuotaSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(snap.providers["claude"]?.limits?.fiveHourUsedPercent, 40)
        XCTAssertNil(snap.providers["accounts"])
        XCTAssertEqual(snap.accounts.map(\.id), ["own", "codex"])
        XCTAssertEqual(snap.accounts[0].limits?.sevenDayUsedPercent, 70)
        XCTAssertNil(snap.accounts[1].limits)
    }

    func testSnapshotWithoutAccountsStillDecodes() throws {
        let snap = try JSONDecoder().decode(QuotaSnapshot.self, from: Data(#"{"codex":{"tokens_today":0}}"#.utf8))
        XCTAssertEqual(snap.accounts, [])
        XCTAssertNotNil(snap.providers["codex"])
    }

    // brook, 11-13: "Kaji = display only: reads, writes nothing to
    // accounts-usage.json". The account in use is phi's printout (phi.db kv route),
    // not a Kaji copy of the band rule.
    func testSnapshotDecodesRealFetchTime() throws {
        let json = #"{"accounts":[{"id":"own","provider":"claude","label":"brook","checked_at":1700000000000,"limits":{"five_hour_used_percent":1}},{"id":"b","provider":"claude","label":"b","checked_at":null}]}"#
        let snap = try JSONDecoder().decode(QuotaSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(snap.accounts[0].checkedAt, 1_700_000_000_000)
        XCTAssertNil(snap.accounts[1].checkedAt)
    }

    // brook 12-06: no account pin. The account in use is phi's printout only, and Kaji writes nothing under ~/.phi.
    func testCurrentClaudeFollowsRouteJSONOnly() throws {
        XCTAssertEqual(AccountRouting.currentClaudeID(current: PhiRoute(claude: "a", codex: "x")), "a")
        XCTAssertNil(AccountRouting.currentClaudeID(current: PhiRoute()), "no route printout = no current account; Kaji does not guess")
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        XCTAssertEqual(PhiAccountsFiles(home: dir).current, PhiRoute(), "no route printout")
    }

    func testRouteJSONRead() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let files = PhiAccountsFiles(home: dir)
        try seedPhiRoute(dir, #"{"provider":"phi-anthropic","model":"claude-fable-5-2","account":"old","accounts":{"claude":"bench","codex":"apple"},"stage":0,"reason":"Auto policy","since":1}"#)
        XCTAssertEqual(files.current, PhiRoute(claude: "bench", codex: "apple"))
        try seedPhiRoute(dir, #"{"account":"own","accounts":{}}"#)
        XCTAssertEqual(files.current, PhiRoute(claude: "own", codex: nil), "falls back to `account`")
        try seedPhiRoute(dir, #"{"account":null}"#)
        XCTAssertEqual(files.current, PhiRoute())
        try seedPhiRoute(dir, "not json")
        XCTAssertEqual(files.current, PhiRoute())
    }

    // 2026-12-30 (phi and pix are being separated): the route moves from ~/.phi/phi.db to ~/.pix/pix.db. Kaji knows both.
    func testRouteFromOldAndNewPlace() throws {
        func route(_ old: (String, Int)?, _ new: (String, Int)?, moved: Bool = false) throws -> String? {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: dir) }
            let phi = dir.appendingPathComponent("phi"), pix = dir.appendingPathComponent("pix")
            if let old { try seedKv(phi, "phi.db", "route", #"{"account":"\#(old.0)"}"#, old.1) }
            if let new { try seedKv(pix, "pix.db", "route", #"{"account":"\#(new.0)"}"#, new.1) }
            if moved { try seedKv(pix, "pix.db", "moved", "true", 1) }
            return PhiAccountsFiles(home: phi, pix: pix).current.claude
        }
        XCTAssertEqual(try route(("old", 5), nil), "old")
        XCTAssertEqual(try route(nil, ("new", 5)), "new")
        XCTAssertEqual(try route(("old", 5), ("new", 9)), "new")
        XCTAssertEqual(try route(("old", 9), ("new", 5)), "old")
        XCTAssertEqual(try route(("old", 9), ("new", 5), moved: true), "new", "the marker decides for good")
        XCTAssertNil(try route(("old", 9), nil, moved: true), "moved and no route: none, not the old one")
    }

    @MainActor func testMenuBarRingsReplaceCoveredProviders() {
        func v(_ id: String, logo: String? = nil) -> ProviderView {
            ProviderView(id: id, mark: id, displayName: id, fiveHourPercent: 10, weekPercent: nil,
                         resetDate: nil, weekResetDate: nil, logoKey: logo)
        }
        let rings = QuotaStore.menuBarRings(
            accounts: [v("account:own", logo: "claude"), v("account:codex", logo: "codex")],
            providers: [v("claude"), v("cursor"), v("codex")], count: 4)
        XCTAssertEqual(rings.map(\.id), ["account:own", "account:codex", "cursor"])
        XCTAssertEqual(QuotaStore.menuBarRings(accounts: [], providers: [v("claude")], count: 3).map(\.id), ["claude"])
    }
}


import SQLite3
/// phi's route printout as phi writes it (brook 11-20: phi.db kv "route", plugins/core/phidb.ts schema).
func seedPhiRoute(_ dir: URL, _ json: String) throws { try seedKv(dir, "phi.db", "route", json, 0) }
func seedKv(_ dir: URL, _ file: String, _ key: String, _ json: String, _ updated: Int) throws {
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    var db: OpaquePointer?
    defer { sqlite3_close(db) }
    guard sqlite3_open(dir.appendingPathComponent(file).path, &db) == SQLITE_OK else { throw CocoaError(.fileWriteUnknown) }
    sqlite3_exec(db, "CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT, updated INTEGER)", nil, nil, nil)
    var st: OpaquePointer?
    defer { sqlite3_finalize(st) }
    sqlite3_prepare_v2(db, "INSERT INTO kv(key,value,updated) VALUES('\(key)',?,\(updated)) ON CONFLICT(key) DO UPDATE SET value=excluded.value", -1, &st, nil)
    sqlite3_bind_text(st, 1, json, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
    sqlite3_step(st)
}
