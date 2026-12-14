/**
 * Self-contained web debug view served at GET /debug.
 *
 * The HTML itself reveals nothing about the node. It asks the operator for an
 * admin token, sends it in the Authorization header (never a cookie), and polls
 * /v1/debug/events for live server state, tasks, bandwidth, and request logs.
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
    --text: #d0d0d0;
    --muted: #808080;
    --accent: #5fd7ff;
    --ok: #5fff87;
    --warn: #ffd75f;
    --err: #ff5f5f;
  }
  /* A terminal has one font, one size and one weight. Everything inherits them. */
  html {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace;
    font-size: 14px;
    line-height: 1.4;
    background: var(--bg);
    color: var(--text);
  }
  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
    border: 0;
    border-radius: 0;
    font: inherit;
    scrollbar-width: none;
  }
  ::-webkit-scrollbar { display: none; }
  ::selection { background: var(--text); color: var(--bg); }
  body { padding: 0 1ch 1.4em; }
  .line { display: flex; flex-wrap: wrap; column-gap: 2ch; }
  .gap { margin-top: 1.4em; }
  .muted, .c-muted { color: var(--muted); }
  .c-ok { color: var(--ok); }
  .c-warn { color: var(--warn); }
  .c-err { color: var(--err); }
  .c-run { color: var(--accent); }
  header { position: sticky; top: 0; background: var(--bg); z-index: 1; }
  h1::before { content: "$ "; color: var(--ok); }
  h1::after { content: "█"; color: var(--ok); animation: blink 1.1s steps(1) infinite; }
  @keyframes blink { 50% { opacity: 0; } }
  .status-dot { color: var(--muted); }
  .status-dot.live { color: var(--ok); }
  .status-dot.error { color: var(--err); }
  input {
    background: none;
    color: var(--text);
    caret-color: var(--ok);
    outline: none;
  }
  input::placeholder { color: var(--muted); }
  input::-webkit-search-cancel-button { display: none; }
  button {
    background: none;
    color: var(--accent);
    cursor: pointer;
    outline: none;
  }
  button::before { content: "["; }
  button::after { content: "]"; }
  button:hover:not(:disabled), button:focus-visible, .click:focus-visible {
    background: var(--text);
    color: var(--bg);
    outline: none;
  }
  button.on { color: var(--ok); }
  button:disabled { color: var(--muted); cursor: default; }
  .error-banner { display: none; color: var(--err); }
  .click { cursor: pointer; }
  .row { display: grid; column-gap: 1ch; }
  .row > * { white-space: pre; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .row.click:hover, .row.click:hover *, .cell.click:hover, .cell.click:hover * {
    background: var(--text);
    color: var(--bg);
  }
  .task-item { grid-template-columns: 1ch 9ch 8ch 9ch minmax(0, 1fr) auto; }
  .event-summary { grid-template-columns: 1ch 8ch 3ch minmax(0, 1fr) auto 8ch; }
  .right { text-align: right; }
  .topo-row { grid-template-columns: minmax(0, 46ch) 3ch minmax(0, 32ch) 3ch minmax(0, 1fr); }
  .bw-row { grid-template-columns: 4ch 3ch 9ch 18ch minmax(0, max-content); }
  /* A strip that is wider than its cell is cut at its oldest (left) end, not its newest. */
  .spark { display: flex; justify-content: flex-end; }
  .spark > span { flex: none; }
  .cell { display: flex; column-gap: 1ch; }
  .cell > * { white-space: pre; }
  .cell > .grow { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .fresh { animation: blink 0.3s steps(1) 4; }
  .task-detail { display: none; }
  .task-detail.open { display: block; }
  .event-body { display: none; padding-left: 2ch; }
  .event-item.open .event-body { display: block; }
  pre { white-space: pre-wrap; word-break: break-word; }
  @media (max-width: 600px) {
    /* On a narrow screen each strip gets a line to itself. */
    .bw-row { grid-template-columns: 4ch 3ch 9ch minmax(0, 1fr); }
    .spark { grid-column: 1 / -1; }
  }
  @media (prefers-reduced-motion: reduce) {
    h1::after, .fresh { animation: none; }
  }
</style>
</head>
<body>
<header>
  <div class="line">
    <h1>agentd /debug</h1>
  </div>
  <div id="metaBar" class="line">
    <span><span id="dot" class="status-dot">&#9679;</span> <span id="mStatus">disconnected</span></span>
    <span><span class="muted">node</span> <span id="mNode">-</span></span>
    <span><span class="muted">version</span> <span id="mVersion">-</span></span>
    <span><span class="muted">platform</span> <span id="mPlatform">-</span></span>
    <span><span class="muted">cwd</span> <span id="mCwd">-</span></span>
    <span><span class="muted">uptime</span> <span id="mUptime">-</span></span>
  </div>
  <form id="authForm" class="line">
    <span><label for="tokenInput" class="muted">token&gt;</label> <input id="tokenInput" type="password" placeholder="admin bearer token" autocomplete="off" size="34"></span>
    <span>
      <button id="connectBtn" type="submit">connect</button>
      <button id="forgetBtn" type="button" disabled>forget</button>
      <button id="pauseBtn" type="button" disabled>pause</button>
      <button id="clearBtn" type="button" disabled>clear</button>
    </span>
  </form>
  <div id="errorBanner" class="error-banner"></div>
</header>
<main>
  <section class="gap">
    <div class="line">
      <span># network (<span id="clientCount">0</span> connected)</span>
      <span class="muted"><span class="c-ok">&#9679;</span> active &lt;30s <span class="c-run">&#9679;</span> running <span class="c-warn">&#9679;</span> 4xx <span class="c-err">&#9679;</span> 5xx</span>
      <button id="clearClientFilterBtn" type="button" style="display:none"></button>
    </div>
    <div id="topoEmpty" class="muted">(connect with an admin token to see connected computers and live traffic)</div>
    <div id="topoRows" style="display:none"></div>
  </section>
  <section class="gap">
    <div class="line">
      <span># bandwidth</span>
      <span title="average over the last 5 seconds"><span class="muted">now</span> recv <span id="bwRecvNow">-</span> sent <span id="bwSentNow">-</span></span>
      <span><span class="muted">since start</span> recv <span id="bwRecvTotal">-</span> sent <span id="bwSentTotal">-</span></span>
      <span class="muted">(newest on the right; requests from this page are not counted)</span>
    </div>
    <div id="bwEmpty" class="muted">(connect with an admin token to see how much data this node receives and sends)</div>
    <div id="bwRows" style="display:none"></div>
  </section>
  <section class="gap">
    <div class="line">
      <span># tasks (<span id="taskCount">0</span>)</span>
      <button id="moreTasksBtn" type="button" style="display:none"></button>
    </div>
    <div id="taskList"><div class="muted">(connect with an admin token to inspect tasks)</div></div>
    <div id="taskDetail" class="task-detail gap">
      <div class="line">
        <span id="taskDetailHead"></span>
        <button id="closeTaskBtn" type="button">close output</button>
      </div>
      <div class="muted">--- stdout ---</div>
      <pre id="taskStdout"></pre>
      <div class="muted">--- stderr ---</div>
      <pre id="taskStderr"></pre>
    </div>
  </section>
  <section class="gap">
    <div class="line">
      <span># activity (<span id="eventCount">0</span>)</span>
      <span id="kindFilter">
        <button type="button" data-kind="all" class="on">all</button>
        <button type="button" data-kind="tool">tools</button>
        <button type="button" data-kind="task">tasks</button>
        <button type="button" data-kind="agent">agents</button>
        <button type="button" data-kind="auth">auth</button>
        <button type="button" data-kind="info">info</button>
        <button type="button" data-kind="errors">errors</button>
      </span>
      <span><label for="searchInput" class="muted">grep&gt;</label> <input id="searchInput" type="search" placeholder="filter..." size="24"></span>
    </div>
    <div id="eventList"><div class="muted">(connect with an admin token to view live requests)</div></div>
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
  let bandwidth = null;
  let selectedTaskId = null;
  let selectedClientKey = null;
  const openEventIds = new Set();
  const MAX_TASK_ROWS = 8;
  let showAllTasks = false;
  let kindValue = "all";

  const $ = (id) => document.getElementById(id);
  const dot = $("dot");
  const errorBanner = $("errorBanner");
  const tokenInput = $("tokenInput");
  const forgetBtn = $("forgetBtn");
  const pauseBtn = $("pauseBtn");
  const clearBtn = $("clearBtn");
  const topoRows = $("topoRows");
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
  const moreTasksBtn = $("moreTasksBtn");

  function setError(msg) {
    errorBanner.style.display = msg ? "block" : "none";
    errorBanner.textContent = msg ? "error: " + msg : "";
  }

  function el(tag, cls, text, title) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    if (title) node.title = title;
    return node;
  }

  // Rows are plain text, so give the clickable ones keyboard access too.
  function clickable(node, fn) {
    node.classList.add("click");
    node.tabIndex = 0;
    node.setAttribute("role", "button");
    node.onclick = fn;
    node.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        fn();
      }
    };
    return node;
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
    if (code >= 500) return "c-err";
    if (code >= 400) return "c-warn";
    return "c-ok";
  }

  function taskClass(state, exitCode) {
    if (state === "running") return "c-run";
    if (state === "exited" && exitCode === 0) return "c-ok";
    if (state === "timed_out" || state === "killed") return "c-warn";
    return "c-err";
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
      moreTasksBtn.style.display = "none";
      taskList.appendChild(el("div", "muted", "(no tasks yet)"));
      return;
    }
    // Keep the list short so the activity log stays near the top; the selected task is always shown.
    let shown = tasks;
    if (!showAllTasks && tasks.length > MAX_TASK_ROWS) {
      shown = tasks.slice(0, MAX_TASK_ROWS);
      const selected = tasks.find((t) => t.id === selectedTaskId);
      if (selected && !shown.includes(selected)) shown = [...shown.slice(0, MAX_TASK_ROWS - 1), selected];
    }
    if (tasks.length > MAX_TASK_ROWS) {
      moreTasksBtn.style.display = "inline";
      moreTasksBtn.textContent = showAllTasks ? "show fewer" : "show all " + tasks.length;
    } else {
      moreTasksBtn.style.display = "none";
    }
    for (const t of shown) {
      const item = clickable(el("div", "row task-item"), () => selectTask(t.id));
      const dur = (t.endedAt ?? Date.now()) - t.startedAt;
      item.appendChild(el("span", "c-run", t.id === selectedTaskId ? ">" : " "));
      item.appendChild(el("span", taskClass(t.state, t.exitCode), t.state === "exited" ? "exit " + t.exitCode : t.state));
      item.appendChild(el("span", "muted", fmtTime(t.startedAt)));
      item.appendChild(el("span", "muted right", dur + "ms"));
      item.appendChild(el("span", "", t.command, t.command));
      item.appendChild(el("span", "muted", t.id));
      taskList.appendChild(item);
    }
  }

  async function selectTask(id) {
    selectedTaskId = id;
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
    const kind = kindValue;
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
      eventList.appendChild(el("div", "muted", events.length === 0 ? "(no requests recorded yet)" : "(no matching events)"));
      return;
    }
    for (const ev of visible) {
      const item = el("div", "event-item" + (openEventIds.has(ev.id) ? " open" : ""));
      const marker = el("span", "muted", openEventIds.has(ev.id) ? "-" : "+");
      const summary = clickable(el("div", "row event-summary"), () => {
        if (openEventIds.has(ev.id)) {
          openEventIds.delete(ev.id);
          item.classList.remove("open");
          marker.textContent = "+";
        } else {
          openEventIds.add(ev.id);
          item.classList.add("open");
          marker.textContent = "-";
        }
      });
      summary.appendChild(marker);
      summary.appendChild(el("span", "muted", fmtTime(ev.timestamp)));
      summary.appendChild(el("span", statusClass(ev.status), String(ev.status)));
      summary.appendChild(el("span", "", ev.method + " " + ev.action + "  (" + ev.path + ")"));
      summary.appendChild(
        el("span", "muted", ev.caller ? ev.caller.name + " [" + ev.caller.scope + "]" : "anon @ " + ev.address),
      );
      summary.appendChild(el("span", "muted right", ev.durationMs + "ms"));

      const body = el("div", "event-body");
      body.appendChild(
        el("div", "muted", "#" + ev.id + " · " + new Date(ev.timestamp).toISOString() + " · client " + ev.address),
      );
      if (ev.request !== undefined) {
        body.appendChild(el("div", "muted", "--- request ---"));
        body.appendChild(el("pre", "", JSON.stringify(ev.request, null, 2)));
      }
      if (ev.response !== undefined) {
        body.appendChild(el("div", "muted", "--- response ---"));
        body.appendChild(el("pre", "", JSON.stringify(ev.response, null, 2)));
      }

      item.appendChild(summary);
      item.appendChild(body);
      eventList.appendChild(item);
    }
  }

  function updateClientFilterChip() {
    if (!selectedClientKey) {
      clearClientFilterBtn.style.display = "none";
      clearClientFilterBtn.textContent = "";
      return;
    }
    const label = selectedClientKey.startsWith("caller:") ? selectedClientKey.slice(7) : "anon (all unauthenticated)";
    clearClientFilterBtn.textContent = "client: " + label + " ×";
    clearClientFilterBtn.style.display = "inline";
  }

  function renderTopology(freshEvents = []) {
    if (!nodeInfo) {
      $("clientCount").textContent = "0";
      topoRows.style.display = "none";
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

    topoEmpty.style.display = "none";
    topoRows.style.display = "block";
    topoRows.textContent = "";

    // One text row per client and task: client --> this node --> task.
    for (let i = 0; i < rowCount; i++) {
      const row = el("div", "row topo-row");

      const c = shownClients[i];
      if (c) {
        const isActive = now - c.lastAt < 30_000;
        const color = c.lastStatus >= 500 ? "c-err" : c.lastStatus >= 400 ? "c-warn" : isActive ? "c-ok" : "c-muted";
        const ipCount = c.addresses.size;
        const cell = clickable(el("span", "cell"), () => {
          selectedClientKey = selectedClientKey === c.key ? null : c.key;
          updateClientFilterChip();
          renderTopology();
          renderEvents();
        });
        cell.title =
          c.name + " [" + c.scope + "]\\n" + [...c.addresses].join(", ") + "\\nlast: " + c.lastAction +
          " (" + c.lastStatus + ")\\n" + c.count + " requests, " + c.errors + " errors";
        cell.appendChild(el("span", "c-run", selectedClientKey === c.key ? ">" : " "));
        cell.appendChild(el("span", color, "●"));
        cell.appendChild(
          el(
            "span",
            "grow",
            c.key === "anon" ? "anon · " + ipCount + " IP" + (ipCount === 1 ? "" : "s") : c.name + " [" + c.scope + "]",
          ),
        );
        cell.appendChild(el("span", "muted", c.count + " req · " + fmtAgo(c.lastAt)));
        row.appendChild(cell);
        row.appendChild(el("span", color + (freshKeys.has(c.key) ? " fresh" : ""), "-->"));
      } else {
        let note = "";
        if (clients.length === 0 && i === 0) note = "  (waiting for client traffic)";
        else if (hiddenClients > 0 && i === shownClients.length) {
          note = "  +" + hiddenClients + " more caller" + (hiddenClients === 1 ? "" : "s") + " (see activity)";
        }
        row.appendChild(el("span", "muted", note));
        row.appendChild(el("span", "", ""));
      }

      if (i === 0) {
        const hub = el("span", "cell");
        hub.title = nodeInfo.name + "\\n" + nodeInfo.platform + "/" + nodeInfo.arch + " · v" + nodeInfo.version;
        hub.appendChild(el("span", runningTasks.length > 0 ? "c-run" : "c-ok", "●"));
        hub.appendChild(el("span", "grow", nodeInfo.name));
        hub.appendChild(el("span", "muted", events.length + " req · " + runningTasks.length + " running"));
        row.appendChild(hub);
      } else {
        row.appendChild(el("span", "", ""));
      }

      const t = shownTasks[i];
      if (t) {
        const isRunning = t.state === "running";
        const color = isRunning ? "c-run" : t.state === "exited" && t.exitCode === 0 ? "c-ok" : "c-warn";
        const label = t.command.startsWith("agent:") ? t.command : "bash: " + t.command;
        row.appendChild(el("span", color, "-->"));
        const cell = clickable(el("span", "cell", undefined, label), () => selectTask(t.id));
        cell.appendChild(el("span", "c-run", selectedTaskId === t.id ? ">" : " "));
        cell.appendChild(el("span", color, "●"));
        cell.appendChild(el("span", "grow", label));
        cell.appendChild(
          el("span", "muted", (t.state === "exited" ? "exit " + t.exitCode : t.state) + " · " + fmtAgo(t.startedAt)),
        );
        row.appendChild(cell);
      } else {
        row.appendChild(el("span", "", ""));
        row.appendChild(el("span", "muted", shownTasks.length === 0 && i === 0 ? "  (no tasks running)" : ""));
      }

      topoRows.appendChild(row);
    }
  }

  function fmtBytes(n) {
    if (n < 1024) return Math.round(n) + " B";
    const units = ["KB", "MB", "GB", "TB"];
    let value = n / 1024;
    let unit = 0;
    // 1023.95 and more would print as "1024.0", so it moves up a unit.
    while (value >= 1023.95 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return value.toFixed(1) + " " + units[unit];
  }

  const SPARK_LEVELS = "▁▂▃▄▅▆▇█";
  const NOW_SECONDS = 5;

  // One character per slot, oldest first: "." where nothing moved, otherwise a bar that is full at the peak.
  function sparkline(values, peak) {
    const strip = el("span");
    let text = "";
    let busy = false;
    const flush = () => {
      if (text) strip.appendChild(el("span", busy ? "" : "muted", text));
      text = "";
    };
    for (const value of values) {
      const moved = value > 0;
      if (moved !== busy) {
        flush();
        busy = moved;
      }
      text += moved ? SPARK_LEVELS[Math.ceil((value / peak) * SPARK_LEVELS.length) - 1] : ".";
    }
    flush();
    const cell = el("span", "spark");
    cell.appendChild(strip);
    return cell;
  }

  function bandwidthRow(label, span, per, values, title) {
    let total = 0;
    let peak = 0;
    for (const value of values) {
      total += value;
      if (value > peak) peak = value;
    }
    const row = el("div", "row bw-row", undefined, title);
    row.appendChild(el("span", "muted", label));
    row.appendChild(el("span", "muted", span));
    row.appendChild(el("span", "right", fmtBytes(total)));
    row.appendChild(el("span", "muted", "peak " + fmtBytes(peak) + per));
    row.appendChild(sparkline(values, peak));
    return row;
  }

  // The rate now is the average of the last few seconds, so that it does not flicker between polls.
  function showRate(node, values) {
    let recent = 0;
    for (const value of values.slice(-NOW_SECONDS)) recent += value;
    node.textContent = fmtBytes(recent / NOW_SECONDS) + "/s";
    node.className = recent > 0 ? "c-ok" : "muted";
  }

  function renderBandwidth() {
    const rows = $("bwRows");
    if (!bandwidth) {
      for (const node of [$("bwRecvNow"), $("bwSentNow"), $("bwRecvTotal"), $("bwSentTotal")]) {
        node.textContent = "-";
        node.className = "";
      }
      rows.style.display = "none";
      $("bwEmpty").style.display = "block";
      return;
    }
    showRate($("bwRecvNow"), bandwidth.perSecond.received);
    showRate($("bwSentNow"), bandwidth.perSecond.sent);
    $("bwRecvTotal").textContent = fmtBytes(bandwidth.receivedBytes);
    $("bwSentTotal").textContent = fmtBytes(bandwidth.sentBytes);
    $("bwEmpty").style.display = "none";
    rows.style.display = "block";
    rows.textContent = "";
    const windows = [
      ["60s", "/s", bandwidth.perSecond, "one character per second for the last minute"],
      ["60m", "/min", bandwidth.perMinute, "one character per minute for the last hour"],
    ];
    for (const [span, per, slots, note] of windows) {
      rows.appendChild(bandwidthRow("recv", span, per, slots.received, "received by this node, " + note));
      rows.appendChild(bandwidthRow("sent", span, per, slots.sent, "sent by this node, " + note));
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
      bandwidth = data.bandwidth || null;
      renderBandwidth();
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
    pauseBtn.textContent = "pause";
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
    bandwidth = null;
    selectedTaskId = null;
    selectedClientKey = null;
    openEventIds.clear();
    dot.className = "status-dot";
    $("mStatus").textContent = "disconnected";
    setError("");
    forgetBtn.disabled = true;
    pauseBtn.disabled = true;
    pauseBtn.textContent = "pause";
    clearBtn.disabled = true;
    taskDetail.classList.remove("open");
    updateClientFilterChip();
    renderTopology();
    renderBandwidth();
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
    pauseBtn.textContent = paused ? "resume" : "pause";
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
    taskDetail.classList.remove("open");
    renderTasks();
  });

  for (const btn of kindFilter.querySelectorAll("button")) {
    btn.addEventListener("click", () => {
      kindValue = btn.dataset.kind;
      for (const other of kindFilter.querySelectorAll("button")) other.classList.toggle("on", other === btn);
      renderEvents();
    });
  }

  moreTasksBtn.addEventListener("click", () => {
    showAllTasks = !showAllTasks;
    renderTasks();
  });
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
