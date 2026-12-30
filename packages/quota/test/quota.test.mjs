// brook 2026-12-14: "readQuota(account | all) -> { provider, account, fiveHourLeft, weeklyLeft, binding, resetsAt,
// checkedAt, stale }" with Kaji's rules in one place: binding window = tighter of 5-hour and weekly, % left = 100 - used,
// stale after 15 min. The rest ports Tests/quota/test_quota.py's regressions so they outlive quota.py.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readQuota, windows, left, isStale, STALE_AFTER_MS, claudeUsageWindows } from "../dist/index.js";
import * as q from "../dist/quota.js";

const tmp = () => mkdtempSync(join(tmpdir(), "kaji-quota-"));
const NOW = 1_797_220_800;
const ctx = (home, extra = {}) => new q.Ctx({ home, now: NOW, offline: true, env: { PATH: "/usr/bin:/bin", HELM_ARK_AGENT_KEY: "/nonexistent", ...extra } });
const put = (p, s, age) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, typeof s === "string" ? s : JSON.stringify(s)); if (age !== undefined) utimesSync(p, NOW - age, NOW - age); };

// ── Kaji's rules ──
test("% left = 100 - used, clamped; no reading stays unknown, never 100", () => {
	assert.equal(left(30), 70); assert.equal(left(120), 0); assert.equal(left(-5), 100);
	assert.equal(left(undefined), undefined); assert.equal(left(null), undefined);
});
test("the binding window is the tighter one, with its reset", () => {
	assert.deepEqual(windows({ five_hour_used_percent: 20, five_hour_resets_at: 1797224400, seven_day_used_percent: 70, seven_day_resets_at: "2026-12-17T04:00:00+00:00" }),
		{ fiveHourLeft: 80, fiveHourResetsAt: "2026-12-14T05:00:00.000Z", weeklyLeft: 30, weeklyResetsAt: "2026-12-17T04:00:00+00:00", binding: "week", left: 30, resetsAt: "2026-12-17T04:00:00+00:00" });
	assert.equal(windows({ five_hour_used_percent: 50, seven_day_used_percent: 50 }).binding, "5h", "a tie goes to 5h");
	assert.deepEqual(windows({ seven_day_used_percent: 10 }), { weeklyLeft: 90, binding: "week", left: 90 });
	assert.deepEqual(windows(null), {});
});
test("a reading is stale after 15 minutes; no time is not stale", () => {
	assert.equal(STALE_AFTER_MS, 15 * 60_000);
	assert.equal(isStale(1_000, 1_000 + STALE_AFTER_MS), false);
	assert.equal(isStale(1_000, 1_001 + STALE_AFTER_MS), true);
	assert.equal(isStale(undefined), false);
});
test("an Anthropic usage payload in Kaji's terms", () => {
	assert.deepEqual(claudeUsageWindows({ five_hour: { utilization: 91, resets_at: "x" }, seven_day: { utilization: 40 } }),
		{ fiveHourLeft: 9, fiveHourResetsAt: "x", weeklyLeft: 60, binding: "5h", left: 9, resetsAt: "x" });
});

test("readQuota: every account, or the one named, from config + cached readings", async () => {
	const h = tmp();
	put(join(h, ".phi", "config.json"), { accounts: [{ id: "main", label: "Main" }, { id: "work", label: "Work", configDir: "~/.claude-work" }, { id: "out", configDir: "~/.claude-out" }] });
	put(join(h, ".claude-work", ".claude.json"), "{}");
	put(join(h, ".helm", "sessions", "claude-limits-cache.json"), { five_hour_used_percent: 10, seven_day_used_percent: 75 }, 60);
	put(join(h, ".helm", "sessions", "claude-limits-work-cache.json"), { five_hour_used_percent: 50 }, 20 * 60);
	const o = { home: h, now: NOW, offline: true, env: { PATH: "/usr/bin", HELM_ARK_AGENT_KEY: "/x" } };
	const all = await readQuota(undefined, o), by = Object.fromEntries(all.map(r => [r.account, r]));
	assert.deepEqual(all.map(r => r.account), ["main", "work", "out", "codex"]);
	assert.deepEqual(by.main, { provider: "claude", account: "main", label: "Main", ready: true, fiveHourLeft: 90, weeklyLeft: 25, binding: "week", left: 25, checkedAt: (NOW - 60) * 1000, stale: false });
	assert.equal(by.work.stale, true);
	assert.equal(by.out.ready, false); assert.equal(by.out.left, undefined);
	const one = await readQuota("work", o);
	assert.deepEqual(one.map(r => [r.account, r.fiveHourLeft]), [["work", 50]]);
	assert.deepEqual((await readQuota("main", o))[0].left, 25);
});

