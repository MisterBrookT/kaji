// Kaji quota reader: every harness's quota and today's usage, one JSON shape.
// TypeScript port of Resources/quota.py (brook 12-14: one package, Kaji app and phi both read it).
// `kaji-quota --json` prints the shape quota.py --json printed, field for field.
//
// Sources (what each harness exposes locally):
//   claude-code: ~/.claude/projects/**/*.jsonl message.usage (ccusage reads the same); limits from the OAuth usage endpoint.
//   codex:       ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl token_count events; limits from `codex app-server`.
//   opencode:    ~/.local/share/opencode/storage/message/<ses>/<msg>.json tokens.
//   kiro:        ~/.kiro/sessions/cli/*.json, session count only (no tokens on disk).
//   cursor:      DashboardService period usage (api / auto pools on the 5h / 7d slots).
//   minimax:     `mmx quota show`. ark-agent: Volcengine GetAFPUsage (signed OpenAPI).
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
// ── python-compatible helpers ───────────────────────────────────────────────
/** Python truthiness: {}, [], "", 0, null are false. */
export const truthy = (v) => v === null || v === undefined ? false
    : typeof v === "boolean" ? v
        : typeof v === "number" ? v !== 0 && !Number.isNaN(v)
            : typeof v === "string" ? v.length > 0
                : Array.isArray(v) ? v.length > 0
                    : typeof v === "object" ? Object.keys(v).length > 0
                        : true;
