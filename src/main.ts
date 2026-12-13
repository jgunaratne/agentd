import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentdClient, AgentdError } from "./client/client.ts";
import { ClientTokenStore, normalizeServerKey, parseTokenFileContent } from "./client/tokens.ts";
import { loadEnvFile } from "./daemon/env-file.ts";
import { EventLog } from "./daemon/events.ts";
import { isLoopbackHost, startDaemon } from "./daemon/http.ts";
import { DEFAULT_PAGE_USER, MIN_PASSWORD_CHARS, PagePassword } from "./daemon/page-password.ts";
import { isPeerName, PeerStore } from "./daemon/peers.ts";
import { createPathGuard } from "./daemon/protect.ts";
import { RESTART_EXIT_CODE, RevisionManager } from "./daemon/revisions.ts";
import type { TaskSnapshot } from "./daemon/tasks.ts";
import { TaskManager } from "./daemon/tasks.ts";
import { isScope, SCOPES, TokenStore } from "./daemon/tokens.ts";
import { VERSION } from "./version.ts";

/** Where the CLI writes. Tests pass their own. */
export interface Output {
	out(text: string): void;
	err(text: string): void;
}

const STANDARD_OUTPUT: Output = {
	out: (text) => {
		process.stdout.write(text);
	},
	err: (text) => {
		process.stderr.write(text);
	},
};

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LISTEN = "127.0.0.1:8443";
/** The directory that holds `dist/` or `src/`. */
const INSTALL_ROOT = fileURLToPath(new URL("..", import.meta.url));

const USAGE = `agentd ${VERSION}

Usage:
  agentd serve [--listen HOST:PORT] [--cwd DIR] [--name NAME] [--env-file FILE] [--client-address-header NAME] [--no-debug]
  agentd token create --name NAME --scope ${SCOPES.join("|")} [--ttl-days N]
  agentd token list
  agentd token revoke ID

  agentd page-password set [--user NAME]
  agentd page-password status
  agentd page-password clear

  agentd peer add NAME --url URL --token-file FILE
  agentd peer list
  agentd peer remove NAME

  agentd remote info
  agentd remote agents
  agentd remote exec "COMMAND" [--cwd DIR] [--timeout-ms N]
  agentd remote agent NAME "PROMPT" [--cwd DIR] [--timeout-ms N]
  agentd remote tool NAME 'JSON_ARGS' [--cwd DIR]
  agentd remote revise "INSTRUCTION" [--agent NAME]
  agentd remote peers
  agentd remote say "TEXT"
  agentd remote messages [--after ID]
  agentd remote token set --url URL [--token-file FILE]
  agentd remote token list
  agentd remote token remove URL

Remote commands call another node. They need its address in --url or
$AGENTD_URL, and a token in --token-file, $AGENTD_TOKEN_FILE, $AGENTD_TOKEN,
or ~/.agentd/client-tokens.json (managed with "agentd remote token"). A token
file may hold either a single token or a JSON object mapping server URLs to
tokens.
--cwd names a directory on that node. exec and agent print output as it
arrives and exit with the remote exit code.

revise asks the other node to change its own code: an agent there edits a
copy, the node checks, tests and builds it, then restarts into the new build
and puts the old one back if that fails. It needs an admin token.

The page password guards the /debug and /jtui pages: the browser asks for a
user name and password before showing them. They live in STATE_DIR/page-password
as one line, USER:PASSWORD, which you may edit by hand (an empty password locks
the pages). set [--user NAME] reads the password from the terminal without
echoing it, or from standard input when that is not a terminal, and stores only
a hash; the user name defaults to the account agentd runs as. A change takes
effect at once, without a restart.

A peer is another node that this one may call, with a token the peer issued.
Add --node NAME to a remote command to have it carried out on a peer of the
node you call. say posts a message that the node passes on to its peers.

Every command accepts --state-dir DIR. The state directory defaults to
$AGENTD_HOME, then ~/.agentd. A node set up under the earlier name keeps using
$REMOTE_AGENT_HOME or ~/.remote-agent until ~/.agentd exists.
`;

class UsageError extends Error {}

const BOOLEAN_FLAGS = new Set(["no-debug"]);

interface Parsed {
	positional: string[];
	flags: Map<string, string>;
	switches: Set<string>;
}

