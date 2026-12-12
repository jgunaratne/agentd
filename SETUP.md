# Setting up an agentd node

This guide is written for a coding agent that sets up one node on the machine
it is running on. Follow it in order.

## What you get, and what you do not

At the end, a daemon runs on this machine. It executes file operations and
shell commands for callers that present a valid token.

**The daemon is not reachable from other machines.** It listens on a loopback
address over plain HTTP and refuses any other address, because TLS is not
implemented yet. Calls between nodes, the web debug view and the
MCP endpoint are not implemented either. See `docs/design.md`.

Tested on one machine only: x86-64 Linux, Node 24, bash 5.3. On macOS or a
Raspberry Pi the steps are expected to be the same, but nobody has run them.

## Rules for the agent

1. Run the steps in order. Each step has a check with an expected result.
2. If a check fails, stop. Report the step, the command and its full output.
   Do not work around a failure.
3. Do not use `sudo`. Do not change firewall rules, proxies or system-wide
   configuration. Do not try to expose the port to other machines.
4. Do not change the source code.
5. Do not print, log or store a long-lived token. Step 5 uses a temporary token
   and revokes it. The operator creates the real tokens.
6. On macOS or a Raspberry Pi, report every difference from the expected
   results, including ones that look harmless.

## Inputs

Ask the operator for any value you do not have. Do not guess.

| Name | Meaning | Default |
| :--- | :--- | :--- |
| `REPO_DIR` | Directory that holds this repository on this machine | none |
| `PROJECT_DIR` | Directory the node works in when a call names no other | none |
| `NODE_NAME` | Name other nodes and callers will see | the hostname |
| `PORT` | Loopback port to listen on | `8443` |

Getting the repository onto the machine is the operator's job. It has no
published location yet.

```bash
export REPO_DIR=/absolute/path/to/agentd
export PROJECT_DIR=/absolute/path/to/project
export NODE_NAME=my-node
export PORT=8443
```

## Step 1: check the prerequisites

```bash
node --version
bash --version | head -1
curl --version | head -1
```

Expected: Node 22.19 or newer. Only Node 24 has been tested. `npm` is needed
only for step 2A.

## Step 2: get a build

Use 2A or 2B.

**2A. Build on this machine.**

```bash
cd "$REPO_DIR" && npm install && npm run build
```

A warning that install scripts for `esbuild` were blocked does not matter. The
build does not use it.

**2B. Use a build made elsewhere.** The compiled output has no native modules,
so a build from another machine works. `REPO_DIR` must contain `bin/`, `dist/`
and `package.json`.

**Check, for both:**

```bash
cd "$REPO_DIR" && bin/agentd --help | head -1
```

Expected: `agentd 0.1.0`. If it prints `not built yet`, step 2 did not
finish.

## Step 3: know where state lives

Tokens are stored in `~/.agentd/tokens.json`. Set `AGENTD_HOME` to
use another directory. The directory is created on first use with mode 0700,
and the file has mode 0600. Only hashes of tokens are stored.

Nothing to run in this step.

## Step 4: start the node once, by hand

```bash
cd "$REPO_DIR"
bin/agentd serve --listen "127.0.0.1:$PORT" --cwd "$PROJECT_DIR" --name "$NODE_NAME" \
  > /tmp/agentd-setup.log 2>&1 &
echo $! > /tmp/agentd-setup.pid
sleep 1
cat /tmp/agentd-setup.log
```

If a local reverse proxy sits in front of the node, also pass
`--client-address-header NAME` (for example `--client-address-header x-forwarded-for`,
matching the header the proxy sets) so failed-login throttling is keyed per
client rather than per proxy. The daemon uses the last comma-separated entry
when the peer is loopback and falls back to the socket address otherwise.

Expected first line:

```
agentd node "my-node" listening on http://127.0.0.1:8443
```

A line that starts with `No tokens exist yet` is normal on a new node. A line
that starts with `Agent runs receive` appears when an env file was loaded.

If the log shows `EADDRINUSE`, the port is taken. Stop and ask the operator for
another port.

## Step 5: verify with a temporary token

