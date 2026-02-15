// Agent Teams Monitor — Popup Panel Logic

const COLORS = ["blue", "green", "amber", "rose"];
const TASK_SORT_ORDER = { in_progress: 0, pending: 1, completed: 2 };

let currentState = { teams: [] };
let currentHistory = [];
let expandedTeams = new Set();
let expandedHistory = new Set();
let connected = false;
let activeTab = "active";

// --- DOM References ---

let teamsContainer;
let connectionStatus;
let settingsBtn;
let settingsModal;
let serverUrlInput;
let saveSettingsBtn;
let closeSettingsBtn;
let tabActive;
let tabHistory;

document.addEventListener("DOMContentLoaded", () => {
  teamsContainer = document.getElementById("teams-container");
  connectionStatus = document.getElementById("connection-status");
  settingsBtn = document.getElementById("settings-btn");
  settingsModal = document.getElementById("settings-modal");
  serverUrlInput = document.getElementById("server-url-input");
  saveSettingsBtn = document.getElementById("save-settings-btn");
  closeSettingsBtn = document.getElementById("close-settings-btn");
  tabActive = document.getElementById("tab-active");
  tabHistory = document.getElementById("tab-history");

  initSettings();
  initTabs();
  requestState();
});

// --- State from Background ---

function requestState() {
  chrome.runtime.sendMessage({ type: "getState" }, (response) => {
    if (chrome.runtime.lastError) {
      connected = false;
      updateConnectionStatus();
      render();
      return;
    }
    if (response && response.teams) {
      currentState = response;
      connected = true;
    } else {
      connected = false;
    }
    updateConnectionStatus();
    render();
  });
}

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "state") {
    currentState = message.data || { teams: [] };
    connected = true;
    updateConnectionStatus();
    render();
  }
});

// --- Tabs ---

function initTabs() {
  if (tabActive) {
    tabActive.addEventListener("click", () => {
      activeTab = "active";
      updateTabUI();
      render();
    });
  }

  if (tabHistory) {
    tabHistory.addEventListener("click", () => {
      activeTab = "history";
      updateTabUI();
      requestHistory();
    });
  }
}

function updateTabUI() {
  if (tabActive) {
    tabActive.classList.toggle("active", activeTab === "active");
  }
  if (tabHistory) {
    tabHistory.classList.toggle("active", activeTab === "history");
  }
}

function requestHistory() {
  chrome.runtime.sendMessage({ type: "getHistory" }, (response) => {
    if (chrome.runtime.lastError || !response) {
      currentHistory = [];
    } else {
      currentHistory = response.history || [];
    }
    render();
  });
}

// --- Render ---

function render() {
  if (activeTab === "active") {
    renderActive();
  } else {
    renderHistory();
  }
}

function renderActive() {
  teamsContainer.innerHTML = "";

  const teams = currentState.teams || [];

  if (teams.length === 0) {
    const empty = document.createElement("div");
    empty.className = "no-teams";
    empty.textContent = "No active teams";
    teamsContainer.appendChild(empty);
    return;
  }

  teams.forEach((team) => {
    teamsContainer.appendChild(createTeamCard(team));
  });
}

function renderHistory() {
  teamsContainer.innerHTML = "";

  if (currentHistory.length === 0) {
    const empty = document.createElement("div");
    empty.className = "no-teams";
    empty.textContent = "No archived teams";
    teamsContainer.appendChild(empty);
    return;
  }

  currentHistory.forEach((item) => {
    teamsContainer.appendChild(createHistoryCard(item));
  });
}

function createTeamCard(team) {
  const card = document.createElement("div");
  card.className = "team-card";
  const isExpanded = expandedTeams.has(team.name);
  if (isExpanded) {
    card.classList.add("expanded");
  }

  const members = team.members || [];
  const header = createTeamHeader(team.name, members.length);
  card.appendChild(header);

  if (isExpanded) {
    const body = createTeamBody(team);
    card.appendChild(body);
  }

  return card;
}

