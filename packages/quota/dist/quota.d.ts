export type Limits = Record<string, unknown>;
type Json = any;
/** Python truthiness: {}, [], "", 0, null are false. */
export declare const truthy: (v: unknown) => boolean;
/** A token count as int. Missing/None/garbage -> 0 (bool is not a count). */
export declare const toInt: (v: unknown) => number;
/** Python 3.11 datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp(); naive = local time. */
export declare function isoEpoch(s: string): number | undefined;
/** A reset timestamp as epoch seconds: unix epoch (codex/minimax) or ISO-8601 (claude/ark). */
export declare function resetEpoch(v: unknown): number | undefined;
export interface Options {
    /** Defaults to os.homedir(). */
    home?: string;
    env?: NodeJS.ProcessEnv;
    /** Epoch seconds; defaults to the clock (KAJI_QUOTA_NOW overrides, for tests). */
    now?: number;
    /** Never fetch: serve cached readings only (same as HELM_QUOTA_OFFLINE=1). */
    offline?: boolean;
}
export declare class HttpError extends Error {
    code: number;
    retryAfter?: number | undefined;
    constructor(code: number, retryAfter?: number | undefined);
}
/** A cache serves a failed fetch at most this long; past it the reading is gone ("no data · check sign-in"). */
export declare const STALE_LIMITS_MAX_AGE: number;
export declare const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
export declare class Ctx {
    home: string;
    env: NodeJS.ProcessEnv;
    nowFixed?: number;
    NOW: number;
    TODAY_START: number;
    offline: boolean;
    cacheDir: string;
    codexSessions: string;
    arkAgentKey: string;
    localEnv: Record<string, string>;
    cliSearchDirs: string[];
    /** Cache name -> epoch ms its reading was really fetched (this run). */
    fetched: Map<string, number>;
    warn: (msg: string) => void;
    constructor(o?: Options);
    time(): number;
    secret(...names: string[]): string;
}
/** When the reading limitsCached(name) returned was fetched (epoch ms); undefined when none. */
export declare const fetchedAtMs: (c: Ctx, name: string) => number | undefined;
/**
 * Cached on disk (~/.helm/sessions/<name>) so the 30 s UI poll does not hit providers. A failed fetch backs off a full
 * TTL (or Retry-After) and serves the cache, but never one older than STALE_LIMITS_MAX_AGE.
 */
export declare function limitsCached(c: Ctx, name: string, fetch: () => Promise<Json> | Json, ttl?: number): Promise<Json>;
/** Usable access token; expiresAt 0/missing means unknown (team logins), only a real past time is rejected. */
export declare function usableClaudeToken(c: Ctx, creds: unknown): string | null;
export interface CredentialStore {
    label: string;
    read(): string | null;
    write(text: string): void;
}
export declare const claudeFileStore: (path: string) => CredentialStore;
export declare const claudeKeychainStore: (service?: string) => CredentialStore;
/** Test seams: the credential stores and the token-refresh POST. */
export declare const claudeSeams: {
    stores: (c: Ctx) => CredentialStore[];
    postRefresh: (c: Ctx, refreshToken: string) => Promise<Json>;
    getUsage: (c: Ctx, token: string) => Promise<Limits | null>;
};
/** First usable credential across stores; refresh a near-expiry (or server-rejected) token in place. */
export declare function claudeOauthToken(c: Ctx, rejected?: string): Promise<string | null>;
/** Anthropic /api/oauth/usage payload -> limits. A window without utilization is omitted, never zero-filled. */
export declare function parseClaudeUsage(payload: unknown): Limits | null;
export declare const claudeLimits: (c: Ctx) => Promise<any>;
export declare function clampPct(v: unknown): number | null;
/** Cursor billingCycleEnd (epoch ms, number or digit string) -> ISO-8601 UTC with ms. */
export declare function msToIso(v: unknown): string | null;
/** Outer five_hour <- apiPercentUsed, inner seven_day <- autoPercentUsed (flat or under planUsage). */
export declare function mapCursorPayload(d: unknown): Limits | null;
export declare const cursorLimits: (c: Ctx) => Promise<any>;
/** Absolute path to a CLI: PATH first, then the known install prefixes. */
export declare function cliPath(c: Ctx, name: string): string | null;
/** Child env with the install prefixes on PATH (node shebangs need this). */
export declare function cliEnv(c: Ctx): NodeJS.ProcessEnv;
/**
 * A codex rateLimits object -> {five_hour, seven_day} limits, mapped by WINDOW LENGTH (<= 24 h is the 5-hour window),
 * never by the primary/secondary slot name: a weekly-only plan reports its week in `primary`.
 */
