# agentd

A lightweight daemon and client that lets coding agents read, edit, search, run shell commands, and invoke other coding agents on remote machines over HTTPS. Zero runtime dependencies outside Node's standard library.

## Prerequisites

- Node.js 22.19+ (tested on Node 22 arm64 and Node 24 x86-64 Linux)
- `bash`

## Install & Build

```bash
npm install
npm run build
```

## Quick Start

### 1. Create a token

Tokens are stored as hashes in `~/.agentd/tokens.json` (or `$AGENTD_HOME`; nodes set up under the earlier `remote-agent` name keep using `~/.remote-agent` until `~/.agentd` exists).

Scopes are cumulative: `read` ⊂ `write` ⊂ `exec` ⊂ `admin`.

```bash
bin/agentd token create --name laptop --scope exec
bin/agentd token list
bin/agentd token revoke <id>
```

### 2. Start the daemon

```bash
bin/agentd serve --listen 127.0.0.1:8443 --cwd /path/to/projects --name my-node
```

The daemon listens only on loopback over plain HTTP; expose it to other machines behind a TLS reverse proxy (such as nginx) or an SSH tunnel. When behind a local reverse proxy, pass `--client-address-header x-forwarded-for` so failed-auth throttling is keyed per client.

Optional `serve` flags:
- `--listen HOST:PORT` (default `127.0.0.1:8443`)
- `--cwd DIR` (default working directory for requests)
- `--name NAME` (defaults to hostname)
- `--env-file FILE` (variables passed only to agent runs, not shell commands)
- `--client-address-header NAME` (header used for per-client auth throttling behind a local proxy)
- `--state-dir DIR` (overrides `$AGENTD_HOME` / `~/.agentd`)
- `--no-debug` (disables `/debug` and in-memory request logging)

### 3. Call a node from another machine

Save a token per server in `~/.agentd/client-tokens.json` (mode `600`), or point `AGENTD_TOKEN_FILE` at a single-token file or JSON map:

```bash
printf '%s\n' "$TOKEN" | bin/agentd remote token set --url https://node.example
bin/agentd remote token list

export AGENTD_URL=https://node.example
bin/agentd remote info
bin/agentd remote agents
bin/agentd remote exec "npm test" --cwd my-project
bin/agentd remote tool read '{"path":"package.json"}' --cwd my-project
bin/agentd remote agent jtui "Fix the failing test." --cwd my-project
```

`AgentdClient` and `createRemoteTools` are also importable from a build as `agentd/client`.

## Agent Runs

Configure external agent CLIs in `~/.agentd/agents.json` (reloaded on every request):

```json
{
  "agents": {
    "jtui": {
      "description": "jtui coding agent in print mode",
      "command": ["jtui", "-p", "-v", "-m", "MODEL_ID", "{prompt}"]
    }
  }
}
```

Prompts are passed as a single literal argument with no shell interpolation.

## More than one node

A node can call other nodes, called peers. Each side creates a token for the
other and records it:

```bash
bin/agentd peer add pi --url https://pi.example --token-file /path/to/token-from-pi
bin/agentd remote exec "uname -a" --node pi      # carried out on the peer
bin/agentd remote say "build is green"           # relayed to every peer
bin/agentd remote messages
```

Forwarding goes one hop, and a caller needs at least the scope of the token its
node holds for the peer. See `SETUP.md` for both sides of the setup.

## Self-revision

With an admin token, a node can be asked to change its own code:

```bash
bin/agentd remote revise "Describe the change here."
```

One of the node's agents edits a copy of the source. The node runs check, tests
and build on the copy, then restarts into the new build, and puts the previous
build back if the new one does not come up. This needs a node that runs from a
git checkout and was started with `bin/agentd serve`.

## MCP

`POST /mcp` offers the same tools over the Model Context Protocol, for agents
that can connect to an MCP server by URL with an `Authorization` header. It
keeps no session. `docs/design.md` has an example for the Antigravity SDK. With computeruse on the node
(below) it also offers the `computer_*` tools, so the agent can use a screen, mouse and keyboard.

jtui can also work on a node directly: `jtui --remote https://node.example`.

## Computer use

A node can put [computeruse](https://github.com/jgunaratne/computeruse) on the internet: set
`AGENTD_COMPUTER_PORT` to the port it listens on (`8787` by default) and the node passes
`/computer/api/*` on to it, sockets included, for tokens with scope `exec`. The computeruse iPhone app
then needs only `https://node.example/computer` and such a token.

The same setting adds computeruse's tools to `POST /mcp`: `computer_list`, `computer_open`, `computer_act`,
`computer_wait` and `computer_close`. An agent elsewhere, such as one built with the Antigravity SDK, then drives
those computers itself, one action at a time. computeruse still records each step, shows it live and asks a person
to approve risky ones.

## HTTP API

All `/v1/*` routes require `Authorization: Bearer <token>`.

| Endpoint | Scope | Purpose |
| :--- | :--- | :--- |
| `GET /healthz` | none | Liveness check (`ok`) |
| `GET /debug` | none (page only) | Self-contained live debug & request log UI |
| `GET /v1/info` | `read` | Node metadata and tool schemas |
| `POST /v1/tools/:name` | tool's scope | File/search tools (`read`, `list`, `glob`, `grep`, `write`, `edit`) |
| `POST /v1/tasks` | `exec` | Start a shell command task |
| `GET /v1/tasks` | `exec` | List active and recent tasks |
| `GET /v1/tasks/:id` | `exec` | Poll task status and stdout/stderr by offset |
| `DELETE /v1/tasks/:id` | `exec` | Kill a running task |
| `GET /v1/agents` | `exec` | List configured agents |
| `POST /v1/agents/:name/runs` | `exec` | Start an agent run (tracked as a task) |
| `/computer/api/*` | `exec` | Passed on to computeruse, when `AGENTD_COMPUTER_PORT` is set |
| `GET`, `DELETE /v1/debug/events` | `admin` | Read the in-memory request log and the bandwidth counts, or clear the log |

### Web Debug View

Visit `/debug` and enter an `admin`-scoped bearer token (`bin/agentd token create --name debug --scope admin`) to view live requests, full arguments/results, and active task output. To make the browser ask for a user name and password before it even shows `/debug` or `/jtui`, put one line `USER:PASSWORD` in `~/.agentd/page-password` (mode 600; an empty password locks the pages), or run `bin/agentd page-password set [--user NAME]` on the node to store a hash instead (the user name defaults to the account agentd runs as; `page-password clear` removes the file and opens the pages). Changes take effect without a restart. Logs are kept in a bounded in-memory buffer only (nothing is written to disk) and can be disabled with `--no-debug`.

The page also shows bandwidth: the bytes the node received and sent in each of the last 60 seconds and each of the last 60 minutes, the rate right now, and the totals since it started. The counts cover HTTP headers and bodies as the node sees them (behind a reverse proxy, that is the traffic between the proxy and the node) and leave out the debug view's own requests. They are numbers in memory only, and `--no-debug` turns them off too.

## Development

```bash
npm run check   # biome lint/format + tsc --noEmit
npm test        # vitest test suite
npm run build   # compile TypeScript to dist/
```

## Docs

- [SETUP.md](SETUP.md) — step-by-step node setup and systemd service guide
- [skills/agentd/SKILL.md](skills/agentd/SKILL.md) — instructions a coding agent can load to work on a node
- [docs/design.md](docs/design.md) — architecture, security model, what is built and what is not

## License

MIT
