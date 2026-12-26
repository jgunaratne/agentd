# agentd: design

## Status

Built and tested: the file and search tools, the token store, the task manager,
agent runs, protection of env files and node state, the JSON API, the web debug
view, the client library, the `agentd remote` commands, self-revision, the MCP endpoint, peers with
forwarding, and the message log.
Everything marked **planned** below does not exist yet. That includes TLS in
the daemon itself: a node listens on a loopback address over plain HTTP, and
other computers reach it through a TLS reverse proxy or an SSH tunnel.

One node runs behind an nginx reverse proxy with a public certificate. Against
it, from another machine, the client ran commands, file tools and a jtui agent
run that made a real model call. That jtui run used no tools; an agent editing
files through a node has not been tried.

Tested on x86-64 Linux with Node 24 and on arm64 Linux with Node 22. macOS is
untested.

## What it is

Every participating computer runs the same daemon and is called a node. A node
executes file and shell operations, and starts agent programs, on behalf of
callers that hold a valid token. Nodes can call each other. The models, their
credentials and their UIs are not part of the daemon.

## Goals

1. A coding agent on one computer reads, searches, edits, builds and tests code
   on another, with HTTPS as the only connection.
2. The same daemon runs on macOS, on a Raspberry Pi and on x86 Linux.
3. Nodes call each other. A caller that can reach one node can address a peer
   through it.
4. A node can start agent programs installed on it, such as Claude CLI,
   Antigravity CLI or a custom CLI, and report their output.
5. Agents on different nodes coordinate: they hand work to each other and share
   messages.
6. A request without valid credentials causes no file access and no process
   start.
7. Commands and agent runs keep going when the caller disconnects, and their
   output is readable afterwards.
8. More than one kind of client can drive a node: a jtui-style agent, any agent
   that speaks MCP, and agents built with the Antigravity SDK.
9. The operator can see everything that was sent to a node in a web debug view
   served by that node.

## Non-goals

- Running a model inside the daemon.
- NAT traversal or a relay service. Nodes must be able to reach each other's
  port, directly or over a VPN.
- Multi-user hosting. One daemon serves one Unix account.
- Interactive terminals (PTY), port forwarding, GUI control, file sync.
- A sandbox. Tools run with the privileges of the account that started the
  daemon, as they do in jtui. Run the daemon in a container or VM when a real
  boundary is needed.

## Shape

```
        ┌───────────────┐        HTTPS         ┌───────────────┐
        │ node: mac     │◀────────────────────▶│ node: ubuntu  │
        │  tools, tasks │                      │  tools, tasks │
        │  agents       │                      │  agents       │
        └──────▲────────┘                      └───────▲───────┘
               │              HTTPS                    │
               └──────────▶┌───────────────┐◀──────────┘
                           │ node: pi      │
                           │  tools, tasks │
                           │  agents       │
                           └───────────────┘

 callers of any node: a jtui-style agent, an MCP agent, an SDK script,
 a browser on /debug, or another node
```

## Layout

One package with no runtime dependency outside Node's standard library.

| Path | Role | State |
| :--- | :--- | :--- |
| `src/tools` | File and search tools. No network code | built |
| `src/daemon/tokens.ts` | Tokens and scopes | built |
| `src/daemon/tasks.ts` | Commands as tasks | built |
| `src/daemon/http.ts` | Routes, authentication, listener | built, loopback and plain HTTP only |
| `src/daemon/agents.ts` | The agent programs a node may start | built |
| `src/daemon/env-file.ts` | Reads the env file whose variables agent runs receive | built |
| `src/daemon/protect.ts` | Keeps the file tools away from env files and node state | built |
| `src/daemon/events.ts`, `src/daemon/bandwidth.ts`, `src/daemon/debug-page.ts` | Recent requests and byte counts in memory, and the page that shows them | built |
| `src/daemon/peers.ts`, `src/daemon/messages.ts` | The peers a node can call, and the message log it shares with them | built |
| `src/daemon/mcp.ts` | The MCP endpoint: the node's tools for any MCP client | built |
| `src/daemon/revisions.ts` | Self-revision: working copy, checks, staging, and settling after a restart | built |
| `src/client/client.ts` | Calls a node over HTTP and follows tasks to the end | built |
| `src/client/tools.ts` | A node's tools in the shape an agent loop expects | built |
| `src/main.ts`, `src/cli.ts` | `serve`, `token`, `peer` and `remote` commands | built |
| `bin/agentd` | Launcher for the compiled CLI. For `serve`, swaps in a revised build on trial and rolls it back | built |

