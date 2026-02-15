const express = require("express");
const { WebSocketServer } = require("ws");
const chokidar = require("chokidar");
const path = require("path");
const fs = require("fs");
const os = require("os");
const http = require("http");

// Distinguish this process from other "node server.js" instances
// so that `pkill -f "node server.js"` won't accidentally kill it
process.title = "agent-teams-monitor";

const PORT = 3000;
const CLAUDE_DIR = path.join(os.homedir(), ".claude");
const TEAMS_DIR = path.join(CLAUDE_DIR, "teams");
const TASKS_DIR = path.join(CLAUDE_DIR, "tasks");
const HISTORY_DIR = path.join(CLAUDE_DIR, "team-archives");
const TASK_CACHE_DIR = path.join(HISTORY_DIR, ".task-cache");

// Task cache: keeps task data even after Claude Code deletes the files
// Key: "teamName/taskId", Value: task JSON object
const taskCache = new Map();

function cacheTask(teamName, task) {
  if (task && task.id) {
    taskCache.set(`${teamName}/${task.id}`, { ...task });
  }
  debouncedPersistTaskCache(teamName);
}

function getCachedTasks(teamName) {
  const tasks = [];
  for (const [key, task] of taskCache) {
    if (key.startsWith(`${teamName}/`)) {
      tasks.push(task);
    }
  }
  return tasks;
}

const persistTimers = new Map();

function persistTaskCache(teamName) {
  const tasks = getCachedTasks(teamName);
  if (tasks.length === 0) return;
  try {
    if (!dirExists(TASK_CACHE_DIR))
      fs.mkdirSync(TASK_CACHE_DIR, { recursive: true });
    const cacheFile = path.join(TASK_CACHE_DIR, `${teamName}.json`);
    fs.writeFileSync(
      cacheFile,
      JSON.stringify(
        { teamName, lastUpdated: new Date().toISOString(), tasks },
        null,
        2,
      ),
    );
  } catch (e) {
    console.error(`Failed to persist task cache for ${teamName}:`, e.message);
  }
}

function debouncedPersistTaskCache(teamName) {
  if (persistTimers.has(teamName)) clearTimeout(persistTimers.get(teamName));
  persistTimers.set(
    teamName,
    setTimeout(() => {
      persistTimers.delete(teamName);
      persistTaskCache(teamName);
    }, 1000),
  );
}

// Scan existing tasks into cache on startup
function initTaskCache() {
  if (!dirExists(TASKS_DIR)) return;
  const entries = fs.readdirSync(TASKS_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const teamTasksDir = path.join(TASKS_DIR, entry.name);
    const files = fs.readdirSync(teamTasksDir);
    for (const file of files) {
      if (file.endsWith(".json") && file !== ".lock") {
        const task = safeReadJSON(path.join(teamTasksDir, file));
        if (task) cacheTask(entry.name, task);
      }
    }
  }
}

function loadPersistedCache() {
  if (!dirExists(TASK_CACHE_DIR)) return;
  try {
    const files = fs
      .readdirSync(TASK_CACHE_DIR)
      .filter((f) => f.endsWith(".json"));
    let totalTasks = 0;
    for (const file of files) {
      try {
        const data = safeReadJSON(path.join(TASK_CACHE_DIR, file));
        if (data && Array.isArray(data.tasks)) {
          for (const task of data.tasks) {
            if (task && task.id) {
              taskCache.set(`${data.teamName}/${task.id}`, { ...task });
              totalTasks++;
            }
          }
        }
      } catch (e) {
        console.error(`Failed to load cache file ${file}:`, e.message);
      }
    }
    if (totalTasks > 0)
      console.log(`Loaded ${totalTasks} tasks from persistent cache`);
  } catch (e) {
    console.error("Failed to load persisted cache:", e.message);
  }
}

// Ensure team-archives directory exists
if (!dirExists(HISTORY_DIR)) {
  fs.mkdirSync(HISTORY_DIR, { recursive: true });
}

// Initialize task cache from existing files
initTaskCache();
loadPersistedCache();

// --- Helpers ---

