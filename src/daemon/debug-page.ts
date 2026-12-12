/**
 * Self-contained web debug view served at GET /debug.
 *
 * The HTML itself reveals nothing about the node. It asks the operator for an
 * admin token, sends it in the Authorization header (never a cookie), and polls
 * /v1/debug/events for live server state, tasks, and request logs.
 */
export const DEBUG_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agentd debug</title>
<style>
  :root {
    --bg: #0d1117;
    --panel: #161b22;
    --panel-2: #1c222b;
    --border: #30363d;
    --text: #e6edf3;
    --muted: #8b949e;
    --accent: #58a6ff;
    --ok: #3fb950;
    --warn: #d29922;
    --err: #f85149;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    font-size: 14px;
    line-height: 1.45;
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    padding: 12px 16px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    position: sticky;
    top: 0;
    z-index: 10;
  }
  h1 {
    margin: 0;
    font-size: 16px;
    font-family: var(--mono);
    letter-spacing: 0.02em;
  }
  .status-dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--muted);
    display: inline-block;
  }
  .status-dot.live { background: var(--ok); }
  .status-dot.error { background: var(--err); }
  .auth-form {
    display: flex;
    gap: 8px;
    align-items: center;
    margin-left: auto;
    flex-wrap: wrap;
  }
  input, select, button {
    font: inherit;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 10px;
  }
  input[type="password"], input[type="search"] { font-family: var(--mono); font-size: 13px; }
  button {
    cursor: pointer;
    background: var(--panel-2);
  }
  button:hover { border-color: var(--accent); }
  button.primary { background: #1f6feb; border-color: #388bfd; }
  button.danger:hover { border-color: var(--err); color: var(--err); }
  button:disabled { opacity: 0.5; cursor: default; }
  .meta-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 16px;
    padding: 8px 16px;
    background: var(--panel-2);
    border-bottom: 1px solid var(--border);
    font-family: var(--mono);
    font-size: 12px;
    color: var(--muted);
  }
  .meta-bar strong { color: var(--text); font-weight: 600; }
  .error-banner {
    display: none;
    padding: 10px 16px;
    background: rgba(248, 81, 73, 0.14);
    border-bottom: 1px solid var(--err);
    color: #ffb4ae;
    font-family: var(--mono);
    font-size: 13px;
  }
  main {
    display: grid;
    grid-template-columns: 360px 1fr;
    gap: 16px;
    padding: 16px;
    max-width: 1600px;
    margin: 0 auto;
  }
  @media (max-width: 980px) {
    main { grid-template-columns: 1fr; }
  }
  section {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 12px;
    background: var(--panel-2);
    border-bottom: 1px solid var(--border);
    font-weight: 600;
    font-size: 13px;
    flex-wrap: wrap;
  }
  .toolbar {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
  }
  .list {
    overflow-y: auto;
    max-height: calc(100vh - 210px);
  }
  .empty {
    padding: 24px 16px;
    color: var(--muted);
    text-align: center;
    font-family: var(--mono);
    font-size: 13px;
  }
  .task-item {
    padding: 10px 12px;
    border-bottom: 1px solid var(--border);
    cursor: pointer;
  }
  .task-item:hover, .task-item.selected { background: rgba(88, 166, 255, 0.08); }
  .task-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 4px;
  }
  .task-cmd {
    font-family: var(--mono);
    font-size: 12px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .task-meta {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--muted);
  }
  .task-detail {
    display: none;
    border-top: 1px solid var(--border);
    padding: 10px 12px;
    background: var(--bg);
  }
  .task-detail.open { display: block; }
  .event-item {
    border-bottom: 1px solid var(--border);
  }
  .event-summary {
    display: grid;
    grid-template-columns: 78px 54px 1fr auto auto;
    gap: 8px;
    align-items: center;
    padding: 8px 12px;
    cursor: pointer;
    font-family: var(--mono);
    font-size: 12px;
  }
  .event-summary:hover { background: rgba(255, 255, 255, 0.03); }
  .event-body {
    display: none;
    padding: 10px 12px 12px;
    background: var(--bg);
    border-top: 1px dashed var(--border);
  }
  .event-item.open .event-body { display: block; }
  .badge {
    display: inline-block;
    padding: 1px 6px;
    border-radius: 4px;
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 600;
    text-align: center;
  }
  .b-ok { background: rgba(63, 185, 80, 0.16); color: var(--ok); }
  .b-warn { background: rgba(210, 153, 34, 0.18); color: var(--warn); }
  .b-err { background: rgba(248, 81, 73, 0.18); color: var(--err); }
  .b-run { background: rgba(88, 166, 255, 0.18); color: var(--accent); }
  .b-muted { background: rgba(139, 148, 158, 0.18); color: var(--muted); }
  .caller { color: var(--muted); font-size: 11px; }
  .dur { color: var(--muted); font-size: 11px; text-align: right; min-width: 52px; }
  .action-text {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  pre {
    margin: 6px 0 0;
    padding: 8px 10px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 6px;
    font-family: var(--mono);
    font-size: 12px;
    overflow-x: auto;
    max-height: 360px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .label {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--muted);
    margin-top: 8px;
  }
  .label:first-child { margin-top: 0; }
</style>
</head>
<body>
<header>
  <span id="dot" class="status-dot"></span>
  <h1>agentd /debug</h1>
  <form id="authForm" class="auth-form">
    <input id="tokenInput" type="password" placeholder="admin bearer token" autocomplete="off" size="34">
    <button id="connectBtn" class="primary" type="submit">Connect</button>
    <button id="forgetBtn" type="button" disabled>Forget</button>
    <button id="pauseBtn" type="button" disabled>Pause</button>
    <button id="clearBtn" type="button" class="danger" disabled>Clear</button>
  </form>
</header>
<div id="errorBanner" class="error-banner"></div>
<div id="metaBar" class="meta-bar">
  <span>status: <strong id="mStatus">disconnected</strong></span>
  <span>node: <strong id="mNode">-</strong></span>
  <span>version: <strong id="mVersion">-</strong></span>
  <span>platform: <strong id="mPlatform">-</strong></span>
  <span>cwd: <strong id="mCwd">-</strong></span>
  <span>uptime: <strong id="mUptime">-</strong></span>
</div>
<main>
  <section>
    <div class="section-head">
      <span>Tasks (<span id="taskCount">0</span>)</span>
      <button id="closeTaskBtn" type="button" style="display:none;padding:2px 8px;font-size:12px;">Close output</button>
    </div>
    <div id="taskList" class="list"><div class="empty">Connect with an admin token to inspect tasks.</div></div>
    <div id="taskDetail" class="task-detail">
      <div class="label" id="taskDetailHead"></div>
      <div class="label">stdout</div>
      <pre id="taskStdout"></pre>
      <div class="label">stderr</div>
      <pre id="taskStderr"></pre>
    </div>
  </section>
  <section>
    <div class="section-head">
      <span>Activity log (<span id="eventCount">0</span>)</span>
      <div class="toolbar">
        <select id="kindFilter">
          <option value="all">all kinds</option>
          <option value="tool">tools</option>
          <option value="task">tasks</option>
          <option value="agent">agents</option>
          <option value="auth">auth</option>
          <option value="info">info</option>
          <option value="errors">errors (4xx/5xx)</option>
        </select>
        <input id="searchInput" type="search" placeholder="filter..." size="18">
      </div>
    </div>
    <div id="eventList" class="list"><div class="empty">Connect with an admin token to view live requests.</div></div>
  </section>
</main>
<script>
(() => {
  const MAX_UI_EVENTS = 500;
  const TOKEN_STORAGE_KEY = "agentd_debug_token";
  let token = "";
  let paused = false;
  let timer = null;
  let latestId = 0;
  let events = [];
  let tasks = [];
  let selectedTaskId = null;
  const openEventIds = new Set();

  const $ = (id) => document.getElementById(id);
  const dot = $("dot");
  const errorBanner = $("errorBanner");
  const tokenInput = $("tokenInput");
  const forgetBtn = $("forgetBtn");
  const pauseBtn = $("pauseBtn");
  const clearBtn = $("clearBtn");

  function loadSavedToken() {
    try {
      return localStorage.getItem(TOKEN_STORAGE_KEY) || "";
    } catch {
      return "";
    }
  }

  function saveToken(val) {
    try {
      if (val) localStorage.setItem(TOKEN_STORAGE_KEY, val);
      else localStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // Ignore storage errors (e.g. private browsing restrictions).
    }
  }
  const kindFilter = $("kindFilter");
  const searchInput = $("searchInput");
  const eventList = $("eventList");
  const taskList = $("taskList");
  const taskDetail = $("taskDetail");
  const closeTaskBtn = $("closeTaskBtn");

  function setError(msg) {
    if (!msg) {
      errorBanner.style.display = "none";
      errorBanner.textContent = "";
      return;
    }
    errorBanner.style.display = "block";
    errorBanner.textContent = msg;
  }

  function fmtTime(ts) {
    const d = new Date(ts);
    return d.toTimeString().slice(0, 8);
  }

  function fmtUptime(ms) {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return h + "h " + m + "m " + rem + "s";
    if (m > 0) return m + "m " + rem + "s";
    return rem + "s";
  }

  function statusClass(code) {
    if (code >= 500) return "b-err";
    if (code >= 400) return "b-warn";
    return "b-ok";
  }

  function taskClass(state, exitCode) {
    if (state === "running") return "b-run";
    if (state === "exited" && exitCode === 0) return "b-ok";
    if (state === "timed_out" || state === "killed") return "b-warn";
    return "b-err";
  }

  async function api(path, method = "GET") {
    const res = await fetch(path, {
      method,
      headers: { Authorization: "Bearer " + token },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message || ("HTTP " + res.status);
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function renderTasks() {
    $("taskCount").textContent = String(tasks.length);
    taskList.textContent = "";
    if (tasks.length === 0) {
      const div = document.createElement("div");
      div.className = "empty";
      div.textContent = "No tasks yet.";
      taskList.appendChild(div);
      return;
    }
    for (const t of tasks) {
      const item = document.createElement("div");
      item.className = "task-item" + (t.id === selectedTaskId ? " selected" : "");
      item.onclick = () => selectTask(t.id);

      const row = document.createElement("div");
      row.className = "task-row";

      const badge = document.createElement("span");
      badge.className = "badge " + taskClass(t.state, t.exitCode);
      badge.textContent = t.state === "exited" ? ("exit " + t.exitCode) : t.state;

      const time = document.createElement("span");
      time.className = "task-meta";
      const dur = ((t.endedAt ?? Date.now()) - t.startedAt);
      time.textContent = fmtTime(t.startedAt) + " · " + dur + "ms";

      row.appendChild(badge);
      row.appendChild(time);

      const cmd = document.createElement("div");
      cmd.className = "task-cmd";
      cmd.title = t.command;
      cmd.textContent = t.command;

      const meta = document.createElement("div");
      meta.className = "task-meta";
      meta.textContent = t.id;

      item.appendChild(row);
      item.appendChild(cmd);
      item.appendChild(meta);
      taskList.appendChild(item);
    }
  }

  async function selectTask(id) {
    selectedTaskId = id;
    closeTaskBtn.style.display = "inline-block";
    taskDetail.classList.add("open");
    renderTasks();
    await refreshSelectedTask();
  }

  async function refreshSelectedTask() {
    if (!selectedTaskId || !token) return;
    try {
      const snap = await api("/v1/tasks/" + encodeURIComponent(selectedTaskId));
      $("taskDetailHead").textContent = snap.id + " · " + snap.state + " · cwd: " + snap.cwd;
      $("taskStdout").textContent = snap.stdout || "(empty)";
      $("taskStderr").textContent = snap.stderr || "(empty)";
    } catch (err) {
      $("taskDetailHead").textContent = "Task unavailable: " + err.message;
    }
  }

  function matchesFilter(ev) {
    const kind = kindFilter.value;
    if (kind === "errors" && ev.status < 400) return false;
    if (kind !== "all" && kind !== "errors" && ev.kind !== kind) return false;
    const q = searchInput.value.trim().toLowerCase();
    if (!q) return true;
    const hay = [
      ev.method,
      ev.path,
      ev.action,
      ev.address,
      ev.caller ? ev.caller.name : "",
      ev.request ? JSON.stringify(ev.request) : "",
      ev.response ? JSON.stringify(ev.response) : "",
    ].join(" ").toLowerCase();
    return hay.includes(q);
  }

  function renderEvents() {
    const visible = events.filter(matchesFilter).reverse();
    $("eventCount").textContent = String(visible.length);
    eventList.textContent = "";
    if (visible.length === 0) {
      const div = document.createElement("div");
      div.className = "empty";
      div.textContent = events.length === 0 ? "No requests recorded yet." : "No matching events.";
      eventList.appendChild(div);
      return;
    }
    for (const ev of visible) {
      const item = document.createElement("div");
      item.className = "event-item" + (openEventIds.has(ev.id) ? " open" : "");

      const summary = document.createElement("div");
      summary.className = "event-summary";
      summary.onclick = () => {
        if (openEventIds.has(ev.id)) {
          openEventIds.delete(ev.id);
          item.classList.remove("open");
        } else {
          openEventIds.add(ev.id);
          item.classList.add("open");
        }
      };

      const t = document.createElement("span");
      t.className = "caller";
      t.textContent = fmtTime(ev.timestamp);

      const st = document.createElement("span");
      st.className = "badge " + statusClass(ev.status);
      st.textContent = String(ev.status);

      const act = document.createElement("span");
      act.className = "action-text";
      act.textContent = ev.method + " " + ev.action + "  (" + ev.path + ")";

      const who = document.createElement("span");
      who.className = "caller";
      who.textContent = ev.caller ? (ev.caller.name + " [" + ev.caller.scope + "]") : ("anon @ " + ev.address);

      const dur = document.createElement("span");
      dur.className = "dur";
      dur.textContent = ev.durationMs + "ms";

      summary.appendChild(t);
      summary.appendChild(st);
      summary.appendChild(act);
      summary.appendChild(who);
      summary.appendChild(dur);

      const body = document.createElement("div");
      body.className = "event-body";

      const meta = document.createElement("div");
      meta.className = "label";
      meta.textContent = "#" + ev.id + " · " + new Date(ev.timestamp).toISOString() + " · client " + ev.address;
      body.appendChild(meta);

      if (ev.request !== undefined) {
        const rl = document.createElement("div");
        rl.className = "label";
        rl.textContent = "request";
        const rp = document.createElement("pre");
        rp.textContent = JSON.stringify(ev.request, null, 2);
        body.appendChild(rl);
        body.appendChild(rp);
      }

      if (ev.response !== undefined) {
        const sl = document.createElement("div");
        sl.className = "label";
        sl.textContent = "response";
        const sp = document.createElement("pre");
        sp.textContent = JSON.stringify(ev.response, null, 2);
        body.appendChild(sl);
        body.appendChild(sp);
      }

      item.appendChild(summary);
      item.appendChild(body);
      eventList.appendChild(item);
    }
  }

  async function poll() {
    if (!token || paused) return;
    try {
      const data = await api("/v1/debug/events?after=" + latestId);
      setError("");
      dot.className = "status-dot live";
      $("mStatus").textContent = "live";
      $("mNode").textContent = data.node.name;
      $("mVersion").textContent = data.node.version;
      $("mPlatform").textContent = data.node.platform + "/" + data.node.arch;
      $("mCwd").textContent = data.node.cwd;
      $("mUptime").textContent = fmtUptime(data.node.uptimeMs);
      tasks = data.tasks || [];
      renderTasks();
      if (selectedTaskId) await refreshSelectedTask();
      if (Array.isArray(data.events) && data.events.length > 0) {
        events.push(...data.events);
        if (events.length > MAX_UI_EVENTS) events = events.slice(events.length - MAX_UI_EVENTS);
        latestId = data.latestId;
        renderEvents();
      } else if (latestId === 0) {
        latestId = data.latestId || 0;
        renderEvents();
      }
    } catch (err) {
      dot.className = "status-dot error";
      $("mStatus").textContent = "error";
      setError(err.message);
      if (err.status === 401 || err.status === 403) {
        saveToken("");
        stopPolling();
      }
    }
  }

  function stopPolling() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function startPolling() {
    stopPolling();
    poll();
    timer = setInterval(poll, 2000);
  }

  function connectWithToken(val) {
    token = val;
    saveToken(val);
    paused = false;
    latestId = 0;
    events = [];
    openEventIds.clear();
    forgetBtn.disabled = false;
    pauseBtn.disabled = false;
    pauseBtn.textContent = "Pause";
    clearBtn.disabled = false;
    startPolling();
  }

  $("authForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const val = tokenInput.value.trim();
    if (!val) return;
    connectWithToken(val);
  });

  forgetBtn.addEventListener("click", () => {
    stopPolling();
    token = "";
    tokenInput.value = "";
    saveToken("");
    paused = false;
    latestId = 0;
    events = [];
    tasks = [];
    selectedTaskId = null;
    openEventIds.clear();
    dot.className = "status-dot";
    $("mStatus").textContent = "disconnected";
    setError("");
    forgetBtn.disabled = true;
    pauseBtn.disabled = true;
    pauseBtn.textContent = "Pause";
    clearBtn.disabled = true;
    closeTaskBtn.style.display = "none";
    taskDetail.classList.remove("open");
    renderTasks();
    renderEvents();
  });

  pauseBtn.addEventListener("click", () => {
    paused = !paused;
    pauseBtn.textContent = paused ? "Resume" : "Pause";
    $("mStatus").textContent = paused ? "paused" : "live";
    if (!paused) poll();
  });

  clearBtn.addEventListener("click", async () => {
    if (!token) return;
    try {
      await api("/v1/debug/events", "DELETE");
      events = [];
      openEventIds.clear();
      renderEvents();
    } catch (err) {
      setError(err.message);
    }
  });

  closeTaskBtn.addEventListener("click", () => {
    selectedTaskId = null;
    closeTaskBtn.style.display = "none";
    taskDetail.classList.remove("open");
    renderTasks();
  });

  kindFilter.addEventListener("change", renderEvents);
  searchInput.addEventListener("input", renderEvents);

  const saved = loadSavedToken();
  if (saved) {
    tokenInput.value = saved;
    connectWithToken(saved);
  }
})();
</script>
</body>
</html>
`;
