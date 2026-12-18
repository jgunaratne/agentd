/**
 * Self-contained terminal-like web client for jtui served at GET /jtui.
 *
 * The HTML itself reveals nothing about the node. It asks the user for an
 * exec (or admin) bearer token, sends it in the Authorization header (never a
 * cookie), and streams jtui runs through /v1/agents/jtui/runs and /v1/tasks/:id.
 */
export const JTUI_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>jtui — agentd</title>
<style>
  :root {
    --bg: #000000;
    --text: #ffffff;
    --muted: #8a8a8a;
    --stderr: #b0b0b0;
    --accent: #5fd7ff;
    --ok: #5fff87;
    --warn: #ffd75f;
    --err: #ff5f5f;
    --rule: #262626;
  }
  html, body {
    height: 100%;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace;
    font-size: 14px;
    line-height: 1.45;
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
  ::-webkit-scrollbar, ::-webkit-scrollbar-corner, ::-webkit-resizer { display: none; }
  ::selection { background: var(--text); color: var(--bg); }
  body {
    display: flex;
    flex-direction: column;
    height: 100dvh;
    overflow: hidden;
  }
  header {
    flex-shrink: 0;
    padding: 0.5em 1ch;
    border-bottom: 1px solid var(--rule);
    background: var(--bg);
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    column-gap: 2ch;
    row-gap: 0.25em;
  }
  h1::before { content: "$ "; color: var(--ok); }
  h1::after { content: "█"; color: var(--ok); animation: blink 1.1s steps(1) infinite; }
  @keyframes blink { 50% { opacity: 0; } }
  .muted { color: var(--muted); }
  .c-ok { color: var(--ok); }
  .c-warn { color: var(--warn); }
  .c-err { color: var(--err); }
  .c-run { color: var(--accent); }
  .status-dot { color: var(--muted); }
  .status-dot.ready { color: var(--ok); }
  .status-dot.running { color: var(--accent); }
  .status-dot.error { color: var(--err); }
  input, textarea {
    background: none;
    color: var(--text);
    caret-color: var(--ok);
    outline: none;
  }
  input::placeholder, textarea::placeholder { color: var(--muted); }
  #cwdInput {
    width: 32ch;
    max-width: 100%;
    border-bottom: 1px solid var(--rule);
  }
  #cwdInput:focus { border-bottom-color: var(--accent); }
  #tokenInput {
    width: 34ch;
    max-width: 100%;
    border-bottom: 1px solid var(--rule);
  }
  #tokenInput:focus { border-bottom-color: var(--accent); }
  button {
    background: none;
    color: var(--accent);
    cursor: pointer;
    outline: none;
  }
  button::before { content: "["; }
  button::after { content: "]"; }
  button:hover:not(:disabled), button:focus-visible {
    background: var(--text);
    color: var(--bg);
    outline: none;
  }
  button.danger { color: var(--err); }
  button:disabled { color: var(--muted); cursor: default; }
  .error-banner {
    display: none;
    color: var(--err);
    margin-top: 0.25em;
    white-space: pre-wrap;
    word-break: break-word;
  }
  main#terminal {
    flex: 1 1 auto;
    overflow-y: auto;
    padding: 0.75em 1ch 1.5em;
  }
  .entry {
    margin-bottom: 1.1em;
  }
  .entry-sys {
    color: var(--muted);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .entry-prompt {
    display: flex;
    column-gap: 1ch;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .prompt-sigil {
    color: var(--ok);
    flex-shrink: 0;
    user-select: none;
  }
  .prompt-text {
    color: var(--text);
    white-space: pre-wrap;
    word-break: break-word;
    flex: 1;
    min-width: 0;
  }
  .prompt-meta {
    color: var(--muted);
    margin-left: 2ch;
    font-size: 14px;
  }
  .out-stdout {
    color: var(--text);
    white-space: pre-wrap;
    word-break: break-word;
    margin-top: 0.35em;
  }
  .out-stderr {
    color: var(--stderr);
    white-space: pre-wrap;
    word-break: break-word;
    margin-top: 0.25em;
  }
  .out-stderr.is-err { color: var(--err); }
  .out-status {
    color: var(--muted);
    margin-top: 0.35em;
  }
  .out-status.is-err { color: var(--err); }
  .out-status.is-run { color: var(--accent); }
  form#promptForm {
    flex-shrink: 0;
    display: flex;
    align-items: flex-start;
    column-gap: 1ch;
    padding: 0.6em 1ch;
    border-top: 1px solid var(--rule);
    background: var(--bg);
  }
  #inputSigil {
    color: var(--ok);
    user-select: none;
    flex-shrink: 0;
  }
  #inputSigil.disabled { color: var(--muted); }
  #inputSigil.running { color: var(--accent); }
  .prompt-wrap {
    position: relative;
    flex: 1 1 auto;
    min-width: 0;
    max-height: 30vh;
    overflow: hidden;
  }
  .prompt-mirror {
    white-space: pre-wrap;
    word-break: break-word;
    overflow-wrap: break-word;
    color: var(--text);
    line-height: 1.45;
    min-height: 1.45em;
    max-height: 30vh;
    overflow-y: auto;
    pointer-events: none;
  }
  .prompt-mirror .placeholder { color: var(--muted); }
  .block-caret {
    display: inline;
    background: var(--text);
    color: var(--bg);
    animation: blink 1.1s steps(1) infinite;
  }
  .block-caret.inactive {
    background: none;
    color: var(--text);
    box-shadow: inset 0 0 0 1px var(--muted);
    animation: none;
  }
  #promptInput {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    resize: none;
    overflow-y: auto;
    color: transparent;
    caret-color: transparent;
    background: transparent;
    cursor: default;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-word;
    overflow-wrap: break-word;
  }
  #promptInput::selection {
    background: rgba(255, 255, 255, 0.35);
    color: transparent;
  }
  .prompt-actions {
    display: flex;
    column-gap: 1ch;
    flex-shrink: 0;
  }
  @media (max-width: 720px), (any-pointer: coarse) {
    /* Avoid tap zoom without disabling pinch zoom. Keep both prompt layers aligned. */
    body {
      touch-action: manipulation;
      height: var(--visible-height, 100dvh);
      overflow-wrap: anywhere;
    }
    input, .prompt-wrap { font-size: max(16px, 1rem); }
    header { max-height: 55%; overflow-y: auto; }
    .line { column-gap: 1ch; }
    .line > span { min-width: 0; }
    .field {
      display: flex;
      align-items: center;
      gap: 1ch;
      flex: 1 1 18rem;
    }
    .field input { flex: 1; min-width: 0; min-height: 44px; }
    button { min-height: 44px; min-width: 44px; }
    #authForm > span:last-child { display: flex; flex-wrap: wrap; gap: 8px; }
    form#promptForm { padding-block: 0.25em; padding-bottom: max(0.25em, env(safe-area-inset-bottom)); }
    .prompt-wrap, .prompt-mirror { max-height: max(44px, var(--prompt-limit, 30dvh)); }
    .prompt-mirror { min-height: 44px; }
    #promptInput, .prompt-mirror, #inputSigil { padding-block: 10px; }
  }
  @media (prefers-reduced-motion: reduce) {
    h1::after, .block-caret { animation: none; }
  }