// ── ported from Tests/quota/test_quota.py ──
const day = ts => new Date(ts * 1000).toISOString();
const TODAY = (() => { const d = new Date(NOW * 1000); d.setHours(0, 0, 0, 0); return d.getTime() / 1000 + 3600; })();
const row = (id, req, o = {}) => JSON.stringify({ timestamp: day(o.ts ?? TODAY), sessionId: o.session ?? "s1", requestId: req, message: { id, model: o.model ?? "claude-opus-5",
	usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100 } } });
const claudeHome = files => { const h = tmp(); for (const [p, rows] of Object.entries(files)) put(join(h, ".claude", "projects", p), rows.join("\n") + "\n", 60); return h; };

test("claude: today = local midnight; cache tokens count; duplicates count once; synthetic rows are not billed", () => {
	const h = claudeHome({ "a/1.jsonl": [row("m-old", "r-old", { ts: TODAY - 3 * 3600 }), row("m1", "r1"), row("m1", "r1"), row("m2", "r2", { model: "<synthetic>" })], "a/sub/2.jsonl": [row("m1", "r1"), row("m3", "r3")] });
	const r = q.claudeCode(ctx(h));
	assert.equal(r.tokens, 2 * 1115);
	assert.deepEqual(r.byProject, { a: 1115, sub: 1115 });
});
test("claude: the 1M context window", () => {
	const h = claudeHome({ "p/1.jsonl": [row("m", "r", { model: "claude-opus-5[1m]" })] });
	assert.deepEqual(q.claudeCode(ctx(h)).context, { p: { used: 1110, window: 1_000_000 } });
});

const tc = (total, last, ts = TODAY, rl) => JSON.stringify({ timestamp: day(ts), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: total }, last_token_usage: { total_tokens: last, input_tokens: last }, model_context_window: 1000 }, rate_limits: rl } });
const rollout = (h, name, events, cwd = "/w") => put(join(h, ".codex", "sessions", "2026", "12", "14", `rollout-${name}.jsonl`), [JSON.stringify({ payload: { cwd } }), ...events].join("\n") + "\n", 60);
test("codex: per-turn usage today, not the lifetime total; a repeated snapshot counts once", () => {
	const h = tmp();
	rollout(h, "a", [tc(5000, 5000, TODAY - 5 * 3600), tc(5100, 100), tc(5100, 100), tc(5300, 200)]);
	const r = q.codex(ctx(h));
	assert.equal(r.tokens, 300);
	assert.deepEqual(r.byProject, { "/w": 300 });
});
test("codex: windows mapped by length, not slot name; plan alone is not a reading", () => {
	assert.deepEqual(q.codexMapRateLimits({ primary: { used_percent: 91, window_minutes: 10080, resets_at: 5 }, secondary: null, plan_type: "plus" }, "used_percent", "resets_at", "window_minutes", "plan_type"),
		{ seven_day_used_percent: 91, seven_day_resets_at: 5, plan: "plus" });
	assert.deepEqual(q.codexMapRateLimits({ primary: { used_percent: 3 } }, "used_percent", "resets_at", "window_minutes", "plan_type"), { five_hour_used_percent: 3 });
	assert.equal(q.codexMapRateLimits({ plan_type: "plus" }, "used_percent", "resets_at", "window_minutes", "plan_type"), null);
});
test("codex app-server: a per-model group supplies 5h, the worst group wins each window", () => {
	const g = q.codexRateLimitGroups({ rateLimitsByLimitId: {
		codex: { primary: { usedPercent: 91, windowDurationMins: 10080, resetsAt: 1 }, secondary: null, planType: "prolite" },
		spark: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 2 }, secondary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: 3 } } } });
	assert.deepEqual(q.codexMergeLimitGroups(g, "usedPercent", "resetsAt", "windowDurationMins", "planType"),
		{ seven_day_used_percent: 91, seven_day_resets_at: 1, plan: "prolite", five_hour_used_percent: 12, five_hour_resets_at: 2 });
	assert.equal(q.codexMergeLimitGroups([], "usedPercent", "resetsAt", "windowDurationMins", "planType"), null);
});
test("claude usage: a window without utilization is omitted, not zero", () => {
	assert.deepEqual(q.parseClaudeUsage({ five_hour: {}, seven_day: { utilization: 12 } }), { seven_day_used_percent: 12 });
	assert.equal(q.parseClaudeUsage({}), null);
});
test("expired windows are scrubbed; live wins per key over the file reading", () => {
	const c = ctx(tmp());
	assert.deepEqual(q.scrubExpired(c, { five_hour_used_percent: 80, five_hour_resets_at: NOW - 1, seven_day_used_percent: 3 }), { seven_day_used_percent: 3 });
	assert.deepEqual(q.mergeLimits({ five_hour_used_percent: 1, x: null }, { five_hour_used_percent: 9, seven_day_used_percent: 4 }), { five_hour_used_percent: 1, seven_day_used_percent: 4 });
});

