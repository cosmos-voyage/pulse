import { execFile } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { computeLatencyStats, validateExternalUrl } from "./metrics.js";
import type { ActualEngine, ExternalTestOutcome, OoklaStatus, PulseSettings } from "./types.js";

const execFileAsync = promisify(execFile);

const CLOUDFLARE_DOWN_URL = "https://speed.cloudflare.com/__down?bytes=25000000";
const CLOUDFLARE_PING_URL = "https://speed.cloudflare.com/__down?bytes=0";
const CLOUDFLARE_UP_URL = "https://speed.cloudflare.com/__up";
const UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;
const SCHEDULED_MAX_BYTES = 150 * 1024 * 1024;
const MANUAL_MAX_BYTES = 800 * 1024 * 1024;

let cachedUploadBuffer: Buffer | null = null;
function getUploadBuffer(): Buffer {
  if (!cachedUploadBuffer) {
    cachedUploadBuffer = crypto.randomBytes(UPLOAD_CHUNK_BYTES);
  }
  return cachedUploadBuffer;
}

export function buildProxyFreeEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...baseEnv };
  delete clean.HTTP_PROXY;
  delete clean.HTTPS_PROXY;
  delete clean.ALL_PROXY;
  delete clean.http_proxy;
  delete clean.https_proxy;
  delete clean.all_proxy;
  clean.NO_PROXY = "*";
  clean.no_proxy = "*";
  return clean;
}

export class OoklaDetector {
  private cached: OoklaStatus | null = null;

  constructor(private readonly configuredPath = "") {}

  async detect(force = false): Promise<OoklaStatus> {
    if (!force && this.cached && Date.now() - this.cached.checkedAt < 5 * 60 * 1000) {
      return this.cached;
    }

    const candidates = this.configuredPath ? [this.configuredPath] : ["speedtest"];
    const env = buildProxyFreeEnv();

    for (const candidate of candidates) {
      try {
        const { stdout, stderr } = await execFileAsync(candidate, ["--version"], {
          timeout: 4000,
          env,
          windowsHide: true,
        });
        const combined = `${stdout}\n${stderr}`.trim();
        if (/ookla/i.test(combined)) {
          const firstLine = combined.split(/\r?\n/)[0]?.trim() || "Ookla Speedtest CLI";
          this.cached = {
            available: true,
            path: candidate,
            version: firstLine,
            checkedAt: Date.now(),
          };
          return this.cached;
        }
      } catch {
        // Candidate missing or failed
      }
    }

    this.cached = {
      available: false,
      path: null,
      version: null,
      checkedAt: Date.now(),
    };
    return this.cached;
  }
}

interface OoklaJsonResult {
  ping?: { latency?: number; jitter?: number };
  download?: { bandwidth?: number; bytes?: number };
  upload?: { bandwidth?: number; bytes?: number };
  isp?: string;
  server?: { name?: string; location?: string };
}

async function runOoklaSpeedtest(cliPath: string): Promise<ExternalTestOutcome> {
  const { stdout } = await execFileAsync(
    cliPath,
    ["--accept-license", "--accept-gdpr", "--format=json"],
    {
      timeout: 90_000,
      env: buildProxyFreeEnv(),
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    },
  );

  const parsed = JSON.parse(stdout) as OoklaJsonResult;
  const downBytesPerSec = parsed.download?.bandwidth ?? 0;
  const upBytesPerSec = parsed.upload?.bandwidth ?? 0;
  const round2 = (n: number) => Math.round(n * 100) / 100;

  return {
    engine: "ookla",
    status: "ok",
    downloadMbps: downBytesPerSec > 0 ? round2((downBytesPerSec * 8) / 1_000_000) : null,
    uploadMbps: upBytesPerSec > 0 ? round2((upBytesPerSec * 8) / 1_000_000) : null,
    pingMs:
      parsed.ping?.latency !== undefined && Number.isFinite(parsed.ping.latency)
        ? round2(parsed.ping.latency)
        : null,
    jitterMs:
      parsed.ping?.jitter !== undefined && Number.isFinite(parsed.ping.jitter)
        ? round2(parsed.ping.jitter)
        : null,
    bytesUsed: (parsed.download?.bytes ?? 0) + (parsed.upload?.bytes ?? 0),
    isp: parsed.isp || null,
    serverName: parsed.server
      ? [parsed.server.name, parsed.server.location].filter(Boolean).join(" · ")
      : "Ookla 自动节点",
    errorMessage: null,
    proxyBypass: true,
  };
}