The sources are TypeScript and are compiled with `tsc` into `dist/`, which is
plain JavaScript with no native modules. A node needs Node and that folder.
Compiling is required because not every Node build can load TypeScript.

## Tool contract

The tools match jtui's: same names, same arguments, same result text. An agent
that already uses them locally can switch to remote execution without a prompt
change.

| Tool | Scope | Arguments |
| :--- | :--- | :--- |
| `read` | read | `path`, `offset`, `limit` |
| `list` | read | `path` |
| `glob` | read | `pattern`, `path` |
| `grep` | read | `pattern`, `path`, `glob`, `case_insensitive`, `max_results` |
| `write` | write | `path`, `content` |
| `edit` | write | `path`, `old_text`, `new_text`, `replace_all` |
| `bash` | exec | `command`, `timeout_ms`, `description` |

Scopes are cumulative: read ⊂ write ⊂ exec ⊂ admin. A token carries one scope.
The admin scope is reserved for the debug view.

Differences from jtui's local tools:

- `write` and `edit` replace the file with one rename, so a failed write leaves
  the old content intact.
- `edit` inserts `new_text` literally. `$&` and similar patterns are not
  expanded.
- `grep` uses ripgrep when it is installed and scans in-process otherwise.
- A command's own exit status is always reported, including when it ends with
  an explicit `exit`.

Every tool result is at most 30,000 characters. Longer output keeps both ends
and states how much was dropped.

## Commands as tasks

A shell command is a task that belongs to the daemon, not to a connection.

- Starting a command returns when it exits or after a wait window, whichever
  comes first. A command that is still running returns a task ID.
- The caller reads the task by ID with output offsets. A dropped connection
  does not affect the task.
- Every snapshot carries the exit code and whether the command timed out as
  separate fields. Success is never inferred from the output text.
- The shell reports its final working directory on a separate pipe, so a caller
  can keep `cd` working across commands and nothing is mixed into the output.
- A timeout or a kill reaches the whole process tree.

Known limit: a command that leaves a background process running holds its task
open until that process exits.

The client hides the polling. See the next section.

## Client

The same repository holds the code that calls a node. It uses only Node's
standard library.

- **Library.** `AgentdClient` wraps the routes: node info, file tools, agents,
  and tasks. `run` and `runAgent` start a task and follow it to the end with
  short polls, report output through callbacks, and kill the task on the node
  when the caller aborts. A refusal becomes an `AgentdError` with the node's
  error code. It is importable as `agentd/client` from a build.
- **Tools for an agent loop.** `createRemoteTools` returns the node's seven
  tools with jtui's names, arguments and result text. `bash` is one blocking
  call whose working directory persists between calls.
- **Commands.** `agentd remote info`, `agents`, `exec`, `agent` and `tool` call
  another node. `exec` and `agent` print output as it arrives and exit with the
  remote exit code; a timeout exits 124 and Ctrl-C kills the remote task.

The address comes from `--url` or `$AGENTD_URL`. The token comes from
`--token-file`, `$AGENTD_TOKEN_FILE` or `$AGENTD_TOKEN`, never from the command
line.

Known limits:

- Output arrives in steps of about two seconds, because a poll returns when the
  task ends or its wait runs out, not when new output appears.
- A request that fails in transit is not retried.
- No agent uses `createRemoteTools` yet. jtui has no option for it.

## Agent runs

A node lists the agent programs it can start in `agents.json` in its state
directory. Each entry is a name and a command, for example a headless
invocation of jtui, Claude CLI, Antigravity CLI, or any custom program. The
daemon does not know those programs' flags; the operator of each node writes
the command. The file is read on every use, so an edit needs no restart.

```json
{
  "agents": {
    "jtui": {
      "description": "jtui in print mode",
      "command": ["jtui", "-p", "-v", "-m", "MODEL_ID", "{prompt}"]
    }
  }
}
```

