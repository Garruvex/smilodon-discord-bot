import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

import type { RuntimeLogger } from "../../../application/campaign/campaign-runtime.js";
import type { CampaignIssueCode } from "../../../application/campaign/ports/campaign-record.js";
import type { CampaignKey } from "../../../application/campaign/ports/campaign-store.js";
import { retryAfterMs } from "../../../application/concurrency/retry-after.js";
import { safeFailure } from "../../../application/diagnostics/chat-diagnostics.js";

export type DrawTrigger = "startup" | "refresh" | "sync" | "repair" | "reconcile" | "message_deleted" | "channel_deleted" | "retry" | "provision";
type Operation = "exists" | "edit" | "send" | "warning";
interface ResponseStats { lastStatus?: number; maxRetries?: number; rateLimits: number }
const responseStats = new AsyncLocalStorage<ResponseStats>();
export const warningDraw = new AsyncLocalStorage<PanelDraw>();
let sequence = 0;

// The REST response event runs in the caller's async chain. Never retain the
// request (URL, headers, body) or share counters between concurrent channels.
export function observePanelResponse(status: number, retries: number): void {
  const stats = responseStats.getStore();
  if (!stats) return;
  if (Number.isInteger(status) && status >= 100 && status <= 599) stats.lastStatus = status;
  if (Number.isInteger(retries) && retries >= 0 && retries <= 100) stats.maxRetries = Math.max(stats.maxRetries ?? 0, retries);
  if (status === 429) stats.rateLimits++;
}

export function panelFailure(error: unknown): object {
  const safe = safeFailure(error, "operation_error");
  try {
    const code = (error as { code?: unknown } | null)?.code;
    const wait = retryAfterMs(error);
    return {
      ...safe,
      discordCode: typeof code === "number" && Number.isSafeInteger(code) && code >= 0 && code <= 999999 ? code : undefined,
      retryAfterMs: wait !== null && wait <= 86_400_000 ? Math.round(wait) : undefined,
    };
  } catch { return safe; }
}

export function panelLog(logger: RuntimeLogger, level: "info" | "warn" | "error", fields: object, message: string): void {
  try { logger[level](fields, message); } catch { /* Diagnostics must never trigger a retry or a second warning. */ }
}

// Pino supplies processRunId and buildVersion, including on the runtime start event.
export class PanelDraw {
  public readonly redrawId = ++sequence;
  private readonly started = performance.now();
  private readonly attempts: object[] = [];
  private omitted = 0;
  private unusual = false;
  private readonly campaign: string;
  public retryDelayMs?: number;
  public recovered = false;
  public pendingChecks = 0;
  public targetedChecks = 0;
  public issuesRaised = 0;
  public cooling = 0;

  public constructor(private readonly logger: RuntimeLogger, key: CampaignKey, public readonly trigger: DrawTrigger,
    private readonly verify: boolean, private readonly retry: number, private readonly parentRedrawId?: number) {
    this.campaign = createHash("sha256").update(key.guildId + ":" + key.campaignId).digest("hex").slice(0, 16);
  }

  public async attempt<T>(panel: string, operation: Operation, run: () => Promise<T>, issueCode?: CampaignIssueCode): Promise<T> {
    const stats: ResponseStats = { rateLimits: 0 };
    const start = performance.now();
    const entry = {
      panel: /^(?:adventure|party|hero:[0-9]{1,4}|offer|reaction|smite|opportunity|lobby)$/u.test(panel) ? panel : "other",
      operation, issueCode, offsetMs: Math.round(start - this.started),
    };
    if (this.attempts.length < 32) this.attempts.push(entry);
    else this.omitted++;
    try {
      const result = await responseStats.run(stats, run);
      Object.assign(entry, { outcome: result === false || result === "missing" ? "missing" : "ok" });
      return result;
    } catch (error) {
      this.unusual = true;
      Object.assign(entry, { outcome: "failed" }, panelFailure(error));
      throw error;
    } finally {
      Object.assign(entry, stats, { durationMs: Math.round(performance.now() - start) });
      if (stats.rateLimits || stats.maxRetries || operation === "warning") this.unusual = true;
      if (operation === "warning") panelLog(this.logger, "info", { redrawId: this.redrawId, campaign: this.campaign, trigger: this.trigger, ...entry }, "Campaign warning post");
    }
  }

  public finish(failed: number, aborted?: object): void {
    const durationMs = Math.round(performance.now() - this.started);
    if (!this.unusual && !failed && !aborted && !this.recovered && !this.retry && durationMs < 2000 && this.trigger !== "startup") return;
    panelLog(this.logger, failed || aborted ? "warn" : "info", {
      redrawId: this.redrawId, parentRedrawId: this.parentRedrawId, campaign: this.campaign, trigger: this.trigger,
      verify: this.verify, retry: this.retry, retryDelayMs: this.retryDelayMs, recovered: this.recovered,
      uptimeMs: Math.round(process.uptime() * 1000), issuesRaised: this.issuesRaised, cooling: this.cooling,
      durationMs, failed, pendingChecks: this.pendingChecks, targetedChecks: this.targetedChecks, aborted, attempts: this.attempts, omitted: this.omitted,
    }, "Campaign panel redraw");
  }
}
