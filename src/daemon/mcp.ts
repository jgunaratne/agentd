import { platform } from "node:os";
import { resolve } from "node:path";
import { FILE_TOOLS, type JsonSchema, type PathGuard, type ToolOutput, truncateOutput } from "../tools/index.ts";
import { type AgentDefinition, buildArgv, MAX_PROMPT_CHARS } from "./agents.ts";
import type { TaskManager, TaskSnapshot } from "./tasks.ts";
import { type Scope, scopeAllows } from "./tokens.ts";

/** Protocol revisions this endpoint answers to, newest first. */
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_WAIT_MS = 20_000;
const MAX_WAIT_MS = 30_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const DEFAULT_AGENT_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

/** computeruse names all its tools this way; none of the node's own do. */
const COMPUTER_TOOL = /^computer_/;

const COMPUTER_INSTRUCTIONS =
	" The computer_* tools use a screen, mouse and keyboard: computer_list names the computers, computer_open starts, " +
	"computer_act does one thing and returns a screenshot, and computer_close ends. Say what you are doing in `say`; a " +
	"person may be watching, and some actions wait for their approval.";

export interface McpOptions {
	name: string;
	version: string;
	defaultCwd: string;
	tasks: TaskManager;
	guard?: PathGuard;
	/** The agents this node may start. Called on every use. */
	agents: () => AgentDefinition[];
	agentEnv?: Record<string, string>;
	/** Sends one request to computeruse's own MCP endpoint, if this node has one. Called on every use. */
	computer?: (request: unknown, signal: AbortSignal) => Promise<unknown> | undefined;
}

/** What to send back: a JSON body, or nothing for a notification. */
export interface McpReply {
	status: number;
	body?: unknown;
}

