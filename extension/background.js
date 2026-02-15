// Agent Teams Monitor — Chrome MV3 Service Worker

let state = { teams: [], history: [] };
let ws = null;
let serverUrl = "ws://localhost:3000";
let reconnectTimeout = null;
let previousTeams = [];

// --- Initialization ---

chrome.runtime.onInstalled.addListener(() => {
  loadServerUrl().then(connect);
});

chrome.runtime.onStartup.addListener(() => {
  loadServerUrl().then(connect);
});

// Service worker can restart at any time in MV3 — reconnect on wake
loadServerUrl().then(connect);

async function loadServerUrl() {
  const result = await chrome.storage.local.get("serverUrl");
  if (result.serverUrl) {
    serverUrl = result.serverUrl;
  }
}

// --- WebSocket Connection ---

function connect() {
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }

  ws = new WebSocket(serverUrl);

  ws.onopen = () => {
    updateBadge(state.teams);
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === "init" || msg.type === "state:update") {
      previousTeams = state.teams;
      state = msg.data || {
        teams: msg.teams || [],
        history: msg.history || [],
      };
      if (!Array.isArray(state.teams)) {
        state.teams = [];
      }
      if (!Array.isArray(state.history)) {
        state.history = [];
      }
      updateBadge(state.teams);
      forwardToPopup();
    }
  };

  ws.onclose = () => {
    ws = null;
    setBadgeDisconnected();
    scheduleReconnect();
  };

  ws.onerror = () => {
    ws.close();
  };
}

// --- Reconnect Logic ---

function scheduleReconnect() {
  if (reconnectTimeout) {
    clearTimeout(reconnectTimeout);
  }
  reconnectTimeout = setTimeout(() => {
    reconnectTimeout = null;
    connect();
  }, 2000);
}

// --- Badge Updates ---

function updateBadge(teams) {
  if (!teams || teams.length === 0) {
    chrome.action.setBadgeText({ text: "" });
    chrome.action.setBadgeBackgroundColor({ color: "#9ca3af" });
    return;
  }

  chrome.action.setBadgeText({ text: String(teams.length) });
  chrome.action.setBadgeBackgroundColor({ color: "#3b82f6" });

  if (hasNewMessages(previousTeams, teams)) {
    chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
    setTimeout(() => {
      chrome.action.setBadgeBackgroundColor({ color: "#3b82f6" });
    }, 3000);
  }
}

function hasNewMessages(oldTeams, newTeams) {
  if (!oldTeams || oldTeams.length === 0) {
    return false;
  }
  for (const newTeam of newTeams) {
    const oldTeam = oldTeams.find((t) => t.name === newTeam.name);
    if (!oldTeam) continue;
    const oldMsgCount = countMessages(oldTeam);
    const newMsgCount = countMessages(newTeam);
    if (newMsgCount > oldMsgCount) {
      return true;
    }
  }
  return false;
}

function countMessages(team) {
  if (Array.isArray(team.messages)) return team.messages.length;
  return 0;
}

function setBadgeDisconnected() {
  chrome.action.setBadgeText({ text: "" });
  chrome.action.setBadgeBackgroundColor({ color: "#9ca3af" });
}

// --- Popup Communication ---

function forwardToPopup() {
  chrome.runtime.sendMessage({ type: "state", data: state }).catch(() => {
    // Popup not open — ignore
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "getState") {
    sendResponse(state);
    return true;
  }

  if (message.type === "getHistory") {
    sendResponse({ history: state.history || [] });
    return true;
  }

  if (message.type === "getHistoryDetail") {
    const teamId = message.teamId;
    if (!teamId) {
      sendResponse({ error: "Missing teamId" });
      return true;
    }

    const httpUrl = serverUrl.replace(/^ws/, "http");
    fetch(`${httpUrl}/api/history/${teamId}`)
      .then((res) => res.json())
      .then((data) => sendResponse({ detail: data }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (message.type === "setServerUrl") {
    serverUrl = message.url;
    chrome.storage.local.set({ serverUrl: message.url }, () => {
      if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
      }
      connect();
      sendResponse({ ok: true });
    });
    return true;
  }

  return false;
});