- The command is an argument list. `{prompt}` must appear in an argument and
  may not appear in the program name. The prompt is inserted as text and no
  shell is involved, so its content cannot run commands or choose the program.
- A run is a task: it returns at once, is read by offset and killed like a
  command, and survives disconnects.
- Starting or listing agents needs exec scope. A listing shows names and
  descriptions, not commands.
- **Keys.** The daemon reads one env file at start: `--env-file`, or by default
  the `.env` beside the installation. The flag is tested; the default lookup is
  not. Its variables are given to agent runs and
  to nothing else. Shell commands do not receive them, and their values are
  never logged. This lets a node reuse the `.env` that an agent such as jtui
  already expects.

The jtui command above follows jtui's own usage text. It has not been run
through a node.

**Planned:** each run receives the node's address and a short-lived token in
its environment, so the agent can call back into the mesh.

## Protected files

The file tools refuse three things, whatever the caller's scope:

- any file named `.env` or `.env.<something>`, except `.example`, `.sample`
  and `.template` files;
- the env file the node was started with, whatever its name;
- the node's state directory, which holds the token hashes and the agent list.

`read`, `write` and `edit` return an error for such a path, and `grep` skips
those files. Symlinks are followed before the check. `list` and `glob` still
show that the files exist.

The daemon itself reads the env file, and agents it starts receive its
variables and can read files directly.

**Limit.** This covers the file tools only. A caller with exec scope can read
the same files with a shell command, or by asking an agent to. Exec scope is a
shell for the account, so an exec token must be treated like the keys
themselves.

## Peers and forwarding

A peer is another node that this one may call. The node keeps each peer's
name, address and a token that the peer issued, in `peers.json` in its state
directory, which the file tools refuse to read.

- **Adding a peer.** `agentd peer add NAME --url URL --token-file FILE` calls
  the peer with that token, records the scope the peer reports for it, and
  stores the entry. A running node sees the change at once. Pairing two nodes
  means doing this on both, each with a token the other created. There is no
  single exchange yet.
- **Forwarding.** A call to `/v1/peers/NAME/...` is carried out on that peer
  and its answer returned. Node info, file tools, tasks, agents and messages
  can be forwarded. The debug view, revisions and the peer list cannot.
- **One hop.** A forwarded call carries a hop count, and a node refuses to
  forward a call that was already forwarded.
- **No gain in privilege.** The node calls the peer with its own token. The
  caller must hold at least that token's scope on the node it calls, or the
  call is refused.
- **From the command line.** Add `--node NAME` to an `agentd remote` command.
  `agentd remote peers` lists the peers of the node you call.

## Coordination

- **Messages.** A node keeps a memory-only log of the last 500 messages.
  `POST /v1/messages` adds one, with the node's name and the caller's token
  name, and the node passes it on to each peer once. `GET /v1/messages?after=N`
  reads them. Each node numbers its own copy, so ids differ between nodes.
- **Delegation.** An agent or person on one node starts a command, a tool call
  or an agent on a peer through forwarding, and reads the result the same way.

Known limits:

- A relayed message's origin is taken on trust: a caller with exec scope can
  claim to be relaying and name another node as the source.
- A peer that is down when a message is posted never receives it.
- An agent started by a node is not given a token for the mesh. To let it call
  other nodes, put `AGENTD_URL` and `AGENTD_TOKEN` in the node's env file.
- There is no limit on agents starting agents beyond the cap on running tasks.
- Tried between two nodes on one machine. Not yet tried between two computers.

## Self-revision

A caller with an admin token can ask a node to change its own code:
`POST /v1/revisions` with an instruction, or `agentd remote revise` from
another machine.

1. The node refuses if its source tree has uncommitted changes, or if another
   revision is in progress.
2. It makes a working copy of the source at the current commit, outside the
   repository, and starts one of its configured agents there with the
   instruction. The agent gets its key from the node's env file, as in any
   agent run. No model is named in the code.
3. In that copy the node runs `npm run check`, `npm test` and `npm run build`.
   If the agent changed nothing, or any command fails, the revision ends and
   nothing is applied.
4. The node commits the change in the copy, stages the copy's build beside the
   running one, and exits with a code that asks for a restart.
5. The launcher, `bin/agentd`, swaps the staged build in and starts it on
   trial. The new node confirms by removing a marker once it is listening. If
   it exits first, or does not confirm within 30 seconds, the launcher puts the
   previous build back and starts that.