function createTeamHeader(teamName, memberCount) {
  const header = document.createElement("div");
  header.className = "team-header";

  const arrow = document.createElement("span");
  arrow.className = "expand-arrow";
  arrow.textContent = expandedTeams.has(teamName) ? "\u25BC" : "\u25B6";

  const name = document.createElement("span");
  name.className = "team-name";
  name.textContent = teamName;

  const meta = document.createElement("span");
  meta.className = "team-meta";
  meta.textContent = `${memberCount} member${memberCount !== 1 ? "s" : ""}`;

  header.appendChild(arrow);
  header.appendChild(name);
  header.appendChild(meta);

  header.addEventListener("click", () => {
    if (expandedTeams.has(teamName)) {
      expandedTeams.delete(teamName);
    } else {
      expandedTeams.add(teamName);
    }
    render();
  });

  return header;
}

function createHistoryCard(item) {
  const card = document.createElement("div");
  card.className = "history-card";
  const isExpanded = expandedHistory.has(item.id);
  if (isExpanded) {
    card.classList.add("expanded");
  }

  const header = createHistoryHeader(item);
  card.appendChild(header);

  if (isExpanded) {
    const body = createHistoryBody(item);
    card.appendChild(body);
  }

  return card;
}

function createHistoryHeader(item) {
  const header = document.createElement("div");
  header.className = "history-header";

  const arrow = document.createElement("span");
  arrow.className = "expand-arrow";
  arrow.textContent = expandedHistory.has(item.id) ? "\u25BC" : "\u25B6";

  const name = document.createElement("span");
  name.className = "history-name";
  name.textContent = item.teamName || "Unknown";

  const meta = document.createElement("span");
  meta.className = "history-meta";
  meta.textContent = `${item.memberCount || 0}m / ${item.taskCount || 0}t`;

  header.appendChild(arrow);
  header.appendChild(name);
  header.appendChild(meta);

  header.addEventListener("click", () => {
    if (expandedHistory.has(item.id)) {
      expandedHistory.delete(item.id);
      render();
    } else {
      expandedHistory.add(item.id);
      requestHistoryDetail(item.id);
    }
  });

  return header;
}

function requestHistoryDetail(teamId) {
  chrome.runtime.sendMessage(
    { type: "getHistoryDetail", teamId },
    (response) => {
      if (chrome.runtime.lastError || !response || response.error) {
        render();
        return;
      }
      const detail = response.detail;
      if (detail) {
        const idx = currentHistory.findIndex((h) => h.id === teamId);
        if (idx !== -1) {
          currentHistory[idx] = { ...currentHistory[idx], ...detail };
        }
      }
      render();
    },
  );
}

function createHistoryBody(item) {
  const body = document.createElement("div");
  body.className = "history-body";

  if (item.archiveTime) {
    const timestamp = document.createElement("div");
    timestamp.className = "history-timestamp";
    timestamp.textContent = `Archived: ${formatTimestamp(item.archiveTime)}`;
    body.appendChild(timestamp);
  }

  if (item.members && item.members.length > 0) {
    body.appendChild(createMembersSection(item.members));
  }

  if (item.tasks && item.tasks.length > 0) {
    body.appendChild(createTasksSection(item.tasks));
  }

  if (item.messages && item.messages.length > 0) {
    body.appendChild(createMessagesSection(item.messages));
  }

  return body;
}

function formatTimestamp(ts) {
  const date = new Date(ts);
  return date.toLocaleString();
}

function createTeamBody(team) {
  const body = document.createElement("div");
  body.className = "team-body";

  body.appendChild(createMembersSection(team.members || []));
  body.appendChild(createTasksSection(team.tasks || []));
  body.appendChild(createMessagesSection(team.messages || []));

  return body;
}

function createMembersSection(members) {
  const section = document.createElement("div");
  section.className = "members";

  members.forEach((member, i) => {
    const badge = document.createElement("span");
    const colorClass = `member-${COLORS[i % COLORS.length]}`;
    badge.className = `member-badge ${colorClass}`;
    badge.textContent = member.agentType
      ? `${member.name}:${member.agentType}`
      : member.name;
    section.appendChild(badge);
  });

  return section;
}

