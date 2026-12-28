import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS, PulseDatabase } from "../src/server/db.js";

describe("PulseDatabase", () => {
  it("initializes default settings and validates updates", () => {
    const db = new PulseDatabase(":memory:");
    try {
      const settings = db.getSettings();
      assert.deepEqual(settings, DEFAULT_SETTINGS);

      const updated = db.updateSettings({
        baselineDownMbps: 500,
        baselineUpMbps: 40,
        anomalyThresholdPct: 75,
        retentionDays: 30,
        intervalMinutes: 60,
        schedulerEnabled: false,
      });
      assert.equal(updated.baselineDownMbps, 500);
      assert.equal(updated.baselineUpMbps, 40);
      assert.equal(updated.anomalyThresholdPct, 75);
      assert.equal(updated.retentionDays, 30);
      assert.equal(updated.intervalMinutes, 60);
      assert.equal(updated.schedulerEnabled, false);

      assert.throws(() => db.updateSettings({ intervalMinutes: 5 }));
      assert.throws(() => db.updateSettings({ customDownloadUrl: "http://127.0.0.1/bin" }));
    } finally {
      db.close();
    }
  });

  it("inserts, filters, computes stats, deletes, and prunes runs", () => {
    const db = new PulseDatabase(":memory:");
    try {
      const now = Date.now();
      const day = 24 * 60 * 60 * 1000;

      const oldRun = db.insertRun({
        createdAt: now - 100 * day,
        trigger: "scheduled",
        engine: "cloudflare",
        status: "ok",
        downloadMbps: 500,
        uploadMbps: 40,
        pingMs: 25,
        jitterMs: 3,
        bytesUsed: 50_000_000,
        isp: null,
        serverName: "Cloudflare",
        isAnomaly: true,
        anomalyReason: "下行偏低",
        latencyMatrix: [],
        errorMessage: null,
        proxyBypass: true,
      });

      const recentRun = db.insertRun({
        createdAt: now - day,
        trigger: "manual",
        engine: "cloudflare",
        status: "ok",
        downloadMbps: 920,
        uploadMbps: 52,
        pingMs: 12,
        jitterMs: 1.5,
        bytesUsed: 80_000_000,
        isp: null,
        serverName: "Cloudflare",
        isAnomaly: false,
        anomalyReason: null,
        latencyMatrix: [
          {
            id: "baidu",
            name: "百度",
            region: "cn",
            host: "www.baidu.com",
            latencyMs: 18,
            jitterMs: 1.2,
            ok: true,
          },
        ],
        errorMessage: null,
        proxyBypass: true,
      });

      const allRuns = db.listRuns();
      assert.equal(allRuns.length, 2);
      assert.equal(allRuns[0].id, recentRun.id);
      assert.equal(allRuns[0].latencyMatrix.length, 1);

      const last7d = db.listRuns({ sinceMs: now - 7 * day });
      assert.equal(last7d.length, 1);
      assert.equal(last7d[0].id, recentRun.id);

      const stats = db.computeStats(allRuns);
      assert.equal(stats.totalRuns, 2);
      assert.equal(stats.anomalyCount, 1);
      assert.equal(stats.avgDownMbps, 710);

      // retentionDays = 0 keeps everything
      assert.equal(db.pruneOldRuns(0, now), 0);
      assert.equal(db.listRuns().length, 2);

      // retentionDays = 90 removes the 100-day-old run
      assert.equal(db.pruneOldRuns(90, now), 1);
      assert.equal(db.listRuns().length, 1);
      assert.equal(db.deleteRun(oldRun.id), false);
      assert.equal(db.deleteRun(recentRun.id), true);
      assert.equal(db.getLatestRun(), null);
    } finally {
      db.close();
    }
  });
});
