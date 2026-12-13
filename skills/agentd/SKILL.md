---
name: agentd
description: Works on another computer through its agentd node over HTTPS - reads, edits and searches files there, runs shell commands, and starts coding agents on it. Use when the user asks to do something "on the server", "on the node" or "on the remote machine", names an agentd URL, or has AGENTD_URL set. Don't use for setting up a new node (follow SETUP.md) or for work on the local machine.
---

# agentd: working on a remote machine

An agentd node is a small server running on another computer. With a token for
it you can read and change files there, run commands, and start the coding
agents installed on it. Everything you do happens on that machine, as the user
the node runs as.

## 1. Connect

You need two things from the user: the node's address and a token.

```bash
export AGENTD_URL=https://node.example          # the node's HTTPS address
export AGENTD_TOKEN_FILE=~/.agentd/client-token  # optional when ~/.agentd/client-tokens.json has the URL
```

To keep tokens for multiple nodes on one machine, store each one in
`~/.agentd/client-tokens.json` with `bin/agentd remote token set --url URL`
(reading the token from `--token-file` or stdin) and omit `AGENTD_TOKEN_FILE`;
`agentd remote` picks the token matching `--url` / `$AGENTD_URL` automatically.

If either is missing, ask the user. Only they can create a token, by running
`bin/agentd token create --name NAME --scope exec` on the node. Do not try to
create one yourself.

Check the connection before anything else:

```bash
bin/agentd remote info
```

This prints the node's name, platform, your token's scope, the node's default
working directory and the tools it offers. `bin/agentd` is in a checkout of
this repository after `npm install && npm run build` (Node.js 22.19 or newer).
Without a checkout, use the HTTP API in section 4.

Scopes build on each other: `read` (read, list, glob, grep), `write` (adds
write, edit), `exec` (adds shell commands and agent runs), `admin` (adds the
debug log and self-revision). A 403 means your token's scope is too low; tell
the user rather than working around it.

## 2. Rules

- Keep the token out of sight. Never print it, paste it into a command line
  that gets logged, write it into a file in a repository, or put it in a URL.
  Pass it with `AGENTD_TOKEN_FILE`.
- Use `https://` addresses only. The token is sent with every request.
- Remote commands are real. A delete, a `git push` or a service restart on the
  node needs the same care, and the same permission from the user, as on their
  own machine.
- The node refuses to read or change its own state directory and its
  environment file through the tools. Leave them alone with shell commands too.
- Other agents may be working in the same directories. Run `git status` before
  you edit, stage files by name, and do not commit work that is not yours.

## 3. Use the command line

`--cwd` names a directory on the node, absolute or relative to the node's
default working directory. Pass it on every call.

```bash
# Run a command. Output streams as it arrives; the exit code is the remote one.
bin/agentd remote exec "npm test" --cwd my-project
bin/agentd remote exec "npm run build" --cwd my-project --timeout-ms 600000

# File and search tools. Arguments are one JSON object.
bin/agentd remote tool read  '{"path":"src/main.ts","offset":1,"limit":200}' --cwd my-project
bin/agentd remote tool list  '{"path":"src"}' --cwd my-project
bin/agentd remote tool glob  '{"pattern":"src/**/*.ts"}' --cwd my-project
bin/agentd remote tool grep  '{"pattern":"startDaemon","glob":"*.ts"}' --cwd my-project
bin/agentd remote tool edit  '{"path":"a.ts","old_text":"foo()","new_text":"bar()"}' --cwd my-project
bin/agentd remote tool write '{"path":"notes.md","content":"hello\n"}' --cwd my-project

# Hand a whole task to a coding agent installed on the node.
bin/agentd remote agents
bin/agentd remote agent jtui "Fix the failing test in test/tasks.test.ts." --cwd my-project
```

Tool arguments:

| Tool | Required | Optional |
| :--- | :--- | :--- |
| `read` | `path` | `offset` (1-based line), `limit` (default 2000 lines) |
| `list` | | `path` |
| `glob` | `pattern` | `path` |
| `grep` | `pattern` (regular expression) | `path`, `glob`, `case_insensitive`, `max_results` (default 200) |
| `write` | `path`, `content` (the whole file) | |
| `edit` | `path`, `old_text`, `new_text` | `replace_all` |
| `bash` | `command` | `timeout_ms` (default 120000), `description` |

