// Telegram: trade approvals (when APPROVAL_MODE=telegram), alerts, and commands.
// Only messages from your own TELEGRAM_CHAT_ID are obeyed.
// Commands: /status /scan /testbuy COIN /stop /resume /clearhalt /calibration /repin
import type { Config } from "./config.js";

type Handler = (cmd: string, arg?: string) => Promise<string>;

export class Telegram {
  private offset = 0;
  private pending = new Map<string, (yes: boolean) => void>();
  private enabled: boolean;

  constructor(private cfg: Config, private onCommand: Handler) {
    this.enabled = Boolean(cfg.telegramToken && cfg.telegramChatId);
  }

  private async api(method: string, body: Record<string, unknown>) {
    const res = await fetch(`https://api.telegram.org/bot${this.cfg.telegramToken}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(40_000),
    });
    return (await res.json()) as { ok: boolean; result: any };
  }

  async send(text: string) {
    if (!this.enabled) return;
    try {
      await this.api("sendMessage", { chat_id: this.cfg.telegramChatId, text });
    } catch (e) {
      console.error("Telegram send failed:", (e as Error).message);
    }
  }

  // Ask for YES/NO. No reply before the timeout means NO.
  async requestApproval(text: string): Promise<boolean> {
    if (!this.enabled) return false;
    const id = Math.random().toString(36).slice(2, 10);
    await this.api("sendMessage", {
      chat_id: this.cfg.telegramChatId,
      text: `${text}\n\nApprove within ${this.cfg.approvalTimeoutSec}s. No reply = NO.`,
      reply_markup: { inline_keyboard: [[{ text: "✅ YES", callback_data: `y:${id}` }, { text: "❌ NO", callback_data: `n:${id}` }]] },
    });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        void this.send("⌛ No reply, trade skipped.");
        resolve(false);
      }, this.cfg.approvalTimeoutSec * 1000);
      this.pending.set(id, (yes) => {
        clearTimeout(timer);
        resolve(yes);
      });
    });
  }

  startPolling() {
    if (!this.enabled) return;
    const loop = async () => {
      for (;;) {
        try {
          const r = await this.api("getUpdates", { offset: this.offset, timeout: 30 });
          for (const u of r.result ?? []) {
            this.offset = u.update_id + 1;
            const chatId = String(u.message?.chat?.id ?? u.callback_query?.message?.chat?.id ?? "");
            if (chatId !== String(this.cfg.telegramChatId)) continue; // ignore strangers

            if (u.callback_query) {
              const [ans, id] = String(u.callback_query.data).split(":");
              const resolve = this.pending.get(id);
              await this.api("answerCallbackQuery", { callback_query_id: u.callback_query.id });
              if (resolve) {
                this.pending.delete(id);
                resolve(ans === "y");
                await this.send(ans === "y" ? "Approved, executing." : "Rejected.");
              }
            } else if (typeof u.message?.text === "string" && u.message.text.startsWith("/")) {
              const [cmd, ...rest] = u.message.text.trim().split(/\s+/);
              const reply = await this.onCommand(cmd.toLowerCase().replace(/@.*$/, ""), rest.join(" ") || undefined);
              await this.send(reply);
            }
          }
        } catch (e) {
          console.error("Telegram poll error:", (e as Error).message);
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
    };
    void loop();
  }
}
