import { type Limits, type Options } from "./quota.ts";
export { Ctx, snapshot, table, parseClaudeUsage, codexMapRateLimits, type Limits, type Options } from "./quota.ts";
/** A reading older than this is stale (Kaji's AccountRouting.staleAfterMs). */
export declare const STALE_AFTER_MS: number;
export type Window = "5h" | "week";
export interface Quota {
    provider: string;
    account: string;
    label: string;
    ready: boolean;
    /** % left of each window (100 - used, clamped 0..100); undefined = no reading, never 100. */
    fiveHourLeft?: number;
    weeklyLeft?: number;
    fiveHourResetsAt?: string;
    weeklyResetsAt?: string;
    /** The binding window: the tighter of the two (a tie goes to 5h). */
    binding?: Window;
    /** % left of the binding window. */
    left?: number;
    /** Reset of the binding window, ISO-8601. */
    resetsAt?: string;
    /** Epoch ms the reading was really fetched; undefined when unknown. */
    checkedAt?: number;
    stale: boolean;
}
/** % left of one window: 100 - used, clamped; undefined stays undefined. */
export declare const left: (used: unknown) => number | undefined;
/** A reset (epoch seconds or ISO string) as ISO-8601; undefined when absent. */
export declare const resetIso: (r: unknown) => string | undefined;
/** True when a reading at `checkedAt` (epoch ms) is older than STALE_AFTER_MS; no time = not stale (unknown). */
export declare const isStale: (checkedAt: number | undefined | null, now?: number) => boolean;
/** Kaji's rules on one limits dict (five_hour_* / seven_day_*): both windows, the binding one, its % left and reset. */
export declare function windows(l: Limits | null | undefined): Pick<Quota, "fiveHourLeft" | "weeklyLeft" | "fiveHourResetsAt" | "weeklyResetsAt" | "binding" | "left" | "resetsAt">;
/** An Anthropic /api/oauth/usage payload in Kaji's terms. */
export declare const claudeUsageWindows: (payload: unknown) => Pick<Quota, "resetsAt" | "fiveHourLeft" | "weeklyLeft" | "fiveHourResetsAt" | "weeklyResetsAt" | "binding" | "left">;
/**
 * Every account's quota (or the one named), read the way Kaji reads it: the accounts in ~/.pix/config.json or ~/.phi/config.json, live provider
 * readings cached in ~/.helm/sessions. Read-only.
 */
export declare function readQuota(account?: string, o?: Options): Promise<Quota[]>;