function parse(argv: string[]): Parsed {
	const positional: string[] = [];
	const flags = new Map<string, string>();
	const switches = new Set<string>();
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index] ?? "";
		if (!argument.startsWith("--")) {
			positional.push(argument);
			continue;
		}
		const equals = argument.indexOf("=");
		if (equals !== -1) {
			flags.set(argument.slice(2, equals), argument.slice(equals + 1));
			continue;
		}
		const name = argument.slice(2);
		if (BOOLEAN_FLAGS.has(name)) {
			switches.add(name);
			continue;
		}
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) throw new UsageError(`Flag ${argument} needs a value.`);
		flags.set(name, value);
		index++;
	}
	return { positional, flags, switches };
}

/**
 * Where a node keeps its tokens and agent list.
 *
 * An installation made under the project's earlier name, remote-agent, keeps
 * working: its variable and its directory are used when the new ones are
 * absent, so an upgrade does not appear to lose every token.
 */
export function resolveStateDirectory(
	flag: string | undefined,
	environment: Record<string, string | undefined>,
	home: string,
	exists: (path: string) => boolean = existsSync,
): string {
	const chosen = flag ?? environment.AGENTD_HOME ?? environment.REMOTE_AGENT_HOME;
	if (chosen) return resolve(chosen);
	const current = join(home, ".agentd");
	const legacy = join(home, ".remote-agent");
	return !exists(current) && exists(legacy) ? legacy : current;
}

function stateDirectory(flags: Map<string, string>): string {
	return resolveStateDirectory(flags.get("state-dir"), process.env, homedir());
}

function tokenCommand(parsed: Parsed, output: Output): number {
	const store = new TokenStore(join(stateDirectory(parsed.flags), "tokens.json"));
	const action = parsed.positional[1];

	if (action === "create") {
		const name = parsed.flags.get("name");
		const scope = parsed.flags.get("scope");
		if (!name) throw new UsageError("token create needs --name.");
		if (!isScope(scope)) throw new UsageError(`token create needs --scope, one of: ${SCOPES.join(", ")}.`);
		const days = parsed.flags.get("ttl-days");
		let ttlMs: number | undefined;
		if (days !== undefined) {
			const value = Number(days);
			if (!Number.isFinite(value) || value <= 0) throw new UsageError("--ttl-days must be a positive number.");
			ttlMs = value * DAY_MS;
		}
		const { token, record } = store.create({ name, scope, ttlMs });
		output.out(`token: ${token}\n`);
		output.out(`id: ${record.id}  name: ${record.name}  scope: ${record.scope}\n`);
		output.out(`expires: ${new Date(record.expiresAt).toISOString()}\n`);
		output.out("Store the token now. It is not shown again.\n");
		return 0;
	}

	if (action === "list") {
		const records = store.list();
		if (records.length === 0) output.out("No tokens.\n");
		for (const record of records) {
			const expires = new Date(record.expiresAt).toISOString();
			output.out(`${record.id}  ${record.scope.padEnd(5)}  expires ${expires}  ${record.name}\n`);
		}
		return 0;
	}

	if (action === "revoke") {
		const id = parsed.positional[2];
		if (!id) throw new UsageError("token revoke needs a token id.");
		if (!store.revoke(id)) {
			output.err(`agentd: no token with id ${id}.\n`);
			return 1;
		}
		output.out(`Revoked ${id}.\n`);
		return 0;
	}

	throw new UsageError("token needs one of: create, list, revoke.");
}

/** Reads a line from the terminal without echoing it, or all of standard input when it is not a terminal. */
async function readSecret(prompt: string, output: Output): Promise<string> {
	const input = process.stdin;
	if (!input.isTTY) {
		const chunks: Buffer[] = [];
		for await (const chunk of input) chunks.push(chunk as Buffer);
		return Buffer.concat(chunks)
			.toString("utf8")
			.replace(/\r?\n$/, "");
	}
	output.err(prompt);
	input.setRawMode(true);
	input.resume();
	return await new Promise<string>((resolveSecret, rejectSecret) => {
		let secret = "";
		const finish = (error?: Error) => {
			input.off("data", onData);
			input.setRawMode(false);
			input.pause();
			output.err("\n");
			if (error) rejectSecret(error);
			else resolveSecret(secret);
		};
		const onData = (data: Buffer) => {
			for (const character of data.toString("utf8")) {
				if (character === "\r" || character === "\n") return finish();
				if (character === "\u0003" || character === "\u0004") return finish(new UsageError("Cancelled."));
				if (character === "\u007f" || character === "\b") secret = secret.slice(0, -1);
				else secret += character;
			}
		};
		input.on("data", onData);
	});
}

