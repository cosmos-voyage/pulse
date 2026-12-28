import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { AdminAuth, extractClientIp } from "./auth.js";
import type { PulseConfig } from "./config.js";
import { PulseDatabase } from "./db.js";
import { OoklaDetector } from "./external-engine.js";
import {
  ConflictError,
  type ExternalRunnerFn,
  type LatencyProbeFn,
  MonitorScheduler,
} from "./scheduler.js";
import type { MonitorRange, PulseSettings } from "./types.js";

const APP_VERSION = "0.1.0";
const RANDOM_BLOCK_BYTES = 1024 * 1024;
const DEFAULT_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const MIN_DOWNLOAD_BYTES = 64 * 1024;
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

const RANDOM_BLOCK = crypto.randomBytes(RANDOM_BLOCK_BYTES);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function setCommonHeaders(res: http.ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("请求体过大");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function parseRangeSinceMs(range: string | null): { range: MonitorRange; sinceMs?: number } {
  const now = Date.now();
  switch (range) {
    case "24h":
      return { range: "24h", sinceMs: now - 24 * 60 * 60 * 1000 };
    case "7d":
      return { range: "7d", sinceMs: now - 7 * 24 * 60 * 60 * 1000 };
    case "30d":
      return { range: "30d", sinceMs: now - 30 * 24 * 60 * 60 * 1000 };
    case "all":
      return { range: "all" };
    default:
      return { range: "7d", sinceMs: now - 7 * 24 * 60 * 60 * 1000 };
  }
}

function serveStaticFile(
  publicDir: string,
  pathname: string,
  res: http.ServerResponse,
): void {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendJson(res, 400, { error: "路径编码无效" });
    return;
  }

  // Reject raw traversal attempts explicitly
  if (decoded.includes("\0") || decoded.includes("\\") || decoded.split("/").includes("..")) {
    sendJson(res, 403, { error: "禁止访问" });
    return;
  }

  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const root = path.resolve(publicDir);
  const fullPath = path.resolve(root, relative);
  if (fullPath !== root && !fullPath.startsWith(`${root}${path.sep}`)) {
    sendJson(res, 403, { error: "禁止访问" });
    return;
  }

  fs.stat(fullPath, (err, stat) => {
    if (err || !stat.isFile()) {
      sendJson(res, 404, { error: "未找到资源" });
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": String(stat.size),
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=300",
    });
    fs.createReadStream(fullPath).pipe(res);
  });
}

function handleDownloadStream(
  url: URL,
  res: http.ServerResponse,
  scheduler: MonitorScheduler,
): void {
  scheduler.markHomeTestActivity();
  const rawBytes = Number.parseInt(url.searchParams.get("bytes") || "", 10);
  const targetBytes = Number.isFinite(rawBytes)
    ? Math.min(MAX_DOWNLOAD_BYTES, Math.max(MIN_DOWNLOAD_BYTES, rawBytes))
    : DEFAULT_DOWNLOAD_BYTES;

  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Length": String(targetBytes),
    "Content-Encoding": "identity",
    "Cache-Control": "no-store, no-transform",
    "X-Accel-Buffering": "no",
  });

  let remaining = targetBytes;
  let aborted = false;

  const onClose = () => {
    aborted = true;
  };
  res.on("close", onClose);

  const writeNext = () => {
    while (remaining > 0 && !aborted && !res.destroyed) {
      const size = Math.min(remaining, RANDOM_BLOCK.length);
      const slice = size === RANDOM_BLOCK.length ? RANDOM_BLOCK : RANDOM_BLOCK.subarray(0, size);
      remaining -= size;
      const canContinue = res.write(slice);
      if (!canContinue) {
        res.once("drain", writeNext);
        return;
      }
    }
    if (!aborted && !res.destroyed) {
      res.end();
    }
  };

  writeNext();
}

function handleUploadStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  maxBytes: number,
  scheduler: MonitorScheduler,
): void {
  scheduler.markHomeTestActivity();
  const contentLengthHeader = req.headers["content-length"];
  const declaredLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : NaN;
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    res.setHeader("Connection", "close");
    sendJson(res, 413, { error: "上传分片超过上限", maxBytes });
    if (declaredLength <= maxBytes * 4) {
      req.resume();
    } else {
      res.once("finish", () => {
        req.socket.end();
      });
    }
    return;
  }

  const start = Date.now();
  let receivedBytes = 0;
  let tooLarge = false;

  req.on("data", (chunk: Buffer) => {
    receivedBytes += chunk.length;
    if (receivedBytes > maxBytes && !tooLarge) {
      tooLarge = true;
      res.setHeader("Connection", "close");
      sendJson(res, 413, { error: "上传分片超过上限", maxBytes });
      if (receivedBytes > maxBytes * 4) {
        req.pause();
        res.once("finish", () => {
          req.socket.end();
        });
      }
    }
  });

  req.on("end", () => {
    if (tooLarge || res.writableEnded) return;
    sendJson(res, 200, {
      receivedBytes,
      serverDurationMs: Math.max(0, Date.now() - start),
    });
  });

  req.on("error", () => {
    if (!tooLarge && !res.writableEnded) {
      sendJson(res, 400, { error: "上传流中断" });
    }
  });
}

export interface CreatePulseServerOptions {
  config: PulseConfig;
  externalRunner?: ExternalRunnerFn;
  latencyProber?: LatencyProbeFn;
  allowLoopbackCustomUrls?: boolean;
  startScheduler?: boolean;
}

export interface PulseServerHandle {
  server: http.Server;
  db: PulseDatabase;
  scheduler: MonitorScheduler;
  ooklaDetector: OoklaDetector;
  auth: AdminAuth;
  close: () => Promise<void>;
}