export declare function codexMapRateLimits(rl: unknown, pctKey: string, resetKey: string, windowKey: string, planKey: string): Limits | null;
/** Every rate-limit object in an app-server result, per-limit-id groups included. */
export declare function codexRateLimitGroups(result: unknown): Json[];
/** Fold every group into one reading: the WORST (highest used) per window, which is what constrains the user. */
export declare function codexMergeLimitGroups(groups: Json[], pctKey: string, resetKey: string, windowKey: string, planKey: string): Limits | null;
/** `codex app-server` JSON-RPC account/rateLimits/read. `codexHome` selects another login (CODEX_HOME). */
export declare function fetchCodexLimits(c: Ctx, codexHome?: string): Promise<Limits | null>;
export declare const codexLimits: (c: Ctx) => Promise<any>;
/** A cwd the way ~/.claude/projects names its dirs. */
export declare const mungeCwd: (cwd: unknown) => string;
export interface ClaudeScan {
    sessions: number;
    tokens: number;
    last: number | null;
    byProject: Record<string, number>;
    context: Record<string, {
        used: number;
        window: number;
    }>;
}
/**
 * Today's Claude Code usage (ccusage rules): tokens = input + output + cache creation + cache read; every record is
 * de-duplicated on (message.id, requestId) across files; "<synthetic>" rows are not billed; subagent files count.
 * byProject keys are the project dir names (mungeCwd of the session cwd).
 */
export declare function claudeCode(c: Ctx): ClaudeScan;
/** Kiro: session count only (its session files carry no tokens). */
export declare function kiro(c: Ctx): [number, null, number | null];
/** OpenCode: sessions from storage/session, tokens (input + output) from today's storage/message JSON. */
export declare function opencode(c: Ctx): [number, number | null, number | null];
/**
 * One rollout file: the last token_count info and rate_limits, the session cwd, and today's tokens. Today's tokens sum
 * the per-turn last_token_usage of events timestamped today, skipping re-emitted identical cumulative snapshots.
 */
export declare function codexScanRollout(c: Ctx, path: string): [Json, Json, string | null, number];
export interface CodexScan extends Omit<ClaudeScan, "tokens"> {
    tokens: number | null;
    limits: Limits | null;
}
/** Codex: today's tokens across sessions touched in 24 h; limits from the freshest session that carries a reading. */
export declare function codex(c: Ctx): CodexScan;
/** Drop a window once its reset passed: the stored % is pre-reset and stale. Mutates and returns `limits`. */
export declare function scrubExpired<T>(c: Ctx, limits: T): T;
/** Per-key merge: `primary` (live) wins where present, `fallback` (files) fills the rest. */
export declare function mergeLimits(primary: Json, fallback: Json): Json;
/** MiniMax Token Plan via `mmx quota show`: the "general" model's interval (5h) and weekly remaining %. */
export declare function parseMinimax(d: unknown): Limits | null;
export declare const minimaxLimits: (c: Ctx) => Promise<any>;
export declare function normQuery(params: Record<string, unknown>): string;
/** A fraction (< 1, ratio fields only) or a 0..100 percent; bool and junk are not percents. */
export declare function coercePercent(v: unknown, ratioOk?: boolean): number | null;
/** Ark Agent Plan usage: exact Quota/Used windows, a heuristic walk only for a window still missing. */
export declare function parseArkUsage(data: Json): Limits | null;
export declare const arkAgentLimits: (c: Ctx) => Promise<any>;
export interface Account {
    id: string;
    label?: string;
    provider: string;
    configDir?: string;
    dir?: string;
    [k: string]: unknown;
}
export declare function phiAccounts(c: Ctx): Account[];
/** The keychain item of a Claude profile (matches phi's claudeKeychainService). */
export declare function claudeKeychainService(c: Ctx, configDir?: string | null): string;
export declare function claudeProfileReady(c: Ctx, configDir?: unknown): boolean;
export interface AccountEntry {
    id: string;
    provider: string;
    label: unknown;
    ready: boolean;
    checked_at: number | null;
    limits?: Limits;
}
/** Display only: never writes phi's readings (phi.db kv accounts-usage; phi owns it). */
export declare function collectAccounts(c: Ctx, provider: Record<string, Json>, only?: string): Promise<AccountEntry[]>;
export type Row = [name: string, sessions: number | null, tokens: number | null, last: number | null, limits: Json, byProject: Record<string, number>, context: Record<string, unknown>];
/** One row per harness: today's sessions and tokens plus live account windows (cached on disk). */
export declare function collect(c: Ctx): Promise<Row[]>;
/** The `--json` payload: per provider {tokens_today, sessions_today, limits?, by_project?, context?} plus "accounts". */
export declare function snapshot(c?: Ctx): Promise<Record<string, any>>;
export declare function table(c?: Ctx): Promise<string>;
export {};
