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
    --bg: #000000;
    --panel: #0a0a0a;
    --panel-2: #141414;
    --border: #333333;
    --text: #d0d0d0;
    --muted: #808080;
    --accent: #5fd7ff;
    --ok: #5fff87;
    --warn: #ffd75f;
    --err: #ff5f5f;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace;
    --sans: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--mono);
    font-size: 13px;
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
  h1::before { content: "$ "; color: var(--ok); }
  h1::after {
    content: "";
    display: inline-block;
    width: 0.6em;
    height: 1em;
    margin-left: 0.3em;
    vertical-align: text-bottom;
    background: var(--ok);
    animation: cursorBlink 1.1s steps(1) infinite;
  }
  @keyframes cursorBlink { 50% { opacity: 0; } }
  @media (prefers-reduced-motion: reduce) { h1::after { animation: none; } }
  ::selection { background: var(--ok); color: var(--bg); }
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
    border-radius: 0;
    padding: 6px 10px;
  }
  input[type="password"], input[type="search"] { font-family: var(--mono); font-size: 13px; }
  button {
    cursor: pointer;
    background: var(--panel-2);
  }
  button:hover { border-color: var(--accent); }
  button.primary { background: #005f87; border-color: #00afd7; }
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
    background: rgba(255, 95, 95, 0.14);
    border-bottom: 1px solid var(--err);
    color: #ffafaf;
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
    border-radius: 0;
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
  .task-item:hover, .task-item.selected { background: rgba(95, 215, 255, 0.08); }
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
    border-radius: 0;
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 600;
    text-align: center;
  }
  .b-ok { background: rgba(95, 255, 135, 0.16); color: var(--ok); }
  .b-warn { background: rgba(255, 215, 95, 0.18); color: var(--warn); }
  .b-err { background: rgba(255, 95, 95, 0.18); color: var(--err); }
  .b-run { background: rgba(95, 215, 255, 0.18); color: var(--accent); }
  .b-muted { background: rgba(128, 128, 128, 0.18); color: var(--muted); }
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
    border-radius: 0;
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
  section.topology {
    grid-column: 1 / -1;
  }
  .topo-wrap {
    position: relative;
    background: var(--bg);
    min-height: 84px;
    overflow-x: auto;
  }
  #topoSvg {
    display: block;
    width: 100%;
    min-width: 680px;
    height: auto;
  }
  .topo-legend {
    display: flex;
    gap: 12px;
    align-items: center;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--muted);
    font-weight: 400;
  }
  .legend-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .legend-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    display: inline-block;
  }
  .topo-node { cursor: pointer; }
  .topo-node:hover .node-box { stroke: var(--accent); }
  .topo-node.selected .node-box { stroke: var(--accent); stroke-width: 2.2; }
  .node-title {
    fill: var(--text);
    font-family: var(--mono);
    font-size: 12px;
    font-weight: 600;
  }
  .node-sub {
    fill: var(--muted);
    font-family: var(--mono);
    font-size: 10px;
  }
  .edge-active {
    stroke-dasharray: 6 6;
    animation: flowDash 1.2s linear infinite;
  }
  @keyframes flowDash {
    from { stroke-dashoffset: 24; }
    to { stroke-dashoffset: 0; }
  }
  @keyframes ringPulse {
    0% { opacity: 0.7; transform: scale(1); }
    100% { opacity: 0; transform: scale(1.18); }
  }
  .filter-chip {
    display: none;
    align-items: center;
    gap: 6px;
    padding: 2px 8px;
    border-radius: 0;
    background: rgba(95, 215, 255, 0.16);
    border: 1px solid var(--accent);
    color: var(--accent);
    font-family: var(--mono);
    font-size: 11px;
    cursor: pointer;
  }
  .filter-chip.visible { display: inline-flex; }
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
  <section class="topology">
    <div class="section-head">
      <span>Network &amp; Communication (<span id="clientCount">0</span> connected)</span>
      <div class="topo-legend">
        <span class="legend-item"><span class="legend-dot" style="background:var(--ok)"></span>active (&lt;30s)</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--accent)"></span>running</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--warn)"></span>4xx</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--err)"></span>5xx</span>
        <button id="clearClientFilterBtn" type="button" class="filter-chip"></button>
      </div>
    </div>
    <div id="topoWrap" class="topo-wrap">
      <div id="topoEmpty" class="empty">Connect with an admin token to see connected computers and live traffic.</div>
      <svg id="topoSvg" style="display:none" viewBox="0 0 960 260" preserveAspectRatio="xMidYMid meet"></svg>
    </div>
  </section>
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
  let nodeInfo = null;
  let events = [];
  let tasks = [];
  let selectedTaskId = null;
  let selectedClientKey = null;
  const openEventIds = new Set();

  const $ = (id) => document.getElementById(id);
  const dot = $("dot");
  const errorBanner = $("errorBanner");
  const tokenInput = $("tokenInput");
  const forgetBtn = $("forgetBtn");
  const pauseBtn = $("pauseBtn");
  const clearBtn = $("clearBtn");
  const topoSvg = $("topoSvg");
  const topoEmpty = $("topoEmpty");
  const clearClientFilterBtn = $("clearClientFilterBtn");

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

  function clientKeyFor(ev) {
    // All unauthenticated traffic (mostly scanners) shares one node; the activity log keeps each address.
    return ev.caller ? ("caller:" + ev.caller.name) : "anon";
  }

  function fmtAgo(ts) {
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 5) return "just now";
    if (sec < 60) return sec + "s ago";
    const min = Math.floor(sec / 60);
    if (min < 60) return min + "m ago";
    return Math.floor(min / 60) + "h ago";
  }

  function matchesFilter(ev) {
    if (selectedClientKey && clientKeyFor(ev) !== selectedClientKey) return false;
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

  const SVG_NS = "http://www.w3.org/2000/svg";

  function svgEl(tag, attrs = {}, text) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function truncateLabel(text, max) {
    return text.length > max ? text.slice(0, max - 1) + "…" : text;
  }

  function updateClientFilterChip() {
    if (!selectedClientKey) {
      clearClientFilterBtn.classList.remove("visible");
      clearClientFilterBtn.textContent = "";
      return;
    }
    const label = selectedClientKey.startsWith("caller:") ? selectedClientKey.slice(7) : "anon (all unauthenticated)";
    clearClientFilterBtn.textContent = "client: " + label + " ×";
    clearClientFilterBtn.classList.add("visible");
  }

  function renderTopology(freshEvents = []) {
    if (!nodeInfo) {
      $("clientCount").textContent = "0";
      topoSvg.style.display = "none";
      topoEmpty.style.display = "block";
      return;
    }

    const now = Date.now();
    const freshKeys = new Set(freshEvents.map(clientKeyFor));
    const clientMap = new Map();
    for (const ev of events) {
      const key = clientKeyFor(ev);
      let entry = clientMap.get(key);
      if (!entry) {
        entry = {
          key,
          name: ev.caller ? ev.caller.name : "anon",
          scope: ev.caller ? ev.caller.scope : "unauth",
          addresses: new Set(),
          count: 0,
          errors: 0,
          lastAt: 0,
          lastAction: "",
          lastStatus: 200,
          lastKind: ev.kind,
        };
        clientMap.set(key, entry);
      }
      entry.addresses.add(ev.address);
      entry.count += 1;
      if (ev.status >= 400) entry.errors += 1;
      if (ev.timestamp >= entry.lastAt) {
        entry.lastAt = ev.timestamp;
        entry.lastAction = ev.action;
        entry.lastStatus = ev.status;
        entry.lastKind = ev.kind;
      }
    }

    const clients = [...clientMap.values()].sort((a, b) => b.lastAt - a.lastAt);
    $("clientCount").textContent = String(clients.length);

    // Show running tasks and up to 4 most recent tasks on the right side.
    const runningTasks = tasks.filter((t) => t.state === "running");
    const recentTasks = tasks.filter((t) => t.state !== "running").slice(0, Math.max(0, 5 - runningTasks.length));
    const shownTasks = [...runningTasks, ...recentTasks].slice(0, 5);

    // Show at most MAX_CLIENT_ROWS callers, most recent first, always keeping the selected one.
    const MAX_CLIENT_ROWS = 5;
    let shownClients = clients.slice(0, MAX_CLIENT_ROWS);
    const selectedClient = clients.find((c) => c.key === selectedClientKey);
    if (selectedClient && !shownClients.includes(selectedClient)) {
      shownClients = [...shownClients.slice(0, MAX_CLIENT_ROWS - 1), selectedClient];
    }
    const hiddenClients = clients.length - shownClients.length;

    const clientRows = shownClients.length + (hiddenClients > 0 ? 1 : 0);
    const rowCount = Math.max(clientRows, shownTasks.length, 1);
    const rowH = 28;
    const padY = 22;
    const height = Math.max(84, rowCount * rowH + padY * 2);
    const width = 960;
    const centerX = 480;
    const centerY = height / 2;

    topoEmpty.style.display = "none";
    topoSvg.style.display = "block";
    topoSvg.setAttribute("viewBox", "0 0 " + width + " " + height);
    // Never draw larger than 1:1, so a wide window does not make the diagram taller.
    topoSvg.style.maxHeight = height + "px";
    topoSvg.textContent = "";

    const defs = svgEl("defs");
    const markerColors = [
      ["arrow-ok", "#5fff87"],
      ["arrow-run", "#5fd7ff"],
      ["arrow-warn", "#ffd75f"],
      ["arrow-err", "#ff5f5f"],
      ["arrow-muted", "#4e4e4e"],
    ];
    for (const [id, color] of markerColors) {
      const m = svgEl("marker", {
        id,
        viewBox: "0 0 10 10",
        refX: 8,
        refY: 5,
        markerWidth: 6,
        markerHeight: 6,
        orient: "auto-start-reverse",
      });
      m.appendChild(svgEl("path", { d: "M 0 1 L 10 5 L 0 9 z", fill: color }));
      defs.appendChild(m);
    }
    topoSvg.appendChild(defs);

    const edgesLayer = svgEl("g");
    const nodesLayer = svgEl("g");
    const fxLayer = svgEl("g");
    topoSvg.appendChild(edgesLayer);
    topoSvg.appendChild(nodesLayer);
    topoSvg.appendChild(fxLayer);

    // Column headers
    nodesLayer.appendChild(svgEl("text", { x: 24, y: 13, class: "node-sub" }, "CLIENTS / CALLERS"));
    nodesLayer.appendChild(svgEl("text", { x: centerX, y: 13, "text-anchor": "middle", class: "node-sub" }, "THIS NODE"));
    nodesLayer.appendChild(svgEl("text", { x: width - 24, y: 13, "text-anchor": "end", class: "node-sub" }, "AGENTS & TASKS"));

    // Left column: connected clients
    const clientW = 250;
    const clientH = 22;
    const clientX = 24;
    if (clients.length === 0) {
      nodesLayer.appendChild(
        svgEl("text", { x: clientX + clientW / 2, y: centerY + 4, "text-anchor": "middle", class: "node-sub" }, "Waiting for client traffic…"),
      );
    } else {
      const span = clientRows * rowH;
      const startY = (height - span) / 2 + (rowH - clientH) / 2;
      shownClients.forEach((c, idx) => {
        const y = startY + idx * rowH;
        const cy = y + clientH / 2;
        const isActive = now - c.lastAt < 30_000;
        const isErr = c.lastStatus >= 500;
        const isWarn = c.lastStatus >= 400 && c.lastStatus < 500;
        const stroke = isErr ? "#ff5f5f" : isWarn ? "#ffd75f" : isActive ? "#5fff87" : "#4e4e4e";
        const marker = isErr ? "url(#arrow-err)" : isWarn ? "url(#arrow-warn)" : isActive ? "url(#arrow-ok)" : "url(#arrow-muted)";
        const x1 = clientX + clientW;
        const x2 = centerX - 76;
        const midX = (x1 + x2) / 2;
        const pathD = "M " + x1 + " " + cy + " C " + midX + " " + cy + ", " + midX + " " + centerY + ", " + x2 + " " + centerY;
        const strokeWidth = Math.min(3.2, 1.4 + Math.log10(c.count + 1));

        const edge = svgEl("path", {
          d: pathD,
          fill: "none",
          stroke,
          "stroke-width": strokeWidth.toFixed(1),
          "marker-end": marker,
          opacity: isActive ? "0.95" : "0.55",
          class: isActive ? "edge-active" : "",
        });
        edgesLayer.appendChild(edge);

        // Animated packet dot if fresh traffic just arrived for this client
        if (freshKeys.has(c.key)) {
          const pulse = svgEl("circle", { r: 4.5, fill: stroke });
          const anim = svgEl("animateMotion", { dur: "0.9s", repeatCount: "2", path: pathD });
          pulse.appendChild(anim);
          fxLayer.appendChild(pulse);
          // Without this the dot snaps back to the SVG origin once the animation ends.
          setTimeout(() => pulse.remove(), 1800);
        }

        // Client box
        const g = svgEl("g", {
          class: "topo-node" + (selectedClientKey === c.key ? " selected" : ""),
        });
        g.onclick = () => {
          selectedClientKey = selectedClientKey === c.key ? null : c.key;
          updateClientFilterChip();
          renderTopology();
          renderEvents();
        };
        const ips = [...c.addresses].join(", ");
        const ipCount = c.addresses.size;
        g.appendChild(
          svgEl(
            "title",
            {},
            c.name + " [" + c.scope + "]\\n" + ips + "\\nlast: " + c.lastAction + " (" + c.lastStatus + ")\\n" +
              c.count + " requests, " + c.errors + " errors",
          ),
        );
        g.appendChild(
          svgEl("rect", {
            x: clientX,
            y,
            width: clientW,
            height: clientH,
            rx: 0,
            fill: "#0a0a0a",
            stroke: selectedClientKey === c.key ? "#5fd7ff" : stroke,
            "stroke-width": selectedClientKey === c.key ? 2.2 : 1.4,
            class: "node-box",
          }),
        );
        g.appendChild(svgEl("circle", { cx: clientX + 10, cy: y + clientH / 2, r: 3.5, fill: stroke }));
        const title =
          c.key === "anon" ? "anon · " + ipCount + " IP" + (ipCount === 1 ? "" : "s") : c.name + " [" + c.scope + "]";
        g.appendChild(svgEl("text", { x: clientX + 19, y: y + 15, class: "node-title" }, truncateLabel(title, 17)));
        g.appendChild(
          svgEl(
            "text",
            { x: clientX + clientW - 8, y: y + 15, "text-anchor": "end", class: "node-sub" },
            c.count + " req · " + fmtAgo(c.lastAt),
          ),
        );
        nodesLayer.appendChild(g);
      });
      if (hiddenClients > 0) {
        const y = startY + shownClients.length * rowH;
        nodesLayer.appendChild(
          svgEl(
            "text",
            { x: clientX + 19, y: y + 16, class: "node-sub" },
            "+" + hiddenClients + " more caller" + (hiddenClients === 1 ? "" : "s") + " (see activity log)",
          ),
        );
      }
    }

    // Center hub: this node
    const hubW = 140;
    const hubH = 40;
    const hubX = centerX - hubW / 2;
    const hubY = centerY - hubH / 2;
    const hubStroke = runningTasks.length > 0 ? "#5fd7ff" : "#5fff87";
    const hubG = svgEl("g");
    hubG.appendChild(
      svgEl("rect", {
        x: hubX,
        y: hubY,
        width: hubW,
        height: hubH,
        rx: 0,
        fill: "#141414",
        stroke: hubStroke,
        "stroke-width": 2,
      }),
    );
    hubG.appendChild(svgEl("circle", { cx: hubX + 12, cy: hubY + 13, r: 4, fill: hubStroke }));
    hubG.appendChild(
      svgEl("text", { x: hubX + 22, y: hubY + 17, class: "node-title" }, truncateLabel(nodeInfo.name, 14)),
    );
    hubG.appendChild(
      svgEl("title", {}, nodeInfo.name + "\\n" + nodeInfo.platform + "/" + nodeInfo.arch + " · v" + nodeInfo.version),
    );
    hubG.appendChild(
      svgEl(
        "text",
        { x: hubX + 12, y: hubY + 32, class: "node-sub" },
        events.length + " req · " + runningTasks.length + " running",
      ),
    );
    nodesLayer.appendChild(hubG);

    // Right column: agents & tasks
    const taskW = 250;
    const taskH = 22;
    const taskX = width - 24 - taskW;
    if (shownTasks.length === 0) {
      nodesLayer.appendChild(
        svgEl("text", { x: taskX + taskW / 2, y: centerY + 4, "text-anchor": "middle", class: "node-sub" }, "No tasks running"),
      );
    } else {
      const span = shownTasks.length * rowH;
      const startY = (height - span) / 2 + (rowH - taskH) / 2;
      shownTasks.forEach((t, idx) => {
        const y = startY + idx * rowH;
        const ty = y + taskH / 2;
        const isRunning = t.state === "running";
        const isOk = t.state === "exited" && t.exitCode === 0;
        const stroke = isRunning ? "#5fd7ff" : isOk ? "#5fff87" : "#ffd75f";
        const marker = isRunning ? "url(#arrow-run)" : isOk ? "url(#arrow-ok)" : "url(#arrow-warn)";
        const x1 = centerX + hubW / 2 + 2;
        const x2 = taskX - 4;
        const midX = (x1 + x2) / 2;
        const pathD = "M " + x1 + " " + centerY + " C " + midX + " " + centerY + ", " + midX + " " + ty + ", " + x2 + " " + ty;

        edgesLayer.appendChild(
          svgEl("path", {
            d: pathD,
            fill: "none",
            stroke,
            "stroke-width": isRunning ? "2.2" : "1.4",
            "marker-end": marker,
            opacity: isRunning ? "0.95" : "0.5",
            class: isRunning ? "edge-active" : "",
          }),
        );

        const isAgent = t.command.startsWith("agent:");
        const g = svgEl("g", {
          class: "topo-node" + (selectedTaskId === t.id ? " selected" : ""),
        });
        g.onclick = () => selectTask(t.id);
        g.appendChild(
          svgEl("rect", {
            x: taskX,
            y,
            width: taskW,
            height: taskH,
            rx: 0,
            fill: "#0a0a0a",
            stroke,
            "stroke-width": isRunning ? 1.8 : 1.2,
            class: "node-box",
          }),
        );
        g.appendChild(svgEl("title", {}, isAgent ? t.command : "bash: " + t.command));
        g.appendChild(svgEl("circle", { cx: taskX + 10, cy: y + taskH / 2, r: 3.5, fill: stroke }));
        g.appendChild(
          svgEl(
            "text",
            { x: taskX + 19, y: y + 15, class: "node-title" },
            truncateLabel(isAgent ? t.command : "bash: " + t.command, 17),
          ),
        );
        const stateText = t.state === "exited" ? "exit " + t.exitCode : t.state;
        g.appendChild(
          svgEl(
            "text",
            { x: taskX + taskW - 8, y: y + 15, "text-anchor": "end", class: "node-sub" },
            stateText + " · " + fmtAgo(t.startedAt),
          ),
        );
        nodesLayer.appendChild(g);
      });
    }
  }

  async function poll() {
    if (!token || paused) return;
    try {
      const data = await api("/v1/debug/events?after=" + latestId);
      setError("");
      dot.className = "status-dot live";
      $("mStatus").textContent = "live";
      nodeInfo = data.node;
      $("mNode").textContent = data.node.name;
      $("mVersion").textContent = data.node.version;
      $("mPlatform").textContent = data.node.platform + "/" + data.node.arch;
      $("mCwd").textContent = data.node.cwd;
      $("mUptime").textContent = fmtUptime(data.node.uptimeMs);
      tasks = data.tasks || [];
      renderTasks();
      if (selectedTaskId) await refreshSelectedTask();
      const fresh = Array.isArray(data.events) ? data.events : [];
      if (fresh.length > 0) {
        events.push(...fresh);
        if (events.length > MAX_UI_EVENTS) events = events.slice(events.length - MAX_UI_EVENTS);
        latestId = data.latestId;
        renderEvents();
      } else if (latestId === 0) {
        latestId = data.latestId || 0;
        renderEvents();
      }
      renderTopology(fresh);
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
    nodeInfo = null;
    events = [];
    tasks = [];
    selectedTaskId = null;
    selectedClientKey = null;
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
    updateClientFilterChip();
    renderTopology();
    renderTasks();
    renderEvents();
  });

  clearClientFilterBtn.addEventListener("click", () => {
    selectedClientKey = null;
    updateClientFilterChip();
    renderTopology();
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
      selectedClientKey = null;
      openEventIds.clear();
      updateClientFilterChip();
      renderTopology();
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