`edit` needs `old_text` to match exactly once, indentation included, unless
`replace_all` is true. Prefer `edit` to `write` for changing part of a file.
`remote info` reports the current tool list if this table is out of date.

Working habits that save round trips:

- Chain steps in one command: `git status --short && npm run check && npm test`.
- Commands cannot be interactive; anything that waits for input hangs until the
  timeout. Use flags such as `--yes` or `--no-pager`.
- For a large file, `write` it and then confirm with a checksum
  (`sha256sum path`) rather than reading it back.
- After changing code, run the project's own checks on the node before you
  report the work as done.

Other commands:

```bash
bin/agentd remote exec "uname -a" --node pi   # carried out on a peer of the node you call
bin/agentd remote peers                        # peers this node can reach
bin/agentd remote say "build is green"         # post to the message log shared with peers
bin/agentd remote messages                     # add --after ID to see only newer ones
bin/agentd remote revise "Describe the change" # admin: the node changes its own code, tests it, restarts
```

## 4. Use the HTTP API directly

Every `/v1/*` route needs the header `Authorization: Bearer <token>` and JSON
bodies need `content-type: application/json`.

| Request | Body or query | Answer |
| :--- | :--- | :--- |
| `GET /healthz` | | `ok`, no token needed |
| `GET /v1/info` | | node name, platform, default `cwd`, your `scope`, tool schemas |
| `POST /v1/tools/NAME` | `{"cwd": "...", "args": {...}}` | `{"content": "..."}`; a failure adds `"isError": true` |
| `POST /v1/tasks` | `{"cwd": "...", "command": "...", "wait_ms": 10000, "timeout_ms": 120000}` | a task |
| `GET /v1/tasks/ID` | `?wait_ms=10000&stdout_offset=N&stderr_offset=N` | the task, with output from those offsets |
| `DELETE /v1/tasks/ID` | | kills the task |
| `GET /v1/agents` | | the agents configured on the node |
| `POST /v1/agents/NAME/runs` | `{"cwd": "...", "prompt": "...", "wait_ms": 0}` | a task |

A task looks like this:

```json
{"id": "29b8fcd0bda7", "state": "exited", "exitCode": 0, "timedOut": false,
 "stdout": "hi\n", "stderr": "", "nextStdoutOffset": 3, "nextStderrOffset": 0,
 "truncated": false, "cwd": "/home/me/my-project"}
```

`state` is `running`, `exited`, `timed_out` or `killed`. `wait_ms` makes the
request wait that long for the task to finish, so a short command comes back
complete in one call. While `state` is `running`, poll `GET /v1/tasks/ID` with
`wait_ms` and pass the last `nextStdoutOffset` and `nextStderrOffset` to
receive only new output. Agent runs are tasks too and can take minutes.

Status codes: 401 missing or wrong token, 403 scope too low, 429 too many
failed attempts from your address (wait a minute), 404 unknown route, task or
agent.

Keep the token out of the command line when using curl:

```bash
curl -s -H @<(printf 'Authorization: Bearer %s' "$(cat "$AGENTD_TOKEN_FILE")") \
  -H 'content-type: application/json' \
  -d '{"cwd":"my-project","command":"git status --short","wait_ms":10000}' \
  "$AGENTD_URL/v1/tasks"
```

## 5. Other ways in

- **MCP.** `POST $AGENTD_URL/mcp` offers the same tools over the Model Context
  Protocol. Configure an MCP client with that URL and the same `Authorization`
  header. It keeps no session.
- **From code.** `AgentdClient` and `createRemoteTools` are exported from a
  build as `agentd/client`.
- **jtui.** `jtui --remote https://node.example` runs the agent locally with
  its file and shell tools pointed at the node.

## 6. When something goes wrong

- `Remote commands need --url or $AGENTD_URL`: the variables from section 1 are
  not set in this shell. Each new shell needs them again.
- 502 from the address: the proxy is up but the node is not. Ask the user to
  check the service on that machine (`systemctl --user status agentd.service`,
  logs with `journalctl --user-unit agentd.service`).
- A tool answers that a path is protected: that file is off limits by design.
- An unknown subcommand after pulling new code: rebuild the local checkout with
  `npm run build`.
