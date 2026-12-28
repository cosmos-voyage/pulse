import {
  deleteMonitorRun,
  getAuthStatus,
  getClientInfo,
  getMonitorSummary,
  loginAdmin,
  logoutAdmin,
  saveSettings,
  triggerLatencyCheck,
  triggerManualRun,
} from "./api.js";
import { estimateBroadbandTier } from "./broadband.js?v=2";
import { createGaugeRenderer, renderLiveWave, renderTrendChart } from "./charts.js";
import { downloadJson, exportResultCardPng } from "./export-card.js?v=2";
import { runHomeSpeedtest } from "./home-test.js";

const LOCAL_HISTORY_KEY = "pulse_local_history_v1";
const THEME_KEY = "pulse_theme";

const state = {
  activeTab: "home",
  profile: "standard",
  range: "7d",
  clientInfo: {},
  auth: { passwordConfigured: false, authenticated: false, isLoopback: false },
  testing: false,
  abortController: null,
  lastResult: null,
  monitorSummary: null,
  latestLatencyTargets: [],
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const updateGauge = createGaugeRenderer($("#gauge-svg"));

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function showToast(msg, ms = 2600) {
  const el = $("#toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    el.hidden = true;
  }, ms);
}

function formatTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function formatBytesMB(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function gradeClass(grade) {
  if (grade === "A+" || grade === "A") return "grade-good";
  if (grade === "B" || grade === "C") return "grade-mid";
  if (grade === "D" || grade === "F") return "grade-bad";
  return "grade-none";
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem(THEME_KEY, theme);
}

function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  applyTheme(saved === "light" ? "light" : "dark");
  $("#theme-btn").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(next);
  });
}

function switchTab(tab) {
  state.activeTab = tab;
  $$(".tab-btn").forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  $("#view-home").classList.toggle("is-active", tab === "home");
  $("#view-monitor").classList.toggle("is-active", tab === "monitor");
  if (tab === "monitor") {
    void refreshMonitor();
  }
}

function renderAuthPill() {
  const btn = $("#auth-btn");
  if (state.auth.authenticated) {
    btn.textContent = state.auth.passwordConfigured ? "已解锁" : "本机管理";
    btn.className = "pill pill-action pill-safe";
  } else {
    btn.textContent = state.auth.passwordConfigured ? "解锁管理" : "只读";
    btn.className = "pill pill-action";
  }
}

function loadLocalHistory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(LOCAL_HISTORY_KEY) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveLocalHistory(item) {
  const list = [item, ...loadLocalHistory()].slice(0, 15);
  localStorage.setItem(LOCAL_HISTORY_KEY, JSON.stringify(list));
  renderLocalHistory();
}

function renderLocalHistory() {
  const tbody = $("#local-history-body");
  const list = loadLocalHistory();
  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-cell">还没有本地测速记录，点上方「开始测速」试一下吧</td></tr>`;
    return;
  }
  tbody.innerHTML = list
    .map(
      (r) => `
      <tr>
        <td>${formatTime(r.createdAt)}</td>
        <td style="color:var(--accent);font-weight:600;">${r.downloadMbps}</td>
        <td style="color:var(--up);font-weight:600;">${r.uploadMbps}</td>
        <td>${r.pingMs} ms</td>
        <td>${r.jitterMs} ms</td>
        <td><span class="grade-pill ${gradeClass(r.bufferbloat?.grade)}">${r.bufferbloat?.grade || "--"}</span></td>
        <td>${formatBytesMB(r.bytesUsed)}</td>
      </tr>
    `,
    )
    .join("");
}

function renderHomeResult(r) {
  state.lastResult = r;
  const tier = estimateBroadbandTier(r.downloadMbps);
  const tierPill = $("#res-down-tier");
  if (tier) {
    tierPill.textContent = tier.shortLabel;
    tierPill.hidden = false;
  } else {
    tierPill.hidden = true;
  }
  $("#res-down").textContent = String(r.downloadMbps);
  $("#res-down-sub").textContent = tier
    ? `${(r.downloadMbps / 8).toFixed(2)} MB/s · ${tier.label}`
    : `${(r.downloadMbps / 8).toFixed(2)} MB/s`;
  $("#res-up").textContent = String(r.uploadMbps);
  $("#res-up-sub").textContent = `${(r.uploadMbps / 8).toFixed(2)} MB/s`;
  $("#res-ping").textContent = String(r.pingMs);
  $("#res-jitter").textContent = String(r.jitterMs);
  $("#res-p90").textContent = String(r.p90Ms);

  const pill = $("#bb-grade-pill");
  pill.textContent = r.bufferbloat.grade;
  pill.className = `grade-pill ${gradeClass(r.bufferbloat.grade)}`;
  $("#bb-delta-down").textContent = `+${r.bufferbloat.deltaDownMs} ms`;
  $("#bb-delta-up").textContent = `+${r.bufferbloat.deltaUpMs} ms`;
  $("#bb-bar-down").style.width = `${Math.min(100, (r.bufferbloat.deltaDownMs / 200) * 100)}%`;
  $("#bb-bar-up").style.width = `${Math.min(100, (r.bufferbloat.deltaUpMs / 200) * 100)}%`;
  $("#bb-summary").textContent = `空载 ${r.pingMs} ms · 下行满载 ${r.loadedDownMs ?? "--"} ms · 上行满载 ${r.loadedUpMs ?? "--"} ms`;

  $("#export-png-btn").disabled = false;
  $("#export-json-btn").disabled = false;
}