const isDict = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v) => typeof v === "number";
const deepEqual = (a, b) => {
    if (a === b)
        return true;
    if (typeof a !== typeof b || a === null || b === null || typeof a !== "object")
        return false;
    if (Array.isArray(a) !== Array.isArray(b))
        return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every(k => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
};
const expand = (p, home) => p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p;
const realpath = (p) => { try {
    return realpathSync(p);
}
catch {
    return resolve(p);
} };
const stat = (p) => { try {
    return statSync(p);
}
catch {
    return undefined;
} };
const isDir = (p) => stat(p)?.isDirectory() ?? false;
const isFile = (p) => stat(p)?.isFile() ?? false;
const mtime = (p) => { const s = statSync(p); return s.mtimeMs / 1000; };
/** A token count as int. Missing/None/garbage -> 0 (bool is not a count). */
export const toInt = (v) => typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0;
const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d+))?)?)?)?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?)?$/;
/** Python 3.11 datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp(); naive = local time. */
export function isoEpoch(s) {
    const m = ISO.exec(s.trim() === s ? s : "");
    if (!m)
        return undefined;
    const [, y, mo, d, h = "0", mi = "0", se = "0", frac, tz] = m;
    const us = frac ? Number((frac + "000000").slice(0, 6)) : 0;
    const parts = [Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se)];
    let ms;
    if (!tz)
        ms = new Date(...parts).getTime();
    else {
        ms = Date.UTC(...parts);
        if (tz !== "Z") {
            const t = tz.replace(/:/g, ""), sign = t[0] === "-" ? -1 : 1;
            const off = Number(t.slice(1, 3)) * 3600 + Number(t.slice(3, 5) || 0) * 60 + Number(t.slice(5, 7) || 0);
            ms -= sign * off * 1000;
        }
    }
    return Number.isNaN(ms) ? undefined : ms / 1000 + us / 1e6;
}
/** A reset timestamp as epoch seconds: unix epoch (codex/minimax) or ISO-8601 (claude/ark). */
export function resetEpoch(v) {
    if (typeof v === "boolean")
        return undefined;
    if (typeof v === "number")
        return v;
    if (typeof v === "string")
        return isoEpoch(v);
    return undefined;
}
export class HttpError extends Error {
    code;
    retryAfter;
    constructor(code, retryAfter) {
        super(`HTTP ${code}`);
        this.code = code;
        this.retryAfter = retryAfter;
    }
}
const LIMITS_TTL = 180, CODEX_LIMITS_TTL = 300, CLAUDE_LIMITS_TTL = 3600;
/** A cache serves a failed fetch at most this long; past it the reading is gone ("no data · check sign-in"). */
export const STALE_LIMITS_MAX_AGE = 6 * 3600;
const CLAUDE_OAUTH_TOKEN_URL = "https://console.anthropic.com/v1/oauth/token";
const CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
export const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
export class Ctx {
    home;
    env;
    nowFixed;
    NOW;
    TODAY_START;
    offline;
    cacheDir;
    codexSessions;
    arkAgentKey;
    localEnv;
    cliSearchDirs;
    /** Cache name -> epoch ms its reading was really fetched (this run). */
    fetched = new Map();
    warn = msg => process.stderr.write("[quota] " + msg + "\n");
    constructor(o = {}) {
        this.env = o.env ?? process.env;
        this.home = o.home ?? this.env.HOME ?? homedir();
        const fixed = o.now ?? (this.env.KAJI_QUOTA_NOW ? Number(this.env.KAJI_QUOTA_NOW) : undefined);
        this.nowFixed = fixed;
        this.NOW = this.time();
        // LOCAL midnight, not UTC: "today" is the user's day (ccusage buckets by local date too).
        const d = new Date(this.NOW * 1000);
        d.setHours(0, 0, 0, 0);
        this.TODAY_START = d.getTime() / 1000;
        this.offline = o.offline ?? truthy(this.env.HELM_QUOTA_OFFLINE);
        this.cacheDir = join(this.home, ".helm", "sessions");
        this.codexSessions = this.env.HELM_CODEX_SESSIONS || join(this.home, ".codex", "sessions");
        this.arkAgentKey = this.env.HELM_ARK_AGENT_KEY || join(this.home, ".config", "ark", "agent-key");
        let envPath = this.env.KAJI_VOLCENGINE_ENV || this.env.KAJI_GAUGE_VOLCENGINE_ENV;
        if (!envPath) {
            const kaji = join(this.home, ".config", "kaji", "volcengine.env"), legacy = join(this.home, ".config", "kaji-gauge", "volcengine.env");
            envPath = existsSync(kaji) || !existsSync(legacy) ? kaji : legacy;
        }
        this.localEnv = readEnvFile(envPath);
        // A .app launched from Finder inherits a minimal PATH; probe the usual install prefixes too.
        this.cliSearchDirs = ["/opt/homebrew/bin", "/usr/local/bin", join(this.home, ".local", "bin"), join(this.home, ".bun", "bin"),
            join(this.home, ".volta", "bin"), "/opt/homebrew/opt/node/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
    }
    time() { return this.nowFixed ?? Date.now() / 1000; }
    secret(...names) { for (const n of names) {
        const v = this.env[n] || this.localEnv[n];
        if (v)
            return v;
    } return ""; }
}
function readEnvFile(path) {
    const out = {};
    let text;
    try {
        text = readFileSync(path, "utf8");
    }
    catch {
        return out;
    }
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#") || !line.includes("="))
            continue;
        const i = line.indexOf("="), key = line.slice(0, i).trim(), value = line.slice(i + 1).trim().replace(/^['"]+|['"]+$/g, "");
        if (key)
            out[key] = value;
    }
    return out;
}
// ── cached live limits ──────────────────────────────────────────────────────
/** A cached snapshot is valid only until its own windows reset. */
function cacheIsCurrent(c, data) {
    if (!isDict(data))
        return false;
    for (const w of ["five_hour", "seven_day"]) {
        const r = resetEpoch(data[w + "_resets_at"]);
        if (r !== undefined && r <= c.time())
            return false;
    }
    return true;
}
/** When the reading limitsCached(name) returned was fetched (epoch ms); undefined when none. */
export const fetchedAtMs = (c, name) => c.fetched.get(name);
/**
 * Cached on disk (~/.helm/sessions/<name>) so the 30 s UI poll does not hit providers. A failed fetch backs off a full
 * TTL (or Retry-After) and serves the cache, but never one older than STALE_LIMITS_MAX_AGE.
 */
export async function limitsCached(c, name, fetch, ttl = LIMITS_TTL) {
    const path = join(c.cacheDir, name), retryPath = path + ".retry-at";
    c.fetched.delete(name);
    try {
        const m = mtime(path);
        if (c.time() - m < ttl) {
            const cached = JSON.parse(readFileSync(path, "utf8"));
            if (cacheIsCurrent(c, cached)) {
                c.fetched.set(name, Math.trunc(m * 1000));
                return cached;
            }
        }
    }
    catch { /* miss */ }
    let retryAt = 0;
    try {
        const v = Number(readFileSync(retryPath, "utf8").trim());
        if (!Number.isNaN(v))
            retryAt = v;
    }
    catch { /* none */ }
    let data = null;
    if (!c.offline && c.time() >= retryAt) {
        try {
            data = await fetch();
            if (!truthy(data))
                throw new Error("no limits");
            rmSync(retryPath, { force: true });
        }
        catch (e) {
            const retryAfter = e instanceof HttpError && e.retryAfter !== undefined ? e.retryAfter : ttl;
            try {
                mkdirSync(c.cacheDir, { recursive: true });
                writeFileSync(retryPath, String(c.time() + Math.max(retryAfter, ttl)));
            }
            catch { /* best effort */ }
            data = null;
        }
    }
    if (truthy(data)) {
        c.fetched.set(name, Math.trunc(c.time() * 1000));
        try {
            mkdirSync(c.cacheDir, { recursive: true });
            const tmp = `${path}.${process.pid}.tmp`; // atomic: a torn write would poison every reader for a TTL
            writeFileSync(tmp, JSON.stringify(data));
            renameSync(tmp, path);
        }
        catch { /* best effort */ }
        return data;
    }
    try {
        const m = mtime(path);
        if (c.time() - m > STALE_LIMITS_MAX_AGE)
            return null;
        const cached = JSON.parse(readFileSync(path, "utf8"));
        c.fetched.set(name, Math.trunc(m * 1000));
        return cached;
    }
    catch {
        return null;
    }
}
// ── claude ──────────────────────────────────────────────────────────────────
/** Usable access token; expiresAt 0/missing means unknown (team logins), only a real past time is rejected. */
export function usableClaudeToken(c, creds) {
    try {
        const oauth = creds.claudeAiOauth;
        if (!isDict(oauth))
            return null;
        const token = oauth.accessToken || null;
        if (!token)
            return null;
        const exp = Number(oauth.expiresAt || 0) / 1000;
        if (Number.isNaN(exp))
            return null;
        if (exp > 0 && exp <= c.time() + 60)
            return null;
        return token;
    }
    catch {
        return null;
    }
}
export const claudeFileStore = (path) => ({
    label: "credentials file",
    read() { try {
        return readFileSync(path, "utf8");
    }
    catch {
        return null;
    } },
    write(text) {
        const dir = mkdtempSync(join(dirname(path), ".kaji-credentials-")), tmp = join(dir, "c");
        try {
            writeFileSync(tmp, text, { mode: 0o600 });
            renameSync(tmp, path);
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
    },
});
const security = (args, input) => spawnSync("security", args, { encoding: "utf8", timeout: 5000, input });
export const claudeKeychainStore = (service = CLAUDE_KEYCHAIN_SERVICE) => ({
    label: "keychain",
    read() {
        try {
            const r = security(["find-generic-password", "-s", service, "-w"]);
            if (r.status === 0 && r.stdout.trim())
                return r.stdout.trim();
        }
        catch { /* none */ }
        return null;
    },
    write(text) {
        const r = security(["find-generic-password", "-s", service]);
        const line = (r.stdout ?? "").split("\n").map(l => l.trim()).find(l => l.startsWith('"acct"<blob>="') && l.endsWith('"'));
        if (!line)
            throw new Error("keychain account not found");
        const account = line.slice('"acct"<blob>="'.length, -1);
        // The secret goes over stdin (`security -i`), never argv.
        if (/['\n]/.test(text) || /['\n]/.test(account))
            throw new Error("credential not safely quotable");
        const w = security(["-i"], `add-generic-password -U -a '${account}' -s '${service}' -w '${text}'\n`);
        if (w.status !== 0 || (w.stderr ?? "").trim())
            throw new Error("security add-generic-password failed");
    },
});
/** Test seams: the credential stores and the token-refresh POST. */
export const claudeSeams = {
    stores: (c) => [claudeFileStore(join(c.home, ".claude", ".credentials.json")), claudeKeychainStore()],
    postRefresh: async (c, refreshToken) => {
        const r = await fetch(CLAUDE_OAUTH_TOKEN_URL, { method: "POST", signal: AbortSignal.timeout(10_000),
            headers: { "Content-Type": "application/json", "User-Agent": claudeUserAgent(c) },
            body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: CLAUDE_OAUTH_CLIENT_ID }) });
        if (!r.ok)
            throw httpError(r);
        return await r.json();
    },
    getUsage: (c, token) => getClaudeUsage(c, token),
};
function loadClaudeCredentials(store) {
    const text = store.read();
    if (!text)
        return null;
    try {
        const d = JSON.parse(text);
        return isDict(d?.claudeAiOauth) ? d : null;
    }
    catch {
        return null;
    }
}
/** Refresh `store`'s credential and write it back; re-reads first and before writing so a concurrent rotation wins. */
async function refreshClaudeToken(c, store, stale) {
    const creds = loadClaudeCredentials(store);
    if (!creds)
        return null;
    const oauth = creds.claudeAiOauth;
    if (oauth.accessToken !== stale)
        return usableClaudeToken(c, creds);
    const refreshToken = oauth.refreshToken;
    if (!refreshToken)
        return null;
    let resp, access;
    try {
        resp = await claudeSeams.postRefresh(c, refreshToken);
        access = resp?.access_token;
    }
    catch (e) {
        c.warn(`claude token refresh failed (${errName(e)}); run \`claude\` to sign in again`);
        return null;
    }
    if (!access) {
        c.warn("claude token refresh returned no access token");
        return null;
    }
    const latest = loadClaudeCredentials(store);
    if (!latest || latest.claudeAiOauth.refreshToken !== refreshToken) {
        c.warn("claude credential changed during refresh; keeping stored copy");
        return latest ? usableClaudeToken(c, latest) : access;
    }
    const o = { ...latest.claudeAiOauth, accessToken: access };
    if (resp.refresh_token)
        o.refreshToken = resp.refresh_token;
    const exp = Number(resp.expires_in);
    o.expiresAt = resp.expires_in !== undefined && resp.expires_in !== null && !Number.isNaN(exp) ? Math.trunc((c.time() + exp) * 1000) : 0;
    if (resp.scope)
        o.scopes = String(resp.scope).split(/\s+/).filter(Boolean);
    try {
        store.write(JSON.stringify({ ...latest, claudeAiOauth: o }));
    }
    catch (e) {
        c.warn(`claude token refreshed but saving to ${store.label} failed (${errName(e)}); run \`claude\` to sign in again`);
    }
    return access;
}
const errName = (e) => e?.name === "Error" ? e.constructor?.name ?? "Error" : e?.name ?? "Error";
/** Serialize refreshes across concurrent readers (app + CLI): a lock directory, broken after 60 s. */
async function refreshLock(c) {
    mkdirSync(c.cacheDir, { recursive: true });
    const dir = join(c.cacheDir, "claude-token-refresh.lock.d"), until = Date.now() + 30_000;
    for (;;) {
        try {
            mkdirSync(dir);
            return () => rmSync(dir, { recursive: true, force: true });
        }
        catch (e) {
            if (e.code !== "EEXIST")
                throw e;
            const s = stat(dir);
            if (s && Date.now() - s.mtimeMs > 60_000) {
                rmSync(dir, { recursive: true, force: true });
                continue;
            }
            if (Date.now() > until)
                throw new Error("refresh lock busy");
            await new Promise(r => setTimeout(r, 100));
        }
    }
}
/** First usable credential across stores; refresh a near-expiry (or server-rejected) token in place. */
export async function claudeOauthToken(c, rejected) {
    for (const store of claudeSeams.stores(c)) {
        const creds = loadClaudeCredentials(store);
        if (!creds)
            continue;
        const token = usableClaudeToken(c, creds);
        if (token && token !== rejected)
            return token;
        if (!creds.claudeAiOauth.refreshToken)
            continue;
        let unlock;
        try {
            unlock = await refreshLock(c);
        }
        catch {
            unlock = undefined;
        }
        let refreshed;
        try {
            refreshed = await refreshClaudeToken(c, store, creds.claudeAiOauth.accessToken);
        }
        finally {
            unlock?.();
        }
        if (refreshed)
            return refreshed;
    }
    return null;
}
let userAgent;
/** Match the installed Claude Code version; stale versions are rate-limited. */
function claudeUserAgent(c) {
    if (userAgent)
        return userAgent;
    for (const exe of [join(c.home, ".local", "bin", "claude"), join(c.home, ".claude", "local", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]) {
        if (!isFile(exe))
            continue;
        try {
            const r = spawnSync(exe, ["--version"], { encoding: "utf8", timeout: 5000 });
            const v = (r.stdout ?? "").trim().split(/\s+/)[0];
            if (r.status === 0 && v)
                return (userAgent = "claude-code/" + v);
        }
        catch { /* next */ }
    }
    return (userAgent = "claude-code/2.1.241");
}
const httpError = (r) => { const ra = Number(r.headers.get("Retry-After")); return new HttpError(r.status, r.headers.get("Retry-After") !== null && !Number.isNaN(ra) ? ra : undefined); };
async function getClaudeUsage(c, token) {
    const r = await fetch("https://api.anthropic.com/api/oauth/usage", { signal: AbortSignal.timeout(10_000), headers: {
            Authorization: "Bearer " + token, "anthropic-beta": "oauth-2025-04-20", "User-Agent": claudeUserAgent(c), "Content-Type": "application/json"
        } });
    if (!r.ok)
        throw httpError(r);
    return parseClaudeUsage(await r.json());
}
/** Anthropic /api/oauth/usage payload -> limits. A window without utilization is omitted, never zero-filled. */
export function parseClaudeUsage(payload) {
    if (!isDict(payload))
        return null;
    const out = {};
    for (const k of ["five_hour", "seven_day"]) {
        const w = payload[k] || {};
        if (!isDict(w))
            continue;
        if (w.utilization !== undefined && w.utilization !== null) {
            out[k + "_used_percent"] = w.utilization;
            if (truthy(w.resets_at))
                out[k + "_resets_at"] = w.resets_at;
        }
    }
    return truthy(out) ? out : null;
}
async function fetchClaudeLimits(c) {
    let token = await claudeOauthToken(c);
    if (!token)
        return null;
    try {
        return await claudeSeams.getUsage(c, token);
    }
    catch (e) {
        if (!(e instanceof HttpError) || e.code !== 401)
            throw e;
    }
    token = await claudeOauthToken(c, token); // server-revoked or clock-skewed: refresh once and retry
    return token ? claudeSeams.getUsage(c, token) : null;
}
export const claudeLimits = (c) => limitsCached(c, "claude-limits-cache.json", () => fetchClaudeLimits(c), CLAUDE_LIMITS_TTL);
// ── cursor ──────────────────────────────────────────────────────────────────
async function cursorToken(c) {
    const path = join(c.home, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
    if (!isFile(path))
        return null;
    try {
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(path, { readOnly: true });
        try {
            const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get("cursorAuth/accessToken");
            return row?.value ? String(row.value) : null;
        }
        finally {
            db.close();
        }
    }
    catch {
        return null;
    }
}
export function clampPct(v) {
    if (v === null || v === undefined || typeof v === "object")
        return null;
    const x = typeof v === "string" ? (v.trim() === "" ? NaN : Number(v.trim())) : Number(v);
    if (Number.isNaN(x))
        return null;
    return Math.max(0, Math.min(100, x));
}
const isoMs = (ms) => { const d = new Date(Math.trunc(ms)); return d.toISOString().slice(0, 19) + "." + String(d.getUTCMilliseconds()).padStart(3, "0") + "Z"; };
/** Cursor billingCycleEnd (epoch ms, number or digit string) -> ISO-8601 UTC with ms. */
export function msToIso(v) {
    if (typeof v === "string") {
        v = v.trim();
        if (!v)
            return null;
    }
    if (v === null || v === undefined || typeof v === "object")
        return null;
    const ms = Number(v);
    if (Number.isNaN(ms) || ms <= 0)
        return null;
    return isoMs(ms);
}
/** Outer five_hour <- apiPercentUsed, inner seven_day <- autoPercentUsed (flat or under planUsage). */
export function mapCursorPayload(d) {
    if (!isDict(d))
        return null;
    const plan = isDict(d.planUsage) ? d.planUsage : {};
    const out = {}, reset = msToIso(d.billingCycleEnd);
    const api = clampPct("apiPercentUsed" in plan ? plan.apiPercentUsed : d.apiPercentUsed);
    const auto = clampPct("autoPercentUsed" in plan ? plan.autoPercentUsed : d.autoPercentUsed);
    if (api !== null) {
        out.five_hour_used_percent = api;
        if (reset)
            out.five_hour_resets_at = reset;
    }
    if (auto !== null) {
        out.seven_day_used_percent = auto;
        if (reset)
            out.seven_day_resets_at = reset;
    }
    return truthy(out) ? out : null;
}
async function fetchCursorLimits(c) {
    const token = await cursorToken(c);
    if (!token)
        return null;
    const r = await fetch("https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage", { method: "POST", body: "{}", signal: AbortSignal.timeout(10_000),
        headers: { Authorization: "Bearer " + token, "Connect-Protocol-Version": "1", "Content-Type": "application/json" } });
    if (!r.ok)
        throw httpError(r);
    return mapCursorPayload(await r.json());
}
export const cursorLimits = (c) => limitsCached(c, "cursor-limits-cache.json", () => fetchCursorLimits(c));
// ── CLIs (codex, mmx) ───────────────────────────────────────────────────────
/** Absolute path to a CLI: PATH first, then the known install prefixes. */
export function cliPath(c, name) {
    const exe = (p) => { try {
        accessSync(p, constants.X_OK);
        return isFile(p);
    }
    catch {
        return false;
    } };
    for (const d of (c.env.PATH ?? "").split(delimiter).filter(Boolean))
        if (exe(join(d, name)))
            return join(d, name);
    for (const d of c.cliSearchDirs)
        if (exe(join(d, name)))
            return join(d, name);
    return null;
}
/** Child env with the install prefixes on PATH (node shebangs need this). */
export function cliEnv(c) {
    const seen = new Set(), merged = [];
    for (const p of [...(c.env.PATH ?? "").split(delimiter).filter(Boolean), ...c.cliSearchDirs])
        if (!seen.has(p)) {
            seen.add(p);
            merged.push(p);
        }
    return { ...c.env, PATH: merged.join(delimiter) };
}
/**
 * A codex rateLimits object -> {five_hour, seven_day} limits, mapped by WINDOW LENGTH (<= 24 h is the 5-hour window),
 * never by the primary/secondary slot name: a weekly-only plan reports its week in `primary`.
 */
export function codexMapRateLimits(rl, pctKey, resetKey, windowKey, planKey) {
    if (!isDict(rl))
        return null;
    const out = {};
    for (const slot of ["primary", "secondary"]) {
        const w = rl[slot];
        if (!isDict(w) || w[pctKey] === undefined || w[pctKey] === null)
            continue;
        const mins = w[windowKey];
        const key = isNum(mins) ? (mins <= 1440 ? "five_hour" : "seven_day") : slot === "primary" ? "five_hour" : "seven_day";
        if (key + "_used_percent" in out)
            continue; // first writer wins
        out[key + "_used_percent"] = w[pctKey];
        if (w[resetKey] !== undefined && w[resetKey] !== null)
            out[key + "_resets_at"] = w[resetKey];
    }
    if (truthy(rl[planKey]))
        out.plan = rl[planKey];
    return Object.keys(out).some(k => k.endsWith("_used_percent")) ? out : null;
}
/** Every rate-limit object in an app-server result, per-limit-id groups included. */
export function codexRateLimitGroups(result) {
    if (!isDict(result))
        return [];
    const groups = [];
    if (isDict(result.rateLimitsByLimitId))
        groups.push(...Object.values(result.rateLimitsByLimitId).filter(isDict));
    if (isDict(result.rateLimits) && !groups.length)
        groups.push(result.rateLimits);
    return groups;
}
/** Fold every group into one reading: the WORST (highest used) per window, which is what constrains the user. */
export function codexMergeLimitGroups(groups, pctKey, resetKey, windowKey, planKey) {
    const out = {};
    for (const rl of groups) {
        const m = codexMapRateLimits(rl, pctKey, resetKey, windowKey, planKey);
        if (!m)
            continue;
        for (const w of ["five_hour", "seven_day"]) {
            const pct = m[w + "_used_percent"];
            if (pct === undefined || pct === null)
                continue;
            const cur = out[w + "_used_percent"];
            if (cur === undefined || cur === null || pct > cur) {
                out[w + "_used_percent"] = pct;
                if (m[w + "_resets_at"] !== undefined && m[w + "_resets_at"] !== null)
                    out[w + "_resets_at"] = m[w + "_resets_at"];
                else
                    delete out[w + "_resets_at"];
            }
        }
        if (truthy(m.plan) && !("plan" in out))
            out.plan = m.plan;
    }
    return Object.keys(out).some(k => k.endsWith("_used_percent")) ? out : null;
}
/** `codex app-server` JSON-RPC account/rateLimits/read. `codexHome` selects another login (CODEX_HOME). */
export function fetchCodexLimits(c, codexHome) {
    const bin = cliPath(c, "codex");
    if (!bin)
        return Promise.resolve(null);
    return new Promise(done => {
        // `-a untrusted` was removed from codex's approval enum; `never` + read-only is the non-interactive choice.
        const p = spawn(bin, ["-s", "read-only", "-a", "never", "app-server"], { stdio: ["pipe", "pipe", "ignore"], env: { ...cliEnv(c), ...(codexHome ? { CODEX_HOME: codexHome } : {}) } });
        let buf = "", finished = false;
        const finish = (v) => { if (finished)
            return; finished = true; clearTimeout(timer); try {
            p.kill("SIGKILL");
        }
        catch { /* gone */ } done(v); };
        const timer = setTimeout(() => finish(null), 10_000);
        p.on("error", () => finish(null));
        p.on("close", () => finish(null));
        p.stdout.setEncoding("utf8");
        p.stdout.on("data", (chunk) => {
            buf += chunk;
            let i;
            while ((i = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, i);
                buf = buf.slice(i + 1);
                let d;
                try {
                    d = JSON.parse(line);
                }
                catch {
                    continue;
                }
                if (isDict(d) && d.id === 2)
                    return finish(codexMergeLimitGroups(codexRateLimitGroups(d.result || {}), "usedPercent", "resetsAt", "windowDurationMins", "planType"));
            }
        });
        p.stdin.on("error", () => { });
        p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "kaji-quota", version: "1.0" } } }) + "\n");
        p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: {} }) + "\n");
    });
}
export const codexLimits = (c) => limitsCached(c, "codex-limits-cache.json", () => fetchCodexLimits(c), CODEX_LIMITS_TTL);
// ── local session scans ─────────────────────────────────────────────────────
/** A cwd the way ~/.claude/projects names its dirs. */
export const mungeCwd = (cwd) => String(cwd ?? "").replace(/[/._]/g, "-");
/** Every directory Claude Code may write session JSONL into (CLAUDE_CONFIG_DIR, ~/.claude, ~/.config/claude). */
function claudeProjectRoots(c) {
    const roots = [], seen = new Set();
    const addPath = (p) => { if (seen.has(p))
        return; seen.add(p); if (isDir(p))
        roots.push(p); };
    const override = c.env.HELM_CLAUDE_PROJECTS;
    if (override) {
        for (const part of override.split(","))
            if (part.trim())
                addPath(realpath(expand(part.trim(), c.home)));
        return roots;
    }
    const add = (base) => addPath(realpath(join(expand(base, c.home), "projects")));
    for (const part of (c.env.CLAUDE_CONFIG_DIR ?? "").split(","))
        if (part.trim())
            add(part.trim());
    add(join(c.home, ".claude"));
    add(join(c.home, ".config", "claude"));
    return roots;
}
/** Files under `dir` (no symlinked dirs), sorted for a stable order. */
function walk(dir, match) {
    const out = [];
    const go = (d) => {
        let entries;
        try {
            entries = readdirSync(d, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const e of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
            const p = join(d, e.name);
            if (e.isDirectory())
                go(p);
            else if (match(e.name) && !e.isSymbolicLink())
                out.push(p);
            else if (e.isSymbolicLink() && match(e.name) && isFile(p))
                out.push(p);
        }
    };
    go(dir);
    return out;
}
const lines = (path) => readFileSync(path, "utf8").split("\n").filter((l, i, a) => i < a.length - 1 || l !== "");
/**
 * Today's Claude Code usage (ccusage rules): tokens = input + output + cache creation + cache read; every record is
 * de-duplicated on (message.id, requestId) across files; "<synthetic>" rows are not billed; subagent files count.
 * byProject keys are the project dir names (mungeCwd of the session cwd).
 */
export function claudeCode(c) {
    const roots = claudeProjectRoots(c);
    if (!roots.length)
        return { sessions: 0, tokens: 0, last: null, byProject: {}, context: {} };
    let tokens = 0, last = null;
    const sessions = new Set(), byProject = {}, seen = new Set();
    const context = {};
    for (const base of roots)
        for (const file of walk(base, n => n.endsWith(".jsonl"))) {
            let m;
            try {
                m = mtime(file);
            }
            catch {
                continue;
            }
            if (last === null || m > last)
                last = m;
            if (m < c.TODAY_START)
                continue; // untouched today: no record of today inside
            const proj = basename(dirname(file));
            try {
                for (const line of lines(file)) {
                    let d;
                    try {
                        d = JSON.parse(line);
                    }
                    catch {
                        continue;
                    }
                    if (!isDict(d))
                        throw new Error("not a record"); // quota.py: d.get on a non-dict aborts the file
                    const tsStr = d.timestamp;
                    if (!truthy(tsStr))
                        continue;
                    const ts = typeof tsStr === "string" ? isoEpoch(tsStr) : undefined;
                    if (ts === undefined)
                        continue;
                    if (ts < c.TODAY_START)
                        continue;
                    if (truthy(d.sessionId))
                        sessions.add(JSON.stringify(d.sessionId));
                    const msg = isDict(d.message) ? d.message : null;
                    const usage = msg ? msg.usage : null;
                    if (!isDict(usage) || !truthy(usage))
                        continue;
                    if (msg.model === "<synthetic>")
                        continue;
                    const used = toInt(usage.input_tokens) + toInt(usage.cache_read_input_tokens) + toInt(usage.cache_creation_input_tokens);
                    // Context is the newest prompt's size, read before the dedup gate.
                    const cur = context[proj];
                    if (used && (cur === undefined || ts > cur.ts)) {
                        const model = String(msg.model || "");
                        let window = model.includes("[1m]") || model.includes("fable") ? 1_000_000 : 200_000;
                        if (used > window)
                            window = 1_000_000;
                        context[proj] = { used, window, ts };
                    }
                    const id = msg.id, req = d.requestId;
                    if (truthy(id) && truthy(req)) {
                        const key = JSON.stringify([id, req]);
                        if (seen.has(key))
                            continue;
                        seen.add(key);
                    }
                    const n = used + toInt(usage.output_tokens);
                    tokens += n;
                    byProject[proj] = (byProject[proj] ?? 0) + n;
                }
            }
            catch { /* skip the rest of this file, like quota.py */ }
        }
    for (const v of Object.values(context))
        delete v.ts;
    return { sessions: sessions.size, tokens, last, byProject, context };
}
/** Kiro: session count only (its session files carry no tokens). */
export function kiro(c) {
    const base = join(c.home, ".kiro", "sessions", "cli");
    if (!existsSync(base))
        return [0, null, null];
    let n = 0, last = null;
    let files = [];
    try {
        files = readdirSync(base).filter(f => f.endsWith(".json")).map(f => join(base, f)).filter(isFile);
    }
    catch { /* none */ }
    for (const f of files) {
        try {
            const d = JSON.parse(readFileSync(f, "utf8"));
            const s = d.updated_at || d.created_at;
            if (!truthy(s))
                continue;
            const ts = isoEpoch(s);
            if (ts === undefined)
                continue;
            if (last === null || ts > last)
                last = ts;
            if (ts >= c.TODAY_START)
                n++;
        }
        catch { /* skip */ }
    }
    return [n, null, last];
}
const num = (v) => { if (typeof v !== "number")
    throw new TypeError("not a number"); return v; };
/** OpenCode: sessions from storage/session, tokens (input + output) from today's storage/message JSON. */
export function opencode(c) {
    const storage = join(c.home, ".local", "share", "opencode", "storage");
    const sess = join(storage, "session"), msgs = join(storage, "message");
    let n = 0, last = null, tokens = 0;
    if (existsSync(sess))
        for (const f of walk(sess, x => x.endsWith(".json"))) {
            try {
                const d = JSON.parse(readFileSync(f, "utf8"));
                const t = "time" in d ? d.time : {};
                const updated = t.updated || t.created;
                if (!truthy(updated))
                    continue;
                const ts = num(updated) / 1000;
                if (last === null || ts > last)
                    last = ts;
                if (ts >= c.TODAY_START)
                    n++;
            }
            catch { /* skip */ }
        }
    if (existsSync(msgs))
        for (const f of walk(msgs, x => x.endsWith(".json"))) {
            try {
                const d = JSON.parse(readFileSync(f, "utf8"));
                const created = (("time" in d ? d.time : {}) || {}).created;
                if (!truthy(created))
                    continue;
                if (num(created) / 1000 < c.TODAY_START)
                    continue;
                const tk = d.tokens || {};
                const a = ("input" in tk ? tk.input : 0) || 0, b = ("output" in tk ? tk.output : 0) || 0;
                tokens += num(a) + num(b);
            }
            catch { /* skip */ }
        }
    return [n, tokens ? tokens : null, last];
}
/**
 * One rollout file: the last token_count info and rate_limits, the session cwd, and today's tokens. Today's tokens sum
 * the per-turn last_token_usage of events timestamped today, skipping re-emitted identical cumulative snapshots.
 */
export function codexScanRollout(c, path) {
    let info = null, rl = null, cwd = null, tokens = 0, prev = null;
    let text;
    try {
        text = readFileSync(path).toString("utf8");
    }
    catch {
        return [info, rl, cwd, tokens];
    }
    for (const line of text.split("\n")) {
        if (cwd === null && line.includes('"cwd"')) {
            try {
                const r = JSON.parse(line);
                const pl = isDict(r) ? r.payload : null;
                if (isDict(pl) && truthy(pl.cwd))
                    cwd = pl.cwd;
            }
            catch { /* skip */ }
        }
        if (!line.includes('"token_count"'))
            continue;
        let rec;
        try {
            rec = JSON.parse(line);
        }
        catch {
            continue;
        }
        if (!isDict(rec))
            continue;
        const payload = rec.payload || {};
        if (!isDict(payload) || payload.type !== "token_count")
            continue;
        const cur = payload.info;
        if (truthy(payload.rate_limits))
            rl = payload.rate_limits;
        if (!isDict(cur))
            continue;
        info = cur;
        const total = cur.total_token_usage ?? null;
        if (deepEqual(total, prev))
            continue;
        prev = total;
        const ts = resetEpoch(rec.timestamp);
        if (ts === undefined || ts < c.TODAY_START)
            continue;
        const lt = cur.last_token_usage || {};
        tokens += toInt(lt.total_tokens);
    }
    return [info, rl, cwd, tokens];
}
function codexRolloutFiles(c) {
    const base = c.codexSessions;
    if (!existsSync(base))
        return [];
    const out = [];
    const sub = (d) => { try {
        return readdirSync(d).sort();
    }
    catch {
        return [];
    } };
    for (const y of sub(base))
        for (const m of sub(join(base, y)))
            for (const d of sub(join(base, y, m)))
                for (const f of sub(join(base, y, m, d)))
                    if (/^rollout-.*\.jsonl$/.test(f) && isFile(join(base, y, m, d, f)))
                        out.push(join(base, y, m, d, f));
    try {
        return out.map(p => [p, mtime(p)]).sort((a, b) => a[1] - b[1]).map(x => x[0]);
    }
    catch {
        return [];
    }
}
/** Codex: today's tokens across sessions touched in 24 h; limits from the freshest session that carries a reading. */
export function codex(c) {
    if (!existsSync(c.codexSessions))
        return { sessions: 0, tokens: null, last: null, limits: null, byProject: {}, context: {} };
    const all = codexRolloutFiles(c), cutoff = c.time() - 24 * 3600;
    const recent = all.filter(p => { try {
        return mtime(p) >= cutoff;
    }
    catch {
        return false;
    } });
    let tokens = 0, last = null;
    const byProject = {}, context = {}, ctxM = {};
    for (const p of recent) {
        const [info, , cwd, n] = codexScanRollout(c, p);
        let m = 0;
        try {
            m = mtime(p);
        }
        catch { /* 0 */ }
        if (n) {
            tokens += n;
            if (truthy(cwd))
                byProject[cwd] = (byProject[cwd] ?? 0) + n;
        }
        if (truthy(info) && truthy(cwd)) {
            const lt = info.last_token_usage || {};
            const used = toInt(lt.input_tokens) + toInt(lt.cached_input_tokens), window = info.model_context_window || 0;
            if (used && truthy(window) && m >= (ctxM[cwd] ?? 0)) {
                context[cwd] = { used, window };
                ctxM[cwd] = m;
            }
        }
        if (m)
            last = Math.max(last ?? 0, m);
    }
    let limits = null;
    // Freshest-first: the newest session may not have a token_count yet.
    for (const p of [...all].reverse()) {
        const [, rl] = codexScanRollout(c, p);
        if (!truthy(rl))
            continue;
        const m = codexMapRateLimits(rl, "used_percent", "resets_at", "window_minutes", "plan_type");
        if (m) {
            limits = m;
            break;
        }
    }
    const sessions = recent.filter(p => { try {
        return mtime(p) >= c.TODAY_START;
    }
    catch {
        return false;
    } }).length;
    return { sessions, tokens: tokens || null, last, limits, byProject, context };
}
// ── limits hygiene ──────────────────────────────────────────────────────────
/** Drop a window once its reset passed: the stored % is pre-reset and stale. Mutates and returns `limits`. */
export function scrubExpired(c, limits) {
    if (!isDict(limits))
        return limits;
    for (const w of ["five_hour", "seven_day"]) {
        const r = resetEpoch(limits[w + "_resets_at"]);
        if (r !== undefined && r <= c.NOW) {
            delete limits[w + "_used_percent"];
            delete limits[w + "_resets_at"];
        }
    }
    return limits;
}
/** Per-key merge: `primary` (live) wins where present, `fallback` (files) fills the rest. */
export function mergeLimits(primary, fallback) {
    if (!truthy(primary))
        return fallback;
    if (!truthy(fallback))
        return primary;
    const out = { ...fallback };
    for (const [k, v] of Object.entries(primary))
        if (v !== null && v !== undefined)
            out[k] = v;
    return out;
}
// ── minimax ─────────────────────────────────────────────────────────────────
/** MiniMax Token Plan via `mmx quota show`: the "general" model's interval (5h) and weekly remaining %. */
export function parseMinimax(d) {
    const out = {};
    for (const e of (isDict(d) ? d.model_remains || [] : [])) {
        if (!isDict(e) || e.model_name !== "general")
            continue;
        const iv = e.current_interval_remaining_percent, wk = e.current_weekly_remaining_percent;
        if (iv !== undefined && iv !== null) {
            out.five_hour_used_percent = Math.max(0, 100 - Number(iv));
            if (isNum(e.end_time))
                out.five_hour_resets_at = e.end_time / 1000;
        }
        if (wk !== undefined && wk !== null) {
            out.seven_day_used_percent = Math.max(0, 100 - Number(wk));
            if (isNum(e.weekly_end_time))
                out.seven_day_resets_at = e.weekly_end_time / 1000;
        }
        break;
    }
    return truthy(out) ? out : null;
}
function fetchMinimaxLimits(c) {
    const bin = cliPath(c, "mmx");
    if (!bin)
        return null;
    const r = spawnSync(bin, ["quota", "show", "--output", "json", "--quiet"], { encoding: "utf8", timeout: 10_000, env: cliEnv(c) });
    if (r.error || r.status !== 0)
        return null;
    try {
        return parseMinimax(JSON.parse(r.stdout));
    }
    catch {
        return null;
    }
}
export const minimaxLimits = (c) => limitsCached(c, "minimax-limits-cache.json", () => fetchMinimaxLimits(c));
// ── ark (Volcengine Agent Plan) ─────────────────────────────────────────────
const quote = (s) => encodeURIComponent(s).replace(/[!'()*]/g, ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
export function normQuery(params) {
    const bits = [];
    for (const k of Object.keys(params).sort())
        for (const v of Array.isArray(params[k]) ? params[k] : [params[k]])
            bits.push(quote(String(k)) + "=" + quote(String(v)));
    return bits.join("&");
}
const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const hmac = (key, s) => createHmac("sha256", key).update(s, "utf8").digest();
/** Signed Volcengine OpenAPI request (Ark management plane). */
async function volcOpenapi(c, action, bodyObj) {
    const ak = c.secret("VOLCENGINE_ACCESS_KEY_ID", "VOLCENGINE_ACCESS_KEY", "VOLC_ACCESS_KEY_ID", "VOLC_ACCESS_KEY");
    const sk = c.secret("VOLCENGINE_SECRET_ACCESS_KEY", "VOLCENGINE_SECRET_KEY", "VOLC_SECRET_ACCESS_KEY", "VOLC_SECRET_KEY");
    const st = c.secret("VOLCENGINE_SESSION_TOKEN", "VOLC_SESSION_TOKEN");
    if (!ak || !sk)
        return null;
    const host = "open.volcengineapi.com", service = "ark", region = "cn-beijing";
    const post = bodyObj !== undefined && bodyObj !== null;
    const body = post ? JSON.stringify(bodyObj) : "", contentType = post ? "application/json" : "application/x-www-form-urlencoded", method = post ? "POST" : "GET";
    const xDate = new Date(c.time() * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z"), short = xDate.slice(0, 8);
    const bodyHash = sha256(body), params = { Action: action, Version: "2024-01-01" };
    const h = { "content-type": contentType, host, "x-content-sha256": bodyHash, "x-date": xDate };
    if (st)
        h["x-security-token"] = st;
    const keys = Object.keys(h).sort(), signed = keys.join(";");
    const canonical = [method, "/", normQuery(params), keys.map(k => `${k}:${h[k]}\n`).join(""), signed, bodyHash].join("\n");
    const scope = [short, region, service, "request"].join("/");
    const toSign = ["HMAC-SHA256", xDate, scope, sha256(canonical)].join("\n");
    const kSign = hmac(hmac(hmac(hmac(sk, short), region), service), "request");
    const sig = createHmac("sha256", kSign).update(toSign, "utf8").digest("hex");
    const headers = { Host: host, "Content-Type": contentType, "X-Content-Sha256": bodyHash, "X-Date": xDate,
        Authorization: `HMAC-SHA256 Credential=${ak}/${scope}, SignedHeaders=${signed}, Signature=${sig}` };
    if (st)
        headers["X-Security-Token"] = st;
    const r = await fetch("https://" + host + "/?" + normQuery(params), { method, headers, body: post ? body : undefined, signal: AbortSignal.timeout(10_000) });
    const text = await r.text();
    if (!r.ok)
        throw Object.assign(new HttpError(r.status), { body: text });
    return JSON.parse(text);
}
function* walkValues(o, path = []) {
    if (isDict(o))
        for (const [k, v] of Object.entries(o))
            yield* walkValues(v, [...path, String(k)]);
    else if (Array.isArray(o))
        for (let i = 0; i < o.length; i++)
            yield* walkValues(o[i], [...path, String(i)]);
    else
        yield [path, o];
}
/** A fraction (< 1, ratio fields only) or a 0..100 percent; bool and junk are not percents. */
export function coercePercent(v, ratioOk = true) {
    if (typeof v !== "number")
        return null;
    if (ratioOk && v >= 0 && v < 1)
        return v * 100;
    return v >= 0 && v <= 100 ? v : null;
}
const METRIC_TERMS = ["percent", "ratio", "rate", "utilization"];
function findPercent(data, terms) {
    for (const [path, v] of walkValues(data)) {
        const key = path.join("_").toLowerCase();
        if (!terms.some(t => key.includes(t)))
            continue;
        const matched = METRIC_TERMS.filter(t => key.includes(t));
        if (!matched.length)
            continue;
        const p = coercePercent(v, matched.includes("ratio"));
        if (p !== null)
            return p;
    }
    return null;
}
const isoFromVolcMs = (v) => {
    if (!isNum(v) || v <= 0)
        return null;
    const d = new Date(v), us = Math.round((v % 1000) * 1000) % 1_000_000;
    const base = d.toISOString().slice(0, 19);
    return us ? `${base}.${String(us).padStart(6, "0")}Z` : `${base}Z`;
};
function addArkWindow(out, result, src, target) {
    const w = isDict(result) ? result[src] : null;
    if (!isDict(w))
        return;
    if (isNum(w.Quota) && w.Quota > 0 && isNum(w.Used))
        out[target + "_used_percent"] = Math.max(0, Math.min(100, w.Used / w.Quota * 100));
    const reset = isoFromVolcMs(w.ResetTime);
    if (reset)
        out[target + "_resets_at"] = reset;
}
/** Ark Agent Plan usage: exact Quota/Used windows, a heuristic walk only for a window still missing. */
export function parseArkUsage(data) {
    if (!truthy(data) || truthy((data.ResponseMetadata || {}).Error))
        return null;
    const out = {}, result = isDict(data) ? data.Result : null;
    if (isDict(result)) {
        if (truthy(result.PlanType))
            out.tier = result.PlanType;
        addArkWindow(out, result, "AFPFiveHour", "five_hour");
        addArkWindow(out, result, "AFPWeekly", "seven_day");
    }
    if (!("five_hour_used_percent" in out)) {
        const p = findPercent(data, ["five", "5h", "hour"]);
        if (p !== null)
            out.five_hour_used_percent = p;
    }
    if (!("seven_day_used_percent" in out)) {
        const p = findPercent(data, ["week", "weekly", "seven", "7d"]);
        if (p !== null)
            out.seven_day_used_percent = p;
    }
    return truthy(out) ? out : null;
}
async function arkUsageLimits(c, action) {
    let data;
    try {
        data = await volcOpenapi(c, action);
    }
    catch (e) {
        try {
            const err = (JSON.parse(e.body).ResponseMetadata || {}).Error || {};
            const msg = err.Message || err.Code;
            return msg ? { status: msg } : null;
        }
        catch {
            return null;
        }
    }
    return parseArkUsage(data);
}
export const arkAgentLimits = (c) => limitsCached(c, "ark-agent-limits-cache.json", () => arkUsageLimits(c, "GetAFPUsage"));
const configuredKey = (p) => { const s = stat(p); return !!s && s.isFile() && s.size > 0; };
const readJson = (p, d) => { try {
    return JSON.parse(readFileSync(p, "utf8"));
}
catch {
    return d;
} };
const phiHome = (c) => c.env.PHI_HOME || join(c.home, ".phi");
/** config.json with the account list: pix's once it says `moved`; until then the newer of the two that has a list. */
function accountsConfig(c) {
    const oldPath = join(phiHome(c), "config.json"), newPath = join(c.env.PIX_HOME || join(c.home, ".pix"), "config.json");
    const old = readJson(oldPath, null), now = readJson(newPath, null), at = (p) => stat(p)?.mtimeMs ?? 0;
    if (now === null && existsSync(newPath))
        c.warn(`${newPath} cannot be read; using the account list in ${oldPath}`);
    if (isDict(now) && now.moved === true)
        return now;
    const has = (x) => isDict(x) && Array.isArray(x.accounts);
    return has(now) && (!has(old) || at(newPath) >= at(oldPath)) ? now : old;
}
export function phiAccounts(c) {
    let cfg = accountsConfig(c);
    if (cfg === null)
        cfg = readJson(join(phiHome(c), "accounts.json"), {});
    let listed = isDict(cfg) ? cfg.accounts : null;
    if (!Array.isArray(listed))
        listed = [{ id: "minarabench", label: "minarabench", configDir: join(c.home, ".claude-minarabench") }, { id: "own", label: "brook" }];
    const out = [];
    for (const a of listed) {
        if (!isDict(a) || !truthy(a.id))
            continue;
        const b = { ...a };
        if (!("label" in b))
            b.label = b.id;
        b.provider = (a.provider || "claude");
        out.push(b);
    }
    if (!out.some(a => a.provider === "codex"))
        out.push({ id: "codex", label: "codex", provider: "codex", dir: join(c.home, ".codex") });
    return out;
}
/** The keychain item of a Claude profile (matches phi's claudeKeychainService). */
export function claudeKeychainService(c, configDir) {
    if (!configDir)
        return CLAUDE_KEYCHAIN_SERVICE;
    return CLAUDE_KEYCHAIN_SERVICE + "-" + sha256(realpath(expand(configDir, c.home))).slice(0, 8);
}
export function claudeProfileReady(c, configDir) {
    if (!truthy(configDir))
        return true;
    const d = expand(String(configDir), c.home);
    return existsSync(join(d, ".claude.json")) || existsSync(join(d, ".credentials.json"));
}
function claudeProfileToken(c, configDir) {
    const texts = [];
    const k = claudeKeychainStore(claudeKeychainService(c, configDir)).read();
    if (k !== null)
        texts.push(k);
    try {
        texts.push(readFileSync(join(expand(configDir, c.home), ".credentials.json"), "utf8"));
    }
    catch { /* none */ }
    for (const t of texts) {
        let tok = null;
        try {
            tok = usableClaudeToken(c, JSON.parse(t));
        }
        catch { /* bad */ }
        if (tok)
            return tok;
    }
    return null;
}
async function accountLimits(c, a, provider) {
    if (a.provider === "codex") {
        const home = expand(String(a.dir || ""), c.home);
        if (!home || realpath(home) === realpath(join(c.home, ".codex")))
            return [provider.codex ?? null, "codex-limits-cache.json"];
        const name = `codex-limits-${a.id}-cache.json`;
        return [scrubExpired(c, await limitsCached(c, name, () => fetchCodexLimits(c, home), CODEX_LIMITS_TTL)), name];
    }
    const dir = a.configDir;
    if (!truthy(dir))
        return [provider.claude ?? null, "claude-limits-cache.json"];
    if (!claudeProfileReady(c, dir))
        return [null, null];
    const name = `claude-limits-${a.id}-cache.json`;
    return [scrubExpired(c, await limitsCached(c, name, () => { const t = claudeProfileToken(c, String(dir)); return t ? claudeSeams.getUsage(c, t) : null; }, CLAUDE_LIMITS_TTL)), name];
}
/** Display only: never writes phi's readings (phi.db kv accounts-usage; phi owns it). */
export async function collectAccounts(c, provider, only) {
    const out = [];
    for (const a of phiAccounts(c)) {
        if (only !== undefined && a.id !== only)
            continue;
        let limits = null, cache = null;
        try {
            [limits, cache] = await accountLimits(c, a, provider);
        }
        catch {
            limits = null;
            cache = null;
        }
        const e = { id: a.id, provider: a.provider, label: a.label, ready: a.provider !== "claude" || claudeProfileReady(c, a.configDir),
            checked_at: truthy(limits) && cache ? fetchedAtMs(c, cache) ?? null : null };
        if (truthy(limits))
            e.limits = limits;
        out.push(e);
    }
    return out;
}
/** One row per harness: today's sessions and tokens plus live account windows (cached on disk). */
export async function collect(c) {
    const cl = claudeCode(c), cx = codex(c);
    const [claudeL, codexL, minimaxL] = [await claudeLimits(c), await codexLimits(c), await minimaxLimits(c)];
    const rows = [
        ["claude", cl.sessions, cl.tokens, cl.last, claudeL, cl.byProject, cl.context],
        ["kiro", ...kiro(c), null, {}, {}],
        ["opencode", ...opencode(c), null, {}, {}],
        // Scrub each source before merging so a live window cannot inherit the file's expired reset.
        ["codex", cx.sessions, cx.tokens, cx.last, mergeLimits(scrubExpired(c, codexL), scrubExpired(c, cx.limits)), cx.byProject, cx.context],
        ["minimax", 0, null, null, minimaxL, {}, {}],
    ];
    const cursor = await cursorLimits(c);
    if (truthy(cursor))
        rows.push(["cursor", null, null, null, cursor, {}, {}]);
    if (configuredKey(c.arkAgentKey)) {
        const l = await arkAgentLimits(c);
        rows.push(["ark-agent", 0, null, null, { plan: "Agent Plan", ...(truthy(l) ? l : {}) }, {}, {}]);
    }
    return rows;
}
/** The `--json` payload: per provider {tokens_today, sessions_today, limits?, by_project?, context?} plus "accounts". */
export async function snapshot(c = new Ctx()) {
    const out = {};
    for (const [name, sess, tok, , lim, byProject, context] of await collect(c)) {
        const limits = scrubExpired(c, lim);
        if (name === "cursor") {
            out[name] = truthy(limits) ? { limits } : {};
            continue;
        } // limits only
        out[name] = { tokens_today: tok ?? 0, sessions_today: sess };
        if (truthy(limits))
            out[name].limits = limits;
        if (truthy(byProject))
            out[name].by_project = byProject;
        if (truthy(context))
            out[name].context = context;
    }
    out.accounts = await collectAccounts(c, Object.fromEntries(Object.entries(out).map(([k, v]) => [k, (v || {}).limits ?? null])));
    return out;
}
const ago = (now, ts) => { const d = now - ts; return d < 60 ? `${Math.trunc(d)}s ago` : d < 3600 ? `${Math.trunc(d / 60)}m ago` : d < 86400 ? `${Math.trunc(d / 3600)}h ago` : `${Math.trunc(d / 86400)}d ago`; };
const fmtTokens = (n) => !n ? "N/A" : n >= 1000 ? `~${Math.floor(n / 1000)}k` : String(n);
export async function table(c = new Ctx()) {
    const rows = await collect(c), pad = (s, n) => s.padEnd(n);
    const out = ["Helm Quota Status", "=================", `${pad("harness", 14)} ${pad("sessions_today", 16)} ${pad("tokens_today", 13)} last_active`, `${"-".repeat(14)} ${"-".repeat(14)} ${"-".repeat(11)} ${"-".repeat(12)}`];
    for (const [name, sess, tok, last, lim] of rows) {
        const limits = scrubExpired(c, lim);
        let extra = "";
        if (truthy(limits)) {
            const bits = [], fh = limits.five_hour_used_percent, sd = limits.seven_day_used_percent;
            if (fh !== undefined && fh !== null)
                bits.push(`${name === "cursor" ? "API" : "5h"} ${Math.round(fh)}%`);
            if (sd !== undefined && sd !== null)
                bits.push(`${name === "cursor" ? "Auto" : "wk"} ${Math.round(sd)}%`);
            if (bits.length)
                extra = "  used " + bits.join(" · ") + (truthy(limits.plan) ? ` (${limits.plan})` : "");
        }
        out.push(`${pad(name === "claude" ? "claude-code" : name, 14)} ${pad(sess === null ? "—" : String(sess), 16)} ${pad(tok === null ? "—" : fmtTokens(tok), 13)} ${last === null ? "N/A" : ago(c.NOW, last)}${extra}`);
    }
    out.push("", "Note: claude-code tokens = input+output+cache from message.usage, de-duplicated", "            on (message.id, requestId), local day only.", "      opencode tokens summed from storage/message/*.json (today).", "      codex tokens = per-turn last_token_usage over today's token_count events;", "            quota % from app-server, mapped by window length.", "      cursor limits from DashboardService period usage (API/Auto); no today tokens.", "      kiro session files store no token counts (sessions only).");
    return out.join("\n");
}
