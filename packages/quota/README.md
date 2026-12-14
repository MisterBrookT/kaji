# @brooktang/kaji-quota

Kaji's quota reader as one TypeScript package: the numbers the menu bar shows, and the rules for reading them.

```ts
import { readQuota, windows, isStale, STALE_AFTER_MS } from "@brooktang/kaji-quota";
const all = await readQuota();          // every account in ~/.phi/config.json (plus ~/.codex)
const [work] = await readQuota("work"); // one account
// { provider, account, label, ready, fiveHourLeft, weeklyLeft, binding, left, resetsAt, checkedAt, stale }
```

Rules, one place each: % left = 100 - used (clamped, no reading stays undefined); the binding window is the tighter of
5-hour and weekly (a tie goes to 5-hour); a reading older than 15 minutes is stale.

CLI: `kaji-quota --json` prints the JSON the Kaji app decodes; `kaji-quota` prints a table. Node >= 22, no runtime
dependencies. Live readings are cached in `~/.helm/sessions`; `HELM_QUOTA_OFFLINE=1` serves caches only.

Install from git, pinned to a commit: `"@brooktang/kaji-quota": "git+https://github.com/MisterBrookT/kaji.git#<sha>"`.
`dist/` is committed (Node does not strip types inside node_modules); CI fails when it is stale.

Tests: `npm test`. `test/golden.test.mjs` runs the CLI on scrubbed fixtures (`test/record.mjs` records them from real
harness files) at a fixed clock and compares byte for byte with `test/fixtures/golden.json`.