</style>
</head>
<body>
<header>
  <div class="line">
    <h1>agentd /jtui</h1>
    <span><span id="dot" class="status-dot">&#9679;</span> <span id="mStatus">disconnected</span></span>
    <span><span class="muted">node</span> <span id="mNode">-</span></span>
    <span class="field"><label for="cwdInput" class="muted">cwd</label> <input id="cwdInput" type="text" placeholder="-" autocomplete="off" spellcheck="false" disabled></span>
  </div>
  <form id="authForm" class="line">
    <span class="field"><label for="tokenInput" class="muted">token&gt;</label> <input id="tokenInput" type="password" placeholder="exec or admin bearer token" autocomplete="off"></span>
    <span>
      <button id="connectBtn" type="submit">connect</button>
      <button id="forgetBtn" type="button" disabled>forget</button>
      <button id="clearBtn" type="button">clear</button>
    </span>
  </form>
  <div id="errorBanner" class="error-banner"></div>
</header>
<main id="terminal" aria-live="polite"></main>
<form id="promptForm">
  <span id="inputSigil" class="disabled">&#10095;</span>
  <div class="prompt-wrap">
    <div id="promptMirror" class="prompt-mirror" aria-hidden="true"></div>
    <textarea aria-label="Prompt" id="promptInput" rows="1" disabled spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off" data-gramm="false" data-enable-grammarly="false" data-lpignore="true" data-1p-ignore></textarea>
  </div>
  <div class="prompt-actions">
    <button id="sendBtn" type="submit" disabled>send</button>
    <button id="stopBtn" type="button" class="danger" style="display:none">stop</button>
  </div>
