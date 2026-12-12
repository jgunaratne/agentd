import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "./daemon/env-file.ts";
import { EventLog } from "./daemon/events.ts";
import { isLoopbackHost, startDaemon } from "./daemon/http.ts";
import { createPathGuard } from "./daemon/protect.ts";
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
		host,
		port,
	});
	output.out(`agentd node "${name}" listening on ${daemon.url}\n`);
	const variables = Object.keys(agentEnv).length;
	if (variables > 0) output.out(`Agent runs receive ${variables} variable(s) from ${envFile}\n`);
	if (tokens.list().length === 0) {
		output.err("No tokens exist yet. Create one with: agentd token create --name NAME --scope exec\n");
	}

	await new Promise<void>((stop) => {
		process.once("SIGINT", () => stop());
		process.once("SIGTERM", () => stop());
	});
	tasks.dispose();
	await daemon.close();
	return 0;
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