interface McpTool {
	name: string;
	description: string;
	scope: Scope;
	parameters: JsonSchema;
	run(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolOutput>;
}

function clamp(value: unknown, fallback: number, minimum: number, maximum: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(Math.max(value, minimum), maximum);
}

/** A finished or running task as text for a model, in the style of jtui's bash tool. */
function describeTask(task: TaskSnapshot, waitedMs: number): ToolOutput {
	const sections: string[] = [];
	if (task.stdout.trim()) sections.push(task.stdout.trimEnd());
	if (task.stderr.trim()) sections.push(`stderr:\n${task.stderr.trimEnd()}`);
	if (task.state === "running") {
		sections.unshift(`Still running after ${Math.round(waitedMs / 1000)}s. Task id: ${task.id}`);
		sections.push(
			`Call task_read with task_id "${task.id}", stdout_offset ${task.nextStdoutOffset} and ` +
				`stderr_offset ${task.nextStderrOffset} for the rest, or task_kill to stop it.`,
		);
		return { content: truncateOutput(sections.join("\n\n")) };
	}
	if (task.state === "timed_out") sections.unshift("The command timed out and was killed.");
	if (task.state === "killed") sections.unshift("The command was killed.");
	if (task.state === "exited" && task.exitCode !== 0) sections.push(`Exit code: ${task.exitCode}`);
	return {
		content: truncateOutput(sections.join("\n\n") || "(no output)"),
		isError: task.state !== "exited" || task.exitCode !== 0,
	};
}

/**
 * Build the Model Context Protocol endpoint for a node.
 *
 * It is stateless: there is no session, every request stands alone, and each
 * answer is one JSON body. A command that outlives a request is continued with
 * `task_read`.
 */
export function createMcpHandler(
	options: McpOptions,
): (message: unknown, scope: Scope, signal: AbortSignal) => Promise<McpReply> {
	const cwdFrom = (value: unknown): string =>
		typeof value === "string" && value.length > 0 ? resolve(options.defaultCwd, value) : options.defaultCwd;
	const cwdParameter = {
		type: "string",
		description: `Directory on ${options.name} to run in. Relative to ${options.defaultCwd}, which is the default.`,
	};

	async function waitFor(task: TaskSnapshot, args: Record<string, unknown>): Promise<ToolOutput> {
		const waitMs = clamp(args.wait_ms, DEFAULT_WAIT_MS, 0, MAX_WAIT_MS);
		await options.tasks.wait(task.id, waitMs);
		return describeTask(options.tasks.snapshot(task.id) ?? task, waitMs);
	}

	const tools: McpTool[] = [
		...FILE_TOOLS.map((tool) => ({
			name: tool.name,
			description: tool.description,
			scope: tool.scope as Scope,
			parameters: tool.parameters,
			run: (args: Record<string, unknown>, signal: AbortSignal) =>
				tool.execute(args as never, { cwd: options.defaultCwd, signal, guard: options.guard }),
		})),
		{
			name: "bash",
			scope: "exec",
			description:
				`Run a shell command with bash on ${options.name}. Use this for builds, tests, git and anything the ` +
				"file tools do not cover. Each call starts in the directory given by cwd; a cd does not carry over. " +
				"If the command is still running when the wait ends, the result says so and gives a task id for task_read. " +
				"Avoid interactive commands; they will hang until the timeout.",
			parameters: {
				type: "object",
				properties: {
					command: { type: "string", description: "Shell command to run." },
					cwd: cwdParameter,
					timeout_ms: {
						type: "number",
						description: `Kill the command after this long. Defaults to ${DEFAULT_COMMAND_TIMEOUT_MS}.`,
					},
					wait_ms: {
						type: "number",
						description: `How long to wait for it to finish before answering. Defaults to ${DEFAULT_WAIT_MS}, at most ${MAX_WAIT_MS}.`,
					},
				},
				required: ["command"],
			},
			run: async (args) => {
				if (typeof args.command !== "string" || args.command.length === 0) {
					return { content: "command must be a non-empty string.", isError: true };
				}
				const task = options.tasks.start({
					command: args.command,
					cwd: cwdFrom(args.cwd),
					timeoutMs: clamp(args.timeout_ms, DEFAULT_COMMAND_TIMEOUT_MS, 1, MAX_TIMEOUT_MS),
				});
				return waitFor(task, args);
			},
		},
		{
			name: "task_read",
			scope: "exec",
			description:
				"Read a command or agent run that was still running: its state and the output after the given offsets. " +
				"Waits for it to finish, up to wait_ms.",
			parameters: {
				type: "object",
				properties: {
					task_id: { type: "string", description: "The task id from bash or agent_start." },
					stdout_offset: { type: "number", description: "Skip this many characters of standard output." },
					stderr_offset: { type: "number", description: "Skip this many characters of standard error." },
					wait_ms: {
						type: "number",
						description: `How long to wait for it to finish. Defaults to ${DEFAULT_WAIT_MS}, at most ${MAX_WAIT_MS}.`,
					},
				},
				required: ["task_id"],
			},
			run: async (args) => {
				const id = typeof args.task_id === "string" ? args.task_id : "";
				if (!options.tasks.snapshot(id)) return { content: `No task with id "${id}".`, isError: true };
				const waitMs = clamp(args.wait_ms, DEFAULT_WAIT_MS, 0, MAX_WAIT_MS);
				await options.tasks.wait(id, waitMs);
				const task = options.tasks.snapshot(id, {
					stdoutOffset: typeof args.stdout_offset === "number" ? args.stdout_offset : undefined,
					stderrOffset: typeof args.stderr_offset === "number" ? args.stderr_offset : undefined,
				});
				return task ? describeTask(task, waitMs) : { content: `No task with id "${id}".`, isError: true };
			},
		},
		{
			name: "task_kill",
			scope: "exec",
			description: "Stop a running command or agent run.",
			parameters: {
				type: "object",
				properties: { task_id: { type: "string", description: "The task id from bash or agent_start." } },
				required: ["task_id"],
			},
			run: async (args) => {
				const id = typeof args.task_id === "string" ? args.task_id : "";
				if (!options.tasks.kill(id)) return { content: `No task with id "${id}".`, isError: true };
				await options.tasks.wait(id, MAX_WAIT_MS);
				return { content: `Task ${id} is ${options.tasks.snapshot(id)?.state ?? "gone"}.` };
			},
		},
		{
			name: "agent_start",
			scope: "exec",
			description:
				`Start one of the agent programs installed on ${options.name} with a prompt, for example a coding agent. ` +
				"The result gives a task id; read the agent's output with task_read.",
			parameters: {
				type: "object",
				properties: {
					agent: { type: "string", description: "Name of the agent. Omit it to list the agents this node has." },
					prompt: { type: "string", description: "What the agent should do." },
					cwd: cwdParameter,
				},
			},
			run: async (args) => {
				const agents = options.agents();
				const names = agents.map((agent) => `${agent.name}${agent.description ? ` (${agent.description})` : ""}`);
				const agent = agents.find((candidate) => candidate.name === args.agent);
				if (!agent) {
					const known = names.length > 0 ? names.join(", ") : "none";
					return { content: `Agents on ${options.name}: ${known}.`, isError: args.agent !== undefined };
				}
				const prompt = args.prompt;
				if (typeof prompt !== "string" || prompt.length === 0 || prompt.length > MAX_PROMPT_CHARS) {
					return { content: `prompt must be a string of 1 to ${MAX_PROMPT_CHARS} characters.`, isError: true };
				}
				if (prompt.includes("\0")) return { content: "prompt must not contain NUL.", isError: true };
				const task = options.tasks.startProcess({
					argv: buildArgv(agent, prompt),
					label: `agent:${agent.name}`,
					cwd: cwdFrom(args.cwd),
					env: options.agentEnv,
					timeoutMs: agent.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS,
				});
				return waitFor(task, { wait_ms: 0 });
			},
		},
	];

	const instructions =
		`These tools act on the computer named "${options.name}" (${platform()}), not on the machine you run on. ` +
		`Relative paths resolve against ${options.defaultCwd} on that computer. ` +
		"Use read, list, glob and grep to look around, edit and write to change files, and bash for commands.";

	/**
	 * Ask computeruse, which speaks MCP itself, and return its result. Undefined when this node has none.
	 * Its tools can type into a terminal, so they need the same scope as running a command.
	 */
	async function askComputer(method: string, params: unknown, scope: Scope, signal: AbortSignal): Promise<unknown> {
		if (!scopeAllows(scope, "exec")) return undefined;
		const answer = await options.computer?.({ jsonrpc: "2.0", id: 1, method, params }, signal);
		if (answer === undefined) return undefined;
		const { result, error } = answer as { result?: unknown; error?: { code: number; message: string } };
		if (error) throw new RpcError(error.code, error.message);
		return result;
	}

	/** computeruse's tools, or none while it is not running: the node's own tools must keep working. */
	async function computerTools(scope: Scope, signal: AbortSignal): Promise<unknown[]> {
		try {
			const listed = (await askComputer("tools/list", {}, scope, signal)) as { tools?: { name: string }[] } | undefined;
			return (listed?.tools ?? []).filter((tool) => COMPUTER_TOOL.test(tool.name));
		} catch {
			return [];
		}
	}

	async function callTool(params: unknown, scope: Scope, signal: AbortSignal): Promise<unknown> {
		const request = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
		if (typeof request.name === "string" && COMPUTER_TOOL.test(request.name)) {
			try {
				const result = await askComputer("tools/call", params, scope, signal);
				if (result !== undefined) return result;
			} catch (error) {
				if (error instanceof RpcError) throw error;
				const text = error instanceof Error ? error.message : String(error);
				return { content: [{ type: "text", text }], isError: true };
			}
		}
		const tool = tools.find((candidate) => candidate.name === request.name);
		if (!tool) throw new RpcError(INVALID_PARAMS, `Unknown tool: ${String(request.name)}`);
		const args = request.arguments ?? {};
		if (typeof args !== "object" || args === null || Array.isArray(args)) {
			throw new RpcError(INVALID_PARAMS, "arguments must be an object.");
		}
		let output: ToolOutput;
		if (!scopeAllows(scope, tool.scope)) {
			output = { content: `This token has scope ${scope}; ${tool.name} needs ${tool.scope}.`, isError: true };
		} else {
			const given = args as Record<string, unknown>;
			const missing = (tool.parameters.required ?? []).filter((key) => given[key] === undefined);
			try {
				output =
					missing.length > 0
						? { content: `Missing required argument(s): ${missing.join(", ")}`, isError: true }
						: await tool.run(given, signal);
			} catch (error) {
				output = { content: error instanceof Error ? error.message : String(error), isError: true };
			}
		}
		const content = typeof output.content === "string" ? [{ type: "text", text: output.content }] : output.content;
		return { content, isError: output.isError === true };
	}

	return async (message, scope, signal) => {
		if (typeof message !== "object" || message === null || Array.isArray(message)) {
			return { status: 400, body: rpcError(null, INVALID_REQUEST, "Send one JSON-RPC request per POST.") };
		}
		const request = message as Record<string, unknown>;
		const id = request.id;
		if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
			return { status: 400, body: rpcError(id ?? null, INVALID_REQUEST, "Not a JSON-RPC 2.0 request.") };
		}
		// A message without an id is a notification or a response; neither gets an answer.
		if (id === undefined || id === null) return { status: 202 };

		try {
			let result: unknown;
			if (request.method === "initialize") {
				const params = (request.params ?? {}) as Record<string, unknown>;
				const wanted = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
				result = {
					protocolVersion: PROTOCOL_VERSIONS.includes(wanted) ? wanted : PROTOCOL_VERSIONS[0],
					capabilities: { tools: {} },
					serverInfo: { name: "agentd", version: options.version },
					instructions:
						(await computerTools(scope, signal)).length > 0 ? instructions + COMPUTER_INSTRUCTIONS : instructions,
				};
			} else if (request.method === "ping") {
				result = {};
			} else if (request.method === "tools/list") {
				result = {
					tools: [
						...tools
							.filter((tool) => scopeAllows(scope, tool.scope))
							.map((tool) => ({
								name: tool.name,
								description: tool.description,
								inputSchema: tool.parameters,
								annotations: { readOnlyHint: tool.scope === "read" },
							})),
						...(await computerTools(scope, signal)),
					],
				};
			} else if (request.method === "tools/call") {
				result = await callTool(request.params, scope, signal);
			} else {
				throw new RpcError(METHOD_NOT_FOUND, `Method not found: ${request.method}`);
			}
			return { status: 200, body: { jsonrpc: "2.0", id, result } };
		} catch (error) {
			if (error instanceof RpcError) return { status: 200, body: rpcError(id, error.code, error.message) };
			throw error;
		}
	};
}

class RpcError extends Error {
	readonly code: number;

	constructor(code: number, message: string) {
		super(message);
		this.code = code;
	}
}

function rpcError(id: unknown, code: number, message: string): unknown {
	return { jsonrpc: "2.0", id, error: { code, message } };
}

/** The reply for a POST body that is not JSON at all. */
export const MCP_PARSE_ERROR: McpReply = {
	status: 400,
	body: rpcError(null, PARSE_ERROR, "The body is not valid JSON."),
};
