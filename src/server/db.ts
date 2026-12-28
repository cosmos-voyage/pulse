import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { validateExternalUrl } from "./metrics.js";
import type {
  ActualEngine,
  BroadbandRunRecord,
  EnginePreference,
  LatencyTargetResult,
  MonitorStats,
  NewBroadbandRun,
  PulseSettings,
} from "./types.js";

export const DEFAULT_SETTINGS: PulseSettings = {
  schedulerEnabled: true,
  intervalMinutes: 120,
  baselineDownMbps: 1000,
  baselineUpMbps: 50,
  anomalyThresholdPct: 70,
  retentionDays: 90,
  preferredEngine: "auto",
  customDownloadUrl: "",
  customUploadUrl: "",
  scheduledDurationSec: 7,
};

const VALID_ENGINE_PREFS = new Set<EnginePreference>(["auto", "ookla", "cloudflare", "custom"]);

interface RawRunRow {
  id: number;
  created_at: number;
  trigger: "scheduled" | "manual";
  engine: ActualEngine;
  status: "ok" | "error";
  download_mbps: number | null;
  upload_mbps: number | null;
  ping_ms: number | null;
  jitter_ms: number | null;
  bytes_used: number;
  isp: string | null;
  server_name: string | null;
  is_anomaly: number;
  anomaly_reason: string | null;
  latency_matrix_json: string;
  error_message: string | null;
  proxy_bypass: number;
}

function mapRunRow(row: RawRunRow): BroadbandRunRecord {
  let latencyMatrix: LatencyTargetResult[] = [];
  try {
    const parsed = JSON.parse(row.latency_matrix_json);
    if (Array.isArray(parsed)) {
      latencyMatrix = parsed as LatencyTargetResult[];
    }
  } catch {
    latencyMatrix = [];
  }

  return {
    id: row.id,
    createdAt: row.created_at,
    trigger: row.trigger,
    engine: row.engine,
    status: row.status,
    downloadMbps: row.download_mbps,
    uploadMbps: row.upload_mbps,
    pingMs: row.ping_ms,
    jitterMs: row.jitter_ms,
    bytesUsed: row.bytes_used,
    isp: row.isp,
    serverName: row.server_name,
    isAnomaly: row.is_anomaly === 1,
    anomalyReason: row.anomaly_reason,
    latencyMatrix,
    errorMessage: row.error_message,
    proxyBypass: row.proxy_bypass === 1,
  };
}