6. Only a confirmed node moves the source tree forward to the new commit. After
   a rollback the source tree is unchanged.

The revision applies on its own once the checks pass; nobody approves the
diff first. The caller reads the outcome, each step's output and the diff from
`GET /v1/revisions/:id`. A record ends as `applied`, `no_changes`, `failed` or
`rolled_back`.

Self-revision is available only when the node runs from a git checkout and was
started with `bin/agentd serve`, because the launcher is what makes the restart
and the rollback possible.

Known limits:

- "Up" means the node is listening. A revision that starts but misbehaves
  afterwards is not rolled back.
- The new commit is local. Nothing pushes it.
- The launcher itself is not on trial. A revision that changes `bin/agentd`
  takes effect the next time the service is restarted.
- Tried with stand-in agents: one harmless change that applied, and one build
  that could not start and was rolled back. Not yet tried with a real agent.

## Interfaces

| Path | Credentials | Purpose | State |
| :--- | :--- | :--- | :--- |
| `GET /healthz` | none | Liveness. Reveals nothing | built |
| `GET /v1/info` | token | Node name, platform, version, tool schemas, caller's scope | built |
| `POST /v1/tools/:name` | token with the tool's scope | Run a file or search tool | built |
| `POST /v1/tasks` | exec | Start a command | built |
| `GET /v1/tasks` | exec | List tasks | built |
| `GET /v1/tasks/:id` | exec | Read output from offsets, optionally waiting | built |
| `DELETE /v1/tasks/:id` | exec | Kill a command | built |
| `GET /v1/agents` | exec | List the agents this node can start | built |
| `POST /v1/agents/:name/runs` | exec | Start an agent with a prompt. Read it through the task routes | built |
| `POST /v1/revisions` | admin | Ask the node to revise its own code | built |
| `GET /v1/revisions`, `GET /v1/revisions/:id` | admin | List revisions, or read one with its steps and diff | built |
| `GET /v1/peers` | token | The peers this node can call, without their tokens | built |
| `/v1/peers/:name/...` | at least the peer token's scope | Carry out a call on a peer | built |
| `GET /v1/messages` | token | Read messages after an id | built |
| `POST /v1/messages` | exec | Post a message, which is relayed to peers | built |
| `POST /mcp` | token | MCP JSON-RPC, stateless | built |
| `GET /debug` | none for the page | Web debug view | built |
| `GET`, `DELETE /v1/debug/events` | admin | The view's data: recent requests and byte counts, and clearing the requests | built |

Request fields use the tools' naming (`timeout_ms`, `wait_ms`). Task snapshots
use camelCase (`exitCode`, `nextStdoutOffset`).

## MCP endpoint

`POST /mcp` speaks the Model Context Protocol, so an agent that supports MCP
over HTTP can use a node without any code from this repository. It needs the
same bearer token as every other route.

- **Stateless.** There is no session and no event stream. Each POST carries one
  JSON-RPC request and gets one JSON answer, so a restart or a dropped
  connection leaves nothing to repair. `GET` is refused with 405.
- **Methods.** `initialize`, `ping`, `tools/list` and `tools/call`.
  Notifications are accepted and ignored. There are no resources or prompts.
- **Tools.** The six file tools under their usual names, then `bash`,
  `task_read`, `task_kill` and `agent_start`. A tool above the token's scope is
  left out of the list, and calling it returns an error result.
- **Long commands.** `bash` waits up to 30 seconds. If the command is still
  running, the result says so and gives a task id and offsets for `task_read`.
  Each `bash` call starts in the directory given by `cwd`; a `cd` does not
  carry over, because nothing is remembered between requests.
- **Which machine.** The `initialize` answer carries instructions that name the
  node and say that the tools act there, not on the agent's own machine.

To connect an agent built with the Antigravity SDK, give it the node as an MCP
server with the token in a header:

```python
from google.antigravity import Agent, LocalAgentConfig, types

config = LocalAgentConfig(
    mcp_servers=[
        types.McpStreamableHttpServer(
            name="node",
            url="https://node.example/mcp",
            headers={"Authorization": "Bearer TOKEN"},
        )
    ]
)
```