async function handleStartOrStop() {
  const btn = $("#start-test-btn");
  if (state.testing && state.abortController) {
    state.abortController.abort();
    return;
  }

  state.testing = true;
  state.abortController = new AbortController();
  btn.textContent = "停止测速";
  btn.classList.add("is-stop");
  $("#export-png-btn").disabled = true;
  $("#export-json-btn").disabled = true;
  $("#home-tier-banner").hidden = true;
  renderLiveWave($("#live-wave-svg"), [], []);

  let latestDown = [];
  let latestUp = [];

  try {
    const result = await runHomeSpeedtest({
      profile: state.profile,
      signal: state.abortController.signal,
      onUpdate(info) {
        $("#phase-badge").textContent = info.phaseLabel || "测速中";
        $("#test-progress-bar").style.width = `${Math.min(100, info.progress || 0)}%`;
        if (info.bytesUsed !== undefined) {
          $("#info-bytes").textContent = formatBytesMB(info.bytesUsed);
        }
        if (info.phase === "ping") {
          $("#gauge-value").textContent = info.pingLiveMs !== undefined ? info.pingLiveMs.toFixed(1) : "0.0";
          $("#gauge-unit").textContent = "ms";
          $("#gauge-sub").textContent = "正在测量空载往返时延与抖动";
          updateGauge(0, "download");
        } else if (info.phase === "download" || info.phase === "upload") {
          $("#gauge-value").textContent = (info.speedMbps || 0).toFixed(1);
          $("#gauge-unit").textContent = "Mbps";
          $("#gauge-sub").textContent = `${((info.speedMbps || 0) / 8).toFixed(2)} MB/s · 同步监测满载延迟`;
          updateGauge(info.speedMbps || 0, info.phase);
        }
        if (info.downSamples) latestDown = info.downSamples;
        if (info.upSamples) latestUp = info.upSamples;
        if (latestDown.length || latestUp.length) {
          renderLiveWave($("#live-wave-svg"), latestDown, latestUp);
        }
      },
    });

    const resultTier = estimateBroadbandTier(result.downloadMbps);
    const tierBanner = $("#home-tier-banner");
    if (resultTier) {
      tierBanner.textContent = `⚡ ${resultTier.label} · 约 ${resultTier.mbPerSec} MB/s`;
      tierBanner.hidden = false;
    } else {
      tierBanner.hidden = true;
    }

    $("#gauge-value").textContent = result.downloadMbps.toFixed(1);
    $("#gauge-unit").textContent = "Mbps";
    $("#gauge-sub").textContent = `完成 · 上行 ${result.uploadMbps} Mbps · Bufferbloat ${result.bufferbloat.grade}`;
    updateGauge(result.downloadMbps, "download");
    renderHomeResult(result);
    saveLocalHistory(result);
    showToast("到家测速完成");
  } catch (err) {
    if (err.name === "AbortError") {
      $("#phase-badge").textContent = "已取消";
      $("#gauge-sub").textContent = "测速已手动停止";
      showToast("已停止测速");
    } else {
      $("#phase-badge").textContent = "异常";
      $("#gauge-sub").textContent = err.message || "测速失败";
      showToast(`测速失败：${err.message}`, 3500);
    }
  } finally {
    state.testing = false;
    state.abortController = null;
    btn.textContent = "开始测速";
    btn.classList.remove("is-stop");
  }
}