function createTasksSection(tasks) {
  const section = document.createElement("div");
  section.className = "tasks-section";

  const label = document.createElement("div");
  label.className = "section-label";
  label.textContent = "Tasks";
  section.appendChild(label);

  const sorted = [...tasks].sort((a, b) => {
    const orderA = TASK_SORT_ORDER[a.status] ?? 1;
    const orderB = TASK_SORT_ORDER[b.status] ?? 1;
    return orderA - orderB;
  });

  sorted.forEach((task) => {
    section.appendChild(createTaskItem(task));
  });

  return section;
}

function createTaskItem(task) {
  const item = document.createElement("div");
  item.className = "task-item";

  const status = document.createElement("span");
  status.className = "task-status";

  if (task.status === "in_progress") {
    status.classList.add("in-progress");
    status.textContent = "\u25CF";
  } else if (task.status === "completed") {
    status.classList.add("completed");
    status.textContent = "\u2713";
  } else {
    status.classList.add("pending");
    status.textContent = "\u25CB";
  }

  const subject = document.createElement("span");
  subject.className = "task-subject";
  subject.textContent = task.subject || "";

  const owner = document.createElement("span");
  owner.className = "task-owner";
  owner.textContent = `[${task.owner || "unclaimed"}]`;

  item.appendChild(status);
  item.appendChild(subject);
  item.appendChild(owner);

  return item;
}

function createMessagesSection(messages) {
  const section = document.createElement("div");
  section.className = "messages-section";

  const label = document.createElement("div");
  label.className = "section-label";
  label.textContent = "Recent Messages";
  section.appendChild(label);

  const recent = messages.slice(-5);

  if (recent.length === 0) {
    const muted = document.createElement("div");
    muted.className = "message-item";
    muted.style.color = "var(--text-muted)";
    muted.textContent = "No messages yet";
    section.appendChild(muted);
    return section;
  }

  recent.forEach((msg) => {
    const item = document.createElement("div");
    item.className = "message-item";

    const sender = document.createElement("span");
    sender.className = "sender";
    sender.textContent = msg.sender || "?";

    const arrow = document.createElement("span");
    arrow.className = "arrow";
    arrow.textContent = "\u2192";

    const recipient = document.createElement("span");
    recipient.className = "sender";
    recipient.textContent = msg.recipient || "?";

    const content = truncate(msg.content || "", 60);

    item.appendChild(sender);
    item.appendChild(arrow);
    item.appendChild(recipient);
    item.appendChild(document.createTextNode(": " + content));

    section.appendChild(item);
  });

  return section;
}

function truncate(str, max) {
  if (str.length <= max) return str;
  return str.slice(0, max) + "\u2026";
}

// --- Connection Status ---

function updateConnectionStatus() {
  if (!connectionStatus) return;
  connectionStatus.className = "status-dot";
  if (connected) {
    connectionStatus.classList.add("connected");
    connectionStatus.title = "Connected";
  } else {
    connectionStatus.title = "Disconnected";
  }
}

// --- Settings ---

function initSettings() {
  chrome.storage.local.get("serverUrl", (result) => {
    if (result.serverUrl && serverUrlInput) {
      serverUrlInput.value = result.serverUrl;
    }
  });

  if (settingsBtn) {
    settingsBtn.addEventListener("click", () => {
      if (settingsModal) settingsModal.classList.add("open");
    });
  }

  if (closeSettingsBtn) {
    closeSettingsBtn.addEventListener("click", closeSettings);
  }

  if (settingsModal) {
    settingsModal.addEventListener("click", (e) => {
      if (e.target === settingsModal) closeSettings();
    });
  }

  if (saveSettingsBtn) {
    saveSettingsBtn.addEventListener("click", () => {
      const url = serverUrlInput ? serverUrlInput.value.trim() : "";
      if (!url) return;
      chrome.storage.local.set({ serverUrl: url }, () => {
        chrome.runtime.sendMessage({ type: "setServerUrl", url });
        closeSettings();
      });
    });
  }
}

function closeSettings() {
  if (settingsModal) settingsModal.classList.remove("open");
}
