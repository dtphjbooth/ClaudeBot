// The lab runs in its own process: the report comes back whole, and the bot's memory doesn't grow.
process.env.ANTHROPIC_API_KEY ??= "test";
process.env.APPROVAL_MODE = "off";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";

const cfg = loadConfig();
const mb = () => Math.round(process.memoryUsage().rss / 1048576);
const before = mb();
let peakChild = 0;
const run = (payload: any) =>
  new Promise<any>((resolve, reject) => {
    const child = fork(fileURLToPath(new URL("../src/lab-worker.ts", import.meta.url)), [], {
      execArgv: ["--import", "tsx", "--import", fileURLToPath(new URL("./fake-binance.ts", import.meta.url))],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const progress: string[] = [];
    child.on("message", (m: any) => (m.type === "progress" ? progress.push(m.msg) : m.type === "done" ? resolve({ result: m.result, progress }) : reject(new Error(m.error))));
    child.on("exit", (code) => reject(new Error(`exit ${code}`)));
    child.send(payload);
  });
const days = 730;
const fearGreed = Array.from({ length: days + 50 }, (_, k) => ({ t: Date.now() - (days + 50 - k) * 86_400_000, v: 30 + (k % 50) }));
const t0 = Date.now();
const { result, progress } = await run({ kind: "crypto", assets: cfg.assets, days, costs: { feePct: 0.1, slippagePct: 0.05, gasUsd: 0.03 }, opts: { fearGreed } });
assert.equal(result.combos.length, 96, "the full report came back");
assert.ok(progress.length > 0, "progress messages came through");
const after = mb();
console.log(`✓ ${days}-day lab on ${cfg.assets.length} coins ran in its own process (${((Date.now() - t0) / 1000).toFixed(0)}s): bot memory ${before} MB before, ${after} MB after`);
assert.ok(after - before < 80, `the bot's memory stayed small (+${after - before} MB)`);
await assert.rejects(run({ kind: "nonsense" }), /unknown lab/);
console.log("✓ a failing lab reports its error instead of hanging");
console.log("\nLab worker tests passed");
process.exit(0);