function safeReadJSON(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function dirExists(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function parseMessageContent(msg) {
  const rawText = msg.text || "";

  // Try to parse as JSON
  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    // Not JSON, treat as plain text
    return {
      type: "text",
      content: rawText,
      raw: rawText,
    };
  }

  // If it's a JSON object with a type field, format it
  if (parsed && typeof parsed === "object" && parsed.type) {
    let content = "";

    switch (parsed.type) {
      case "idle_notification":
        content = `Went idle (reason: ${parsed.reason || "available"})`;
        break;
      case "shutdown_request":
        content = `Requested shutdown: ${parsed.reason || "no reason given"}`;
        break;
      case "shutdown_approved":
        content = "Approved shutdown";
        break;
      case "task_assignment":
        content = `Assigned task #${parsed.taskId || "?"}: ${parsed.subject || ""}`;
        break;
      case "task_completed":
        content = `Completed task #${parsed.taskId || "?"}`;
        break;
      default:
        content = `${parsed.type}: ${JSON.stringify(parsed)}`;
    }

    return {
      type: parsed.type,
      content,
      raw: rawText,
    };
  }

  // JSON but no type field, show as-is
  return {
    type: "json",
    content: JSON.stringify(parsed),
    raw: rawText,
  };
}

// --- Archive Functions ---

function getHistoryList() {
  if (!dirExists(HISTORY_DIR)) return [];

  const entries = fs.readdirSync(HISTORY_DIR, { withFileTypes: true });
  const history = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    // Parse directory name: {teamName}-{timestamp}
    const parts = entry.name.lastIndexOf("-");
    if (parts === -1) continue;

    const teamName = entry.name.substring(0, parts);
    const timestamp = entry.name.substring(parts + 1);

    const metaPath = path.join(HISTORY_DIR, entry.name, "meta.json");
    const meta = safeReadJSON(metaPath) || {};

    // Prefer meta.json values; fall back to config.json/tasks/ dir only when meta is missing
    let memberCount = meta.memberCount ?? 0;
    let taskCount = meta.taskCount ?? 0;

    if (memberCount === 0) {
      // Try config.json members, then inbox file count as last resort
      const configPath = path.join(HISTORY_DIR, entry.name, "config.json");
      const config = safeReadJSON(configPath);
      if (config && config.members && config.members.length > 0) {
        memberCount = config.members.length;
      } else {
        const inboxDir = path.join(HISTORY_DIR, entry.name, "inboxes");
        if (dirExists(inboxDir)) {
          memberCount = fs
            .readdirSync(inboxDir)
            .filter((f) => f.endsWith(".json")).length;
        }
      }
    }

    if (taskCount === 0) {
      const tasksDir = path.join(HISTORY_DIR, entry.name, "tasks");
      if (dirExists(tasksDir)) {
        taskCount = fs
          .readdirSync(tasksDir)
          .filter((f) => f.endsWith(".json")).length;
      }
    }

    history.push({
      id: entry.name,
      teamName,
      timestamp,
      archiveTime: meta.archiveTime || timestamp,
      memberCount,
      taskCount,
    });
  }

  // Sort by timestamp descending (newest first)
  history.sort((a, b) => b.timestamp - a.timestamp);
  return history;
}

function getHistoryDetail(teamId) {
  const teamDir = path.join(HISTORY_DIR, teamId);
  if (!dirExists(teamDir)) return null;

  const meta = safeReadJSON(path.join(teamDir, "meta.json")) || {};
  const config = safeReadJSON(path.join(teamDir, "config.json"));

  // Load tasks
  const tasksDir = path.join(teamDir, "tasks");
  const tasks = [];
  if (dirExists(tasksDir)) {
    const taskFiles = fs.readdirSync(tasksDir);
    for (const file of taskFiles) {
      if (file.endsWith(".json")) {
        const task = safeReadJSON(path.join(tasksDir, file));
        if (task) tasks.push(task);
      }
    }
  }

  // Load messages
  const inboxesDir = path.join(teamDir, "inboxes");
  const messages = [];
  if (dirExists(inboxesDir)) {
    const inboxFiles = fs.readdirSync(inboxesDir);
    for (const file of inboxFiles) {
      if (file.endsWith(".json")) {
        const recipient = file.replace(/\.json$/, "");
        const msgs = safeReadJSON(path.join(inboxesDir, file));
        if (Array.isArray(msgs)) {
          for (const msg of msgs) {
            const parsed = parseMessageContent(msg);
            messages.push({
              ...msg,
              sender: msg.from || "?",
              recipient,
              content: parsed.content,
              type: parsed.type,
              raw: parsed.raw,
            });
          }
        }
      }
    }
  }

  // Sort all messages by timestamp
  messages.sort((a, b) => {
    const tsA = a.timestamp || "";
    const tsB = b.timestamp || "";
    return tsA < tsB ? -1 : tsA > tsB ? 1 : 0;
  });

  // Enrich members list: config may only have lead after shutdown
  // Use inbox file names to recover full member list
  let members = config?.members || [];
  const inboxNames = dirExists(inboxesDir)
    ? fs
        .readdirSync(inboxesDir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => f.replace(/\.json$/, ""))
    : [];
  const knownNames = new Set(members.map((m) => m.name));
  for (const name of inboxNames) {
    if (!knownNames.has(name) && name && !/^-+$/.test(name)) {
      members.push({ name, agentType: "agent", model: "" });
    }
  }

  return {
    id: teamId,
    config: { ...config, members },
    tasks,
    messages,
    meta,
  };
}

