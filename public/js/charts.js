const SVG_NS = "http://www.w3.org/2000/svg";

function el(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function polarToCartesian(cx, cy, r, deg) {
  const rad = ((deg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function describeArc(cx, cy, r, startDeg, endDeg) {
  const start = polarToCartesian(cx, cy, r, endDeg);
  const end = polarToCartesian(cx, cy, r, startDeg);
  const largeArc = endDeg - startDeg <= 180 ? "0" : "1";
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 0 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

// Non-linear scale so 0–1000 Mbps and 1000–2500 Mbps both read smoothly.
export function speedToRatio(mbps) {
  if (!Number.isFinite(mbps) || mbps <= 0) return 0;
  const maxRef = 2500;
  return Math.min(1, Math.log10(1 + mbps / 25) / Math.log10(1 + maxRef / 25));
}

export function createGaugeRenderer(svg) {
  svg.innerHTML = "";
  const cx = 160;
  const cy = 148;
  const r = 114;
  const startDeg = -120;
  const endDeg = 120;
  const span = endDeg - startDeg;

  const defs = el("defs");
  const gradDown = el("linearGradient", { id: "pulse-grad-down", x1: "0%", y1: "0%", x2: "100%", y2: "0%" });
  gradDown.append(
    el("stop", { offset: "0%", "stop-color": "#0ea5e9" }),
    el("stop", { offset: "100%", "stop-color": "#38bdf8" }),
  );
  const gradUp = el("linearGradient", { id: "pulse-grad-up", x1: "0%", y1: "0%", x2: "100%", y2: "0%" });
  gradUp.append(
    el("stop", { offset: "0%", "stop-color": "#059669" }),
    el("stop", { offset: "100%", "stop-color": "#34d399" }),
  );
  defs.append(gradDown, gradUp);
  svg.append(defs);

  // Tick marks
  const tickValues = [0, 25, 100, 250, 500, 1000, 2500];
  for (const val of tickValues) {
    const ratio = speedToRatio(val);
    const deg = startDeg + ratio * span;
    const p1 = polarToCartesian(cx, cy, r - 18, deg);
    const p2 = polarToCartesian(cx, cy, r - 10, deg);
    svg.append(
      el("line", {
        x1: p1.x.toFixed(1),
        y1: p1.y.toFixed(1),
        x2: p2.x.toFixed(1),
        y2: p2.y.toFixed(1),
        stroke: "currentColor",
        "stroke-opacity": "0.26",
        "stroke-width": "2",
        "stroke-linecap": "round",
      }),
    );

    const lbl = polarToCartesian(cx, cy, r - 32, deg);
    const txt = el("text", {
      x: lbl.x.toFixed(1),
      y: (lbl.y + 3).toFixed(1),
      "text-anchor": "middle",
      fill: "currentColor",
      "fill-opacity": "0.48",
      "font-size": "10",
      "font-weight": "600",
    });
    txt.textContent = val >= 1000 ? `${val / 1000}G` : String(val);
    svg.append(txt);
  }

  // Track arc
  svg.append(
    el("path", {
      d: describeArc(cx, cy, r, startDeg, endDeg),
      fill: "none",
      stroke: "currentColor",
      "stroke-opacity": "0.11",
      "stroke-width": "14",
      "stroke-linecap": "round",
    }),
  );

  // Active arc
  const activeArc = el("path", {
    d: describeArc(cx, cy, r, startDeg, startDeg + 0.01),
    fill: "none",
    stroke: "url(#pulse-grad-down)",
    "stroke-width": "14",
    "stroke-linecap": "round",
  });
  svg.append(activeArc);

  const marker = el("circle", {
    cx: cx,
    cy: cy - r,
    r: "5",
    fill: "#38bdf8",
    opacity: "0",
  });
  svg.append(marker);

  return function updateGauge(mbps, mode = "download") {
    const ratio = speedToRatio(mbps);
    const targetDeg = startDeg + Math.max(0.02, ratio * span);
    activeArc.setAttribute("d", describeArc(cx, cy, r, startDeg, targetDeg));
    activeArc.setAttribute("stroke", mode === "upload" ? "url(#pulse-grad-up)" : "url(#pulse-grad-down)");
    const pt = polarToCartesian(cx, cy, r, targetDeg);
    marker.setAttribute("cx", pt.x.toFixed(1));
    marker.setAttribute("cy", pt.y.toFixed(1));
    marker.setAttribute("fill", mode === "upload" ? "#34d399" : "#38bdf8");
    marker.setAttribute("opacity", mbps > 0 ? "1" : "0");
  };
}

export function renderLiveWave(svg, downSamples, upSamples) {
  svg.innerHTML = "";
  const w = 560;
  const h = 220;
  const padL = 42;
  const padR = 12;
  const padT = 14;
  const padB = 20;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const allValues = [...downSamples, ...upSamples].filter((n) => Number.isFinite(n));
  const maxVal = Math.max(100, Math.ceil((Math.max(0, ...allValues) * 1.15) / 50) * 50);

  for (let i = 0; i <= 4; i += 1) {
    const y = padT + (plotH * i) / 4;
    svg.append(
      el("line", {
        x1: padL,
        y1: y,
        x2: w - padR,
        y2: y,
        stroke: "currentColor",
        "stroke-opacity": "0.09",
        "stroke-width": "1",
      }),
    );
    const lbl = el("text", {
      x: padL - 8,
      y: y + 4,
      "text-anchor": "end",
      fill: "currentColor",
      "fill-opacity": "0.45",
      "font-size": "10",
    });
    lbl.textContent = String(Math.round(maxVal * (1 - i / 4)));
    svg.append(lbl);
  }

  const drawSeries = (samples, color, fillColor) => {
    if (samples.length < 2) return;
    const denom = Math.max(samples.length - 1, 1);
    const pts = samples.map((val, idx) => {
      const x = padL + (idx / denom) * plotW;
      const y = padT + plotH - (Math.min(maxVal, Math.max(0, val)) / maxVal) * plotH;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });

    const firstX = padL.toFixed(1);
    const lastX = (padL + plotW).toFixed(1);
    const baseY = (padT + plotH).toFixed(1);

    svg.append(
      el("polygon", {
        points: `${firstX},${baseY} ${pts.join(" ")} ${lastX},${baseY}`,
        fill: fillColor,
      }),
    );
    svg.append(
      el("polyline", {
        points: pts.join(" "),
        fill: "none",
        stroke: color,
        "stroke-width": "2.4",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
    );
  };

  drawSeries(downSamples, "#38bdf8", "rgba(56, 189, 248, 0.14)");
  drawSeries(upSamples, "#34d399", "rgba(52, 211, 153, 0.12)");

  if (downSamples.length === 0 && upSamples.length === 0) {
    const empty = el("text", {
      x: padL + plotW / 2,
      y: padT + plotH / 2 + 4,
      "text-anchor": "middle",
      fill: "currentColor",
      "fill-opacity": "0.35",
      "font-size": "13",
    });
    empty.textContent = "开始测速后将在此实时绘制下行 / 上行波形";
    svg.append(empty);
  }
}

function formatShortTime(ts) {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function renderTrendChart(svg, tooltipEl, runs, settings) {
  svg.innerHTML = "";
  const w = 760;
  const h = 280;
  const padL = 50;
  const padR = 18;
  const padT = 18;
  const padB = 34;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const points = [...runs]
    .filter((r) => r.status === "ok")
    .sort((a, b) => a.createdAt - b.createdAt);

  if (points.length === 0) {
    const msg = el("text", {
      x: w / 2,
      y: h / 2,
      "text-anchor": "middle",
      fill: "currentColor",
      "fill-opacity": "0.42",
      "font-size": "13.5",
    });
    msg.textContent = "当前时间范围内暂无成功的外网巡检样本";
    svg.append(msg);
    tooltipEl.hidden = true;
    return;
  }

  const ratio = (settings?.anomalyThresholdPct ?? 70) / 100;
  const downThreshold = (settings?.baselineDownMbps ?? 1000) * ratio;
  const allVals = points.flatMap((p) => [p.downloadMbps ?? 0, p.uploadMbps ?? 0]);
  const maxVal = Math.max(
    100,
    Math.ceil((Math.max(...allVals, downThreshold * 1.1) * 1.12) / 50) * 50,
  );

  for (let i = 0; i <= 4; i += 1) {
    const y = padT + (plotH * i) / 4;
    svg.append(
      el("line", {
        x1: padL,
        y1: y,
        x2: w - padR,
        y2: y,
        stroke: "currentColor",
        "stroke-opacity": "0.1",
        "stroke-width": "1",
      }),
    );
    const lbl = el("text", {
      x: padL - 8,
      y: y + 4,
      "text-anchor": "end",
      fill: "currentColor",
      "fill-opacity": "0.5",
      "font-size": "10.5",
    });
    lbl.textContent = String(Math.round(maxVal * (1 - i / 4)));
    svg.append(lbl);
  }

  // Down anomaly threshold dashed line
  if (downThreshold > 0 && downThreshold <= maxVal) {
    const ty = padT + plotH - (downThreshold / maxVal) * plotH;
    svg.append(
      el("line", {
        x1: padL,
        y1: ty,
        x2: w - padR,
        y2: ty,
        stroke: "#f59e0b",
        "stroke-opacity": "0.7",
        "stroke-width": "1.5",
        "stroke-dasharray": "5 4",
      }),
    );
  }

  const xOf = (idx) =>
    points.length === 1 ? padL + plotW / 2 : padL + (idx / (points.length - 1)) * plotW;
  const yOf = (val) =>
    padT + plotH - (Math.min(maxVal, Math.max(0, val ?? 0)) / maxVal) * plotH;

  const downLine = points
    .filter((p) => p.downloadMbps !== null)
    .map((p) => `${xOf(points.indexOf(p)).toFixed(1)},${yOf(p.downloadMbps).toFixed(1)}`);
  const upLine = points
    .filter((p) => p.uploadMbps !== null)
    .map((p) => `${xOf(points.indexOf(p)).toFixed(1)},${yOf(p.uploadMbps).toFixed(1)}`);

  if (downLine.length >= 2) {
    svg.append(
      el("polyline", {
        points: downLine.join(" "),
        fill: "none",
        stroke: "#38bdf8",
        "stroke-width": "2.4",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
    );
  }

  if (upLine.length >= 2) {
    svg.append(
      el("polyline", {
        points: upLine.join(" "),
        fill: "none",
        stroke: "#34d399",
        "stroke-width": "2.1",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
    );
  }

  // X-axis labels
  const labelSteps = Math.min(points.length, 5);
  for (let i = 0; i < labelSteps; i += 1) {
    const idx =
      labelSteps === 1 ? 0 : Math.round((i / (labelSteps - 1)) * (points.length - 1));
    const lbl = el("text", {
      x: xOf(idx).toFixed(1),
      y: h - 10,
      "text-anchor": "middle",
      fill: "currentColor",
      "fill-opacity": "0.48",
      "font-size": "10",
    });
    lbl.textContent = formatShortTime(points[idx].createdAt);
    svg.append(lbl);
  }

  // Data nodes + hover targets
  points.forEach((p, idx) => {
    const cx = xOf(idx);
    if (p.downloadMbps !== null) {
      svg.append(
        el("circle", {
          cx: cx.toFixed(1),
          cy: yOf(p.downloadMbps).toFixed(1),
          r: p.isAnomaly ? "5.2" : "3.6",
          fill: p.isAnomaly ? "#fb7185" : "#38bdf8",
          stroke: "var(--bg-solid)",
          "stroke-width": "1.6",
        }),
      );
    }
    if (p.uploadMbps !== null) {
      svg.append(
        el("circle", {
          cx: cx.toFixed(1),
          cy: yOf(p.uploadMbps).toFixed(1),
          r: "3",
          fill: "#34d399",
        }),
      );
    }

    const hit = el("rect", {
      x: (cx - 10).toFixed(1),
      y: padT,
      width: "20",
      height: plotH,
      fill: "transparent",
      style: "cursor: crosshair;",
    });
    hit.addEventListener("mouseenter", () => {
      const statusText = p.isAnomaly ? `<div style="color:#fb7185;margin-top:3px;">⚠ 掉速异常</div>` : "";
      tooltipEl.innerHTML = `
        <div style="font-weight:650;margin-bottom:4px;">${formatShortTime(p.createdAt)}</div>
        <div>下行：<strong style="color:#38bdf8;">${p.downloadMbps ?? "--"} Mbps</strong></div>
        <div>上行：<strong style="color:#34d399;">${p.uploadMbps ?? "--"} Mbps</strong></div>
        <div>延迟：${p.pingMs ?? "--"} ms · 抖动 ${p.jitterMs ?? "--"} ms</div>
        <div style="opacity:.7;margin-top:2px;">${p.engine} · ${p.trigger === "manual" ? "手动" : "定时"}</div>
        ${statusText}
      `;
      tooltipEl.hidden = false;
      const pctLeft = (cx / w) * 100;
      tooltipEl.style.left = pctLeft > 68 ? "auto" : `calc(${pctLeft}% + 10px)`;
      tooltipEl.style.right = pctLeft > 68 ? `calc(${100 - pctLeft}% + 10px)` : "auto";
      tooltipEl.style.top = "12px";
    });
    hit.addEventListener("mouseleave", () => {
      tooltipEl.hidden = true;
    });
    svg.append(hit);
  });
}