async function pagePasswordCommand(parsed: Parsed, output: Output): Promise<number> {
	const action = parsed.positional[1];
	const password = new PagePassword(join(stateDirectory(parsed.flags), "page-password"));
	if (action === "status") {
		output.out(
			password.isSet()
				? `The page password is set for user ${password.user() ?? "?"}.\n`
				: "No page password is set; /debug and /jtui are open.\n",
		);
		return 0;
	}
	if (action === "clear") {
		password.clear();
		output.out("Page password cleared; /debug and /jtui are open.\n");
		return 0;
	}
	if (action === "set") {
		const first = await readSecret(`New page password (at least ${MIN_PASSWORD_CHARS} characters): `, output);
		if (process.stdin.isTTY) {
			const second = await readSecret("Again: ", output);
			if (first !== second) throw new UsageError("The passwords do not match. Nothing changed.");
		}
		try {
			password.set(first, parsed.flags.get("user") ?? DEFAULT_PAGE_USER);
		} catch (error) {
			throw new UsageError(error instanceof Error ? error.message : String(error));
		}
		output.out(`Page password set for user ${password.user()}. /debug and /jtui now ask for it.\n`);
		return 0;
	}
	throw new UsageError("page-password needs one of: set, status, clear.");
}

async function serve(parsed: Parsed, output: Output): Promise<number> {
	const listen = parsed.flags.get("listen") ?? DEFAULT_LISTEN;
	const separator = listen.lastIndexOf(":");
	if (separator === -1) throw new UsageError(`--listen needs HOST:PORT, got ${listen}.`);
	const host = listen.slice(0, separator).replace(/^\[|\]$/g, "");
	const port = Number(listen.slice(separator + 1));
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`Invalid port in --listen ${listen}.`);
	if (!isLoopbackHost(host)) {
		throw new UsageError(
			`Cannot listen on ${host}. TLS is not implemented yet, so only a loopback address is allowed.`,
		);
	}

	const name = parsed.flags.get("name") ?? hostname();
	const state = stateDirectory(parsed.flags);
	const tokens = new TokenStore(join(state, "tokens.json"));
	const tasks = new TaskManager();
	// Agent runs reuse one env file for their keys. By default it is the `.env`
	// beside this installation.
	const envFile = resolve(parsed.flags.get("env-file") ?? join(INSTALL_ROOT, ".env"));
	const agentEnv = loadEnvFile(envFile);
	const clientAddressHeader = parsed.flags.get("client-address-header")?.toLowerCase();
	const eventLog = parsed.switches.has("no-debug") ? false : new EventLog();

	let exitCode = 0;
	let stop: () => void = () => {};
	const stopped = new Promise<void>((resolveStop) => {
		stop = resolveStop;
	});
	// The launcher sets this when it supervises the node. Only then can the node
	// restart into a new build and be rolled back, so only then may it revise itself.
	const trialFile = process.env.AGENTD_TRIAL_FILE;
	const revisions =
		trialFile && existsSync(join(INSTALL_ROOT, ".git"))
			? new RevisionManager({
					sourceDir: INSTALL_ROOT,
					directory: join(state, "revisions"),
					tasks,
					agentEnv,
					requestRestart: () => {
						exitCode = RESTART_EXIT_CODE;
						stop();
					},
				})
			: undefined;

	const daemon = await startDaemon({
		name,
		version: VERSION,
		tokens,
		tasks,
		defaultCwd: resolve(parsed.flags.get("cwd") ?? process.cwd()),
		clientAddressHeader,
		agentsPath: join(state, "agents.json"),
		agentEnv,
		guard: createPathGuard({ envFile, stateDirectory: state }),
		eventLog,
		revisions,
		peers: new PeerStore(join(state, "peers.json")),
		pagePassword: new PagePassword(join(state, "page-password")),
		host,
		port,
	});
	output.out(`agentd node "${name}" listening on ${daemon.url}\n`);
	// Listening is the proof the launcher waits for before it keeps a new build.
	if (trialFile) rmSync(trialFile, { force: true });
	if (revisions) {
		await revisions.resume();
		output.out("Self-revision is available.\n");
	}
	const variables = Object.keys(agentEnv).length;
	if (variables > 0) output.out(`Agent runs receive ${variables} variable(s) from ${envFile}\n`);
	if (tokens.list().length === 0) {
		output.err("No tokens exist yet. Create one with: agentd token create --name NAME --scope exec\n");
	}

	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	await stopped;
	tasks.dispose();
	await daemon.close();
	return exitCode;
}