function assertFiniteRange(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label} 必须是 ${min} 到 ${max} 之间的数字`);
  }
  return value;
}

export class PulseDatabase {
  private readonly db: DatabaseSync;
  private readonly allowLoopbackCustomUrls: boolean;

  constructor(dbPath: string, options: { allowLoopbackCustomUrls?: boolean } = {}) {
    this.allowLoopbackCustomUrls = Boolean(options.allowLoopbackCustomUrls);
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      try {
        this.db.exec("PRAGMA journal_mode = WAL;");
      } catch {
        // Ignore if filesystem does not support WAL
      }
    }
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS broadband_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        trigger TEXT NOT NULL CHECK(trigger IN ('scheduled', 'manual')),
        engine TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('ok', 'error')),
        download_mbps REAL,
        upload_mbps REAL,
        ping_ms REAL,
        jitter_ms REAL,
        bytes_used INTEGER NOT NULL DEFAULT 0,
        isp TEXT,
        server_name TEXT,
        is_anomaly INTEGER NOT NULL DEFAULT 0,
        anomaly_reason TEXT,
        latency_matrix_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT,
        proxy_bypass INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS idx_broadband_runs_created_at
        ON broadband_runs(created_at DESC);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const stmt = this.db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)");
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      stmt.run(k, JSON.stringify(v));
    }
  }

  getSettings(): PulseSettings {
    const rows = this.db.prepare("SELECT key, value FROM settings").all() as Array<{
      key: string;
      value: string;
    }>;
    const map = new Map<string, string>();
    for (const row of rows) {
      map.set(row.key, row.value);
    }

    const read = <K extends keyof PulseSettings>(key: K): PulseSettings[K] => {
      const raw = map.get(key);
      if (raw === undefined) return DEFAULT_SETTINGS[key];
      try {
        return JSON.parse(raw) as PulseSettings[K];
      } catch {
        return DEFAULT_SETTINGS[key];
      }
    };

    const preferred = read("preferredEngine");
    return {
      schedulerEnabled: Boolean(read("schedulerEnabled")),
      intervalMinutes: Number(read("intervalMinutes")) || DEFAULT_SETTINGS.intervalMinutes,
      baselineDownMbps: Number(read("baselineDownMbps")) || DEFAULT_SETTINGS.baselineDownMbps,
      baselineUpMbps: Number(read("baselineUpMbps")) || DEFAULT_SETTINGS.baselineUpMbps,
      anomalyThresholdPct: Number(read("anomalyThresholdPct")) || DEFAULT_SETTINGS.anomalyThresholdPct,
      retentionDays: Number.isFinite(Number(read("retentionDays")))
        ? Number(read("retentionDays"))
        : DEFAULT_SETTINGS.retentionDays,
      preferredEngine: VALID_ENGINE_PREFS.has(preferred) ? preferred : DEFAULT_SETTINGS.preferredEngine,
      customDownloadUrl: String(read("customDownloadUrl") ?? ""),
      customUploadUrl: String(read("customUploadUrl") ?? ""),
      scheduledDurationSec:
        Number(read("scheduledDurationSec")) || DEFAULT_SETTINGS.scheduledDurationSec,
    };
  }

  updateSettings(patch: Partial<PulseSettings>): PulseSettings {
    const current = this.getSettings();
    const next: PulseSettings = { ...current };

    if (patch.schedulerEnabled !== undefined) {
      if (typeof patch.schedulerEnabled !== "boolean") {
        throw new Error("schedulerEnabled 必须是布尔值");
      }
      next.schedulerEnabled = patch.schedulerEnabled;
    }

    if (patch.intervalMinutes !== undefined) {
      next.intervalMinutes = Math.round(assertFiniteRange(patch.intervalMinutes, "巡检间隔（分钟）", 15, 1440));
    }

    if (patch.baselineDownMbps !== undefined) {
      next.baselineDownMbps = assertFiniteRange(patch.baselineDownMbps, "下行基准带宽", 1, 20000);
    }

    if (patch.baselineUpMbps !== undefined) {
      next.baselineUpMbps = assertFiniteRange(patch.baselineUpMbps, "上行基准带宽", 1, 10000);
    }

    if (patch.anomalyThresholdPct !== undefined) {
      next.anomalyThresholdPct = Math.round(
        assertFiniteRange(patch.anomalyThresholdPct, "掉速阈值百分比", 10, 100),
      );
    }

    if (patch.retentionDays !== undefined) {
      next.retentionDays = Math.round(
        assertFiniteRange(patch.retentionDays, "数据保留天数（0 为永久）", 0, 3650),
      );
    }

    if (patch.scheduledDurationSec !== undefined) {
      next.scheduledDurationSec = Math.round(
        assertFiniteRange(patch.scheduledDurationSec, "巡检单向时长（秒）", 3, 20),
      );
    }

    if (patch.preferredEngine !== undefined) {
      if (!VALID_ENGINE_PREFS.has(patch.preferredEngine)) {
        throw new Error("preferredEngine 取值无效");
      }
      next.preferredEngine = patch.preferredEngine;
    }

    if (patch.customDownloadUrl !== undefined) {
      const trimmed = String(patch.customDownloadUrl).trim();
      if (trimmed) {
        validateExternalUrl(trimmed, this.allowLoopbackCustomUrls);
      }
      next.customDownloadUrl = trimmed;
    }

    if (patch.customUploadUrl !== undefined) {
      const trimmed = String(patch.customUploadUrl).trim();
      if (trimmed) {
        validateExternalUrl(trimmed, this.allowLoopbackCustomUrls);
      }
      next.customUploadUrl = trimmed;
    }

    const upsert = this.db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    for (const [k, v] of Object.entries(next)) {
      upsert.run(k, JSON.stringify(v));
    }
    return next;
  }

  insertRun(run: NewBroadbandRun): BroadbandRunRecord {
    const stmt = this.db.prepare(`
      INSERT INTO broadband_runs (
        created_at, trigger, engine, status,
        download_mbps, upload_mbps, ping_ms, jitter_ms,
        bytes_used, isp, server_name,
        is_anomaly, anomaly_reason, latency_matrix_json,
        error_message, proxy_bypass
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const info = stmt.run(
      run.createdAt,
      run.trigger,
      run.engine,
      run.status,
      run.downloadMbps,
      run.uploadMbps,
      run.pingMs,
      run.jitterMs,
      Math.max(0, Math.round(run.bytesUsed)),
      run.isp,
      run.serverName,
      run.isAnomaly ? 1 : 0,
      run.anomalyReason,
      JSON.stringify(run.latencyMatrix),
      run.errorMessage,
      run.proxyBypass ? 1 : 0,
    );

    return {
      ...run,
      id: Number(info.lastInsertRowid),
    };
  }

  listRuns(options: { sinceMs?: number; limit?: number } = {}): BroadbandRunRecord[] {
    const limit = Math.min(2000, Math.max(1, options.limit ?? 500));
    if (options.sinceMs !== undefined && Number.isFinite(options.sinceMs)) {
      const stmt = this.db.prepare(
        "SELECT * FROM broadband_runs WHERE created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?",
      );
      const rows = stmt.all(options.sinceMs, limit) as unknown as RawRunRow[];
      return rows.map(mapRunRow);
    }

    const stmt = this.db.prepare(
      "SELECT * FROM broadband_runs ORDER BY created_at DESC, id DESC LIMIT ?",
    );
    const rows = stmt.all(limit) as unknown as RawRunRow[];
    return rows.map(mapRunRow);
  }

  getLatestRun(): BroadbandRunRecord | null {
    const row = this.db
      .prepare("SELECT * FROM broadband_runs ORDER BY created_at DESC, id DESC LIMIT 1")
      .get() as unknown as RawRunRow | undefined;
    return row ? mapRunRow(row) : null;
  }

  deleteRun(id: number): boolean {
    const info = this.db.prepare("DELETE FROM broadband_runs WHERE id = ?").run(id);
    return Number(info.changes) > 0;
  }

  pruneOldRuns(retentionDays: number, nowMs = Date.now()): number {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
      return 0;
    }
    const cutoff = nowMs - retentionDays * 24 * 60 * 60 * 1000;
    const info = this.db.prepare("DELETE FROM broadband_runs WHERE created_at < ?").run(cutoff);
    return Number(info.changes);
  }

  computeStats(runs: BroadbandRunRecord[]): MonitorStats {
    const okRuns = runs.filter((r) => r.status === "ok");
    const downs = okRuns
      .map((r) => r.downloadMbps)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const ups = okRuns
      .map((r) => r.uploadMbps)
      .filter((v): v is number => v !== null && Number.isFinite(v));
    const pings = okRuns
      .map((r) => r.pingMs)
      .filter((v): v is number => v !== null && Number.isFinite(v));

    const round = (n: number) => Math.round(n * 100) / 100;
    return {
      totalRuns: runs.length,
      okRuns: okRuns.length,
      errorRuns: runs.length - okRuns.length,
      anomalyCount: okRuns.filter((r) => r.isAnomaly).length,
      avgDownMbps: downs.length ? round(downs.reduce((a, b) => a + b, 0) / downs.length) : null,
      minDownMbps: downs.length ? round(Math.min(...downs)) : null,
      maxDownMbps: downs.length ? round(Math.max(...downs)) : null,
      avgUpMbps: ups.length ? round(ups.reduce((a, b) => a + b, 0) / ups.length) : null,
      avgPingMs: pings.length ? round(pings.reduce((a, b) => a + b, 0) / pings.length) : null,
    };
  }

  close(): void {
    this.db.close();
  }
}
