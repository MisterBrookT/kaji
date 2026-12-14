#!/usr/bin/env node
// kaji-quota [--json]: the table, or the JSON the Kaji app decodes (the shape quota.py --json printed).
import { Ctx, snapshot, table } from "./quota.js";
const c = new Ctx();
if (process.argv.slice(2).includes("--json"))
    process.stdout.write(JSON.stringify(await snapshot(c)) + "\n");
else
    console.log(await table(c));