function renderLatencyMatrix(targets) {
  const wrap = $("#latency-matrix-list");
  if (!targets || targets.length === 0) {
    wrap.innerHTML = `<div class="empty-cell">尚无延迟探测数据，可点「刷新延迟」立即探测</div>`;
    return;
  }

  const cn = targets.filter((t) => t.region === "cn");
  const global = targets.filter((t) => t.region === "global");

  const renderGroup = (title, items) => {
    if (!items.length) return "";
    const rows = items
      .map((t) => {
        const val = t.ok ? `${t.latencyMs} ms` : "超时";
        const valColor = !t.ok
          ? "var(--danger)"
          : t.latencyMs < 80
            ? "var(--up)"
            : t.latencyMs < 200
              ? "var(--warn)"
              : "var(--danger)";
        return `
          <div class="latency-item">
            <div class="latency-item-main">
              <strong>${escapeHtml(t.name)}</strong>
              <span>${escapeHtml(t.host)}</span>
            </div>
            <div class="latency-item-val">
              <strong style="color:${valColor};">${escapeHtml(val)}</strong>
              <span>${t.ok ? `抖动 ${escapeHtml(t.jitterMs ?? 0)} ms` : escapeHtml(t.error || "失败")}</span>
            </div>
          </div>
        `;
      })
      .join("");
    return `<div class="latency-group-title">${title}</div>${rows}`;
  };

  wrap.innerHTML = `${renderGroup("国内节点", cn)}${renderGroup("海外节点", global)}`;
}