The token is held in a shell variable and never printed.

```bash
cd "$REPO_DIR"
URL="http://127.0.0.1:$PORT"
TOKEN=$(bin/agentd token create --name setup-check --scope exec --ttl-days 1 | awk '/^token:/ {print $2}')

curl --noproxy '*' -s "$URL/healthz"; echo
curl --noproxy '*' -s -o /dev/null -w '%{http_code}\n' "$URL/v1/info"
curl --noproxy '*' -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $TOKEN" "$URL/v1/info"
curl --noproxy '*' -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"command":"pwd"}' "$URL/v1/tasks"; echo
```

Expected, in order:

1. `ok`
2. `401`
3. `200`
4. One line of JSON that contains `"state":"exited"`, `"exitCode":0`, and a
   `stdout` equal to `PROJECT_DIR` followed by a newline.

Then revoke the temporary token and confirm that it stopped working:

```bash
bin/agentd token revoke "$(bin/agentd token list | awk '/setup-check/ {print $1}')"
curl --noproxy '*' -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $TOKEN" "$URL/v1/info"
unset TOKEN
```

Expected: `Revoked` followed by an ID, then `401`.

## Step 6: stop the hand-started node

```bash
kill "$(cat /tmp/agentd-setup.pid)"
sleep 1
kill -0 "$(cat /tmp/agentd-setup.pid)" 2>/dev/null && echo "still running" || echo "stopped"
rm -f /tmp/agentd-setup.pid /tmp/agentd-setup.log
```

Expected: `stopped`.

## Step 7: keep it running (Linux with systemd user services)

This is how one arm64 Linux server runs its node: enabled, started and
restarted as a user service, with lingering on. It has not been tried on other
systems. After starting it, repeat the `healthz` check from step 5. To read
the service's log, use `journalctl --user-unit agentd.service -n 20 --no-pager`.

Write `~/.config/systemd/user/agentd.service`, with the four inputs
replaced by their real values. systemd does not expand shell variables here.

```ini
[Unit]
Description=agentd node
After=network.target

[Service]
ExecStart=REPO_DIR/bin/agentd serve --listen 127.0.0.1:PORT --cwd PROJECT_DIR --name NODE_NAME
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
```

```bash
systemd-analyze --user verify ~/.config/systemd/user/agentd.service
systemctl --user daemon-reload
systemctl --user enable --now agentd.service
systemctl --user status agentd.service --no-pager | head -5
```

Two things can go wrong here:

- The service cannot find `node`. Run `command -v node`. If it is not in
  `/usr/bin` or `/usr/local/bin`, add a line `Environment=PATH=<directory of
  node>:/usr/bin:/bin` under `[Service]`.
- The service stops when the user logs out. Keeping it running needs
  `loginctl enable-linger`, which may require privileges. Report this to the
  operator; do not use `sudo`.

On macOS there are no service instructions yet. Report that step 7 was skipped.

## Optional: let the node start an agent

Skip this section unless the operator asked for it.

A node can start agent programs that are installed on it. Tested with a
stand-in program only. No real agent CLI has been run through a node.

1. Write `agents.json` in the state directory (`~/.agentd/agents.json`
   by default). The operator supplies the program and its flags. For jtui, its
   usage text gives this form, with the operator's model ID:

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

   `{prompt}` must appear in an argument, never in the program name.

2. Keys come from one env file. Name it explicitly: add
   `--env-file /absolute/path/to/.env` to the `serve` command. Without the
   flag the node looks for `.env` beside the installation (`REPO_DIR/.env`),
   but that default has not been tested. Do not create, print or copy the env
   file's contents. If it is missing, report that to the operator.

3. Restart the node, then check with a temporary exec token as in step 5:

   ```bash
   curl --noproxy '*' -s -H "Authorization: Bearer $TOKEN" "$URL/v1/agents"; echo
   ```

   Expected: JSON that lists the agent's name and description. An answer with
   `bad_agent_config` means `agents.json` is malformed; its message says why.

Do not start a real agent run as part of setup. A run calls a model, which
costs money and sends files to the model provider. That is the operator's
decision.

