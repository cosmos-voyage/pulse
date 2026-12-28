import net from "node:net";
import type {
  AnomalyEvaluation,
  BufferbloatGrade,
  BufferbloatResult,
  LatencyStats,
  PulseSettings,
} from "./types.js";

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function computeLatencyStats(samples: number[]): LatencyStats {
  const valid = samples.filter((n) => Number.isFinite(n) && n >= 0);
  if (valid.length === 0) {
    return { min: 0, median: 0, p90: 0, avg: 0, jitter: 0 };
  }

  const sorted = [...valid].sort((a, b) => a - b);
  const min = sorted[0];
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const p90Idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1);
  const p90 = sorted[p90Idx];
  const avg = valid.reduce((sum, n) => sum + n, 0) / valid.length;

  let jitter = 0;
  if (valid.length > 1) {
    let diffSum = 0;
    for (let i = 1; i < valid.length; i += 1) {
      diffSum += Math.abs(valid[i] - valid[i - 1]);
    }
    jitter = diffSum / (valid.length - 1);
  }

  return {
    min: round2(min),
    median: round2(median),
    p90: round2(p90),
    avg: round2(avg),
    jitter: round2(jitter),
  };
}

export function gradeBufferbloat(
  unloadedMs: number,
  loadedDownMs: number | null,
  loadedUpMs: number | null,
): BufferbloatResult {
  const safeBase = Number.isFinite(unloadedMs) && unloadedMs >= 0 ? unloadedMs : 0;
  const deltaDownMs =
    loadedDownMs !== null && Number.isFinite(loadedDownMs)
      ? Math.max(0, round2(loadedDownMs - safeBase))
      : 0;
  const deltaUpMs =
    loadedUpMs !== null && Number.isFinite(loadedUpMs)
      ? Math.max(0, round2(loadedUpMs - safeBase))
      : 0;
  const maxDeltaMs = round2(Math.max(0, deltaDownMs, deltaUpMs));

  let grade: BufferbloatGrade;
  if (maxDeltaMs < 5) {
    grade = "A+";
  } else if (maxDeltaMs < 30) {
    grade = "A";
  } else if (maxDeltaMs < 60) {
    grade = "B";
  } else if (maxDeltaMs < 200) {
    grade = "C";
  } else if (maxDeltaMs < 400) {
    grade = "D";
  } else {
    grade = "F";
  }

  return { grade, deltaDownMs, deltaUpMs, maxDeltaMs };
}

export function evaluateAnomaly(
  downloadMbps: number | null,
  uploadMbps: number | null,
  settings: Pick<PulseSettings, "baselineDownMbps" | "baselineUpMbps" | "anomalyThresholdPct">,
): AnomalyEvaluation {
  const ratio = Math.min(100, Math.max(10, settings.anomalyThresholdPct)) / 100;
  const reasons: string[] = [];

  if (
    downloadMbps !== null &&
    Number.isFinite(downloadMbps) &&
    settings.baselineDownMbps > 0
  ) {
    const minExpectedDown = settings.baselineDownMbps * ratio;
    if (downloadMbps < minExpectedDown) {
      reasons.push(
        `下行 ${round2(downloadMbps)} Mbps 低于阈值 ${round2(minExpectedDown)} Mbps（基准 ${settings.baselineDownMbps} Mbps × ${settings.anomalyThresholdPct}%）`,
      );
    }
  }

  if (
    uploadMbps !== null &&
    Number.isFinite(uploadMbps) &&
    settings.baselineUpMbps > 0
  ) {
    const minExpectedUp = settings.baselineUpMbps * ratio;
    if (uploadMbps < minExpectedUp) {
      reasons.push(
        `上行 ${round2(uploadMbps)} Mbps 低于阈值 ${round2(minExpectedUp)} Mbps（基准 ${settings.baselineUpMbps} Mbps × ${settings.anomalyThresholdPct}%）`,
      );
    }
  }

  return {
    isAnomaly: reasons.length > 0,
    reason: reasons.length > 0 ? reasons.join("；") : null,
  };
}

function isPrivateOrLoopbackIPv4(ip: string): boolean {
  const parts = ip.split(".").map((s) => Number.parseInt(s, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrLoopbackIPv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "::" || lower === "0:0:0:0:0:0:0:1") return true;
  if (lower.startsWith("::ffff:")) {
    const mapped = lower.slice("::ffff:".length);
    if (net.isIPv4(mapped)) return isPrivateOrLoopbackIPv4(mapped);
  }
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
    return true;
  }
  if (lower.startsWith("ff")) return true;
  return false;
}

export function validateExternalUrl(rawUrl: string, allowLoopback = false): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("URL 不能为空");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("URL 格式无效");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("仅支持 http:// 或 https:// 协议");
  }

  if (parsed.username || parsed.password) {
    throw new Error("URL 不允许包含内嵌凭据");
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) {
    throw new Error("URL 缺少主机名");
  }

  if (allowLoopback) {
    return parsed;
  }

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new Error("不允许指向本机或内网域名");
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4 && isPrivateOrLoopbackIPv4(host)) {
    throw new Error("不允许指向本机、保留或私有 IPv4 地址");
  }
  if (ipVersion === 6 && isPrivateOrLoopbackIPv6(host)) {
    throw new Error("不允许指向本机、保留或私有 IPv6 地址");
  }

  return parsed;
}