const REMOTE_ACTIONS = ["info", "agents", "exec", "agent", "tool", "revise", "peers", "say", "messages", "token"];

function readTokenForUrl(path: string, baseUrl: string): string {
	let raw: string;
	try {
		raw = readFileSync(resolve(path), "utf8");
	} catch {
		throw new UsageError(`Cannot read the token file ${path}.`);
	}
	let token: string | undefined;
	try {
		token = parseTokenFileContent(raw, baseUrl);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new UsageError(`Cannot parse the token file ${path}: ${message}`);
	}
	if (!token) throw new UsageError(`No token for ${baseUrl} in ${path}.`);
	return token;
}

function resolveRemoteToken(parsed: Parsed, baseUrl: string): string {
	const flagTokenFile = parsed.flags.get("token-file");
	if (flagTokenFile) return readTokenForUrl(flagTokenFile, baseUrl);

	const envToken = process.env.AGENTD_TOKEN?.trim();
	if (envToken) return envToken;

	const envTokenFile = process.env.AGENTD_TOKEN_FILE;
	if (envTokenFile) return readTokenForUrl(envTokenFile, baseUrl);

	const state = stateDirectory(parsed.flags);
	const stored = new ClientTokenStore(join(state, "client-tokens.json")).get(baseUrl);
	if (stored) return stored;

	const fallbackFile = join(state, "client-token");
	if (existsSync(fallbackFile)) {
		const fallback = parseTokenFileContent(readFileSync(fallbackFile, "utf8"), baseUrl);
		if (fallback) return fallback;
	}

	throw new UsageError(
		`Remote commands need a token for ${baseUrl}. Save one with "agentd remote token set --url ${baseUrl}", or pass --token-file, $AGENTD_TOKEN_FILE or $AGENTD_TOKEN.`,
	);
}

function connect(parsed: Parsed): AgentdClient {
	const baseUrl = parsed.flags.get("url") ?? process.env.AGENTD_URL;
	if (!baseUrl) throw new UsageError("Remote commands need --url or $AGENTD_URL.");
	const token = resolveRemoteToken(parsed, baseUrl);
	return new AgentdClient({ baseUrl, token, node: parsed.flags.get("node") });
}

function remoteTokenCommand(parsed: Parsed, output: Output): number {
	const store = new ClientTokenStore(join(stateDirectory(parsed.flags), "client-tokens.json"));
	const action = parsed.positional[2];

	if (action === "list") {
		const urls = store.list();
		if (urls.length === 0) output.out("No client tokens.\n");
		for (const url of urls) output.out(`${url}\n`);
		return 0;
	}

	if (action === "set") {
		const url = parsed.flags.get("url") ?? parsed.positional[3] ?? process.env.AGENTD_URL;
		if (!url) throw new UsageError("remote token set needs --url.");
		const tokenFile = parsed.flags.get("token-file");
		let token: string | undefined;
		if (tokenFile) {
			token = readTokenForUrl(tokenFile, url);
		} else if (process.env.AGENTD_TOKEN?.trim()) {
			token = process.env.AGENTD_TOKEN.trim();
		} else if (!process.stdin.isTTY) {
			token = readFileSync(0, "utf8").trim();
		} else {
			throw new UsageError("remote token set needs --token-file, $AGENTD_TOKEN, or a token on stdin.");
		}
		if (!token) throw new UsageError("Token cannot be empty.");
		const key = store.set(url, token);
		output.out(`Saved token for ${key}.\n`);
		return 0;
	}

	if (action === "remove") {
		const url = parsed.flags.get("url") ?? parsed.positional[3];
		if (!url) throw new UsageError("remote token remove needs a URL.");
		if (!store.remove(url)) {
			output.err(`agentd: no client token for ${url}.\n`);
			return 1;
		}
		output.out(`Removed token for ${normalizeServerKey(url)}.\n`);
		return 0;
	}

	throw new UsageError("remote token needs one of: set, list, remove.");
}

