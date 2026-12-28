import crypto from "node:crypto";
import type http from "node:http";

const SESSION_COOKIE_NAME = "pulse_session";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function stripIpv6Prefix(ip: string): string {
  const trimmed = ip.trim();
  if (trimmed.startsWith("::ffff:")) {
    return trimmed.slice("::ffff:".length);
  }
  return trimmed;
}

export function isLoopbackAddress(ip: string): boolean {
  const clean = stripIpv6Prefix(ip);
  return clean === "127.0.0.1" || clean === "::1" || clean === "0:0:0:0:0:0:0:1";
}

export function extractClientIp(req: http.IncomingMessage, trustProxy: boolean): string {
  const remote = stripIpv6Prefix(req.socket.remoteAddress || "");
  const shouldTrust = trustProxy || isLoopbackAddress(remote);
  if (shouldTrust) {
    const xff = req.headers["x-forwarded-for"];
    const rawXff = Array.isArray(xff) ? xff[0] : xff;
    if (rawXff) {
      const first = rawXff.split(",")[0]?.trim();
      if (first) return stripIpv6Prefix(first);
    }
    const realIp = req.headers["x-real-ip"];
    const rawReal = Array.isArray(realIp) ? realIp[0] : realIp;
    if (rawReal?.trim()) return stripIpv6Prefix(rawReal.trim());
  }
  return remote || "unknown";
}

export function parseCookies(req: http.IncomingMessage): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const result: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

export interface AuthStatus {
  passwordConfigured: boolean;
  authenticated: boolean;
  isLoopback: boolean;
}

export class AdminAuth {
  private readonly passwordHash: Buffer | null;
  private readonly sessions = new Map<string, number>();

  constructor(
    adminPassword: string,
    private readonly trustProxy: boolean,
  ) {
    this.passwordHash = adminPassword ? sha256(adminPassword) : null;
  }

  get passwordConfigured(): boolean {
    return this.passwordHash !== null;
  }

  verifyPassword(candidate: string): boolean {
    if (!this.passwordHash) return false;
    const candidateHash = sha256(candidate);
    return crypto.timingSafeEqual(this.passwordHash, candidateHash);
  }

  private pruneExpired(nowMs = Date.now()): void {
    for (const [token, expiresAt] of this.sessions.entries()) {
      if (expiresAt <= nowMs) {
        this.sessions.delete(token);
      }
    }
  }

  createSession(req: http.IncomingMessage): { token: string; cookie: string } {
    const now = Date.now();
    this.pruneExpired(now);
    const token = crypto.randomBytes(32).toString("hex");
    this.sessions.set(token, now + SESSION_TTL_MS);

    const protoHeader = req.headers["x-forwarded-proto"];
    const proto = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
    const isHttps = proto?.split(",")[0]?.trim().toLowerCase() === "https";
    const attrs = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    ];
    if (isHttps) attrs.push("Secure");
    return { token, cookie: attrs.join("; ") };
  }

  clearSession(req: http.IncomingMessage): string {
    const cookies = parseCookies(req);
    const token = cookies[SESSION_COOKIE_NAME];
    if (token) {
      this.sessions.delete(token);
    }
    return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  }

  isDirectLoopback(req: http.IncomingMessage): boolean {
    const remote = req.socket.remoteAddress || "";
    if (!isLoopbackAddress(remote)) return false;

    const xff = req.headers["x-forwarded-for"];
    const rawXff = Array.isArray(xff) ? xff[0] : xff;
    if (rawXff) {
      const hops = rawXff
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (hops.some((hop) => !isLoopbackAddress(hop))) {
        return false;
      }
    }

    const realIp = req.headers["x-real-ip"];
    const rawReal = Array.isArray(realIp) ? realIp[0] : realIp;
    if (rawReal?.trim() && !isLoopbackAddress(rawReal.trim())) {
      return false;
    }

    return true;
  }

  isAdminRequest(req: http.IncomingMessage): boolean {
    if (!this.passwordConfigured) {
      return this.isDirectLoopback(req);
    }
    const cookies = parseCookies(req);
    const token = cookies[SESSION_COOKIE_NAME];
    if (!token) return false;
    const expiresAt = this.sessions.get(token);
    if (!expiresAt) return false;
    if (expiresAt <= Date.now()) {
      this.sessions.delete(token);
      return false;
    }
    return true;
  }

  getStatus(req: http.IncomingMessage): AuthStatus {
    return {
      passwordConfigured: this.passwordConfigured,
      authenticated: this.isAdminRequest(req),
      isLoopback: this.isDirectLoopback(req) && isLoopbackAddress(extractClientIp(req, this.trustProxy)),
    };
  }
}
