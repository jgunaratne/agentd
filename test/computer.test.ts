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