export function createPulseServer(options: CreatePulseServerOptions): PulseServerHandle {
  const { config } = options;
  const startedAt = Date.now();
  const db = new PulseDatabase(config.dbPath, {
    allowLoopbackCustomUrls: options.allowLoopbackCustomUrls,
  });
  const ooklaDetector = new OoklaDetector(config.speedtestCliPath);
  const auth = new AdminAuth(config.adminPassword, config.trustProxy);
  const scheduler = new MonitorScheduler({
    db,
    ooklaDetector,
    externalRunner: options.externalRunner,
    latencyProber: options.latencyProber,
    allowLoopback: options.allowLoopbackCustomUrls,
    startTimer: options.startScheduler ?? true,
  });

  const requireAdmin = (req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    if (auth.isAdminRequest(req)) return true;
    const message = auth.passwordConfigured
      ? "请先输入管理口令解锁"
      : "未配置 ADMIN_PASSWORD，仅允许本机回环执行管理操作";
    sendJson(res, 401, { error: message });
    return false;
  };

  const server = http.createServer(async (req, res) => {
    setCommonHeaders(res);
    const method = (req.method || "GET").toUpperCase();
    const rawUrl = req.url || "/";
    const rawPathPart = rawUrl.split("?")[0] || "/";
    if (rawPathPart.includes("..") || rawPathPart.includes("\\") || rawPathPart.includes("%2e%2e") || rawPathPart.includes("%2E%2E")) {
      sendJson(res, 403, { error: "禁止访问" });
      return;
    }
    let url: URL;
    try {
      url = new URL(rawUrl, "http://pulse.local");
    } catch {
      sendJson(res, 400, { error: "请求 URL 无效" });
      return;
    }

    const pathname = url.pathname;

    try {
      // --- Health & Client Info ---
      if (method === "GET" && pathname === "/api/health") {
        const ookla = await ooklaDetector.detect();
        sendJson(res, 200, {
          ok: true,
          version: APP_VERSION,
          nodeVersion: process.version,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          engine: ookla.available ? "ookla+http" : "http",
        });
        return;
      }

      if (method === "GET" && pathname === "/api/client-info") {
        const ookla = await ooklaDetector.detect();
        sendJson(res, 200, {
          ip: extractClientIp(req, config.trustProxy),
          httpVersion: `HTTP/${req.httpVersion}`,
          nodeLabel: config.nodeLabel,
          engineStatus: ookla,
          serverTime: Date.now(),
        });
        return;
      }

      // --- Public Home-to-Host Speedtest Endpoints ---
      if ((method === "GET" || method === "HEAD") && pathname === "/api/speedtest/ping") {
        res.writeHead(204, {
          "Cache-Control": "no-store, no-transform",
          "X-Accel-Buffering": "no",
        });
        res.end();
        return;
      }

      if (method === "GET" && pathname === "/api/speedtest/download") {
        handleDownloadStream(url, res, scheduler);
        return;
      }

      if (method === "POST" && pathname === "/api/speedtest/upload") {
        handleUploadStream(req, res, config.maxUploadChunkBytes, scheduler);
        return;
      }

      // --- Admin Auth Endpoints ---
      if (method === "GET" && pathname === "/api/auth/status") {
        sendJson(res, 200, auth.getStatus(req));
        return;
      }

      if (method === "POST" && pathname === "/api/auth/login") {
        if (!auth.passwordConfigured) {
          sendJson(res, 400, { error: "服务端未配置 ADMIN_PASSWORD" });
          return;
        }
        const body = (await readJsonBody(req)) as { password?: unknown };
        const candidate = typeof body?.password === "string" ? body.password : "";
        if (!auth.verifyPassword(candidate)) {
          sendJson(res, 401, { error: "管理口令不正确" });
          return;
        }
        const session = auth.createSession(req);
        sendJson(
          res,
          200,
          { ok: true, authenticated: true },
          { "Set-Cookie": session.cookie },
        );
        return;
      }

      if (method === "POST" && pathname === "/api/auth/logout") {
        const cookie = auth.clearSession(req);
        sendJson(
          res,
          200,
          { ok: true, authenticated: false },
          { "Set-Cookie": cookie },
        );
        return;
      }

      // --- Broadband Monitor & History ---
      if (method === "GET" && pathname === "/api/monitor/summary") {
        const { range, sinceMs } = parseRangeSinceMs(url.searchParams.get("range"));
        const runs = db.listRuns({ sinceMs, limit: 1000 });
        const latest = db.getLatestRun();
        const stats = db.computeStats(runs);
        const ookla = await ooklaDetector.detect();
        sendJson(res, 200, {
          range,
          runs,
          latest,
          stats,
          settings: db.getSettings(),
          schedulerStatus: scheduler.getStatus(),
          engineStatus: ookla,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/monitor/run") {
        if (!requireAdmin(req, res)) return;
        try {
          const run = await scheduler.runOnce("manual");
          sendJson(res, 200, { ok: true, run });
        } catch (err) {
          if (err instanceof ConflictError) {
            sendJson(res, 409, { error: err.message });
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          sendJson(res, 500, { error: message });
        }
        return;
      }

      if (method === "POST" && pathname === "/api/monitor/latency-check") {
        if (!requireAdmin(req, res)) return;
        const targets = await scheduler.runLatencyCheck();
        sendJson(res, 200, { ok: true, checkedAt: Date.now(), targets });
        return;
      }

      const deleteMatch = pathname.match(/^\/api\/monitor\/runs\/(\d+)$/);
      if (method === "DELETE" && deleteMatch) {
        if (!requireAdmin(req, res)) return;
        const id = Number.parseInt(deleteMatch[1], 10);
        const deleted = db.deleteRun(id);
        if (!deleted) {
          sendJson(res, 404, { error: "记录不存在" });
          return;
        }
        sendJson(res, 200, { ok: true, id });
        return;
      }

      // --- Settings ---
      if (method === "GET" && pathname === "/api/settings") {
        sendJson(res, 200, { settings: db.getSettings() });
        return;
      }

      if (method === "PUT" && pathname === "/api/settings") {
        if (!requireAdmin(req, res)) return;
        const body = (await readJsonBody(req)) as Partial<PulseSettings>;
        const updated = db.updateSettings(body);
        scheduler.reschedule();
        sendJson(res, 200, { ok: true, settings: updated, schedulerStatus: scheduler.getStatus() });
        return;
      }

      // --- Unknown API route ---
      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: "接口不存在" });
        return;
      }

      // --- Static assets ---
      if (method === "GET" || method === "HEAD") {
        serveStaticFile(config.publicDir, pathname, res);
        return;
      }

      sendJson(res, 405, { error: "不支持的请求方法" });
    } catch (err) {
      if (!res.writableEnded) {
        const message = err instanceof Error ? err.message : "服务端异常";
        const isValidation =
          err instanceof SyntaxError ||
          message.includes("URL") ||
          message.includes("必须是") ||
          message.includes("取值无效") ||
          message.includes("不允许");
        sendJson(res, isValidation ? 400 : 500, { error: message });
      }
    }
  });

  const close = () =>
    new Promise<void>((resolve) => {
      scheduler.stop();
      server.close(() => {
        db.close();
        resolve();
      });
    });

  return { server, db, scheduler, ooklaDetector, auth, close };
}
