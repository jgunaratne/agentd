import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { type RunningDaemon, startDaemon } from "../src/daemon/http.ts";
import { TaskManager } from "../src/daemon/tasks.ts";
import { TokenStore } from "../src/daemon/tokens.ts";

let upstream: Server;
let daemon: RunningDaemon;
let exec: string;
let read: string;
let seen: { url?: string; authorization?: string; body: string }[];

beforeEach(async () => {
	seen = [];
	upstream = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => {
			body += chunk;
		});
		request.on("end", () => {
			seen.push({ url: request.url, authorization: request.headers.authorization, body });
			if (request.url === "/api/mcp") {
				const { method, params } = JSON.parse(body);
				const result =
					method === "tools/list"
						? { tools: [{ name: "computer_act", description: "d", inputSchema: {} }, { name: "bash" }] }
						: { content: [{ type: "image", data: "AA==", mimeType: "image/png" }], isError: false, params };
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
				return;
			}
			response.writeHead(201, { "content-type": "application/json", "set-cookie": "secret=1" });
			response.end('{"ok":true}');
		});
	});
	upstream.on("upgrade", (request, socket) => {
		seen.push({ url: request.url, authorization: request.headers.authorization, body: "" });
		socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nhello");
	});
	await new Promise<void>((ready) => upstream.listen(0, "127.0.0.1", ready));
	process.env.AGENTD_COMPUTER_PORT = String((upstream.address() as AddressInfo).port);
	const dir = mkdtempSync(join(tmpdir(), "agentd-computer-"));
	const tokens = new TokenStore(join(dir, "tokens.json"));
	exec = tokens.create({ name: "phone", scope: "exec" }).token;
	read = tokens.create({ name: "reader", scope: "read" }).token;
	daemon = await startDaemon({
		name: "n",
		version: "0",
		tokens,
		tasks: new TaskManager(),
		defaultCwd: dir,
		host: "127.0.0.1",
		port: 0,
	});
});

afterEach(async () => {
	delete process.env.AGENTD_COMPUTER_PORT;
	await daemon.close();
	upstream.close();
});

const call = (token: string | undefined, path = "/computer/api/threads?x=1", method = "POST") =>
	fetch(daemon.url + path, {
		method,
		headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
		body: method === "POST" ? '{"a":1}' : undefined,
	});

test("passes calls on without the node's token or upstream cookies", async () => {
	const response = await call(exec);
	expect(response.status).toBe(201);
	expect(await response.json()).toEqual({ ok: true });
	expect(response.headers.get("set-cookie")).toBeNull();
	expect(seen).toEqual([{ url: "/api/threads?x=1", authorization: undefined, body: '{"a":1}' }]);
});

test("needs a token with scope exec", async () => {
	expect((await call(undefined)).status).toBe(401);
	expect((await call("wrong")).status).toBe(401);
	expect((await call(read)).status).toBe(403);
	expect(seen).toEqual([]);
});

test("does not exist unless it is switched on", async () => {
	delete process.env.AGENTD_COMPUTER_PORT;
	expect((await call(exec)).status).toBe(404);
});

test("says when computeruse is not running", async () => {
	await new Promise((closed) => upstream.close(closed));
	expect((await call(exec)).status).toBe(502);
});

const upgrade = (token: string) =>
	new Promise<string>((done) => {
		const url = new URL(daemon.url);
		const socket = connect(Number(url.port), url.hostname, () => {
			socket.write(
				`GET /computer/api/events/ws HTTP/1.1\r\nHost: n\r\nAuthorization: Bearer ${token}\r\n` +
					"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: a\r\nSec-WebSocket-Version: 13\r\n\r\n",
			);
		});
		let text = "";
		socket.on("data", (chunk) => {
			text += chunk;
		});
		socket.on("close", () => done(text));
	});

test("passes sockets on, with the same check", async () => {
	expect(await upgrade(exec)).toContain("hello");
	expect(seen).toEqual([{ url: "/api/events/ws", authorization: undefined, body: "" }]);
	expect(await upgrade(read)).toContain("401");
	expect(seen).toHaveLength(1);
});

interface Result {
	tools: { name: string }[];
	instructions: string;
	content: { type: string; text: string }[];
	isError: boolean;
}

const mcp = async (token: string, method: string, params: unknown = {}) => {
	const response = await fetch(`${daemon.url}/mcp`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
		body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
	});
	return (await response.json()) as { id: number; result: Result; error?: { message: string } };
};
const names = async (token: string) => (await mcp(token, "tools/list")).result.tools.map((tool) => tool.name);

test("offers the computer tools over MCP next to its own", async () => {
	const listed = await names(exec);
	expect(listed).toContain("computer_act");
	expect(listed.filter((name) => name === "bash")).toHaveLength(1); // only computer_* is taken over
	expect((await mcp(exec, "initialize")).result.instructions).toContain("computer_open");

	const params = { name: "computer_act", arguments: { session: "s", action: "screenshot" } };
	const answer = await mcp(exec, "tools/call", params);
	expect(answer.id).toBe(7);
	expect(answer.result.content[0]?.type).toBe("image");
	expect(JSON.parse(seen.at(-1)?.body ?? "").params).toEqual(params);
	expect(seen.at(-1)?.authorization).toBeUndefined();
});

test("keeps the computer tools from tokens without scope exec", async () => {
	expect(await names(read)).not.toContain("computer_act");
	expect((await mcp(read, "tools/call", { name: "computer_act", arguments: {} })).error?.message).toContain(
		"Unknown tool",
	);
	expect(seen).toEqual([]);
});

test("its own tools keep working while computeruse is away", async () => {
	await new Promise((closed) => upstream.close(closed));
	expect(await names(exec)).toContain("bash");
	const answer = await mcp(exec, "tools/call", { name: "computer_act", arguments: {} });
	expect(answer.result.isError).toBe(true);
	expect(answer.result.content[0]?.text).toContain("not running");
	delete process.env.AGENTD_COMPUTER_PORT;
	expect((await mcp(exec, "tools/call", { name: "computer_act", arguments: {} })).error?.message).toContain(
		"Unknown tool",
	);
});
