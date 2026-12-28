import type { PulseDatabase } from "./db.js";
import { OoklaDetector, runExternalSpeedtest } from "./external-engine.js";
import { runLatencyMatrix } from "./latency-matrix.js";
import { evaluateAnomaly } from "./metrics.js";
import type {
  BroadbandRunRecord,
  ExternalTestOutcome,
  LatencyTargetResult,
  PulseSettings,
  SchedulerStatus,
} from "./types.js";

export const HOME_TEST_COOLDOWN_MS = 20_000;
const DEFER_DELAY_MS = 60_000;

export class ConflictError extends Error {
  constructor(message = "当前已有测速任务正在运行，请稍后再试") {
    super(message);
    this.name = "ConflictError";
  }
}

export type ExternalRunnerFn = (
  settings: PulseSettings,
  trigger: "scheduled" | "manual",
) => Promise<ExternalTestOutcome>;

export type LatencyProbeFn = () => Promise<LatencyTargetResult[]>;

export interface MonitorSchedulerOptions {
  db: PulseDatabase;
  ooklaDetector: OoklaDetector;
  externalRunner?: ExternalRunnerFn;
  latencyProber?: LatencyProbeFn;
  allowLoopback?: boolean;
  startTimer?: boolean;
}

export class MonitorScheduler {
  private readonly db: PulseDatabase;
  private readonly externalRunner: ExternalRunnerFn;
  private readonly latencyProber: LatencyProbeFn;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private currentTrigger: "scheduled" | "manual" | null = null;
  private startedAt: number | null = null;
  private nextRunAt: number | null = null;
  private deferredUntil: number | null = null;
  private lastError: string | null = null;
  private lastHomeTestActivityAt = 0;
  private closed = false;

  constructor(options: MonitorSchedulerOptions) {
    this.db = options.db;
    this.externalRunner =
      options.externalRunner ??
      ((settings, trigger) =>
        runExternalSpeedtest({
          settings,
          trigger,
          ooklaDetector: options.ooklaDetector,
          allowLoopback: options.allowLoopback,
        }));
    this.latencyProber = options.latencyProber ?? (() => runLatencyMatrix());

    if (options.startTimer !== false) {
      this.reschedule();
    }
  }

  markHomeTestActivity(nowMs = Date.now()): void {
    this.lastHomeTestActivityAt = nowMs;
  }

  getLastHomeTestActivityAt(): number {
    return this.lastHomeTestActivityAt;
  }

  getStatus(): SchedulerStatus {
    const settings = this.db.getSettings();
    return {
      enabled: settings.schedulerEnabled,
      running: this.running,
      currentTrigger: this.currentTrigger,
      startedAt: this.startedAt,
      nextRunAt: this.nextRunAt,
      deferredUntil: this.deferredUntil,
      lastError: this.lastError,
    };
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  reschedule(): void {
    this.clearTimer();
    this.deferredUntil = null;
    if (this.closed) {
      this.nextRunAt = null;
      return;
    }

    const settings = this.db.getSettings();
    if (!settings.schedulerEnabled) {
      this.nextRunAt = null;
      return;
    }

    const intervalMs = Math.max(15, settings.intervalMinutes) * 60 * 1000;
    const latest = this.db.getLatestRun();
    const now = Date.now();
    const baseDelay = latest ? Math.max(30_000, latest.createdAt + intervalMs - now) : intervalMs;
    this.scheduleAfter(baseDelay);
  }

  private scheduleAfter(delayMs: number): void {
    this.clearTimer();
    if (this.closed) return;
    const safeDelay = Math.max(1000, delayMs);
    this.nextRunAt = Date.now() + safeDelay;
    this.timer = setTimeout(() => {
      void this.handleScheduledTick();
    }, safeDelay);
    this.timer.unref?.();
  }

  async handleScheduledTick(nowMs = Date.now()): Promise<BroadbandRunRecord | null> {
    if (this.closed) return null;
    const settings = this.db.getSettings();
    if (!settings.schedulerEnabled) {
      this.nextRunAt = null;
      return null;
    }

    if (this.running || nowMs - this.lastHomeTestActivityAt < HOME_TEST_COOLDOWN_MS) {
      this.deferredUntil = nowMs + DEFER_DELAY_MS;
      this.scheduleAfter(DEFER_DELAY_MS);
      return null;
    }

    this.deferredUntil = null;
    try {
      return await this.runOnce("scheduled");
    } catch {
      return null;
    } finally {
      if (!this.closed && this.db.getSettings().schedulerEnabled) {
        const intervalMs = Math.max(15, this.db.getSettings().intervalMinutes) * 60 * 1000;
        this.scheduleAfter(intervalMs);
      }
    }
  }

  async runLatencyCheck(): Promise<LatencyTargetResult[]> {
    return this.latencyProber();
  }

  async runOnce(trigger: "scheduled" | "manual"): Promise<BroadbandRunRecord> {
    if (this.running) {
      throw new ConflictError();
    }

    this.running = true;
    this.currentTrigger = trigger;
    this.startedAt = Date.now();
    const settings = this.db.getSettings();

    try {
      const [outcome, latencyMatrix] = await Promise.all([
        this.externalRunner(settings, trigger),
        this.latencyProber().catch(() => [] as LatencyTargetResult[]),
      ]);

      const anomaly =
        outcome.status === "ok"
          ? evaluateAnomaly(outcome.downloadMbps, outcome.uploadMbps, settings)
          : { isAnomaly: false, reason: null };

      const record = this.db.insertRun({
        createdAt: Date.now(),
        trigger,
        engine: outcome.engine,
        status: outcome.status,
        downloadMbps: outcome.downloadMbps,
        uploadMbps: outcome.uploadMbps,
        pingMs: outcome.pingMs,
        jitterMs: outcome.jitterMs,
        bytesUsed: outcome.bytesUsed,
        isp: outcome.isp,
        serverName: outcome.serverName,
        isAnomaly: anomaly.isAnomaly,
        anomalyReason: anomaly.reason,
        latencyMatrix,
        errorMessage: outcome.errorMessage,
        proxyBypass: outcome.proxyBypass,
      });

      this.db.pruneOldRuns(settings.retentionDays, record.createdAt);
      this.lastError = outcome.status === "error" ? outcome.errorMessage : null;
      return record;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      throw err;
    } finally {
      this.running = false;
      this.currentTrigger = null;
      this.startedAt = null;
    }
  }

  stop(): void {
    this.closed = true;
    this.clearTimer();
    this.nextRunAt = null;
  }
}