// --- Data Readers ---

function getTeams() {
  if (!dirExists(TEAMS_DIR)) return [];

  const entries = fs.readdirSync(TEAMS_DIR, { withFileTypes: true });
  const teams = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const configPath = path.join(TEAMS_DIR, entry.name, "config.json");
    const config = safeReadJSON(configPath);
    if (!config) continue;

    teams.push({
      name: entry.name,
      ...config,
      members: config.members || [],
    });
  }

  return teams;
}

function getTeamTasks(teamName) {
  const tasksDir = path.join(TASKS_DIR, teamName);

  // Read current files and update cache
  if (dirExists(tasksDir)) {
    const files = fs.readdirSync(tasksDir);
    for (const file of files) {
      if (!file.endsWith(".json") || file === ".lock") continue;
      const task = safeReadJSON(path.join(tasksDir, file));
      if (task) cacheTask(teamName, task);
    }
  }

  // Return from cache (survives file deletion)
  return getCachedTasks(teamName);
}

function getTeamMessages(teamName) {
  const inboxDir = path.join(TEAMS_DIR, teamName, "inboxes");
  if (!dirExists(inboxDir)) return [];

  const files = fs.readdirSync(inboxDir);
  const allMessages = [];

  for (const file of files) {
    if (!file.endsWith(".json")) continue;

    const recipient = file.replace(/\.json$/, "");
    const messages = safeReadJSON(path.join(inboxDir, file));
    if (Array.isArray(messages)) {
      for (const msg of messages) {
        const parsed = parseMessageContent(msg);
        allMessages.push({
          ...msg,
          sender: msg.from || "?",
          recipient,
          content: parsed.content,
          type: parsed.type,
          raw: parsed.raw,
        });
      }
    }
  }

  allMessages.sort((a, b) => {
    const tsA = a.timestamp || 0;
    const tsB = b.timestamp || 0;
    return tsB - tsA;
  });

  return allMessages.slice(0, 20);
}

function getFullState() {
  const teams = getTeams();
  const history = getHistoryList();

  return {
    teams: teams.map((team) => ({
      ...team,
      tasks: getTeamTasks(team.name),
      messages: getTeamMessages(team.name),
    })),
    history,
  };
}

function autoPopulateArchiveTasks(archiveDir) {
  const basename = path.basename(archiveDir);
  const lastDash = basename.lastIndexOf("-");
  if (lastDash === -1) return;
  const teamName = basename.substring(0, lastDash);

  const tasksDir = path.join(archiveDir, "tasks");
  // Check if tasks dir is empty or doesn't exist
  let hasTaskFiles = false;
  if (dirExists(tasksDir)) {
    hasTaskFiles = fs.readdirSync(tasksDir).some((f) => f.endsWith(".json"));
  }
  if (hasTaskFiles) return; // Already has tasks, don't overwrite

  const tasks = getCachedTasks(teamName);
  if (tasks.length === 0) return;

  fs.mkdirSync(tasksDir, { recursive: true });
  for (const task of tasks) {
    fs.writeFileSync(
      path.join(tasksDir, `${task.id}.json`),
      JSON.stringify(task, null, 2),
    );
  }

  // Update meta.json
  const metaPath = path.join(archiveDir, "meta.json");
  const meta = safeReadJSON(metaPath) || {};
  meta.taskCount = tasks.length;
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

  console.log(`Auto-populated ${tasks.length} tasks for archive ${basename}`);
}

// --- Express + HTTP Server ---

const app = express();
const server = http.createServer(app);

app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header(
    "Access-Control-Allow-Headers",
    "Origin, X-Requested-With, Content-Type, Accept",
  );
  next();
});

app.use(express.static(path.join(__dirname, "public")));

app.get("/api/state", (req, res) => {
  res.json(getFullState());
});

