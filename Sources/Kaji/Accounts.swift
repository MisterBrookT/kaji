import Foundation
import SQLite3

// MARK: - Accounts (shared with phi accountkit)
//
// Kaji is display only. kaji-quota emits one entry per account under "accounts"
// (numbers + the time each was really fetched). Which account is in use is
// phi's decision: Kaji reads phi's printout (phi.db kv "route", brook 11-20:
// code-written state is in ~/.phi/phi.db) and never derives it. The route moves
// to ~/.pix/pix.db (2026-12-30, phi and pix are being separated). Kaji writes
// nothing under ~/.phi (brook 12-06: the account pin is gone).

struct AccountQuota: Codable, Equatable {
    let id: String
    let provider: String
    let label: String
    let ready: Bool?
    let limits: ProviderLimits?
    /// Epoch ms the reading was really fetched (kaji-quota `checked_at`: cache
    /// fetch time, never "now" for a cached number); nil = unknown.
    var checkedAt: Double? = nil

    enum CodingKeys: String, CodingKey {
        case id, provider, label, ready, limits
        case checkedAt = "checked_at"
    }
}

/// phi's printout of the route it is using (phi.db kv "route"). Read-only.
struct PhiRoute: Equatable {
    var claude: String?
    var codex: String?
}

/// What a single account row can honestly claim.
enum AccountState: Equatable {
    case ok
    case signedOut      // profile has no login (ready == false)
    case unknown        // signed in, but no quota reading
    case stale          // last reading older than `staleAfterMs`
}

struct PhiAccountsFiles {
    var home: URL
    /// pix's own folder; nil = only phi's is read.
    var pix: URL? = nil

    static var standard: PhiAccountsFiles {
        let env = ProcessInfo.processInfo.environment, user = FileManager.default.homeDirectoryForCurrentUser
        func folder(_ name: String, _ hidden: String) -> URL {
            env[name].map { URL(fileURLWithPath: $0) } ?? user.appendingPathComponent(hidden)
        }
        return PhiAccountsFiles(home: folder("PHI_HOME", ".phi"), pix: folder("PIX_HOME", ".pix"))
    }

    /// The value for `key`: pix.db's once that has the row `moved`; until then the newer of the two rows.
    func kv(_ key: String) -> Any? {
        let old = Self.row(home.appendingPathComponent("phi.db"), key)
        guard let db = pix?.appendingPathComponent("pix.db") else { return old?.value }
        let new = Self.row(db, key)
        if Self.row(db, "moved")?.value as? Bool == true { return new?.value }
        guard let new, new.updated >= old?.updated ?? 0 else { return old?.value }
        return new.value
    }

    /// One kv row (JSON value, ms), read-only; nil when absent.
    private static func row(_ file: URL, _ key: String) -> (value: Any, updated: Int64)? {
        var db: OpaquePointer?
        defer { sqlite3_close(db) }
        let path = file.path
        guard FileManager.default.fileExists(atPath: path),
              sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { return nil }
        sqlite3_busy_timeout(db, 2000)
        var st: OpaquePointer?
        defer { sqlite3_finalize(st) }
        guard sqlite3_prepare_v2(db, "SELECT value, updated FROM kv WHERE key=?", -1, &st, nil) == SQLITE_OK else { return nil }
        sqlite3_bind_text(st, 1, key, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        guard sqlite3_step(st) == SQLITE_ROW, let t = sqlite3_column_text(st, 0) else { return nil }
        guard let value = try? JSONSerialization.jsonObject(with: Data(String(cString: t).utf8), options: [.fragmentsAllowed]) else { return nil }
        return (value, sqlite3_column_int64(st, 1))
    }

    /// Account phi is using per provider, from phi's printout (kv "route"):
    /// `accounts.claude ?? account`, `accounts.codex`. Empty when missing.
    var current: PhiRoute {
        let d = kv("route") as? [String: Any] ?? [:]
        let per = d["accounts"] as? [String: Any]
        func id(_ v: Any?) -> String? { (v as? String).flatMap { $0.isEmpty ? nil : $0 } }
        return PhiRoute(claude: id(per?["claude"]) ?? id(d["account"]), codex: id(per?["codex"]))
    }
}

enum AccountRouting {
    static let staleAfterMs: Double = 15 * 60 * 1000

    /// % left of one window (100 - used); nil stays nil, never 100.
    static func left(_ used: Double?) -> Double? {
        used.map { min(100, max(0, 100 - $0)) }
    }

    static func state(ready: Bool?, hasReading: Bool, checkedAt: Double?, nowMs: Double) -> AccountState {
        if ready == false { return .signedOut }
        if !hasReading { return .unknown }
        if let checkedAt, nowMs - checkedAt > staleAfterMs { return .stale }
        return .ok
    }

    /// % left = 100 - the tighter window's used %.
    static func percentLeft(_ v: ProviderView) -> Double? {
        let used = [v.fiveHourPercent, v.weekPercent].compactMap { $0 }.max()
        return used.map { max(0, 100 - $0) }
    }

    /// The Claude account in use: whatever phi printed (phi.db kv route); nil when none.
    static func currentClaudeID(current: PhiRoute) -> String? { current.claude }
}

/// Account copy, kept pure so tests can pin the wording.
enum AccountCopy {
    static func header(active: String?) -> String {
        "Using \(active ?? "—") · Auto"
    }

    static func summary(left: Double?, state: AccountState) -> String {
        switch state {
        case .signedOut: return "signed out"
        case .unknown: return "unknown"
        case .stale: return left.map { "\(Int($0.rounded()))% left · stale" } ?? "stale"
        case .ok: return left.map { "\(Int($0.rounded()))% left" } ?? "unknown"
        }
    }
}

/// Which account rows are open. Until the user toggles one, only the active
/// account is open; after that the user's choice survives refreshes.
struct AccountExpansion: Equatable {
    private(set) var userChoice: Set<String>?

    func isExpanded(_ id: String, active: Bool) -> Bool {
        userChoice?.contains(id) ?? active
    }

    mutating func toggle(_ id: String, accounts: [ProviderView]) {
        var set = userChoice ?? Set(accounts.filter(\.isActiveAccount).map(\.id))
        if set.contains(id) { set.remove(id) } else { set.insert(id) }
        userChoice = set
    }
}
