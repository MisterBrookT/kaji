#!/usr/bin/env node
// Record golden fixtures from this Mac's real harness files into synthetic, scrubbed copies (test/fixtures/home).
// Keeps only the fields the reader uses; ids become sequential fakes, paths /Users/test/..., timestamps are moved onto
// the fixture day (NOW in golden.test.mjs). No tokens, emails or names survive. Run by hand: node test/record.mjs
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const out = new URL("./fixtures/home/", import.meta.url).pathname, H = homedir();
const NOW = Date.parse("2026-12-14T12:00:00+08:00");
rmSync(out, { recursive: true, force: true });
const ids = new Map(), fake = (kind, v) => { const k = kind + ":" + v; if (!ids.has(k)) ids.set(k, `${kind}_${String(ids.size + 1).padStart(4, "0")}`); return ids.get(k); };
const put = (p, s) => { mkdirSync(join(out, p, ".."), { recursive: true }); writeFileSync(join(out, p), s); };
const newest = (dir, re, n) => readdirSync(dir, { recursive: true }).map(String).filter(f => re.test(f)).map(f => join(dir, f))
	.map(f => [f, statSync(f).mtimeMs]).sort((a, b) => b[1] - a[1]).slice(0, n).map(x => x[0]);
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o?.[k] !== undefined).map(k => [k, o[k]]));
const nums = o => o && Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === "number"));
const manifest = {};
// Shift a run of real timestamps so the newest lands `endBefore` ms before NOW, keeping the spacing.
const shifter = (stamps, endBefore) => { const max = Math.max(...stamps); return t => new Date(t - max + NOW - endBefore).toISOString(); };

// claude: two sessions in one project (one partly before midnight), plus a duplicate-carrying resume.
const usageRows = f => readFileSync(f, "utf8").split("\n").flatMap(l => { try { const d = JSON.parse(l); return d?.message?.usage ? [d] : []; } catch { return []; } }).slice(-25);
const claude = newest(join(H, ".claude", "projects"), /\.jsonl$/, 200).map(usageRows).filter(r => r.filter(x => x.message.model !== "<synthetic>").length >= 5).slice(0, 2);
claude.forEach((rows, i) => {
	const shift = shifter(rows.map(r => Date.parse(r.timestamp)), i === 0 ? 30 * 60_000 : 11 * 3600_000 + 30 * 60_000);
	const lines = rows.map(r => JSON.stringify({ timestamp: shift(Date.parse(r.timestamp)), sessionId: fake("session", r.sessionId), requestId: fake("req", r.requestId),
		message: { id: fake("msg", r.message.id), model: r.message.model, usage: pick(nums(r.message.usage), ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) } }));
	if (i === 0) lines.push(lines[2], lines[3]); // a resumed session rewrites earlier turns: must count once
	const p = `.claude/projects/-Users-test-work-app/s${i + 1}.jsonl`;
	put(p, lines.join("\n") + "\n");
	manifest[p] = i === 0 ? -30 * 60 : -11.5 * 3600;
});
put(".claude/projects/-Users-test-old/old.jsonl", JSON.stringify({ timestamp: new Date(NOW - 3 * 86400_000).toISOString(), sessionId: "session_old", requestId: "req_old", message: { id: "msg_old", model: "m", usage: { input_tokens: 1, output_tokens: 1 } } }) + "\n");
manifest[".claude/projects/-Users-test-old/old.jsonl"] = -3 * 86400;

// codex: the newest rollouts' token_count events (numbers and rate limits only).
const tokenEvents = f => readFileSync(f, "utf8").split("\n").flatMap(l => { try { const d = JSON.parse(l); return d?.payload?.type === "token_count" ? [d] : []; } catch { return []; } }).slice(-12);
const codex = newest(join(H, ".codex", "sessions"), /rollout-.*\.jsonl$/, 400).map(tokenEvents).filter(e => e.length).slice(0, 3);
codex.forEach((events, i) => {
	const back = [20 * 60_000, 13 * 3600_000, 40 * 3600_000][i];
	const shift = shifter(events.map(e => Date.parse(e.timestamp)), back);
	const rl = e => { const r = e.payload.rate_limits; if (!r) return null; const w = x => x && { ...pick(x, ["used_percent", "window_minutes"]), ...(typeof x.resets_at === "number" ? { resets_at: Math.round(x.resets_at - Date.parse(events.at(-1).timestamp) / 1000 + NOW / 1000 - back / 1000) } : {}) }; return { primary: w(r.primary), secondary: w(r.secondary), plan_type: r.plan_type }; };
	const lines = [JSON.stringify({ timestamp: shift(Date.parse(events[0].timestamp)), type: "session_meta", payload: { cwd: `/Users/test/work/repo${i + 1}` } }),
		...events.map(e => JSON.stringify({ timestamp: shift(Date.parse(e.timestamp)), type: "event_msg", payload: { type: "token_count",
			info: e.payload.info && { total_token_usage: nums(e.payload.info.total_token_usage), last_token_usage: nums(e.payload.info.last_token_usage), model_context_window: e.payload.info.model_context_window },
			rate_limits: rl(e) } }))];
	const day = new Date(NOW - back), p = `.codex/sessions/${day.getFullYear()}/${String(day.getMonth() + 1).padStart(2, "0")}/${String(day.getDate()).padStart(2, "0")}/rollout-fixture-${i + 1}.jsonl`;
	put(p, lines.join("\n") + "\n");
	manifest[p] = -back / 1000;
});

