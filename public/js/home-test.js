const PROFILES = {
  light: { downStreams: 4, upStreams: 2, durationMs: 8000, downChunk: 8 * 1024 * 1024, upChunk: 2 * 1024 * 1024 },
  standard: { downStreams: 6, upStreams: 4, durationMs: 10000, downChunk: 16 * 1024 * 1024, upChunk: 4 * 1024 * 1024 },
  heavy: { downStreams: 8, upStreams: 6, durationMs: 10000, downChunk: 24 * 1024 * 1024, upChunk: 4 * 1024 * 1024 },
};

function round2(n) {
  return Math.round(n * 100) / 100;
}

export function computeLatencyStats(samples) {
  const valid = samples.filter((n) => Number.isFinite(n) && n >= 0);
  if (!valid.length) return { min: 0, median: 0, p90: 0, avg: 0, jitter: 0 };
  const sorted = [...valid].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const p90 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)];
  const avg = valid.reduce((a, b) => a + b, 0) / valid.length;
  let jitter = 0;
  if (valid.length > 1) {
    let diff = 0;
    for (let i = 1; i < valid.length; i += 1) diff += Math.abs(valid[i] - valid[i - 1]);
    jitter = diff / (valid.length - 1);
  }
  return {
    min: round2(sorted[0]),
    median: round2(median),
    p90: round2(p90),
    avg: round2(avg),
    jitter: round2(jitter),
  };
}

export function gradeBufferbloat(unloadedMs, loadedDownMs, loadedUpMs) {
  const deltaDownMs = loadedDownMs !== null ? Math.max(0, round2(loadedDownMs - unloadedMs)) : 0;
  const deltaUpMs = loadedUpMs !== null ? Math.max(0, round2(loadedUpMs - unloadedMs)) : 0;
  const maxDeltaMs = round2(Math.max(deltaDownMs, deltaUpMs));
  let grade = "F";
  if (maxDeltaMs < 5) grade = "A+";
  else if (maxDeltaMs < 30) grade = "A";
  else if (maxDeltaMs < 60) grade = "B";
  else if (maxDeltaMs < 200) grade = "C";
  else if (maxDeltaMs < 400) grade = "D";
  return { grade, deltaDownMs, deltaUpMs, maxDeltaMs };
}

function buildRandomPayload(byteLength) {
  const buf = new Uint8Array(byteLength);
  const step = 65536;
  for (let offset = 0; offset < byteLength; offset += step) {
    const len = Math.min(step, byteLength - offset);
    crypto.getRandomValues(buf.subarray(offset, offset + len));
  }
  return buf;
}

async function pingOnce(signal) {
  const t0 = performance.now();
  await fetch(`/api/speedtest/ping?t=${Date.now()}-${Math.random()}`, {
    method: "GET",
    cache: "no-store",
    signal,
  });
  return performance.now() - t0;
}