function directPingOnce(url: URL, agent: http.Agent | https.Agent, timeoutMs = 4000): Promise<number> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const transport = isHttps ? https : http;
    const start = performance.now();
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        agent,
        timeout: timeoutMs,
        headers: {
          "User-Agent": "Pulse-Speedtest/0.1",
          "Cache-Control": "no-store",
        },
      },
      (res) => {
        const ms = performance.now() - start;
        res.destroy();
        finish(() => resolve(ms));
      },
    );

    req.on("timeout", () => req.destroy(new Error("ping timeout")));
    req.on("error", (err) => finish(() => reject(err)));
    req.end();
  });
}

async function runHttpDownloadPhase(
  url: URL,
  agent: http.Agent | https.Agent,
  durationMs: number,
  maxBytes: number,
  streams = 4,
): Promise<{ mbps: number | null; bytes: number }> {
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  const startedAt = performance.now();
  const warmupEnd = startedAt + Math.min(1000, durationMs * 0.2);
  const deadline = startedAt + durationMs;

  let totalBytes = 0;
  let measuredBytes = 0;
  let measureStartedAt: number | null = null;
  let stopped = false;
  const activeReqs = new Set<http.ClientRequest>();

  const stopAll = () => {
    stopped = true;
    for (const req of activeReqs) {
      req.destroy();
    }
    activeReqs.clear();
  };

  const timer = setTimeout(stopAll, durationMs);

  const worker = async () => {
    while (!stopped && performance.now() < deadline && totalBytes < maxBytes) {
      await new Promise<void>((resolve) => {
        const req = transport.request(
          {
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port || (isHttps ? 443 : 80),
            path: `${url.pathname}${url.search}`,
            method: "GET",
            agent,
            headers: {
              "User-Agent": "Pulse-Speedtest/0.1",
              "Cache-Control": "no-store",
              "Accept-Encoding": "identity",
            },
            timeout: Math.max(5000, durationMs),
          },
          (res) => {
            if (res.statusCode && res.statusCode >= 400) {
              res.destroy();
              activeReqs.delete(req);
              resolve();
              return;
            }
            res.on("data", (chunk: Buffer) => {
              const now = performance.now();
              totalBytes += chunk.length;
              if (now >= warmupEnd) {
                if (measureStartedAt === null) {
                  measureStartedAt = now;
                }
                measuredBytes += chunk.length;
              }
              if (totalBytes >= maxBytes || now >= deadline) {
                stopAll();
              }
            });
            res.on("end", () => {
              activeReqs.delete(req);
              resolve();
            });
            res.on("error", () => {
              activeReqs.delete(req);
              resolve();
            });
          },
        );
        activeReqs.add(req);
        req.on("timeout", () => req.destroy());
        req.on("error", () => {
          activeReqs.delete(req);
          resolve();
        });
        req.end();
      });
    }
  };

  try {
    await Promise.all(Array.from({ length: streams }, () => worker()));
  } finally {
    clearTimeout(timer);
    stopAll();
  }

  const endAt = performance.now();
  const effectiveMs = measureStartedAt !== null ? endAt - measureStartedAt : endAt - startedAt;
  const effectiveBytes = measureStartedAt !== null && measuredBytes > 0 ? measuredBytes : totalBytes;
  if (effectiveBytes <= 0 || effectiveMs <= 50) {
    return { mbps: null, bytes: totalBytes };
  }
  const mbps = Math.round(((effectiveBytes * 8) / (effectiveMs / 1000) / 1_000_000) * 100) / 100;
  return { mbps, bytes: totalBytes };
}