Agents that read an MCP configuration file take the same two things: the URL
and an `Authorization` header.

With `AGENTD_COMPUTER_PORT` set, the node also lists the tools of the computeruse server on that port, all named
`computer_*`, and passes calls to them on to its `/api/mcp`. They need scope `exec`. While computeruse is not
running they are left out, and the node's own tools keep working.

Tested with raw JSON-RPC requests over HTTP. Not yet tried with the SDK or with
any agent's MCP client. An agent keeps its own local tools as well, so it can
still act on the wrong machine; the instructions and tool descriptions are the
only steer.

## Debug view

The daemon keeps the most recent requests in memory: who called, which tool,
the full arguments, the full result, the duration. Nothing is written to disk.
`/debug` serves one self-contained page that asks for an admin token, then
polls for new records and shows them live. The buffer is bounded and
`--no-debug` turns the view and the recording off. The page sends the token in a header rather than a
cookie, so another site cannot read the data through the browser.

The daemon also counts the bytes it receives and sends: HTTP headers and
bodies, taken from each connection's own counters when an answer is complete.
It keeps the totals since it started, one slot for each of the last 60 seconds
and one for each of the last 60 minutes, and the page shows them as the rate
right now and as strips over time. Requests from the debug view itself are not
counted, so watching does not move the figures. Behind a reverse proxy these
are the bytes between the proxy and the node. `--no-debug` turns the counting
off as well.

## Security

This is remote command execution by design.

| Threat | Countermeasure | State |
| :--- | :--- | :--- |
| Unauthenticated party reaches the port | Token checked before any handler. The default address is loopback | built |
| Guessing tokens | 256-bit random tokens. Repeated failures from one address are throttled; a valid token is never locked out. Behind a local reverse proxy, `--client-address-header` keys the counter on the last entry of that header (ignored for non-loopback peers) | built |
| Token theft from the node | Only hashes are stored, in a file readable by its owner. Tokens expire and can be revoked one by one | built |
| Over-privileged caller | Scopes. A read token cannot write or run commands | built |
| Traffic read or altered in transit | TLS with a pinned certificate. Until it exists the daemon refuses any non-loopback address | planned |
| One compromised node reaches its peers | Per-peer tokens that the peer can revoke. A forwarded call needs at least the peer token's scope, and goes one hop | built |
| Agents starting agents without end | A cap on running tasks, and one hop between nodes. No depth limit yet | partly built |
| Manipulated agent with exec scope | Not prevented. Exec scope equals a shell for that account | accepted |
| Debug view exposes file content | Admin scope only, memory only, bounded, can be disabled | planned |
| Prompt text runs commands or picks the program | The prompt is one argument with no shell, and the program comes from the node's own file | built |
| A self-made revision breaks or weakens the node | Revisions are made on a copy and must pass checks, tests and build. The previous build is kept and is restored if the new one does not come up. A change that passes the checks and starts, but weakens the node, is not caught | built, with that limit |
| Secrets in files, such as a `.env` with an API key | The file tools refuse env files and the node's state directory. Shell commands and agents are not restricted, so exec scope can still read them | built, with that limit |

## Running what exists

```bash
npm install && npm run build
bin/agentd token create --name laptop --scope exec
bin/agentd serve --listen 127.0.0.1:8443 --cwd /path/to/project
```

Optional `serve` flags: `--name NAME`, `--env-file FILE`, and
`--client-address-header NAME` (for example `x-forwarded-for` when behind a
local reverse proxy; tested in unit tests against loopback, not tested with a
non-loopback peer since the daemon only listens on loopback).

State lives in `$AGENTD_HOME`, or `~/.agentd` when that is unset.
`SETUP.md` is a step-by-step guide for setting up a node.

From another machine, with the node's address and a token file:

```bash
export AGENTD_URL=https://node.example AGENTD_TOKEN_FILE=~/.agentd/client-token
bin/agentd remote info
bin/agentd remote exec "npm test" --cwd project
bin/agentd remote agent jtui "Fix the failing test." --cwd project
```

## Open points

- Whether pairing should become a single exchange instead of one command on each side.
- Whether jtui gains a `--remote` option that uses `createRemoteTools` from
  this repository.
- Whether a Python client is still needed now that the SDK can connect through MCP.
