export const ownerMonitorScript = String.raw`(() => {
"use strict";
const home = "/owner/";
const canonical = /^\/owner\/calls\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const monitorStatus = document.getElementById("monitor-status");
const visibleDeadline = Number(document.getElementById("decision")?.dataset.monitorDeadline);
let connection, reading = false, pollTimer, countdownTimer, navigating = false;
let receipt, returnAt, revision = -1;

function go(path) {
  if (navigating || location.pathname === path) return;
  navigating = true;
  clearTimeout(countdownTimer);
  location.replace(path);
}
window.ownerMonitorOpen = (path) => {
  if (typeof path === "string" && canonical.test(path)) go(path);
};
function update(value) {
  if (!Number.isSafeInteger(value?.revision) || value.revision < revision) return;
  revision = value.revision;
  const pending =
    typeof value?.panelUrl === "string" &&
    canonical.test(value.panelUrl) &&
    Number.isSafeInteger(value.expiresAt) &&
    value.expiresAt > Date.now();
  if (monitorStatus) {
    const description = pending
      ? value.kind === "follow_up" ? "Domanda di follow-up ricevuta." : "Nuova richiesta ricevuta."
      : "In attesa di richieste.";
    if (monitorStatus.textContent !== description)
      monitorStatus.textContent = description;
  }
  const openedAt = Number.isSafeInteger(value.openedAt) ? value.openedAt : value.expiresAt - 30000;
  if (pending && (!visibleDeadline || openedAt + 30000 >= visibleDeadline))
    go(value.panelUrl);
}
async function poll() {
  clearTimeout(pollTimer);
  if (reading || navigating) return;
  reading = true;
  try {
    const response = await fetch("/owner/monitor/state", {
      cache: "no-store", credentials: "same-origin", redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    if (response.status === 401) {
      connection?.close();
      if (monitorStatus)
        monitorStatus.textContent = "La sessione è scaduta. Riapri il pannello per accedere.";
      return;
    }
    if (response.ok) update(await response.json());
  } catch {} finally {
    reading = false;
  }
  if (!navigating)
    pollTimer = setTimeout(poll, connection?.readyState === 1 ? 10000 : 2000);
}
function countdown() {
  clearTimeout(countdownTimer);
  const current = document.querySelector("[data-return-home-ms]");
  if (!current || navigating) return;
  if (current !== receipt) {
    receipt = current;
    returnAt = performance.now() + Number(current.dataset.returnHomeMs);
  }
  const remaining = returnAt - performance.now();
  if (remaining <= 0) {
    go(home);
    return;
  }
  current.textContent = String(Math.ceil(remaining / 1000));
  countdownTimer = setTimeout(countdown, Math.max(16, remaining % 1000 || 1000));
}
if ("EventSource" in window) {
  connection = new EventSource("/owner/monitor/events");
  connection.addEventListener("open", poll);
  connection.addEventListener("update", (event) => {
    try { update(JSON.parse(event.data)); } catch {}
  });
  connection.addEventListener("error", poll);
}
window.addEventListener("owner-panel-change", countdown);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    void poll();
    countdown();
  }
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) {
    navigating = false;
    void poll();
    countdown();
  }
});
void poll();
countdown();
})();`;