async function runHttpUploadPhase(
  url: URL,
  agent: http.Agent | https.Agent,
  durationMs: number,
  maxBytes: number,
  streams = 2,
): Promise<{ mbps: number | null; bytes: number }> {
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  const payload = getUploadBuffer();
  const startedAt = performance.now();
  const warmupEnd = startedAt + Math.min(800, durationMs * 0.2);
  const deadline = startedAt + durationMs;

  let totalBytes = 0;
  let measuredBytes = 0;
  let measureStartedAt: number | null = null;
  let stopped = false;
  const activeReqs = new Set<http.ClientRequest>();

  const stopAll = () => {
    stopped = true;
    for (const req of activeReqs) {
      req.destroy();
    }
    activeReqs.clear();
  };

  const timer = setTimeout(stopAll, durationMs);

  const worker = async () => {
    while (!stopped && performance.now() < deadline && totalBytes < maxBytes) {
      await new Promise<void>((resolve) => {
        const req = transport.request(
          {
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port || (isHttps ? 443 : 80),
            path: `${url.pathname}${url.search}`,
            method: "POST",
            agent,
            headers: {
              "User-Agent": "Pulse-Speedtest/0.1",
              "Content-Type": "application/octet-stream",
              "Content-Length": String(payload.length),
            },
            timeout: Math.max(5000, durationMs),
          },
          (res) => {
            res.resume();
            res.on("end", () => {
              const now = performance.now();
              totalBytes += payload.length;
              if (now >= warmupEnd) {
                if (measureStartedAt === null) {
                  measureStartedAt = now;
                }
                measuredBytes += payload.length;
              }
              activeReqs.delete(req);
              resolve();
            });
            res.on("error", () => {
              activeReqs.delete(req);
              resolve();
            });
          },
        );
        activeReqs.add(req);
        req.on("timeout", () => req.destroy());
        req.on("error", () => {
          activeReqs.delete(req);
          resolve();
        });
        req.end(payload);
      });
    }
  };

  try {
    await Promise.all(Array.from({ length: streams }, () => worker()));
  } finally {
    clearTimeout(timer);
    stopAll();
  }

  const endAt = performance.now();
  const effectiveMs = measureStartedAt !== null ? endAt - measureStartedAt : endAt - startedAt;
  const effectiveBytes = measureStartedAt !== null && measuredBytes > 0 ? measuredBytes : totalBytes;
  if (effectiveBytes <= 0 || effectiveMs <= 50) {
    return { mbps: null, bytes: totalBytes };
  }
  const mbps = Math.round(((effectiveBytes * 8) / (effectiveMs / 1000) / 1_000_000) * 100) / 100;
  return { mbps, bytes: totalBytes };
}

