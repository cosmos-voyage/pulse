export type BufferbloatGrade = "A+" | "A" | "B" | "C" | "D" | "F";

export type EnginePreference = "auto" | "ookla" | "cloudflare" | "custom";

export type ActualEngine = "ookla" | "cloudflare" | "custom";

export type MonitorRange = "24h" | "7d" | "30d" | "all";

export interface LatencyStats {
  min: number;
  median: number;
  p90: number;
  avg: number;
  jitter: number;
}

export interface BufferbloatResult {
  grade: BufferbloatGrade;
  deltaDownMs: number;
  deltaUpMs: number;
  maxDeltaMs: number;
}

export interface AnomalyEvaluation {
  isAnomaly: boolean;
  reason: string | null;
}

export interface LatencyTargetConfig {
  id: string;
  name: string;
  region: "cn" | "global";
  url: string;
}

export interface LatencyTargetResult {
  id: string;
  name: string;
  region: "cn" | "global";
  host: string;
  latencyMs: number | null;
  jitterMs: number | null;
  ok: boolean;
  error?: string;
}

export interface BroadbandRunRecord {
  id: number;
  createdAt: number;
  trigger: "scheduled" | "manual";
  engine: ActualEngine;
  status: "ok" | "error";
  downloadMbps: number | null;
  uploadMbps: number | null;
  pingMs: number | null;
  jitterMs: number | null;
  bytesUsed: number;
  isp: string | null;
  serverName: string | null;
  isAnomaly: boolean;
  anomalyReason: string | null;
  latencyMatrix: LatencyTargetResult[];
  errorMessage: string | null;
  proxyBypass: boolean;
}

export type NewBroadbandRun = Omit<BroadbandRunRecord, "id">;

export interface PulseSettings {
  schedulerEnabled: boolean;
  intervalMinutes: number;
  baselineDownMbps: number;
  baselineUpMbps: number;
  anomalyThresholdPct: number;
  retentionDays: number;
  preferredEngine: EnginePreference;
  customDownloadUrl: string;
  customUploadUrl: string;
  scheduledDurationSec: number;
}

export interface OoklaStatus {
  available: boolean;
  path: string | null;
  version: string | null;
  checkedAt: number;
}

export interface ExternalTestOutcome {
  engine: ActualEngine;
  status: "ok" | "error";
  downloadMbps: number | null;
  uploadMbps: number | null;
  pingMs: number | null;
  jitterMs: number | null;
  bytesUsed: number;
  isp: string | null;
  serverName: string | null;
  errorMessage: string | null;
  proxyBypass: boolean;
}

export interface SchedulerStatus {
  enabled: boolean;
  running: boolean;
  currentTrigger: "scheduled" | "manual" | null;
  startedAt: number | null;
  nextRunAt: number | null;
  deferredUntil: number | null;
  lastError: string | null;
}

export interface MonitorStats {
  totalRuns: number;
  okRuns: number;
  errorRuns: number;
  anomalyCount: number;
  avgDownMbps: number | null;
  minDownMbps: number | null;
  maxDownMbps: number | null;
  avgUpMbps: number | null;
  avgPingMs: number | null;
}