test("cached limits: a recent cache covers a failed fetch, one past 6 h reports nothing, a failure backs off a TTL", async () => {
	const h = tmp(), c = new q.Ctx({ home: h, now: NOW, env: { PATH: "/usr/bin" } }), p = join(h, ".helm", "sessions", "x.json");
	put(p, { seven_day_used_percent: 4 }, 600);
	let calls = 0; const fail = () => { calls++; return null; };
	assert.deepEqual(await q.limitsCached(c, "x.json", fail, 300), { seven_day_used_percent: 4 });
	assert.equal(q.fetchedAtMs(c, "x.json"), (NOW - 600) * 1000, "checked_at is the cache time, never now");
	await q.limitsCached(c, "x.json", fail, 300); await q.limitsCached(c, "x.json", fail, 300);
	assert.equal(calls, 1, "a failed fetch is not retried until the TTL passes");
	utimesSync(p, NOW - q.STALE_LIMITS_MAX_AGE - 60, NOW - q.STALE_LIMITS_MAX_AGE - 60);
	assert.equal(await q.limitsCached(c, "x.json", fail, 300), null);
	assert.deepEqual(await q.limitsCached(new q.Ctx({ home: h, now: NOW + 400, env: {} }), "x.json", () => ({ seven_day_used_percent: 92 }), 300), { seven_day_used_percent: 92 });
	assert.deepEqual(JSON.parse(readFileSync(p, "utf8")), { seven_day_used_percent: 92 });
});

test("claude token: expiresAt 0 is unknown, not expired; a past one is rejected", () => {
	const c = ctx(tmp());
	assert.equal(q.usableClaudeToken(c, { claudeAiOauth: { accessToken: "t", expiresAt: 0 } }), "t");
	assert.equal(q.usableClaudeToken(c, { claudeAiOauth: { accessToken: "t", expiresAt: (NOW - 10) * 1000 } }), null);
	assert.equal(q.usableClaudeToken(c, { claudeAiOauth: "nope" }), null);
});

test("claude token refresh writes the rotated pair back, keeping other fields, and never leaks it in warnings", async () => {
	const h = tmp(), c = ctx(h), path = join(h, ".credentials.json"), warnings = [];
	c.warn = w => warnings.push(w);
	put(path, { claudeAiOauth: { accessToken: "old-access", refreshToken: "old-refresh", expiresAt: (NOW - 10) * 1000, subscriptionType: "max" }, mcpOAuth: { keep: true } });
	const orig = { ...q.claudeSeams }, calls = [];
	q.claudeSeams.stores = () => [q.claudeFileStore(path)];
	q.claudeSeams.postRefresh = async (_c, r) => { calls.push(r); return { access_token: "new-access", refresh_token: "new-refresh", expires_in: 28800 }; };
	try {
		assert.equal(await q.claudeOauthToken(c), "new-access");
		const saved = JSON.parse(readFileSync(path, "utf8"));
		assert.deepEqual(calls, ["old-refresh"]);
		assert.equal(saved.claudeAiOauth.refreshToken, "new-refresh");
		assert.equal(saved.claudeAiOauth.subscriptionType, "max");
		assert.deepEqual(saved.mcpOAuth, { keep: true });
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.deepEqual(readdirSync(h).filter(f => f.startsWith(".kaji")), []);
		q.claudeSeams.postRefresh = async () => { throw new Error("down"); };
		put(path, { claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: 1 } });
		assert.equal(await q.claudeOauthToken(c), null);
		assert.ok(warnings.length && !warnings.join(" ").includes("r\""));
	} finally { Object.assign(q.claudeSeams, orig); }
});

