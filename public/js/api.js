async function requestJson(url, options = {}) {
  const res = await fetch(url, {
    credentials: "same-origin",
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
    ...options,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `请求失败 (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export function getClientInfo() {
  return requestJson("/api/client-info");
}

export function getAuthStatus() {
  return requestJson("/api/auth/status");
}

export function loginAdmin(password) {
  return requestJson("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ password }),
  });
}

export function logoutAdmin() {
  return requestJson("/api/auth/logout", {
    method: "POST",
  });
}

export function getMonitorSummary(range = "7d") {
  return requestJson(`/api/monitor/summary?range=${encodeURIComponent(range)}`);
}

export function triggerManualRun() {
  return requestJson("/api/monitor/run", { method: "POST" });
}

export function triggerLatencyCheck() {
  return requestJson("/api/monitor/latency-check", { method: "POST" });
}

export function deleteMonitorRun(id) {
  return requestJson(`/api/monitor/runs/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function saveSettings(settings) {
  return requestJson("/api/settings", {
    method: "PUT",
    body: JSON.stringify(settings),
  });
}
