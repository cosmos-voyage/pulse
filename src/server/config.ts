import os from "node:os";
import path from "node:path";

export interface PulseConfig {
  host: string;
  port: number;
  dbPath: string;
  adminPassword: string;
  speedtestCliPath: string;
  trustProxy: boolean;
  nodeLabel: string;
  maxUploadChunkBytes: number;
  publicDir: string;
}

function parseIntEnv(value: string | undefined, fallback: number, min: number, max: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PulseConfig {
  const defaultPublicDir = path.resolve(process.cwd(), "public");
  return {
    host: env.HOST?.trim() || "127.0.0.1",
    port: parseIntEnv(env.PORT, 3040, 0, 65535),
    dbPath: env.PULSE_DB_PATH?.trim() || path.join(process.cwd(), "data", "pulse.db"),
    adminPassword: env.ADMIN_PASSWORD ?? "",
    speedtestCliPath: env.SPEEDTEST_CLI_PATH?.trim() || "",
    trustProxy: env.TRUST_PROXY?.trim().toLowerCase() === "true",
    nodeLabel: env.NODE_LABEL?.trim() || os.hostname(),
    maxUploadChunkBytes: parseIntEnv(
      env.MAX_UPLOAD_CHUNK_BYTES,
      32 * 1024 * 1024,
      64 * 1024,
      256 * 1024 * 1024,
    ),
    publicDir: defaultPublicDir,
  };
}
