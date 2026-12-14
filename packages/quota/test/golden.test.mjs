// brook 2026-12-14: "Make ONE TypeScript package ... plus a CLI `kaji-quota --json` that prints the same shape quota.py
// --json prints today (field for field, so the Swift app keeps working unchanged by swapping the command)."
// Golden test: the recorded, scrubbed fixture home (test/record.mjs) at a fixed clock; `kaji-quota --json` must print
// exactly test/fixtures/golden.json, which quota.py printed on the same home before it was removed (brook 12-14). A
// deliberate output change edits golden.json by hand, in the same commit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname, pkg = join(here, "..");
const NOW = Date.parse("2026-12-14T12:00:00+08:00") / 1000;
const golden = join(here, "fixtures", "golden.json");

/** A copy of the fixture home with every file's mtime set from manifest.json (default: an hour before NOW). */
function home() {
	const dir = mkdtempSync(join(tmpdir(), "kaji-quota-golden-"));
	cpSync(join(here, "fixtures", "home"), dir, { recursive: true });
	const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
	for (const f of readdirSync(dir, { recursive: true }).map(String)) {
		const p = join(dir, f), t = NOW + (manifest[f] ?? -3600);
		try { utimesSync(p, t, t); } catch { /* dir */ }
	}
	return dir;
}
const env = h => ({ HOME: h, TZ: "Asia/Shanghai", PATH: "/usr/bin:/bin", HELM_QUOTA_OFFLINE: "1", KAJI_QUOTA_NOW: String(NOW) });

const ts = h => execFileSync(process.execPath, [join(pkg, "dist", "cli.js"), "--json"], { env: env(h), encoding: "utf8" });

test("kaji-quota --json prints the golden quota.py output, byte for byte", () => {
	const h = home(), got = ts(h);
	assert.equal(got, readFileSync(golden, "utf8"));
});

test("the fixtures exercise every rule the golden output pins", () => {
	const out = JSON.parse(readFileSync(golden, "utf8"));
	assert.ok(out.claude.tokens_today > 0 && out.claude.sessions_today >= 2, "claude: today's tokens over two sessions");
	assert.ok(out.claude.context && out.claude.by_project, "claude: context + by_project");
	assert.ok(out.codex.tokens_today > 0 && out.codex.limits.seven_day_used_percent !== undefined, "codex: tokens + walked-back limits");
	assert.equal(out.kiro.sessions_today, 1);
	assert.ok(out.opencode.sessions_today === 1);
	assert.deepEqual(Object.keys(out.cursor), ["limits"], "cursor: limits only");
	const acc = Object.fromEntries(out.accounts.map(a => [a.id, a]));
	assert.equal(acc.gone.ready, false);
	assert.equal(acc.work.limits.five_hour_used_percent, undefined, "an expired window is scrubbed");
	assert.equal(acc.nolabel.checked_at, null, "no reading, no time");
	assert.equal(typeof acc.main.checked_at, "number");
});

test("the fixtures carry no secrets or personal data", () => {
	const all = readdirSync(join(here, "fixtures"), { recursive: true }).map(String).map(f => join(here, "fixtures", f)).filter(f => { try { return readFileSync(f); } catch { return false; } });
	for (const f of all) assert.doesNotMatch(readFileSync(f, "utf8"), /sk-|eyJ|@|tangyinghao|brook|minara/i, f);
});
