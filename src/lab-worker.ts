// Runs a strategy lab in its own short-lived process. A 2-year crypto lab needs about 900 MB while it runs, and Node
// keeps most of that reserved afterwards, which Railway bills around the clock. In a separate process the memory is
// handed back the moment the lab finishes, and the bot itself stays small.
import { loadConfig } from "./config.js";
import { runBacktest } from "./backtest.js";
import { loadStockConfig } from "./stocks/config.js";
import { Alpaca } from "./stocks/alpaca.js";
import { DeskStore } from "./stocks/journal.js";
import { Earnings } from "./stocks/events.js";
import { StockDesk } from "./stocks/desk.js";

const send = (m: unknown) => new Promise<void>((res) => process.send!(m, () => res()));

process.once("message", async (msg: any) => {
  try {
    if (msg.kind === "crypto") {
      const report = await runBacktest(loadConfig(), msg.assets, msg.days, msg.costs, {
        ...msg.opts,
        progress: (m: string) => send({ type: "progress", msg: m }),
      });
      await send({ type: "done", result: report });
    } else if (msg.kind === "stocklab") {
      const scfg = loadStockConfig();
      const desk = new StockDesk(scfg, new Alpaca(scfg.keyId, scfg.secret), null as any, new DeskStore(msg.dataDir), new Earnings(""), async () => {});
      const text = await desk.lab(msg.years, (m) => send({ type: "progress", msg: m }));
      await send({ type: "done", result: text });
    } else throw new Error(`unknown lab ${msg.kind}`);
  } catch (e) {
    await send({ type: "error", error: (e as Error).message });
  }
  process.exit(0);
});