function startLoadedPingLoop(signal) {
  const samples = [];
  let active = true;
  const loop = async () => {
    while (active && !signal.aborted) {
      try {
        const ms = await pingOnce(signal);
        samples.push(ms);
      } catch {
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  };
  const promise = loop();
  return {
    async stop() {
      active = false;
      await promise.catch(() => {});
      return samples.length ? computeLatencyStats(samples).median : null;
    },
  };
}

export async function runHomeSpeedtest({ profile = "standard", signal, onUpdate }) {
  const cfg = PROFILES[profile] || PROFILES.standard;
  const emit = (patch) => onUpdate?.(patch);

  let totalBytes = 0;

  // Phase 1: Unloaded Latency (20 probes, drop first 2 warm-up probes)
  emit({ phase: "ping", phaseLabel: "空载延迟", speedMbps: 0, progress: 2, bytesUsed: 0 });
  const pingSamples = [];
  for (let i = 0; i < 20; i += 1) {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const ms = await pingOnce(signal);
    pingSamples.push(ms);
    emit({
      phase: "ping",
      phaseLabel: `空载延迟 ${i + 1}/20`,
      speedMbps: 0,
      progress: 2 + ((i + 1) / 20) * 14,
      pingLiveMs: round2(ms),
    });
  }
  const effectivePings = pingSamples.length > 4 ? pingSamples.slice(2) : pingSamples;
  const pingStats = computeLatencyStats(effectivePings);

  // Phase 2: Multi-stream Download + loaded ping
  const downSamples = [];
  const downController = new AbortController();
  const onParentAbortDown = () => downController.abort();
  signal.addEventListener("abort", onParentAbortDown, { once: true });

  const downPingLoop = startLoadedPingLoop(downController.signal);
  const downStart = performance.now();
  const downWarmupMs = 1200;
  let downTotal = 0;
  let downMeasured = 0;
  let downMeasureStart = null;
  let downEnded = false;

  const downSampler = setInterval(() => {
    const now = performance.now();
    const elapsed = now - downStart;
    if (elapsed > 200) {
      const rate = downMeasureStart !== null && now > downMeasureStart
        ? (downMeasured * 8) / ((now - downMeasureStart) / 1000) / 1_000_000
        : (downTotal * 8) / (elapsed / 1000) / 1_000_000;
      const clean = round2(Math.max(0, rate));
      downSamples.push(clean);
      emit({
        phase: "download",
        phaseLabel: `下行测试 (${cfg.downStreams} 流)`,
        speedMbps: clean,
        progress: 16 + Math.min(1, elapsed / cfg.durationMs) * 40,
        bytesUsed: totalBytes + downTotal,
        downSamples: [...downSamples],
      });
    }
    if (elapsed >= cfg.durationMs) {
      downEnded = true;
      downController.abort();
    }
  }, 200);

  const downWorker = async () => {
    while (!downEnded && !signal.aborted && !downController.signal.aborted) {
      try {
        const res = await fetch(
          `/api/speedtest/download?bytes=${cfg.downChunk}&r=${Math.random()}`,
          { cache: "no-store", signal: downController.signal },
        );
        if (!res.ok || !res.body) break;
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const now = performance.now();
          downTotal += value.byteLength;
          if (now - downStart >= downWarmupMs) {
            if (downMeasureStart === null) downMeasureStart = now;
            downMeasured += value.byteLength;
          }
        }
      } catch {
        break;
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: cfg.downStreams }, () => downWorker()));
  } finally {
    clearInterval(downSampler);
    signal.removeEventListener("abort", onParentAbortDown);
  }

  if (signal.aborted) {
    await downPingLoop.stop();
    throw new DOMException("Aborted", "AbortError");
  }

  const downLoadedMs = await downPingLoop.stop();
  const downElapsedMs = downMeasureStart !== null ? performance.now() - downMeasureStart : performance.now() - downStart;
  const downFinalBytes = downMeasureStart !== null && downMeasured > 0 ? downMeasured : downTotal;
  const downloadMbps = downElapsedMs > 100 ? round2((downFinalBytes * 8) / (downElapsedMs / 1000) / 1_000_000) : 0;
  totalBytes += downTotal;

  // Phase 3: Multi-stream Upload + loaded ping
  const uploadPayload = buildRandomPayload(cfg.upChunk);
  const upSamples = [];
  const upController = new AbortController();
  const onParentAbortUp = () => upController.abort();
  signal.addEventListener("abort", onParentAbortUp, { once: true });

  const upPingLoop = startLoadedPingLoop(upController.signal);
  const upStart = performance.now();
  const upWarmupMs = 1200;
  let upTotal = 0;
  let upMeasured = 0;
  let upMeasureStart = null;
  let upEnded = false;
  const activeXhrs = new Set();

  const abortAllXhrs = () => {
    for (const xhr of activeXhrs) {
      xhr.abort();
    }
    activeXhrs.clear();
  };

  const onAbortXhrs = () => abortAllXhrs();
  upController.signal.addEventListener("abort", onAbortXhrs, { once: true });

  const upSampler = setInterval(() => {
    const now = performance.now();
    const elapsed = now - upStart;
    if (elapsed > 200) {
      const rate = upMeasureStart !== null && now > upMeasureStart
        ? (upMeasured * 8) / ((now - upMeasureStart) / 1000) / 1_000_000
        : (upTotal * 8) / (elapsed / 1000) / 1_000_000;
      const clean = round2(Math.max(0, rate));
      upSamples.push(clean);
      emit({
        phase: "upload",
        phaseLabel: `上行测试 (${cfg.upStreams} 流)`,
        speedMbps: clean,
        progress: 56 + Math.min(1, elapsed / cfg.durationMs) * 42,
        bytesUsed: totalBytes + upTotal,
        upSamples: [...upSamples],
      });
    }
    if (elapsed >= cfg.durationMs) {
      upEnded = true;
      upController.abort();
    }
  }, 200);

  const upWorker = async () => {
    while (!upEnded && !signal.aborted && !upController.signal.aborted) {
      await new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        let lastLoaded = 0;
        activeXhrs.add(xhr);
        xhr.open("POST", `/api/speedtest/upload?r=${Math.random()}`, true);
        xhr.setRequestHeader("Content-Type", "application/octet-stream");
        xhr.upload.onprogress = (ev) => {
          const delta = Math.max(0, ev.loaded - lastLoaded);
          lastLoaded = ev.loaded;
          const now = performance.now();
          upTotal += delta;
          if (now - upStart >= upWarmupMs) {
            if (upMeasureStart === null) upMeasureStart = now;
            upMeasured += delta;
          }
        };
        xhr.onloadend = () => {
          activeXhrs.delete(xhr);
          resolve();
        };
        xhr.onerror = () => {
          activeXhrs.delete(xhr);
          resolve();
        };
        xhr.send(uploadPayload);
      });
    }
  };

  try {
    await Promise.all(Array.from({ length: cfg.upStreams }, () => upWorker()));
  } finally {
    clearInterval(upSampler);
    upController.signal.removeEventListener("abort", onAbortXhrs);
    signal.removeEventListener("abort", onParentAbortUp);
    abortAllXhrs();
  }

  if (signal.aborted) {
    await upPingLoop.stop();
    throw new DOMException("Aborted", "AbortError");
  }

  const upLoadedMs = await upPingLoop.stop();
  const upElapsedMs = upMeasureStart !== null ? performance.now() - upMeasureStart : performance.now() - upStart;
  const upFinalBytes = upMeasureStart !== null && upMeasured > 0 ? upMeasured : upTotal;
  const uploadMbps = upElapsedMs > 100 ? round2((upFinalBytes * 8) / (upElapsedMs / 1000) / 1_000_000) : 0;
  totalBytes += upTotal;

  const bufferbloat = gradeBufferbloat(pingStats.median, downLoadedMs, upLoadedMs);
  const result = {
    createdAt: Date.now(),
    profile,
    downloadMbps,
    uploadMbps,
    pingMs: pingStats.median,
    p90Ms: pingStats.p90,
    jitterMs: pingStats.jitter,
    loadedDownMs: downLoadedMs !== null ? round2(downLoadedMs) : null,
    loadedUpMs: upLoadedMs !== null ? round2(upLoadedMs) : null,
    bufferbloat,
    bytesUsed: totalBytes,
    downSamples,
    upSamples,
  };

  emit({
    phase: "done",
    phaseLabel: "测试完成",
    speedMbps: downloadMbps,
    progress: 100,
    bytesUsed: totalBytes,
    result,
  });

  return result;
}
