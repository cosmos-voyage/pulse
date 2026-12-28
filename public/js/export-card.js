import { estimateBroadbandTier } from "./broadband.js?v=2";

function formatTimestamp(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fileStamp(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function drawRoundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function downloadJson(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportResultCardPng(result, clientInfo = {}) {
  const width = 920;
  const height = 470;
  const dpr = 2;
  const canvas = document.createElement("canvas");
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  // Background
  const bg = ctx.createLinearGradient(0, 0, width, height);
  bg.addColorStop(0, "#080c16");
  bg.addColorStop(1, "#0f1b2d");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Accent glow
  const glow = ctx.createRadialGradient(140, 70, 10, 140, 70, 320);
  glow.addColorStop(0, "rgba(56, 189, 248, 0.22)");
  glow.addColorStop(1, "rgba(56, 189, 248, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);

  // Outer card frame
  drawRoundRect(ctx, 28, 28, width - 56, height - 56, 22);
  ctx.fillStyle = "rgba(15, 23, 42, 0.8)";
  ctx.fill();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.12)";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Header
  ctx.fillStyle = "#38bdf8";
  ctx.font = "700 28px -apple-system, 'Segoe UI', 'PingFang SC', sans-serif";
  ctx.fillText("Pulse", 60, 82);

  ctx.fillStyle = "#94a3b8";
  ctx.font = "500 15px -apple-system, 'Segoe UI', 'PingFang SC', sans-serif";
  const tier = estimateBroadbandTier(result.downloadMbps);
  ctx.fillText(tier ? `到家测速成绩单 · ${tier.label}` : "到家测速成绩单", 142, 80);

  ctx.textAlign = "right";
  ctx.fillStyle = "#94a3b8";
  ctx.font = "500 14px -apple-system, 'Segoe UI', 'PingFang SC', sans-serif";
  ctx.fillText(formatTimestamp(result.createdAt), width - 60, 80);
  ctx.textAlign = "left";

  // Metric tiles
  const tiles = [
    { label: "下载速率", value: String(result.downloadMbps), unit: "Mbps", color: "#38bdf8" },
    { label: "上传速率", value: String(result.uploadMbps), unit: "Mbps", color: "#34d399" },
    { label: "空载延迟", value: String(result.pingMs), unit: "ms", color: "#f1f5f9" },
    { label: "Bufferbloat", value: result.bufferbloat.grade, unit: `最大 +${result.bufferbloat.maxDeltaMs}ms`, color: "#f59e0b" },
  ];

  const tileW = 190;
  const tileGap = 16;
  tiles.forEach((tile, i) => {
    const x = 60 + i * (tileW + tileGap);
    const y = 122;
    drawRoundRect(ctx, x, y, tileW, 138, 16);
    ctx.fillStyle = "rgba(255, 255, 255, 0.045)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = "#94a3b8";
    ctx.font = "600 13px -apple-system, 'Segoe UI', 'PingFang SC', sans-serif";
    ctx.fillText(tile.label, x + 20, y + 36);

    ctx.fillStyle = tile.color;
    ctx.font = "700 38px -apple-system, 'Segoe UI', 'PingFang SC', sans-serif";
    ctx.fillText(tile.value, x + 20, y + 92);

    ctx.fillStyle = "#94a3b8";
    ctx.font = "500 13px -apple-system, 'Segoe UI', 'PingFang SC', sans-serif";
    ctx.fillText(tile.unit, x + 20, y + 118);
  });

  // Mini waveform strip
  drawRoundRect(ctx, 60, 286, width - 120, 88, 14);
  ctx.fillStyle = "rgba(255, 255, 255, 0.03)";
  ctx.fill();

  const drawWave = (samples, color) => {
    if (!samples || samples.length < 2) return;
    const maxV = Math.max(100, ...(result.downSamples || []), ...(result.upSamples || []));
    ctx.beginPath();
    samples.forEach((val, idx) => {
      const x = 76 + (idx / (samples.length - 1)) * (width - 152);
      const y = 362 - (Math.min(maxV, val) / maxV) * 62;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.5;
    ctx.stroke();
  };
  drawWave(result.downSamples, "#38bdf8");
  drawWave(result.upSamples, "#34d399");

  // Footer
  ctx.fillStyle = "#94a3b8";
  ctx.font = "500 13px -apple-system, 'Segoe UI', 'PingFang SC', sans-serif";
  const mb = (result.bytesUsed / (1024 * 1024)).toFixed(1);
  const tierFooter = tier ? `   ·   ${tier.shortLabel}` : "";
  ctx.fillText(
    `节点：${clientInfo.nodeLabel || "DEV_ORIGIN"}   ·   抖动：${result.jitterMs} ms   ·   流量：${mb} MB${tierFooter}`,
    60,
    410,
  );

  ctx.textAlign = "right";
  ctx.fillText("cosmos-voyage/pulse", width - 60, 410);
  ctx.textAlign = "left";

  const link = document.createElement("a");
  link.download = `pulse-speedtest-${fileStamp(result.createdAt)}.png`;
  link.href = canvas.toDataURL("image/png");
  link.click();
}