function renderMonitorSummary(summary) {
  state.monitorSummary = summary;
  const { latest, stats, settings, schedulerStatus, runs, engineStatus } = summary;

  // Engine status pill
  const enginePill = $("#engine-pill");
  if (engineStatus?.available) {
    enginePill.textContent = "Ookla CLI 就绪";
    enginePill.className = "pill pill-safe";
  } else {
    enginePill.textContent = "内置直连 HTTP";
    enginePill.className = "pill pill-accent";
  }

  // KPIs
  const latestTier = estimateBroadbandTier(latest?.downloadMbps);
  const monTierPill = $("#mon-tier-pill");
  const monDownTier = $("#mon-down-tier");
  if (latestTier) {
    monTierPill.textContent = `⚡ ${latestTier.label}`;
    monTierPill.hidden = false;
    monDownTier.textContent = latestTier.shortLabel;
    monDownTier.hidden = false;
  } else {
    monTierPill.hidden = true;
    monDownTier.hidden = true;
  }

  $("#mon-down").textContent = latest?.downloadMbps ?? "--";
  $("#mon-down-foot").textContent = `周期均值 ${stats.avgDownMbps ?? "--"} Mbps · 最低 ${stats.minDownMbps ?? "--"}`;
  $("#mon-up").textContent = latest?.uploadMbps ?? "--";
  $("#mon-up-foot").textContent = `周期均值 ${stats.avgUpMbps ?? "--"} Mbps`;
  $("#mon-ping").textContent = latest?.pingMs ?? "--";
  $("#mon-ping-foot").textContent = `周期均值 ${stats.avgPingMs ?? "--"} ms`;
  $("#mon-anomaly").textContent = String(stats.anomalyCount);
  $("#mon-anomaly-wrap").classList.toggle("is-alert", stats.anomalyCount > 0);
  $("#mon-anomaly-foot").textContent = `基准 ${settings.baselineDownMbps} / ${settings.baselineUpMbps} Mbps · ${settings.anomalyThresholdPct}%`;

  // Scheduler meta
  let schedText = schedulerStatus.enabled
    ? `定时每 ${settings.intervalMinutes} 分钟`
    : "定时巡检已暂停";
  if (schedulerStatus.running) {
    schedText = "正在执行外网测速…";
  } else if (schedulerStatus.nextRunAt) {
    schedText += ` · 下次 ${formatTime(schedulerStatus.nextRunAt)}`;
  }
  $("#scheduler-meta").textContent = schedText;

  renderTrendChart($("#trend-chart-svg"), $("#trend-tooltip"), runs, settings);

  const latencySource = state.latestLatencyTargets.length
    ? state.latestLatencyTargets
    : latest?.latencyMatrix || [];
  renderLatencyMatrix(latencySource);

  // Table
  const tbody = $("#monitor-history-body");
  if (!runs.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="empty-cell">暂无巡检记录，点「立即巡检」开始第一次采样</td></tr>`;
    return;
  }

  tbody.innerHTML = runs
    .map((r) => {
      const statusBadge =
        r.status === "error"
          ? `<span class="pill pill-danger">失败</span>`
          : r.isAnomaly
            ? `<span class="pill pill-danger" title="${escapeHtml(r.anomalyReason || "")}">掉速异常</span>`
            : `<span class="pill pill-safe">正常</span>`;
      const deleteBtn = state.auth.authenticated
        ? `<button type="button" class="row-delete-btn" data-delete-id="${r.id}">删除</button>`
        : "";
      return `
        <tr>
          <td>${formatTime(r.createdAt)}</td>
          <td>${r.trigger === "manual" ? "手动" : "定时"}</td>
          <td>${escapeHtml(r.engine)} · ${escapeHtml(r.serverName || r.isp || "--")}</td>
          <td style="color:var(--accent);font-weight:600;">${r.downloadMbps ?? "--"}</td>
          <td style="color:var(--up);font-weight:600;">${r.uploadMbps ?? "--"}</td>
          <td>${r.pingMs ?? "--"} / ${r.jitterMs ?? "--"} ms</td>
          <td>${statusBadge}</td>
          <td>${formatBytesMB(r.bytesUsed)}</td>
          <td>${deleteBtn}</td>
        </tr>
      `;
    })
    .join("");
}

async function refreshMonitor() {
  try {
    const summary = await getMonitorSummary(state.range);
    renderMonitorSummary(summary);
  } catch (err) {
    showToast(`加载巡检数据失败：${err.message}`, 3500);
  }
}

function openModal(id) {
  document.getElementById(id).hidden = false;
}

function closeModal(id) {
  document.getElementById(id).hidden = true;
}

function ensureAdminOrPrompt() {
  if (state.auth.authenticated) return true;
  if (state.auth.passwordConfigured) {
    $("#auth-error").hidden = true;
    $("#auth-password-input").value = "";
    openModal("auth-modal");
    return false;
  }
  showToast("未配置 ADMIN_PASSWORD，仅允许本机回环执行管理操作", 3500);
  return false;
}

function openSettingsModal() {
  if (!ensureAdminOrPrompt()) return;
  const s = state.monitorSummary?.settings;
  if (!s) return;
  $("#set-enabled").checked = Boolean(s.schedulerEnabled);
  $("#set-interval").value = String(s.intervalMinutes);
  $("#set-base-down").value = String(s.baselineDownMbps);
  $("#set-base-up").value = String(s.baselineUpMbps);
  $("#set-threshold").value = String(s.anomalyThresholdPct);
  $("#set-retention").value = String(s.retentionDays);
  $("#set-duration").value = String(s.scheduledDurationSec);
  $("#set-engine").value = s.preferredEngine;
  $("#set-custom-down").value = s.customDownloadUrl || "";
  $("#set-custom-up").value = s.customUploadUrl || "";
  $("#settings-error").hidden = true;
  openModal("settings-modal");
}

function bindEvents() {
  $$(".tab-btn").forEach((btn) =>
    btn.addEventListener("click", () => switchTab(btn.dataset.tab)),
  );

  $$(".seg-btn").forEach((btn) =>
    btn.addEventListener("click", () => {
      if (state.testing) return;
      state.profile = btn.dataset.profile;
      $$(".seg-btn").forEach((b) => b.classList.toggle("is-active", b === btn));
    }),
  );

  $$(".range-btn").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.range = btn.dataset.range;
      $$(".range-btn").forEach((b) => b.classList.toggle("is-active", b === btn));
      void refreshMonitor();
    }),
  );

  $("#start-test-btn").addEventListener("click", () => void handleStartOrStop());

  $("#export-png-btn").addEventListener("click", () => {
    if (state.lastResult) exportResultCardPng(state.lastResult, state.clientInfo);
  });

  $("#export-json-btn").addEventListener("click", () => {
    if (state.lastResult) {
      downloadJson(state.lastResult, `pulse-speedtest-${Date.now()}.json`);
    }
  });

  $("#export-monitor-json-btn").addEventListener("click", () => {
    if (state.monitorSummary) {
      downloadJson(state.monitorSummary.runs, `pulse-monitor-${state.range}-${Date.now()}.json`);
    }
  });

  $("#clear-local-history-btn").addEventListener("click", () => {
    localStorage.removeItem(LOCAL_HISTORY_KEY);
    renderLocalHistory();
    showToast("已清空浏览器本地记录");
  });

  $("#auth-btn").addEventListener("click", async () => {
    if (!state.auth.passwordConfigured) {
      showToast(
        state.auth.authenticated
          ? "当前为本机回环直连，已自动拥有管理权限"
          : "服务端未配置 ADMIN_PASSWORD，仅限本机回环管理",
      );
      return;
    }
    if (state.auth.authenticated) {
      await logoutAdmin();
      state.auth = await getAuthStatus();
      renderAuthPill();
      showToast("已退出管理解锁");
      if (state.activeTab === "monitor") void refreshMonitor();
      return;
    }
    $("#auth-error").hidden = true;
    $("#auth-password-input").value = "";
    openModal("auth-modal");
  });

  $("#auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("#auth-error");
    errEl.hidden = true;
    try {
      await loginAdmin($("#auth-password-input").value);
      state.auth = await getAuthStatus();
      renderAuthPill();
      closeModal("auth-modal");
      showToast("管理权限已解锁");
      if (state.activeTab === "monitor") void refreshMonitor();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  });

  $("#run-monitor-btn").addEventListener("click", async () => {
    if (!ensureAdminOrPrompt()) return;
    const btn = $("#run-monitor-btn");
    btn.disabled = true;
    btn.textContent = "巡检中…";
    try {
      const res = await triggerManualRun();
      if (res.run?.latencyMatrix?.length) {
        state.latestLatencyTargets = res.run.latencyMatrix;
      }
      await refreshMonitor();
      const runTier = estimateBroadbandTier(res.run?.downloadMbps);
      const tierSuffix = runTier ? `（${runTier.label}）` : "";
      showToast(
        res.run?.status === "ok"
          ? `巡检完成：下行 ${res.run.downloadMbps ?? "--"} Mbps${tierSuffix} / 上行 ${res.run.uploadMbps ?? "--"} Mbps`
          : `巡检结束但出错：${res.run?.errorMessage || "未知错误"}`,
        3800,
      );
    } catch (err) {
      showToast(`巡检失败：${err.message}`, 3500);
    } finally {
      btn.disabled = false;
      btn.textContent = "立即巡检";
    }
  });

  $("#refresh-latency-btn").addEventListener("click", async () => {
    if (!ensureAdminOrPrompt()) return;
    const btn = $("#refresh-latency-btn");
    btn.disabled = true;
    btn.textContent = "探测中…";
    try {
      const res = await triggerLatencyCheck();
      state.latestLatencyTargets = res.targets || [];
      renderLatencyMatrix(state.latestLatencyTargets);
      showToast("延迟矩阵已刷新");
    } catch (err) {
      showToast(`探测失败：${err.message}`, 3500);
    } finally {
      btn.disabled = false;
      btn.textContent = "刷新延迟";
    }
  });

  $("#open-settings-btn").addEventListener("click", openSettingsModal);

  $("#settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("#settings-error");
    errEl.hidden = true;
    try {
      await saveSettings({
        schedulerEnabled: $("#set-enabled").checked,
        intervalMinutes: Number($("#set-interval").value),
        baselineDownMbps: Number($("#set-base-down").value),
        baselineUpMbps: Number($("#set-base-up").value),
        anomalyThresholdPct: Number($("#set-threshold").value),
        retentionDays: Number($("#set-retention").value),
        scheduledDurationSec: Number($("#set-duration").value),
        preferredEngine: $("#set-engine").value,
        customDownloadUrl: $("#set-custom-down").value.trim(),
        customUploadUrl: $("#set-custom-up").value.trim(),
      });
      closeModal("settings-modal");
      showToast("巡检配置已保存");
      await refreshMonitor();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  });

  $("#monitor-history-body").addEventListener("click", async (e) => {
    const target = e.target.closest("[data-delete-id]");
    if (!target) return;
    if (!ensureAdminOrPrompt()) return;
    const id = target.dataset.deleteId;
    try {
      await deleteMonitorRun(id);
      showToast("已删除该条记录");
      await refreshMonitor();
    } catch (err) {
      showToast(`删除失败：${err.message}`, 3500);
    }
  });

  $$("[data-close]").forEach((btn) =>
    btn.addEventListener("click", () => closeModal(btn.dataset.close)),
  );
  $$(".modal-backdrop").forEach((backdrop) =>
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) backdrop.hidden = true;
    }),
  );
}

async function bootstrap() {
  initTheme();
  bindEvents();
  updateGauge(0, "download");
  renderLiveWave($("#live-wave-svg"), [], []);
  renderLocalHistory();

  try {
    const [info, auth] = await Promise.all([getClientInfo(), getAuthStatus()]);
    state.clientInfo = info;
    state.auth = auth;
    $("#info-node").textContent = info.nodeLabel || "DEV_ORIGIN";
    $("#info-ip").textContent = info.ip || "--";
    $("#info-http").textContent = info.httpVersion || "--";
    renderAuthPill();

    const enginePill = $("#engine-pill");
    if (info.engineStatus?.available) {
      enginePill.textContent = "Ookla CLI 就绪";
      enginePill.className = "pill pill-safe";
    } else {
      enginePill.textContent = "内置直连 HTTP";
      enginePill.className = "pill pill-accent";
    }
  } catch (err) {
    showToast(`初始化失败：${err.message}`, 3500);
  }

  void refreshMonitor();
}

void bootstrap();
