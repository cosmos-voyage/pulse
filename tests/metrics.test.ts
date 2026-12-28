import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildProxyFreeEnv } from "../src/server/external-engine.js";
import {
  computeLatencyStats,
  evaluateAnomaly,
  gradeBufferbloat,
  validateExternalUrl,
} from "../src/server/metrics.js";

describe("computeLatencyStats", () => {
  it("computes min, median, p90, avg, and jitter accurately", () => {
    const stats = computeLatencyStats([10, 12, 14, 10, 20]);
    assert.equal(stats.min, 10);
    assert.equal(stats.median, 12);
    assert.equal(stats.p90, 20);
    assert.equal(stats.avg, 13.2);
    assert.equal(stats.jitter, 4.5);
  });

  it("handles empty input gracefully", () => {
    const stats = computeLatencyStats([]);
    assert.deepEqual(stats, { min: 0, median: 0, p90: 0, avg: 0, jitter: 0 });
  });
});

describe("gradeBufferbloat", () => {
  it("covers all grade boundaries from A+ to F", () => {
    assert.equal(gradeBufferbloat(10, 12, 14.9).grade, "A+");
    assert.equal(gradeBufferbloat(10, 15, 11).grade, "A");
    assert.equal(gradeBufferbloat(10, 39.9, 12).grade, "A");
    assert.equal(gradeBufferbloat(10, 40, 12).grade, "B");
    assert.equal(gradeBufferbloat(10, 69.9, 12).grade, "B");
    assert.equal(gradeBufferbloat(10, 70, 12).grade, "C");
    assert.equal(gradeBufferbloat(10, 209.9, 12).grade, "C");
    assert.equal(gradeBufferbloat(10, 210, 12).grade, "D");
    assert.equal(gradeBufferbloat(10, 409.9, 12).grade, "D");
    assert.equal(gradeBufferbloat(10, 410, 12).grade, "F");
  });

  it("never produces negative deltas when loaded ping is faster", () => {
    const res = gradeBufferbloat(20, 15, null);
    assert.equal(res.deltaDownMs, 0);
    assert.equal(res.deltaUpMs, 0);
    assert.equal(res.grade, "A+");
  });
});

describe("evaluateAnomaly", () => {
  const baseline = { baselineDownMbps: 1000, baselineUpMbps: 50, anomalyThresholdPct: 70 };

  it("passes when throughput meets or exceeds threshold", () => {
    assert.equal(evaluateAnomaly(700, 35, baseline).isAnomaly, false);
    assert.equal(evaluateAnomaly(940, 55, baseline).isAnomaly, false);
  });

  it("flags download anomaly below threshold", () => {
    const res = evaluateAnomaly(620, 48, baseline);
    assert.equal(res.isAnomaly, true);
    assert.match(res.reason || "", /下行/);
  });

  it("flags upload anomaly below threshold", () => {
    const res = evaluateAnomaly(920, 20, baseline);
    assert.equal(res.isAnomaly, true);
    assert.match(res.reason || "", /上行/);
  });
});

describe("validateExternalUrl", () => {
  it("accepts public http/https URLs", () => {
    const parsed = validateExternalUrl("https://speed.cloudflare.com/__down?bytes=1024");
    assert.equal(parsed.hostname, "speed.cloudflare.com");
  });

  it("rejects loopback, private, link-local, and non-http schemes", () => {
    const blocked = [
      "file:///etc/passwd",
      "ftp://example.com/file",
      "http://localhost:3040/api/speedtest/download",
      "http://127.0.0.1/test",
      "http://10.0.0.5/test",
      "http://172.16.1.2/test",
      "http://192.168.1.1/test",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/test",
      "https://user:pass@example.com/test",
    ];
    for (const url of blocked) {
      assert.throws(() => validateExternalUrl(url), `expected rejection for ${url}`);
    }
  });
});

describe("buildProxyFreeEnv", () => {
  it("strips proxy variables and sets NO_PROXY=*", () => {
    const env = buildProxyFreeEnv({
      PATH: "/usr/bin",
      HTTP_PROXY: "http://127.0.0.1:10808",
      HTTPS_PROXY: "http://127.0.0.1:10808",
      ALL_PROXY: "socks5://127.0.0.1:10808",
      http_proxy: "http://127.0.0.1:10808",
      https_proxy: "http://127.0.0.1:10808",
    });
    assert.equal(env.HTTP_PROXY, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.ALL_PROXY, undefined);
    assert.equal(env.http_proxy, undefined);
    assert.equal(env.https_proxy, undefined);
    assert.equal(env.NO_PROXY, "*");
    assert.equal(env.no_proxy, "*");
  });
});
