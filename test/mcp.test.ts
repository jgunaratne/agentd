import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningDaemon, startDaemon } from "../src/daemon/http.ts";
import { createPathGuard } from "../src/daemon/protect.ts";
import { TaskManager } from "../src/daemon/tasks.ts";
import { TokenStore } from "../src/daemon/tokens.ts";

let root: string;
let workspace: string;
let tasks: TaskManager;
let daemon: RunningDaemon;
let execToken: string;
let readToken: string;
let nextId = 1;

beforeEach(async () => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "agentd-mcp-")));
	workspace = join(root, "workspace");
	mkdirSync(workspace);
	const store = new TokenStore(join(root, "state", "tokens.json"));
	execToken = store.create({ name: "runner", scope: "exec" }).token;
	readToken = store.create({ name: "reader", scope: "read" }).token;
	writeFileSync(
		join(root, "state", "agents.json"),
		JSON.stringify({
			agents: {
				echo: { description: "Prints its prompt", command: ["bash", "-c", "printf '%s' \"$1\"", "x", "{prompt}"] },
			},
		}),
	);
	tasks = new TaskManager({ killGraceMs: 200 });
	daemon = await startDaemon({
		name: "test-node",
		version: "0.0.0",
		tokens: store,
		tasks,
		defaultCwd: workspace,
		agentsPath: join(root, "state", "agents.json"),
		guard: createPathGuard({ stateDirectory: join(root, "state") }),
		host: "127.0.0.1",
		port: 0,
	});
});

afterEach(async () => {
	tasks.dispose();
	await daemon.close();
	rmSync(root, { recursive: true, force: true });
});

interface Reply {
	status: number;
	body: { id?: unknown; result?: Record<string, unknown>; error?: { code: number; message: string } } | undefined;
}

async function post(message: unknown, token: string | null = execToken): Promise<Reply> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
	};
	if (token !== null) headers.authorization = `Bearer ${token}`;
	const response = await fetch(`${daemon.url}/mcp`, {
		method: "POST",
		headers,
		body: typeof message === "string" ? message : JSON.stringify(message),
	});
	const text = await response.text();
	return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

function rpc(method: string, params?: unknown, token?: string): Promise<Reply> {
	return post({ jsonrpc: "2.0", id: nextId++, method, params }, token ?? execToken);
}

function listedTools(reply: Reply): Record<string, unknown>[] {
	const tools = reply.body?.result?.tools;
	return Array.isArray(tools) ? (tools as Record<string, unknown>[]) : [];
}

interface ToolResult {
	text: string;
	isError: boolean;
}

async function call(name: string, args: Record<string, unknown>, token?: string): Promise<ToolResult> {
	const reply = await rpc("tools/call", { name, arguments: args }, token);
	const result = reply.body?.result as { content: { type: string; text: string }[]; isError: boolean };
	return { text: result.content.map((part) => part.text).join("\n"), isError: result.isError };
}

