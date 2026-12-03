const dotEl = document.getElementById("dot");
const badgeTextEl = document.getElementById("badgeText");
const statusMsgEl = document.getElementById("statusMsg");
const wsUrlInput = document.getElementById("wsUrlInput");
const saveWsBtn = document.getElementById("saveWsBtn");
const pauseBtn = document.getElementById("pauseBtn");
const hudBtn = document.getElementById("hudBtn");
const testHudBtn = document.getElementById("testHudBtn");
const clearLogsBtn = document.getElementById("clearLogsBtn");
const dockButtons = Array.from(document.querySelectorAll("[data-dock]"));

function render(state) {
  if (!state) return;

  if (state.paused) {
    dotEl.className = "dot paused";
    badgeTextEl.textContent = "已暂停";
    pauseBtn.textContent = "▶ 恢复操控";
    pauseBtn.className = "good";
  } else if (state.connected) {
    dotEl.className = "dot on";
    badgeTextEl.textContent = "已连接";
    pauseBtn.textContent = "⏸ 暂停操控";
    pauseBtn.className = "warn";
  } else {
    dotEl.className = "dot";
    badgeTextEl.textContent = "未连接";
    pauseBtn.textContent = "⏸ 暂停操控";
    pauseBtn.className = "warn";
  }

  statusMsgEl.textContent = state.hudMessage || "待命";
  hudBtn.textContent = state.hudVisible === false ? "👁 显示状态栏" : "👁 隐藏状态栏";

  const activeDock = state.hudDock || "bottom";
  for (const btn of dockButtons) {
    btn.classList.toggle("active-dock", btn.dataset.dock === activeDock);
  }
}

async function init() {
  const stored = await chrome.storage.local.get(["wsUrl"]);
  if (stored.wsUrl) wsUrlInput.value = stored.wsUrl;

  chrome.runtime.sendMessage({ type: "hud_get_state" }, render);
}

for (const btn of dockButtons) {
  btn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "hud_set_dock", dock: btn.dataset.dock }, render);
  });
}

saveWsBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage(
    { type: "popup_update_ws_url", wsUrl: wsUrlInput.value },
    () => setTimeout(() => chrome.runtime.sendMessage({ type: "hud_get_state" }, render), 400)
  );
});

pauseBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "hud_toggle_pause" }, render);
});

hudBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "hud_get_state" }, (state) => {
    const nextVisible = state?.hudVisible === false;
    chrome.runtime.sendMessage({ type: "hud_set_visibility", visible: nextVisible }, render);
  });
});

testHudBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "popup_test_hud" }, (res) => {
    if (res && !res.ok && res.error) {
      statusMsgEl.textContent = `测试失败: ${res.error}`;
    } else {
      chrome.runtime.sendMessage({ type: "hud_get_state" }, render);
    }
  });
});

clearLogsBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "hud_clear_logs" }, render);
});

chrome.storage.onChanged.addListener(() => {
  chrome.runtime.sendMessage({ type: "hud_get_state" }, render);
});

init();