test("accounts: built-in defaults plus the implicit codex login; a listed codex replaces it", () => {
	const h = tmp(), c = ctx(h);
	assert.deepEqual(q.phiAccounts(c).map(a => [a.id, a.provider]), [["minarabench", "claude"], ["own", "claude"], ["codex", "codex"]]);
	put(join(h, ".phi", "accounts.json"), { accounts: [{ id: "own" }, { id: "w", provider: "codex", dir: "/tmp/cx" }] });
	assert.deepEqual(q.phiAccounts(c).map(a => a.id), ["own", "w"]);
	assert.equal(q.claudeKeychainService(c), "Claude Code-credentials");
	assert.match(q.claudeKeychainService(c, "/tmp"), /^Claude Code-credentials-[0-9a-f]{8}$/);
});

// 2026-12-30 (phi and pix are being separated): the account list moves from ~/.phi/config.json to ~/.pix/config.json. Kaji knows both.
test("accounts: the old and the new place; the newer wins, the marker decides for good, an unreadable new file is not an empty list", () => {
	const at = (h, dir, value, age) => { const p = join(h, dir, "config.json"); put(p, value); utimesSync(p, NOW - age, NOW - age); };
	const list = (id, more = {}) => ({ ...more, accounts: [{ id, provider: "codex" }] });
	const cases = [
		["only old", list("old"), 0, undefined, 0, "old"],
		["only new", undefined, 0, list("new"), 0, "new"],
		["both, new newer", list("old"), 60, list("new"), 10, "new"],
		["both, old newer", list("old"), 10, list("new"), 60, "old"],
		["moved, old newer", list("old"), 10, list("new", { moved: true }), 60, "new"],
		["new has no list yet", list("old"), 60, { knobs: {} }, 10, "old"],
		["old has lost its list, old newer", { knobs: {} }, 10, list("new"), 60, "new"],
		["new is not JSON", list("old"), 60, "{ not json", 10, "old"],
	];
	for (const [name, old, oldAge, now, nowAge, want] of cases) {
		const h = tmp();
		if (old !== undefined) at(h, ".phi", old, oldAge);
		if (now !== undefined) at(h, ".pix", now, nowAge);
		assert.deepEqual(q.phiAccounts(ctx(h)).map(a => a.id), [want], name);
	}
	const h = tmp(), away = join(h, "elsewhere"); put(join(away, "config.json"), list("env"));
	assert.deepEqual(q.phiAccounts(ctx(h, { PIX_HOME: away })).map(a => a.id), ["env"]);
});

test("display only: the reader writes nothing under ~/.phi", async () => {
	const h = tmp();
	put(join(h, ".phi", "config.json"), { accounts: [{ id: "own" }] });
	put(join(h, ".helm", "sessions", "claude-limits-cache.json"), { five_hour_used_percent: 40 }, 60);
	const before = readdirSync(join(h, ".phi"));
	const s = await q.snapshot(ctx(h));
	assert.equal(s.accounts[0].limits.five_hour_used_percent, 40);
	assert.deepEqual(readdirSync(join(h, ".phi")), before);
});

test("CLIs are found outside PATH (a Finder-launched app has a minimal PATH)", () => {
	const h = tmp(), bin = join(h, "bin"), c = ctx(h, { PATH: "/nonexistent" });
	put(join(bin, "faketool"), "#!/bin/sh\nexit 0\n");
	import("node:fs").then(fs => fs.chmodSync(join(bin, "faketool"), 0o755));
	c.cliSearchDirs = [bin];
	return new Promise(r => setTimeout(r, 10)).then(() => {
		assert.equal(q.cliPath(c, "faketool"), join(bin, "faketool"));
		assert.equal(q.cliPath(c, "nope"), null);
		assert.ok(q.cliEnv(c).PATH.split(":").includes(bin));
	});
});

test("iso parsing matches python's fromisoformat (naive = local, micro-seconds, offsets)", () => {
	assert.equal(q.isoEpoch("2026-12-14T04:00:00Z"), NOW);
	assert.equal(q.isoEpoch("2026-12-14T12:00:00+08:00"), NOW);
	assert.equal(q.isoEpoch("2026-12-14T04:00:00.5+00:00"), NOW + 0.5);
	assert.equal(q.isoEpoch("garbage"), undefined);
	assert.equal(q.toInt(true), 0); assert.equal(q.toInt("5"), 0); assert.equal(q.toInt(7.9), 7);
});
