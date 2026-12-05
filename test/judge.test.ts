// Offline test of the judge: six separate questions, all-or-nothing answers, version tracking.
process.env.ANTHROPIC_API_KEY ??= "test";
process.env.APPROVAL_MODE = "off";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { Judge } from "../src/judge.js";

const cfg = loadConfig();
const snap = { price: 3000 } as any;
const answers: Record<string, any> = {
  "What market regime": { answer: "trending_up", reason: "r" },
  "buying pressure": { answer: 0.7, reason: "r" },
  "entry setup": { answer: 2, reason: "r" },
  "exhausted": { answer: 0.2, reason: "r" },
  "best action": { answer: "buy", confidence: 0.75, reason: "r" },
  "stale, missing": { answer: 0.05, reason: "r" },
};
function fake(judge: Judge, opts: { failKey?: string; badModelKey?: string } = {}) {
  const calls: string[] = [];
  (judge as any).client = {
    messages: {
      create: async (req: any) => {
        const q: string = req.messages[0].content;
        calls.push(q);
        assert.equal(req.tools, undefined, "no forced tool use");
        assert.equal(req.output_config.format.type, "json_schema");
        assert.equal(req.output_config.effort, "low");
        assert.ok(req.max_tokens >= 1000, "room for thinking");
        assert.equal(req.output_config.format.schema.additionalProperties, false);
        const key = Object.keys(answers).find((k) => q.includes(k))!;
        if (key === opts.failKey) throw new Error("overloaded");
        return { model: key === opts.badModelKey ? "other-model" : "claude-test-1", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answers[key]) }] };
      },
    },
  };
  return calls;
}

const j1 = new Judge(cfg);
const calls = fake(j1);
const r1 = await j1.ask(snap, false, "test");
assert.equal(calls.length, 6, "six separate calls");
assert.ok(r1.ok && r1.verdict.action === "buy" && r1.verdict.action_confidence === 0.75 && r1.model === "claude-test-1");
console.log("✓ six separate questions combine into one verdict");

const j2 = new Judge(cfg);
fake(j2, { failKey: "buying pressure" });
const r2 = await j2.ask(snap, false, "test");
assert.ok(!r2.ok && r2.error.includes("overloaded"));
console.log("✓ one failed question means no verdict (missing is not neutral)");

const j3 = new Judge(cfg);
fake(j3, { badModelKey: "exhausted" });
const r3 = await j3.ask(snap, false, "test");
assert.ok(!r3.ok && r3.error.includes("mixed model"));
console.log("✓ answers from mixed model versions are rejected");

answers["entry setup"] = { answer: 7, reason: "r" };
const j4 = new Judge(cfg);
fake(j4);
const r4 = await j4.ask(snap, false, "test");
assert.ok(!r4.ok && r4.malformed);
console.log("✓ out-of-range answer is treated as malformed");
console.log("\nJudge tests passed");
