import http from "node:http";
import https from "node:https";
import { performance } from "node:perf_hooks";
import { computeLatencyStats } from "./metrics.js";
import type { LatencyTargetConfig, LatencyTargetResult } from "./types.js";

export const DEFAULT_LATENCY_TARGETS: LatencyTargetConfig[] = [
  { id: "baidu", name: "百度", region: "cn", url: "https://www.baidu.com/" },
  { id: "aliyun", name: "阿里云", region: "cn", url: "https://www.aliyun.com/" },
  { id: "tencent", name: "腾讯云", region: "cn", url: "https://cloud.tencent.com/" },
  {
    id: "cloudflare",
    name: "Cloudflare",
    region: "global",
    url: "https://speed.cloudflare.com/__down?bytes=0",
  },
  { id: "github", name: "GitHub", region: "global", url: "https://github.com/" },
];

const directHttpAgent = new http.Agent({ keepAlive: false });
const directHttpsAgent = new https.Agent({ keepAlive: false });

function probeOnce(rawUrl: string, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(rawUrl);
    const isHttps = parsed.protocol === "https:";
    const transport = isHttps ? https : http;
    const start = performance.now();
    let settled = false;

    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        agent: isHttps ? directHttpsAgent : directHttpAgent,
        headers: {
          "User-Agent": "Pulse-LatencyProbe/0.1",
          "Cache-Control": "no-cache",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const elapsed = performance.now() - start;
        res.destroy();
        done(() => resolve(elapsed));
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms`));
    });

    req.on("error", (err) => {
      done(() => reject(err));
    });

    req.end();
  });
}

async function probeTarget(
  target: LatencyTargetConfig,
  probes = 4,
  timeoutMs = 4000,
): Promise<LatencyTargetResult> {
  let host = target.url;
  try {
    host = new URL(target.url).hostname;
  } catch {
    return {
      id: target.id,
      name: target.name,
      region: target.region,
      host,
      latencyMs: null,
      jitterMs: null,
      ok: false,
      error: "无效的目标 URL",
    };
  }

  const samples: number[] = [];
  let lastError = "";
  for (let i = 0; i < probes; i += 1) {
    try {
      const ms = await probeOnce(target.url, timeoutMs);
      samples.push(ms);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  if (samples.length === 0) {
    return {
      id: target.id,
      name: target.name,
      region: target.region,
      host,
      latencyMs: null,
      jitterMs: null,
      ok: false,
      error: lastError || "连接失败",
    };
  }

  // Drop the first cold DNS/TLS handshake sample when enough samples succeeded.
  const effective = samples.length >= 3 ? samples.slice(1) : samples;
  const stats = computeLatencyStats(effective);
  return {
    id: target.id,
    name: target.name,
    region: target.region,
    host,
    latencyMs: stats.median,
    jitterMs: stats.jitter,
    ok: true,
  };
}

export async function runLatencyMatrix(
  targets: LatencyTargetConfig[] = DEFAULT_LATENCY_TARGETS,
): Promise<LatencyTargetResult[]> {
  return Promise.all(targets.map((target) => probeTarget(target)));
}