describe("POST /mcp", () => {
	it("initializes with the caller's protocol version, tools capability and instructions", async () => {
		const reply = await rpc("initialize", {
			protocolVersion: "2025-03-26",
			capabilities: {},
			clientInfo: { name: "t" },
		});
		expect(reply.status).toBe(200);
		expect(reply.body?.result).toMatchObject({
			protocolVersion: "2025-03-26",
			capabilities: { tools: {} },
			serverInfo: { name: "agentd", version: "0.0.0" },
		});
		expect(String(reply.body?.result?.instructions)).toContain('"test-node"');
		const unknown = await rpc("initialize", { protocolVersion: "1999-01-01" });
		expect(unknown.body?.result?.protocolVersion).toBe("2025-06-18");
	});

	it("answers ping, accepts notifications without a body, and rejects unknown methods", async () => {
		expect((await rpc("ping")).body?.result).toEqual({});
		const notified = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
		expect(notified).toEqual({ status: 202, body: undefined });
		expect((await rpc("resources/list")).body?.error?.code).toBe(-32601);
	});

	it("lists only the tools the token's scope allows", async () => {
		const names = async (token: string): Promise<unknown[]> =>
			listedTools(await rpc("tools/list", undefined, token)).map((tool) => tool.name);
		expect(await names(readToken)).toEqual(["read", "list", "glob", "grep"]);
		expect(await names(execToken)).toEqual([
			"read",
			"write",
			"edit",
			"list",
			"glob",
			"grep",
			"bash",
			"task_read",
			"task_kill",
			"agent_start",
		]);
		const read = listedTools(await rpc("tools/list"))[0];
		expect(read).toMatchObject({ name: "read", inputSchema: { type: "object", required: ["path"] } });
		expect(read?.annotations).toEqual({ readOnlyHint: true });
	});

	it("runs file tools, and refuses protected files and tools above the token's scope", async () => {
		expect((await call("write", { path: "a.txt", content: "one\n" })).text).toContain("Created a.txt");
		expect((await call("read", { path: "a.txt" }, readToken)).text).toContain("1\tone");

		const refused = await call("write", { path: "b.txt", content: "x" }, readToken);
		expect(refused).toEqual({ text: "This token has scope read; write needs write.", isError: true });
		const guarded = await call("read", { path: join(root, "state", "tokens.json") });
		expect(guarded.isError).toBe(true);
		expect(guarded.text).toContain("protected");
		expect(await call("read", {})).toEqual({ text: "Missing required argument(s): path", isError: true });
	});

	it("runs a command to the end and reports its exit code", async () => {
		mkdirSync(join(workspace, "sub"));
		expect(await call("bash", { command: "pwd", cwd: "sub" })).toEqual({
			text: join(workspace, "sub"),
			isError: false,
		});
		expect(await call("bash", { command: "echo out; echo err >&2; exit 2" })).toEqual({
			text: "out\n\nstderr:\nerr\n\nExit code: 2",
			isError: true,
		});
		expect(await call("bash", { command: "true" })).toEqual({ text: "(no output)", isError: false });
	});

	it("hands back a task id for a slow command, then reads and kills it", async () => {
		const started = await call("bash", { command: "echo first; sleep 0.6; echo second", wait_ms: 100 });
		expect(started.isError).toBe(false);
		expect(started.text).toContain("Still running");
		expect(started.text).toContain("first");
		const id = /Task id: (\w+)/.exec(started.text)?.[1] ?? "";
		const offset = Number(/stdout_offset (\d+)/.exec(started.text)?.[1]);

		const rest = await call("task_read", { task_id: id, stdout_offset: offset, wait_ms: 5000 });
		expect(rest).toEqual({ text: "second", isError: false });

		const sleeper = await call("bash", { command: "sleep 30", wait_ms: 0 });
		const sleeperId = /Task id: (\w+)/.exec(sleeper.text)?.[1] ?? "";
		expect((await call("task_kill", { task_id: sleeperId })).text).toBe(`Task ${sleeperId} is killed.`);
		expect((await call("task_read", { task_id: sleeperId })).text).toContain("The command was killed.");
		expect((await call("task_read", { task_id: "missing" })).isError).toBe(true);
	});

	it("lists agents and starts one", async () => {
		expect(await call("agent_start", {})).toEqual({
			text: "Agents on test-node: echo (Prints its prompt).",
			isError: false,
		});
		expect((await call("agent_start", { agent: "nobody", prompt: "x" })).isError).toBe(true);

		const started = await call("agent_start", { agent: "echo", prompt: "$(id) stays text" });
		const id = /Task id: (\w+)/.exec(started.text)?.[1] ?? "";
		expect(await call("task_read", { task_id: id, wait_ms: 5000 })).toEqual({
			text: "$(id) stays text",
			isError: false,
		});
	});

	it("reports an unknown tool as a protocol error", async () => {
		const reply = await rpc("tools/call", { name: "teleport", arguments: {} });
		expect(reply.body?.error).toEqual({ code: -32602, message: "Unknown tool: teleport" });
	});

	it("needs a token, takes POST only, and rejects what is not a JSON-RPC request", async () => {
		expect((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, null)).status).toBe(401);
		const viaGet = await fetch(`${daemon.url}/mcp`, { headers: { authorization: `Bearer ${execToken}` } });
		expect(viaGet.status).toBe(405);
		expect((await post("{not json")).status).toBe(400);
		const notRpc = await post({ hello: "world", id: 5 });
		expect(notRpc.status).toBe(400);
		expect(notRpc.body?.error?.code).toBe(-32600);
	});
});