</form>
<script>
(() => {
  // Mobile keyboards can shrink the visual viewport without changing dvh.
  const viewport = window.visualViewport;
  function fitKeyboard() {
    if (viewport.scale !== 1) return;
    document.body.style.setProperty("--visible-height", viewport.height + "px");
    document.body.style.setProperty("--prompt-limit", viewport.height * 0.3 + "px");
  }
  if (viewport) {
    viewport.addEventListener("resize", fitKeyboard);
    fitKeyboard();
  }

  const AGENT_NAME = "jtui";
  const TOKEN_STORAGE_KEY = "agentd_jtui_token";
  const CWD_STORAGE_KEY = "agentd_jtui_cwd";
  const TASK_STORAGE_KEY = "agentd_jtui_active_task";
  const POLL_WAIT_MS = 10000;

  let token = "";
  let connected = false;
  let defaultCwd = "";
  let runningTaskId = null;
  let abortPoll = null;
  const history = [];
  let historyIndex = -1;
  let draftInput = "";

  const $ = (id) => document.getElementById(id);
  const dot = $("dot");
  const mStatus = $("mStatus");
  const mNode = $("mNode");
  const cwdInput = $("cwdInput");
  const authForm = $("authForm");
  const tokenInput = $("tokenInput");
  const connectBtn = $("connectBtn");
  const forgetBtn = $("forgetBtn");
  const clearBtn = $("clearBtn");
  const errorBanner = $("errorBanner");
  const terminal = $("terminal");
  const promptForm = $("promptForm");
  const inputSigil = $("inputSigil");
  const promptMirror = $("promptMirror");
  const promptInput = $("promptInput");
  let promptPlaceholder = "connect with a bearer token to start jtui...";
  const sendBtn = $("sendBtn");
  const stopBtn = $("stopBtn");

  function storageGet(key) {
    try { return localStorage.getItem(key) || ""; } catch { return ""; }
  }
  function storageSet(key, val) {
    try {
      if (val) localStorage.setItem(key, val);
      else localStorage.removeItem(key);
    } catch {}
  }
  function loadActiveTask() {
    const raw = storageGet(TASK_STORAGE_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.id === "string" && parsed.id) return parsed;
    } catch {}
    return null;
  }
  function saveActiveTask(task) {
    storageSet(TASK_STORAGE_KEY, task ? JSON.stringify(task) : "");
  }

  function setError(msg) {
    errorBanner.style.display = msg ? "block" : "none";
    errorBanner.textContent = msg ? "error: " + msg : "";
  }

  function setStatus(state, label) {
    dot.className = "status-dot" + (state ? " " + state : "");
    mStatus.textContent = label || state || "disconnected";
    if (state === "running") {
      inputSigil.className = "running";
    } else if (connected) {
      inputSigil.className = "";
    } else {
      inputSigil.className = "disabled";
    }
  }

  function isNearBottom() {
    return terminal.scrollHeight - terminal.scrollTop - terminal.clientHeight < 64;
  }

  function scrollToBottom() {
    terminal.scrollTop = terminal.scrollHeight;
  }

  function appendSystem(text, cls) {
    const stick = isNearBottom();
    const div = document.createElement("div");
    div.className = "entry entry-sys" + (cls ? " " + cls : "");
    div.textContent = text;
    terminal.appendChild(div);
    if (stick) scrollToBottom();
  }

  function renderPromptMirror() {
    const val = promptInput.value;
    const focused = document.activeElement === promptInput && !promptInput.disabled;
    promptMirror.textContent = "";
    if (!val) {
      if (focused) {
        const caret = document.createElement("span");
        caret.className = "block-caret";
        caret.textContent = "\\u00a0";
        promptMirror.appendChild(caret);
      }
      const ph = document.createElement("span");
      ph.className = "placeholder";
      ph.textContent = promptPlaceholder;
      promptMirror.appendChild(ph);
      promptMirror.scrollTop = 0;
      return;
    }
    const start = promptInput.selectionStart ?? val.length;
    const end = promptInput.selectionEnd ?? start;
    if (start !== end || promptInput.disabled) {
      promptMirror.textContent = val;
      promptMirror.scrollTop = promptInput.scrollTop;
      return;
    }
    const before = val.slice(0, start);
    const ch = val[start];
    const after = ch === undefined ? "" : ch === "\\n" ? val.slice(start) : val.slice(start + 1);
    if (before) promptMirror.appendChild(document.createTextNode(before));
    const caret = document.createElement("span");
    caret.className = focused ? "block-caret" : "block-caret inactive";
    caret.textContent = ch === undefined || ch === "\\n" ? "\\u00a0" : ch;
    promptMirror.appendChild(caret);
    if (after) promptMirror.appendChild(document.createTextNode(after));
    promptMirror.scrollTop = promptInput.scrollTop;
  }

  function resizeInput() {
    renderPromptMirror();
    promptMirror.scrollTop = promptInput.scrollTop;
  }

  function formatDuration(ms) {
    if (ms < 1000) return ms + "ms";
    const s = ms / 1000;
    if (s < 60) return s.toFixed(1) + "s";
    const m = Math.floor(s / 60);
    const rem = Math.round(s % 60);
    return m + "m" + rem + "s";
  }

  async function api(path, method, body, signal) {
    const headers = { Authorization: "Bearer " + token };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(path, {
      method: method || "GET",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok) {
      const msg = (parsed && parsed.error && parsed.error.message) || ("HTTP " + res.status);
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return parsed;
  }

  function updateControls() {
    const busy = runningTaskId !== null;
    cwdInput.disabled = !connected || busy;
    promptInput.disabled = !connected || busy;
    sendBtn.disabled = !connected || busy;
    sendBtn.style.display = busy ? "none" : "";
    stopBtn.style.display = busy ? "" : "none";
    stopBtn.disabled = !busy;
    forgetBtn.disabled = !token;
    if (!connected) {
      promptPlaceholder = "connect with a bearer token to start jtui...";
    } else if (busy) {
      promptPlaceholder = "jtui is running... (Ctrl+C or [stop] to interrupt)";
    } else {
      promptPlaceholder = "message jtui (Enter to send, Shift+Enter for newline, /help for commands)";
    }
    renderPromptMirror();
  }

  async function connectWithToken(candidate) {
    token = candidate.trim();
    if (!token) {
      setError("enter an exec or admin bearer token.");
      return;
    }
    setError("");
    setStatus("running", "connecting...");
    connectBtn.disabled = true;
    try {
      const [info, agentsRes] = await Promise.all([
        api("/v1/info", "GET"),
        api("/v1/agents", "GET"),
      ]);
      const agents = Array.isArray(agentsRes && agentsRes.agents) ? agentsRes.agents : [];
      const hasJtui = agents.some((a) => a && a.name === AGENT_NAME);
      if (!hasJtui) {
        const names = agents.map((a) => a.name).join(", ") || "none";
        throw new Error('agent "jtui" is not configured on this node (available: ' + names + ").");
      }
      storageSet(TOKEN_STORAGE_KEY, token);
      connected = true;
      defaultCwd = info.cwd || "";
      const savedCwd = storageGet(CWD_STORAGE_KEY);
      cwdInput.value = savedCwd || defaultCwd;
      mNode.textContent = info.name || "-";
      setStatus("ready", "ready");
      updateControls();
      appendSystem(
        "connected to " + (info.name || "node") + " (" + (info.platform || "") + "/" + (info.arch || "") + ") — cwd: " + cwdInput.value + "\\n" +
        "type a prompt for jtui, or /help for terminal commands."
      );
      const active = loadActiveTask();
      if (active) {
        reattachTask(active);
      } else {
        promptInput.focus();
      }
    } catch (err) {
      connected = false;
      setStatus("error", err && err.status === 401 ? "unauthorized" : err && err.status === 403 ? "forbidden" : "error");
      setError((err && err.message) || String(err));
      updateControls();
    } finally {
      connectBtn.disabled = false;
    }
  }

  async function stopRunning() {
    if (!runningTaskId || !token) return;
    const taskId = runningTaskId;
    stopBtn.disabled = true;
    try {
      await api("/v1/tasks/" + encodeURIComponent(taskId), "DELETE");
    } catch (err) {
      setError("failed to stop task: " + ((err && err.message) || String(err)));
    }
  }

  function createRunEntry(prompt, initialStatus) {
    const entry = document.createElement("div");
    entry.className = "entry";

    const header = document.createElement("div");
    header.className = "entry-prompt";
    const sigil = document.createElement("span");
    sigil.className = "prompt-sigil";
    sigil.textContent = "\\u276f";
    const promptText = document.createElement("span");
    promptText.className = "prompt-text";
    promptText.textContent = prompt;
    header.appendChild(sigil);
    header.appendChild(promptText);
    entry.appendChild(header);

    const outStdout = document.createElement("pre");
    outStdout.className = "out-stdout";
    outStdout.style.display = "none";
    const outStderr = document.createElement("pre");
    outStderr.className = "out-stderr";
    outStderr.style.display = "none";
    const outStatus = document.createElement("div");
    outStatus.className = "out-status is-run";
    outStatus.textContent = initialStatus;

    entry.appendChild(outStderr);
    entry.appendChild(outStdout);
    entry.appendChild(outStatus);
    terminal.appendChild(entry);
    scrollToBottom();
    return { outStdout, outStderr, outStatus };
  }

  async function followTask(taskId, parts, startedAt, initialSnap) {
    let snap = initialSnap;
    let stdoutOffset = 0;
    let stderrOffset = 0;

    const appendChunk = (s) => {
      const stick = isNearBottom();
      if (s.stderr) {
        parts.outStderr.style.display = "block";
        parts.outStderr.textContent += s.stderr;
      }
      if (s.stdout) {
        parts.outStdout.style.display = "block";
        parts.outStdout.textContent += s.stdout;
      }
      stdoutOffset = s.nextStdoutOffset;
      stderrOffset = s.nextStderrOffset;
      if (stick) scrollToBottom();
    };

    appendChunk(snap);
    if (snap.state === "running") {
      parts.outStatus.textContent = "· running jtui...";
    }

    while (snap.state === "running") {
      const qs = "?wait_ms=" + POLL_WAIT_MS + "&stdout_offset=" + stdoutOffset + "&stderr_offset=" + stderrOffset;
      snap = await api("/v1/tasks/" + encodeURIComponent(taskId) + qs, "GET", undefined, abortPoll.signal);
      appendChunk(snap);
    }

    saveActiveTask(null);
    const elapsed = formatDuration(Math.max(0, Date.now() - startedAt));
    if (snap.state === "exited" && snap.exitCode === 0) {
      parts.outStatus.className = "out-status";
      parts.outStatus.textContent = "· done (exit 0, " + elapsed + ")";
    } else {
      parts.outStatus.className = "out-status is-err";
      if (parts.outStderr.textContent.trim().length > 0) parts.outStderr.classList.add("is-err");
      const detail = snap.state === "exited" ? "exit " + snap.exitCode : snap.state;
      parts.outStatus.textContent = "✗ " + detail + " (" + elapsed + ")";
    }
    if (snap.truncated) {
      parts.outStatus.textContent += " [output truncated]";
    }
    setStatus("ready", "ready");
  }

  async function runPrompt(prompt) {
    const cwd = cwdInput.value.trim() || defaultCwd;
    storageSet(CWD_STORAGE_KEY, cwd);
    setError("");

    const parts = createRunEntry(prompt, "· running jtui...");
    const startedAt = Date.now();
    abortPoll = new AbortController();
    runningTaskId = "starting";
    setStatus("running", "running");
    updateControls();

    try {
      const snap = await api(
        "/v1/agents/" + encodeURIComponent(AGENT_NAME) + "/runs",
        "POST",
        { prompt, cwd, wait_ms: 0 },
        abortPoll.signal,
      );
      runningTaskId = snap.id;
      saveActiveTask({ id: snap.id, prompt, startedAt });
      await followTask(snap.id, parts, startedAt, snap);
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (runningTaskId === "starting" || (err && err.status === 404)) saveActiveTask(null);
      parts.outStatus.className = "out-status is-err";
      parts.outStatus.textContent = "✗ " + ((err && err.message) || String(err));
      setStatus(connected ? "ready" : "error", connected ? "ready" : "error");
      setError((err && err.message) || String(err));
    } finally {
      runningTaskId = null;
      abortPoll = null;
      updateControls();
      if (connected) promptInput.focus();
      if (isNearBottom()) scrollToBottom();
    }
  }

  async function reattachTask(saved) {
    setError("");
    const prompt = typeof saved.prompt === "string" && saved.prompt ? saved.prompt : "task " + saved.id;
    const startedAt = typeof saved.startedAt === "number" ? saved.startedAt : Date.now();
    const parts = createRunEntry(prompt, "· reattaching to jtui...");
    abortPoll = new AbortController();
    runningTaskId = saved.id;
    setStatus("running", "running");
    updateControls();

    try {
      const snap = await api(
        "/v1/tasks/" + encodeURIComponent(saved.id) + "?wait_ms=0&stdout_offset=0&stderr_offset=0",
        "GET",
        undefined,
        abortPoll.signal,
      );
      await followTask(saved.id, parts, startedAt, snap);
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (err && err.status === 404) {
        saveActiveTask(null);
        parts.outStatus.className = "out-status";
        parts.outStatus.textContent = "· previous task is no longer available on this node";
        setStatus("ready", "ready");
      } else {
        parts.outStatus.className = "out-status is-err";
        parts.outStatus.textContent = "✗ " + ((err && err.message) || String(err));
        setStatus(connected ? "ready" : "error", connected ? "ready" : "error");
        setError((err && err.message) || String(err));
      }
    } finally {
      runningTaskId = null;
      abortPoll = null;
      updateControls();
      if (connected) promptInput.focus();
      if (isNearBottom()) scrollToBottom();
    }
  }

  function handleLocalCommand(raw) {
    const trimmed = raw.trim();
    if (trimmed === "/clear") {
      terminal.textContent = "";
      return true;
    }
    if (trimmed === "/help") {
      appendSystem(
        "commands:\\n" +
        "  /cd <dir>   change working directory (or /cd to reset to default)\\n" +
        "  /clear      clear terminal output (also Ctrl+L)\\n" +
        "  /stop       interrupt the running jtui task (also Ctrl+C)\\n" +
        "  /help       show this help\\n" +
        "keys:\\n" +
        "  Enter       send prompt   Shift+Enter  newline\\n" +
        "  Up / Down   prompt history"
      );
      return true;
    }
    if (trimmed === "/stop") {
      if (runningTaskId) stopRunning();
      else appendSystem("no task is running.");
      return true;
    }
    if (trimmed === "/cd" || trimmed.startsWith("/cd ")) {
      const next = trimmed.slice(3).trim() || defaultCwd;
      cwdInput.value = next;
      storageSet(CWD_STORAGE_KEY, next);
      appendSystem("cwd: " + next);
      return true;
    }
    return false;
  }

  authForm.addEventListener("submit", (e) => {
    e.preventDefault();
    connectWithToken(tokenInput.value);
  });

  forgetBtn.addEventListener("click", () => {
    if (abortPoll) abortPoll.abort();
    token = "";
    connected = false;
    runningTaskId = null;
    tokenInput.value = "";
    cwdInput.value = "";
    mNode.textContent = "-";
    storageSet(TOKEN_STORAGE_KEY, "");
    storageSet(CWD_STORAGE_KEY, "");
    saveActiveTask(null);
    setError("");
    setStatus("", "disconnected");
    updateControls();
    appendSystem("disconnected and forgot token.");
  });

  clearBtn.addEventListener("click", () => {
    terminal.textContent = "";
    if (connected) promptInput.focus();
  });

  stopBtn.addEventListener("click", () => {
    stopRunning();
  });

  cwdInput.addEventListener("change", () => {
    storageSet(CWD_STORAGE_KEY, cwdInput.value.trim());
  });

  promptForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!connected || runningTaskId !== null) return;
    const raw = promptInput.value;
    if (!raw.trim()) return;
    promptInput.value = "";
    resizeInput();
    if (history[history.length - 1] !== raw) history.push(raw);
    historyIndex = history.length;
    draftInput = "";
    if (handleLocalCommand(raw)) return;
    runPrompt(raw);
  });

  promptInput.addEventListener("input", resizeInput);
  promptInput.addEventListener("keyup", renderPromptMirror);
  promptInput.addEventListener("click", renderPromptMirror);
  promptInput.addEventListener("select", renderPromptMirror);
  promptInput.addEventListener("focus", renderPromptMirror);
  promptInput.addEventListener("blur", renderPromptMirror);
  promptInput.addEventListener("scroll", () => { promptMirror.scrollTop = promptInput.scrollTop; });
  document.addEventListener("selectionchange", () => {
    if (document.activeElement === promptInput) renderPromptMirror();
  });

  promptInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      promptForm.requestSubmit();
      return;
    }
    if (e.key === "ArrowUp" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      const atStart = promptInput.selectionStart === 0 && promptInput.selectionEnd === 0;
      const singleLine = !promptInput.value.includes("\\n");
      if ((atStart || singleLine) && history.length > 0 && historyIndex > 0) {
        e.preventDefault();
        if (historyIndex === history.length) draftInput = promptInput.value;
        historyIndex -= 1;
        promptInput.value = history[historyIndex];
        resizeInput();
      }
      return;
    }
    if (e.key === "ArrowDown" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      const atEnd = promptInput.selectionStart === promptInput.value.length && promptInput.selectionEnd === promptInput.value.length;
      const singleLine = !promptInput.value.includes("\\n");
      if ((atEnd || singleLine) && historyIndex < history.length) {
        e.preventDefault();
        historyIndex += 1;
        promptInput.value = historyIndex === history.length ? draftInput : history[historyIndex];
        resizeInput();
      }
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "c") {
      const sel = window.getSelection();
      if (runningTaskId && (!sel || sel.toString().length === 0)) {
        e.preventDefault();
        stopRunning();
      }
    } else if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "l") {
      e.preventDefault();
      terminal.textContent = "";
    }
  });

  terminal.addEventListener("click", () => {
    const sel = window.getSelection();
    if (sel && sel.toString().length > 0) return;
    if (connected && !promptInput.disabled) promptInput.focus();
  });

  appendSystem("jtui web terminal — connect with an exec or admin bearer token to begin.");
  const saved = storageGet(TOKEN_STORAGE_KEY);
  if (saved) {
    tokenInput.value = saved;
    connectWithToken(saved);
  } else {
    updateControls();
    tokenInput.focus();
  }
})();
</script>
</body>
</html>
`;
