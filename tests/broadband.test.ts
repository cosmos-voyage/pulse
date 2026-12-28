import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

interface BroadbandTierResult {
  matchedTier: number | null;
  label: string;
  shortLabel: string;
  mbPerSec: string;
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const moduleUrl = pathToFileURL(path.resolve(currentDir, "../../public/js/broadband.js")).href;

describe("estimateBroadbandTier", async () => {
  const mod = (await import(moduleUrl)) as {
    estimateBroadbandTier: (mbps: number | null | undefined) => BroadbandTierResult | null;
  };
  const { estimateBroadbandTier } = mod;

  it("returns null for invalid or non-positive values", () => {
    assert.equal(estimateBroadbandTier(null), null);
    assert.equal(estimateBroadbandTier(undefined), null);
    assert.equal(estimateBroadbandTier(0), null);
    assert.equal(estimateBroadbandTier(-50), null);
    assert.equal(estimateBroadbandTier(Number.NaN), null);
  });

  it("matches standard ISP broadband tiers accurately", () => {
    const t500 = estimateBroadbandTier(498.21);
    assert.ok(t500);
    assert.equal(t500.matchedTier, 500);
    assert.equal(t500.label, "相当于 500 兆宽带");
    assert.equal(t500.shortLabel, "相当于 500M 宽带");
    assert.equal(t500.mbPerSec, "62.3");

    const t1000 = estimateBroadbandTier(930.5);
    assert.ok(t1000);
    assert.equal(t1000.matchedTier, 1000);
    assert.equal(t1000.label, "相当于 1000 兆（千兆）宽带");
    assert.equal(t1000.shortLabel, "相当于千兆宽带");

    const t100 = estimateBroadbandTier(95);
    assert.ok(t100);
    assert.equal(t100.matchedTier, 100);
    assert.equal(t100.label, "相当于 100 兆宽带");
  });

  it("formats values between standard tiers and extremes cleanly", () => {
    const between = estimateBroadbandTier(718.15);
    assert.ok(between);
    assert.equal(between.matchedTier, null);
    assert.equal(between.label, "相当于约 718 兆宽带（500M~千兆档）");
    assert.equal(between.shortLabel, "约 718M 宽带");

    const low = estimateBroadbandTier(8.4);
    assert.ok(low);
    assert.equal(low.matchedTier, null);
    assert.equal(low.label, "相当于约 8.4 兆宽带");
    assert.equal(low.mbPerSec, "1.05");

    const ultra = estimateBroadbandTier(2650);
    assert.ok(ultra);
    assert.equal(ultra.matchedTier, null);
    assert.equal(ultra.label, "相当于约 2650 兆宽带（超千兆链路）");
  });
});