// Synthetic codex sessions for rules one real rollout cannot show: a session crossing midnight with a re-emitted
// identical snapshot (counted once), and a newer session with no reading yet (limits walk back past it).
const tc = (at, total, last, rl) => JSON.stringify({ timestamp: new Date(at).toISOString(), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: last - 10, cached_input_tokens: 5, total_tokens: last }, model_context_window: 258400 }, rate_limits: rl } });
const day = t => { const d = new Date(t); return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`; };
const t2 = NOW - 13 * 3600_000;
put(`.codex/sessions/${day(t2)}/rollout-fixture-2.jsonl`, [JSON.stringify({ timestamp: new Date(t2).toISOString(), type: "session_meta", payload: { cwd: "/Users/test/work/repo2" } }),
	tc(t2, 1000, 1000, null), tc(NOW - 11 * 3600_000, 1700, 700, { primary: { used_percent: 81, window_minutes: 10080, resets_at: Math.round(NOW / 1000 + 2 * 86400) }, secondary: null, plan_type: "pro" }),
	tc(NOW - 11 * 3600_000 + 1000, 1700, 700, null), tc(NOW - 10 * 3600_000, 2000, 300, null)].join("\n") + "\n");
manifest[`.codex/sessions/${day(t2)}/rollout-fixture-2.jsonl`] = -10 * 3600;
put(`.codex/sessions/${day(NOW)}/rollout-fixture-3.jsonl`, JSON.stringify({ timestamp: new Date(NOW - 60_000).toISOString(), type: "session_meta", payload: { cwd: "/Users/test/work/repo3" } }) + "\n");
manifest[`.codex/sessions/${day(NOW)}/rollout-fixture-3.jsonl`] = -60;

// opencode: a few messages and their session.
const ocMsgs = (() => { try { return newest(join(H, ".local/share/opencode/storage/message"), /\.json$/, 6); } catch { return []; } })();
ocMsgs.forEach((f, i) => {
	const d = JSON.parse(readFileSync(f, "utf8"));
	put(`.local/share/opencode/storage/message/ses_fixture/msg_${i + 1}.json`, JSON.stringify({ role: d.role, time: { created: NOW - (i + 1) * 3600_000 * (i % 2 ? 1 : 30) }, tokens: d.tokens && pick(d.tokens, ["input", "output"]) }));
});
put(".local/share/opencode/storage/session/proj/ses_fixture.json", JSON.stringify({ time: { created: NOW - 5 * 3600_000, updated: NOW - 3600_000 } }));
put(".kiro/sessions/cli/k1.json", JSON.stringify({ created_at: new Date(NOW - 2 * 3600_000).toISOString() }));
put(".kiro/sessions/cli/k2.json", JSON.stringify({ updated_at: new Date(NOW - 2 * 86400_000).toISOString().replace("Z", "+00:00") }));

// Provider caches (shape of ~/.helm/sessions/*.json); numbers are synthetic.
const cache = (name, obj, age) => { put(`.helm/sessions/${name}`, JSON.stringify(obj)); manifest[`.helm/sessions/${name}`] = -age; };
const iso = s => new Date(NOW + s * 1000).toISOString().replace("Z", "+00:00");
cache("claude-limits-cache.json", { five_hour_used_percent: 37.0, five_hour_resets_at: iso(2 * 3600), seven_day_used_percent: 61.0, seven_day_resets_at: iso(3 * 86400) }, 600);
cache("claude-limits-work-cache.json", { five_hour_used_percent: 90.0, five_hour_resets_at: iso(-60), seven_day_used_percent: 12.0, seven_day_resets_at: iso(86400) }, 2 * 3600);
cache("claude-limits-gone-cache.json", { five_hour_used_percent: 5 }, 7 * 3600);
cache("codex-limits-cache.json", { five_hour_used_percent: 14, five_hour_resets_at: NOW / 1000 + 4000, plan: "plus" }, 120);
cache("codex-limits-second-cache.json", { five_hour_used_percent: 3, seven_day_used_percent: 44, seven_day_resets_at: NOW / 1000 + 5 * 86400 }, 200);
cache("minimax-limits-cache.json", { five_hour_used_percent: 0.0, five_hour_resets_at: NOW / 1000 + 900.0, seven_day_used_percent: 5.0, seven_day_resets_at: NOW / 1000 + 86400.0 }, 60);
cache("cursor-limits-cache.json", { five_hour_used_percent: 22.5, five_hour_resets_at: "2026-12-30T00:00:00.000Z", seven_day_used_percent: 0.0, seven_day_resets_at: "2026-12-30T00:00:00.000Z" }, 30);
cache("ark-agent-limits-cache.json", { status: "The Signature of the request is expired" }, 30);
put(".config/ark/agent-key", "x\n");

// phi accounts: default login, a second profile, a signed-out profile, a stale one, and a second codex home.
put(".phi/config.json", JSON.stringify({ accounts: [
	{ id: "main", label: "Main" },
	{ id: "work", label: "Work", configDir: "~/.claude-work" },
	{ id: "gone", label: "Gone", configDir: "~/.claude-gone" },
	{ id: "nolabel", configDir: "~/.claude-nolabel" },
	{ id: "second", label: "Second", provider: "codex", dir: "~/.codex-second" },
	{ id: "cx", label: "Codex", provider: "codex", dir: "~/.codex" } ] }, null, 1));
put(".claude-work/.claude.json", "{}");
put(".claude-nolabel/.credentials.json", "{}");
put("manifest.json", JSON.stringify(manifest, null, 1));
console.log(`recorded ${Object.keys(manifest).length} timed files into ${out}`);
