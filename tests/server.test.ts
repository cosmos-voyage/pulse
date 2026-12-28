import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createPulseServer, type PulseServerHandle } from "../src/server/app.js";
import type { PulseConfig } from "../src/server/config.js";
import { HOME_TEST_COOLDOWN_MS } from "../src/server/scheduler.js";

function makeConfig(overrides: Partial<PulseConfig> = {}): PulseConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    dbPath: ":memory:",
    adminPassword: "test-secret-passphrase",
    speedtestCliPath: "",
    trustProxy: false,
    nodeLabel: "TEST-NODE",
    maxUploadChunkBytes: 512 * 1024,
    publicDir: path.resolve(process.cwd(), "public"),
    ...overrides,
  };
}

async function startServer(
  handle: PulseServerHandle,
): Promise<{ baseUrl: string; port: number }> {
  await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", resolve));
  const addr = handle.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}`, port };
}

function rawGet(port: number, rawPath: string): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: rawPath, method: "GET" },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("Pulse HTTP server", () => {
  const handles: PulseServerHandle[] = [];

  afterEach(async () => {
    while (handles.length) {
      await handles.pop()!.close();
    }
  });

  it("serves static files, blocks path traversal, and handles speedtest endpoints", async () => {
    const handle = createPulseServer({
      config: makeConfig(),
      startScheduler: false,
      externalRunner: async () => ({
        engine: "cloudflare",
        status: "ok",
        downloadMbps: 600,
        uploadMbps: 55,
        pingMs: 14,
        jitterMs: 1.5,
        bytesUsed: 42_000_000,
        isp: null,
        serverName: "Mock Edge",
        errorMessage: null,
        proxyBypass: true,
      }),
      latencyProber: async () => [
        {
          id: "baidu",
          name: "百度",
          region: "cn",
          host: "www.baidu.com",
          latencyMs: 15,
          jitterMs: 1,
          ok: true,
        },
      ],
    });
    handles.push(handle);
    const { baseUrl, port } = await startServer(handle);

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Pulse/);

    const traversal = await rawGet(port, "/../package.json");
    assert.equal(traversal.statusCode, 403);

    const pingRes = await fetch(`${baseUrl}/api/speedtest/ping`);
    assert.equal(pingRes.status, 204);
    assert.match(pingRes.headers.get("cache-control") || "", /no-store/);

    const downRes = await fetch(`${baseUrl}/api/speedtest/download?bytes=262144`);
    assert.equal(downRes.status, 200);
    assert.equal(downRes.headers.get("content-encoding"), "identity");
    const downBuf = Buffer.from(await downRes.arrayBuffer());
    assert.equal(downBuf.length, 262144);

    const uploadPayload = Buffer.alloc(128 * 1024, 0x5a);
    const upRes = await fetch(`${baseUrl}/api/speedtest/upload`, {
      method: "POST",
      body: uploadPayload,
    });
    assert.equal(upRes.status, 200);
    const upJson = (await upRes.json()) as { receivedBytes: number };
    assert.equal(upJson.receivedBytes, 128 * 1024);

    const tooBigRes = await fetch(`${baseUrl}/api/speedtest/upload`, {
      method: "POST",
      body: Buffer.alloc(700 * 1024, 0x01),
    });
    assert.equal(tooBigRes.status, 413);
  });

  it("enforces admin auth, runs manual test with anomaly detection, and updates settings", async () => {
    const handle = createPulseServer({
      config: makeConfig(),
      startScheduler: false,
      externalRunner: async () => ({
        engine: "cloudflare",
        status: "ok",
        downloadMbps: 550,
        uploadMbps: 48,
        pingMs: 18,
        jitterMs: 2.1,
        bytesUsed: 60_000_000,
        isp: "Mock ISP",
        serverName: "Mock Node",
        errorMessage: null,
        proxyBypass: true,
      }),
      latencyProber: async () => [
        {
          id: "cloudflare",
          name: "Cloudflare",
          region: "global",
          host: "speed.cloudflare.com",
          latencyMs: 120,
          jitterMs: 8,
          ok: true,
        },
      ],
    });
    handles.push(handle);
    const { baseUrl } = await startServer(handle);

    // Unauthenticated admin routes -> 401
    const unauthRun = await fetch(`${baseUrl}/api/monitor/run`, { method: "POST" });
    assert.equal(unauthRun.status, 401);

    const unauthSet = await fetch(`${baseUrl}/api/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baselineDownMbps: 500 }),
    });
    assert.equal(unauthSet.status, 401);

    // Wrong password -> 401
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "wrong" }),
    });
    assert.equal(badLogin.status, 401);

    // Correct password -> cookie
    const okLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-secret-passphrase" }),
    });
    assert.equal(okLogin.status, 200);
    const setCookie = okLogin.headers.get("set-cookie") || "";
    const cookieHeader = setCookie.split(";")[0];
    assert.match(cookieHeader, /^pulse_session=/);

    // Trigger manual run (default baseline 1000 * 70% = 700, so 550 should flag anomaly)
    const runRes = await fetch(`${baseUrl}/api/monitor/run`, {
      method: "POST",
      headers: { Cookie: cookieHeader },
    });
    assert.equal(runRes.status, 200);
    const runJson = (await runRes.json()) as {
      run: { id: number; isAnomaly: boolean; downloadMbps: number; latencyMatrix: unknown[] };
    };
    assert.equal(runJson.run.downloadMbps, 550);
    assert.equal(runJson.run.isAnomaly, true);
    assert.equal(runJson.run.latencyMatrix.length, 1);

    // Summary endpoint reflects persisted run
    const sumRes = await fetch(`${baseUrl}/api/monitor/summary?range=24h`);
    assert.equal(sumRes.status, 200);
    const sumJson = (await sumRes.json()) as { stats: { totalRuns: number; anomalyCount: number } };
    assert.equal(sumJson.stats.totalRuns, 1);
    assert.equal(sumJson.stats.anomalyCount, 1);

    // Update settings with auth cookie
    const setRes = await fetch(`${baseUrl}/api/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({ baselineDownMbps: 600, intervalMinutes: 60 }),
    });
    assert.equal(setRes.status, 200);
  });

  it("returns 409 on overlapping runs and defers scheduled tick during home speedtest", async () => {
    let releaseRunner!: () => void;
    const waitPromise = new Promise<void>((resolve) => {
      releaseRunner = resolve;
    });

    const handle = createPulseServer({
      config: makeConfig({ adminPassword: "" }),
      startScheduler: false,
      externalRunner: async () => {
        await waitPromise;
        return {
          engine: "cloudflare",
          status: "ok",
          downloadMbps: 900,
          uploadMbps: 50,
          pingMs: 10,
          jitterMs: 1,
          bytesUsed: 10_000_000,
          isp: null,
          serverName: "Slow Mock",
          errorMessage: null,
          proxyBypass: true,
        };
      },
      latencyProber: async () => [],
    });
    handles.push(handle);
    const { baseUrl } = await startServer(handle);

    const first = fetch(`${baseUrl}/api/monitor/run`, { method: "POST" });
    await new Promise((r) => setTimeout(r, 40));
    const overlap = await fetch(`${baseUrl}/api/monitor/run`, { method: "POST" });
    assert.equal(overlap.status, 409);

    releaseRunner();
    const firstRes = await first;
    assert.equal(firstRes.status, 200);

    // Home speedtest activity causes scheduled tick to defer instead of running immediately
    const now = Date.now();
    handle.scheduler.markHomeTestActivity(now);
    const deferredResult = await handle.scheduler.handleScheduledTick(now + 1000);
    assert.equal(deferredResult, null);
    assert.ok(handle.scheduler.getStatus().deferredUntil !== null);

    // After cooldown, scheduled tick proceeds
    const laterResult = await handle.scheduler.handleScheduledTick(now + HOME_TEST_COOLDOWN_MS + 5000);
    assert.ok(laterResult !== null);
    assert.equal(laterResult.trigger, "scheduled");
  });
});