export async function runHttpSpeedtest(options: {
  engine: "cloudflare" | "custom";
  downloadUrl: string;
  uploadUrl?: string;
  pingUrl?: string;
  durationSec: number;
  isScheduled: boolean;
  allowLoopback?: boolean;
}): Promise<ExternalTestOutcome> {
  const downParsed = validateExternalUrl(options.downloadUrl, options.allowLoopback);
  const upParsed = options.uploadUrl?.trim()
    ? validateExternalUrl(options.uploadUrl, options.allowLoopback)
    : null;
  const pingParsed = options.pingUrl?.trim()
    ? validateExternalUrl(options.pingUrl, options.allowLoopback)
    : downParsed;

  const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });
  const pickAgent = (url: URL) => (url.protocol === "https:" ? httpsAgent : httpAgent);

  try {
    const pingSamples: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      try {
        const ms = await directPingOnce(pingParsed, pickAgent(pingParsed), 4000);
        pingSamples.push(ms);
      } catch {
        // Skip failed probe
      }
    }
    const effectivePings = pingSamples.length >= 3 ? pingSamples.slice(1) : pingSamples;
    const pingStats = effectivePings.length > 0 ? computeLatencyStats(effectivePings) : null;

    const maxBytes = options.isScheduled ? SCHEDULED_MAX_BYTES : MANUAL_MAX_BYTES;
    const downMs = Math.max(3, options.durationSec) * 1000;
    const upMs = Math.max(3, options.durationSec - 1) * 1000;

    const downBudget = upParsed ? Math.floor(maxBytes * 0.7) : maxBytes;
    const downRes = await runHttpDownloadPhase(downParsed, pickAgent(downParsed), downMs, downBudget, 4);

    let upRes: { mbps: number | null; bytes: number } = { mbps: null, bytes: 0 };
    if (upParsed) {
      const upBudget = Math.max(UPLOAD_CHUNK_BYTES * 2, maxBytes - downRes.bytes);
      upRes = await runHttpUploadPhase(upParsed, pickAgent(upParsed), upMs, upBudget, 2);
    }

    const totalBytes = downRes.bytes + upRes.bytes;
    const ok = downRes.mbps !== null || upRes.mbps !== null;

    return {
      engine: options.engine,
      status: ok ? "ok" : "error",
      downloadMbps: downRes.mbps,
      uploadMbps: upRes.mbps,
      pingMs: pingStats ? pingStats.median : null,
      jitterMs: pingStats ? pingStats.jitter : null,
      bytesUsed: totalBytes,
      isp: null,
      serverName:
        options.engine === "cloudflare"
          ? "Cloudflare Edge (直连)"
          : `${downParsed.hostname} (自定义直连)`,
      errorMessage: ok ? null : "未能获取有效的上下行吞吐量",
      proxyBypass: true,
    };
  } finally {
    httpAgent.destroy();
    httpsAgent.destroy();
  }
}

export async function runExternalSpeedtest(options: {
  settings: PulseSettings;
  trigger: "scheduled" | "manual";
  ooklaDetector: OoklaDetector;
  allowLoopback?: boolean;
}): Promise<ExternalTestOutcome> {
  const { settings, trigger, ooklaDetector, allowLoopback } = options;
  const isScheduled = trigger === "scheduled";
  const durationSec = isScheduled ? settings.scheduledDurationSec : 10;

  let targetEngine: ActualEngine = "cloudflare";
  const ookla = await ooklaDetector.detect();

  if (settings.preferredEngine === "ookla") {
    targetEngine = ookla.available ? "ookla" : "cloudflare";
  } else if (settings.preferredEngine === "custom") {
    targetEngine = settings.customDownloadUrl ? "custom" : "cloudflare";
  } else if (settings.preferredEngine === "cloudflare") {
    targetEngine = "cloudflare";
  } else {
    // "auto": prefer Ookla CLI if installed, else custom domestic URL if set, else Cloudflare
    if (ookla.available) {
      targetEngine = "ookla";
    } else if (settings.customDownloadUrl) {
      targetEngine = "custom";
    } else {
      targetEngine = "cloudflare";
    }
  }

  try {
    if (targetEngine === "ookla" && ookla.path) {
      return await runOoklaSpeedtest(ookla.path);
    }

    if (targetEngine === "custom" && settings.customDownloadUrl) {
      return await runHttpSpeedtest({
        engine: "custom",
        downloadUrl: settings.customDownloadUrl,
        uploadUrl: settings.customUploadUrl || undefined,
        durationSec,
        isScheduled,
        allowLoopback,
      });
    }

    return await runHttpSpeedtest({
      engine: "cloudflare",
      downloadUrl: CLOUDFLARE_DOWN_URL,
      uploadUrl: CLOUDFLARE_UP_URL,
      pingUrl: CLOUDFLARE_PING_URL,
      durationSec,
      isScheduled,
      allowLoopback,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      engine: targetEngine,
      status: "error",
      downloadMbps: null,
      uploadMbps: null,
      pingMs: null,
      jitterMs: null,
      bytesUsed: 0,
      isp: null,
      serverName: null,
      errorMessage: message,
      proxyBypass: true,
    };
  }
}