function readTokenFile(path: string | undefined): string {
	if (!path) throw new UsageError("This command needs --token-file.");
	try {
		return readFileSync(resolve(path), "utf8").trim();
	} catch {
		throw new UsageError(`Cannot read the token file ${path}.`);
	}
}

async function peerCommand(parsed: Parsed, output: Output): Promise<number> {
	const store = new PeerStore(join(stateDirectory(parsed.flags), "peers.json"));
	const action = parsed.positional[1];
	const name = parsed.positional[2];

	if (action === "list") {
		const peers = store.list();
		if (peers.length === 0) output.out("No peers.\n");
		for (const peer of peers) output.out(`${peer.name}  ${peer.scope.padEnd(5)}  ${peer.url}\n`);
		return 0;
	}
	if (action === "add") {
		const url = parsed.flags.get("url");
		if (!name || !isPeerName(name)) {
			throw new UsageError('peer add needs a NAME of lowercase letters, digits, "-" or "_".');
		}
		if (!url) throw new UsageError("peer add needs --url.");
		const token = readTokenFile(parsed.flags.get("token-file"));
		// Ask the peer what this token may do, which also proves it works.
		try {
			const info = await new AgentdClient({ baseUrl: url, token }).info();
			if (!isScope(info.scope)) throw new AgentdError(0, "bad_response", "The peer reported an unknown scope.");
			store.add({ name, url, token, scope: info.scope });
			output.out(`Added peer ${name}: node "${info.name}" at ${url}, scope ${info.scope}.\n`);
			return 0;
		} catch (error) {
			if (!(error instanceof AgentdError)) throw error;
			output.err(`agentd: could not add ${name}: ${error.message}\n`);
			return 1;
		}
	}
	if (action === "remove") {
		if (!name) throw new UsageError("peer remove needs a peer name.");
		if (!store.remove(name)) {
			output.err(`agentd: no peer named ${name}.\n`);
			return 1;
		}
		output.out(`Removed ${name}.\n`);
		return 0;
	}
	throw new UsageError("peer needs one of: add, list, remove.");
}

/** The exit code for a finished remote task, following shell conventions. */
function exitStatus(task: TaskSnapshot): number {
	if (task.state === "timed_out") return 124;
	if (task.state === "killed") return 130;
	return task.exitCode ?? 1;
}

function optionalNumber(parsed: Parsed, flag: string): number | undefined {
	const text = parsed.flags.get(flag);
	if (text === undefined) return undefined;
	const value = Number(text);
	if (!Number.isFinite(value) || value <= 0) throw new UsageError(`--${flag} must be a positive number.`);
	return value;
}

