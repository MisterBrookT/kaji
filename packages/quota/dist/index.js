// @brooktang/kaji-quota: one source for Kaji's quota numbers and rules (brook 12-14).
// readQuota() is the typed view; snapshot() is the raw `kaji-quota --json` payload the Kaji app decodes.
import { Ctx, collectAccounts, parseClaudeUsage, snapshot } from "./quota.js";
export { Ctx, snapshot, table, parseClaudeUsage, codexMapRateLimits } from "./quota.js";
/** A reading older than this is stale (Kaji's AccountRouting.staleAfterMs). */
export const STALE_AFTER_MS = 15 * 60_000;
/** % left of one window: 100 - used, clamped; undefined stays undefined. */
export const left = (used) => typeof used === "number" && Number.isFinite(used) ? Math.min(100, Math.max(0, 100 - used)) : undefined;
/** A reset (epoch seconds or ISO string) as ISO-8601; undefined when absent. */
export const resetIso = (r) => typeof r === "number" ? new Date(r * 1000).toISOString() : typeof r === "string" && r ? r : undefined;
/** True when a reading at `checkedAt` (epoch ms) is older than STALE_AFTER_MS; no time = not stale (unknown). */
export const isStale = (checkedAt, now = Date.now()) => typeof checkedAt === "number" && now - checkedAt > STALE_AFTER_MS;
/** Kaji's rules on one limits dict (five_hour_* / seven_day_*): both windows, the binding one, its % left and reset. */
export function windows(l) {
    const out = {};
    const f = left(l?.five_hour_used_percent), w = left(l?.seven_day_used_percent);
    const fr = resetIso(l?.five_hour_resets_at), wr = resetIso(l?.seven_day_resets_at);
    if (f !== undefined)
        out.fiveHourLeft = f;
    if (fr)
        out.fiveHourResetsAt = fr;
    if (w !== undefined)
        out.weeklyLeft = w;
    if (wr)
        out.weeklyResetsAt = wr;
    const bind = f === undefined ? (w === undefined ? undefined : "week") : w === undefined || f <= w ? "5h" : "week";
    if (bind) {
        out.binding = bind;
        out.left = bind === "5h" ? f : w;
        const r = bind === "5h" ? fr : wr;
        if (r)
            out.resetsAt = r;
    }
    return out;
}
/** An Anthropic /api/oauth/usage payload in Kaji's terms. */
export const claudeUsageWindows = (payload) => windows(parseClaudeUsage(payload));
/**
 * Every account's quota (or the one named), read the way Kaji reads it: the accounts in ~/.pix/config.json or ~/.phi/config.json, live provider
 * readings cached in ~/.helm/sessions. Read-only.
 */
export async function readQuota(account, o = {}) {
    const c = new Ctx(o), now = c.time() * 1000;
    const providers = account === undefined ? await snapshot(c) : undefined;
    const entries = providers ? providers.accounts : await collectAccounts(c, await providerLimits(c), account);
    return entries.map((e) => ({ provider: e.provider, account: e.id, label: String(e.label ?? e.id), ready: e.ready,
        ...windows(e.limits), ...(e.checked_at ? { checkedAt: e.checked_at } : {}), stale: isStale(e.checked_at, now) }));
}
/** The default logins' limits, needed only when the named account is a default one. */
async function providerLimits(c) {
    const q = await import("./quota.js");
    return { claude: q.scrubExpired(c, await q.claudeLimits(c)), codex: q.mergeLimits(q.scrubExpired(c, await q.codexLimits(c)), q.scrubExpired(c, q.codex(c).limits)) };
}