## Step 8: report

Tell the operator:

- The node name, `127.0.0.1` and the port.
- The versions printed in step 1, and the operating system and CPU type.
- Which of 2A or 2B was used.
- The result of every check in steps 2, 4, 5 and 6.
- Whether step 7 was done, skipped or failed, and why.
- Anything that differed from this guide.

## For the operator

Create the real tokens yourself. A token is shown once.

```bash
bin/agentd token create --name laptop --scope exec
bin/agentd token list
bin/agentd token revoke ID
```

Scopes are cumulative: `read`, `write`, `exec`, `admin`.

- A token with `exec` scope is a shell for this account. It can also start
  any configured agent.
- A token with `read` or `write` scope can read every file this account can
  read, except env files (`.env`, `.env.local` and similar), the env file the
  node was started with, and the node's state directory. The tools are not
  confined to `PROJECT_DIR`.
- That protection does not apply to `exec` scope. A shell command or an agent
  can read those files, so treat an exec token like the keys themselves.

To use the node from another machine today, the only route that needs no
change on the node is an SSH tunnel that you open yourself, for example
`ssh -L 8443:127.0.0.1:8443 user@server`. If you put a local TLS reverse proxy
in front of the loopback port instead, pass `--client-address-header NAME`
(matching the header the proxy sets, such as `x-forwarded-for`) so failed
authentication throttling counts per client rather than sharing one counter for
the proxy. The header logic is covered by unit tests on loopback; live traffic
through a proxy is verified with `/healthz` and `/v1/info`.

## Using a node from another machine

The same program is the client. On the other machine, get a build (step 2),
put a token in a file that only you can read, and point the client at the
node's address:

```bash
mkdir -p ~/.agentd && chmod 700 ~/.agentd
printf '%s' 'PASTE_TOKEN_HERE' > ~/.agentd/client-token && chmod 600 ~/.agentd/client-token
export AGENTD_URL=https://node.example AGENTD_TOKEN_FILE=~/.agentd/client-token

bin/agentd remote info
bin/agentd remote exec "git status" --cwd project
bin/agentd remote tool read '{"path":"README.md"}' --cwd project
bin/agentd remote agents
bin/agentd remote agent jtui "Summarize this project." --cwd project
```

`--cwd` names a directory on the node, relative to the node's own. `exec` and
`agent` print output as it arrives, in steps of about two seconds, and exit
with the remote exit code. Ctrl-C kills the remote task.

These commands were run from x86-64 Linux against a node behind a TLS reverse
proxy. An agent run calls a model on the node's key.

## Asking a node to revise its own code

`agentd remote revise "INSTRUCTION"` asks the node to change its own source.
It needs an admin token. One of the node's agents edits a copy, the node runs
check, tests and build on it, then restarts into the new build and puts the old
one back if the new one does not come up. Add `--agent NAME` when the node has
more than one agent.

This works only on a node that runs from a git checkout with a clean working
tree and was started with `bin/agentd serve`. It calls a model on the node's
key, and it leaves a new local commit that nothing pushes.

## Connecting two nodes

Each node needs a token that the other one created. On node A:

```bash
bin/agentd token create --name node-b --scope exec     # give this token to B
```

On node B, save that token in a file that only you can read, then:

```bash
bin/agentd peer add a --url https://node-a.example --token-file /path/to/token-from-a
bin/agentd peer list
```

Do the same in the other direction so that A can call B. After that, add
`--node NAME` to a remote command to have the node you call carry it out on its
peer, and use `remote say` and `remote messages` to share notes:

```bash
bin/agentd remote exec "uname -a" --node a
bin/agentd remote say "build is green"
bin/agentd remote messages
```

A caller needs at least the scope of the token its node holds for the peer.
Tried between two nodes on one machine, not yet between two computers.

## Removing a node

```bash
systemctl --user disable --now agentd.service
rm -f ~/.config/systemd/user/agentd.service
systemctl --user daemon-reload
rm -rf ~/.agentd
```

The last command deletes every token. Remove `REPO_DIR` separately.