async function remote(parsed: Parsed, output: Output): Promise<number> {
	const action = parsed.positional[1];
	if (action === undefined || !REMOTE_ACTIONS.includes(action)) {
		throw new UsageError(`remote needs one of: ${REMOTE_ACTIONS.join(", ")}.`);
	}
	if (action === "token") return remoteTokenCommand(parsed, output);
	const first = parsed.positional[2];
	const second = parsed.positional[3];
	if (action === "exec" && !first) throw new UsageError('remote exec needs a command, as one argument: "COMMAND".');
	if (action === "agent" && (!first || !second)) throw new UsageError('remote agent needs NAME and "PROMPT".');
	if (action === "tool" && !first) throw new UsageError("remote tool needs a tool name.");
	if (action === "revise" && !first) throw new UsageError('remote revise needs an instruction: "INSTRUCTION".');
	if (action === "say" && !first) throw new UsageError('remote say needs a message: "TEXT".');
	let toolArgs: Record<string, unknown> = {};
	if (action === "tool" && second !== undefined) {
		let parsedArgs: unknown;
		try {
			parsedArgs = JSON.parse(second);
		} catch {
			throw new UsageError("remote tool needs its arguments as a JSON object.");
		}
		if (typeof parsedArgs !== "object" || parsedArgs === null || Array.isArray(parsedArgs)) {
			throw new UsageError("remote tool needs its arguments as a JSON object.");
		}
		toolArgs = parsedArgs as Record<string, unknown>;
	}

	const client = connect(parsed);
	const start = { cwd: parsed.flags.get("cwd"), timeoutMs: optionalNumber(parsed, "timeout-ms") };
	// Ctrl-C stops the remote task, not only this process.
	const controller = new AbortController();
	const interrupt = (): void => controller.abort();
	process.once("SIGINT", interrupt);
	const follow = { onStdout: output.out, onStderr: output.err, signal: controller.signal };
	try {
		if (action === "info") {
			const info = await client.info();
			output.out(`${info.name}  agentd ${info.version}  ${info.platform}/${info.arch}\n`);
			output.out(`scope: ${info.scope}\ncwd: ${info.cwd}\n`);
			output.out(`tools: ${info.tools.map((tool) => tool.name).join(", ")}\n`);
			return 0;
		}
		if (action === "agents") {
			const agents = await client.listAgents();
			if (agents.length === 0) output.out("No agents.\n");
			for (const agent of agents) output.out(`${agent.name}  ${agent.description}\n`);
			return 0;
		}
		if (action === "exec") return exitStatus(await client.run(first ?? "", start, follow));
		if (action === "agent") return exitStatus(await client.runAgent(first ?? "", second ?? "", start, follow));
		if (action === "peers") {
			const peers = await client.listPeers();
			if (peers.length === 0) output.out("No peers.\n");
			for (const peer of peers) output.out(`${peer.name}  ${peer.scope.padEnd(5)}  ${peer.url}\n`);
			return 0;
		}
		if (action === "say") {
			const message = await client.postMessage(first ?? "");
			output.out(`posted as ${message.from} on ${message.node}\n`);
			return 0;
		}
		if (action === "messages") {
			for (const message of await client.listMessages(optionalNumber(parsed, "after") ?? 0)) {
				const time = new Date(message.timestamp).toISOString();
				output.out(`${message.id}  ${time}  ${message.from}@${message.node}: ${message.text}\n`);
			}
			return 0;
		}
		if (action === "revise") {
			const final = await client.revise(first ?? "", {
				agent: parsed.flags.get("agent"),
				onState: (state) => output.out(`${state}\n`),
				onStep: (step) => {
					const mark = step.state === "exited" && step.exitCode === 0 ? "ok  " : "FAIL";
					output.out(`  ${mark} ${step.name} (${Math.round(step.durationMs / 1000)}s)\n`);
					if (mark === "FAIL" && step.output) output.err(`${step.output}\n`);
				},
			});
			if (final.commit) output.out(`commit ${final.commit.slice(0, 7)}\n`);
			if (final.reason) output.err(`${final.reason}\n`);
			return final.state === "applied" || final.state === "no_changes" ? 0 : 1;
		}

		const result = await client.tool(first ?? "", toolArgs, start.cwd);
		const parts =
			typeof result.content === "string" ? [{ type: "text" as const, text: result.content }] : result.content;
		for (const part of parts) {
			const text = part.type === "text" ? part.text : `[${part.mimeType} image, ${part.data.length} base64 characters]`;
			(result.isError ? output.err : output.out)(`${text}\n`);
		}
		return result.isError ? 1 : 0;
	} catch (error) {
		if (!(error instanceof AgentdError)) throw error;
		const where = error.status === 0 ? error.code : `${error.code}, HTTP ${error.status}`;
		output.err(`agentd: ${error.message} (${where})\n`);
		return 1;
	} finally {
		process.removeListener("SIGINT", interrupt);
	}
}

/** Run the CLI. Returns the process exit code. */
export async function main(argv: string[], output: Output = STANDARD_OUTPUT): Promise<number> {
	if (argv.includes("--help") || argv.includes("-h")) {
		output.out(USAGE);
		return 0;
	}
	try {
		const parsed = parse(argv);
		const command = parsed.positional[0];
		if (command === "serve") return await serve(parsed, output);
		if (command === "token") return tokenCommand(parsed, output);
		if (command === "page-password") return await pagePasswordCommand(parsed, output);
		if (command === "peer") return await peerCommand(parsed, output);
		if (command === "remote") return await remote(parsed, output);
		if (command === "help") {
			output.out(USAGE);
			return 0;
		}
		throw new UsageError(command === undefined ? "No command given." : `Unknown command "${command}".`);
	} catch (error) {
		if (!(error instanceof UsageError)) throw error;
		output.err(`agentd: ${error.message}\n\n${USAGE}`);
		return 2;
	}
}