// Dump cached tasks into an archive directory (called after file-based archive)
app.post("/api/archive-tasks/:archiveId", (req, res) => {
  const { archiveId } = req.params;
  const archiveDir = path.join(HISTORY_DIR, archiveId, "tasks");

  if (!dirExists(path.join(HISTORY_DIR, archiveId))) {
    return res.status(404).json({ error: "Archive not found" });
  }

  // Extract team name from archiveId (e.g. "e2e-test-1771140862" → "e2e-test")
  const lastDash = archiveId.lastIndexOf("-");
  const teamName =
    lastDash !== -1 ? archiveId.substring(0, lastDash) : archiveId;

  const tasks = getCachedTasks(teamName);
  if (tasks.length === 0) {
    return res.json({ success: true, taskCount: 0 });
  }

  fs.mkdirSync(archiveDir, { recursive: true });
  for (const task of tasks) {
    fs.writeFileSync(
      path.join(archiveDir, `${task.id}.json`),
      JSON.stringify(task, null, 2),
    );
  }

  // Update meta.json taskCount
  const metaPath = path.join(HISTORY_DIR, archiveId, "meta.json");
  const meta = safeReadJSON(metaPath) || {};
  meta.taskCount = tasks.length;
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

  res.json({ success: true, taskCount: tasks.length });
});

// History API endpoints
app.get("/api/history", (req, res) => {
  const history = getHistoryList();
  res.json({ history });
});

app.get("/api/history/:teamId", (req, res) => {
  const { teamId } = req.params;
  const detail = getHistoryDetail(teamId);
  if (!detail) {
    return res.status(404).json({ error: "History not found" });
  }
  res.json(detail);
});

// --- WebSocket Server ---

const wss = new WebSocketServer({ server });

function broadcast(msg) {
  const payload = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(payload);
    }
  }
}

wss.on("connection", (ws) => {
  ws.send(JSON.stringify({ type: "init", data: getFullState() }));
});

// --- File Watchers ---

const debounceTimers = new Map();

function debouncedBroadcast(teamName) {
  if (debounceTimers.has(teamName)) {
    clearTimeout(debounceTimers.get(teamName));
  }

  debounceTimers.set(
    teamName,
    setTimeout(() => {
      debounceTimers.delete(teamName);
      broadcast({ type: "state:update", data: getFullState() });
    }, 300),
  );
}

function teamNameFromPath(filePath) {
  const relative = filePath.startsWith(TASKS_DIR)
    ? path.relative(TASKS_DIR, filePath)
    : filePath.startsWith(TEAMS_DIR)
      ? path.relative(TEAMS_DIR, filePath)
      : null;

  if (!relative) return null;

  const firstSegment = relative.split(path.sep)[0];
  return firstSegment || null;
}

function onFileChange(filePath) {
  const teamName = teamNameFromPath(filePath);
  if (teamName) {
    // Real-time task caching: immediately read and cache any task file change
    if (filePath.startsWith(TASKS_DIR) && filePath.endsWith(".json")) {
      const task = safeReadJSON(filePath);
      if (task) cacheTask(teamName, task);
    }
    debouncedBroadcast(teamName);
  }
}

function onHistoryChange() {
  // Broadcast full state update when history changes
  debouncedBroadcast("__history__");
}

const watchPaths = [TEAMS_DIR, TASKS_DIR].filter(dirExists);

if (watchPaths.length > 0) {
  const watcher = chokidar.watch(watchPaths, {
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: {
      stabilityThreshold: 200,
      pollInterval: 100,
    },
  });

  watcher.on("add", onFileChange);
  watcher.on("change", onFileChange);
  watcher.on("unlink", onFileChange);
  watcher.on("unlinkDir", onFileChange);
}

// Watch team-archives for history updates
if (dirExists(HISTORY_DIR)) {
  const historyWatcher = chokidar.watch(HISTORY_DIR, {
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: {
      stabilityThreshold: 200,
      pollInterval: 100,
    },
  });

  historyWatcher.on("add", (filePath) => {
    onHistoryChange();
    // When meta.json is created, it means archive is complete — auto-populate tasks
    if (path.basename(filePath) === "meta.json") {
      const archiveDir = path.dirname(filePath);
      const relative = path.relative(HISTORY_DIR, archiveDir);
      if (
        relative &&
        !relative.includes(path.sep) &&
        !relative.startsWith(".")
      ) {
        setTimeout(() => autoPopulateArchiveTasks(archiveDir), 1000);
      }
    }
  });
  historyWatcher.on("change", onHistoryChange);
  historyWatcher.on("unlink", onHistoryChange);
  historyWatcher.on("unlinkDir", onHistoryChange);
}

// --- Start ---

server.listen(PORT, () => {
  console.log(`Agent Teams Monitor running on http://localhost:${PORT}`);
});
