import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TokenStore } from "../src/daemon/tokens.ts";
import { main, type Output, resolveStateDirectory } from "../src/main.ts";

let state: string;
let printed: { out: string; err: string };
let output: Output;

beforeEach(() => {
	state = mkdtempSync(join(tmpdir(), "agentd-cli-"));
	printed = { out: "", err: "" };
	output = {
		out: (text) => {
			printed.out += text;
		},
		err: (text) => {
			printed.err += text;
		},
	};
});

afterEach(() => {
	rmSync(state, { recursive: true, force: true });
});

function run(...argv: string[]): Promise<number> {
	return main([...argv, "--state-dir", state], output);
}

describe("token commands", () => {
	it("creates a token that the store accepts, lists it without the secret, and revokes it", async () => {
		expect(await run("token", "create", "--name", "laptop", "--scope", "exec")).toBe(0);
		const token = /^token: (\S+)$/m.exec(printed.out)?.[1] ?? "";
		const store = new TokenStore(join(state, "tokens.json"));
		const record = store.verify(token);
		expect(record).toMatchObject({ name: "laptop", scope: "exec" });

		printed.out = "";
		expect(await run("token", "list")).toBe(0);
		expect(printed.out).toContain("laptop");
		expect(printed.out).toContain(record?.id ?? "missing");
		expect(printed.out).not.toContain(token);

		expect(await run("token", "revoke", record?.id ?? "")).toBe(0);
		expect(store.verify(token)).toBeUndefined();
		expect(await run("token", "revoke", record?.id ?? "")).toBe(1);
	});

	it("honours --ttl-days", async () => {
		const before = Date.now();
		expect(await run("token", "create", "--name", "short", "--scope", "read", "--ttl-days", "2")).toBe(0);
		const [record] = new TokenStore(join(state, "tokens.json")).list();
		const lifetime = (record?.expiresAt ?? 0) - before;
		expect(lifetime).toBeGreaterThanOrEqual(2 * 24 * 60 * 60 * 1000);
		expect(lifetime).toBeLessThan(2 * 24 * 60 * 60 * 1000 + 60_000);
	});

	it("rejects an unknown scope with exit code 2 and the usage text", async () => {
		expect(await run("token", "create", "--name", "x", "--scope", "root")).toBe(2);
		expect(printed.err).toContain("--scope");
		expect(printed.err).toContain("Usage:");
	});
});

describe("main", () => {
	it("prints usage for --help and fails on an unknown command", async () => {
		expect(await main(["--help"], output)).toBe(0);
		expect(printed.out).toContain("Usage:");
		expect(await run("teleport")).toBe(2);
		expect(printed.err).toContain('Unknown command "teleport"');
	});

	it("refuses to serve on a non-loopback address", async () => {
		expect(await run("serve", "--listen", "0.0.0.0:0")).toBe(2);
		expect(printed.err).toContain("loopback");
	});
});

describe("resolveStateDirectory", () => {
	const none = () => false;

	it("prefers the flag, then AGENTD_HOME, then the earlier variable", () => {
		const environment = { AGENTD_HOME: "/new", REMOTE_AGENT_HOME: "/old" };
		expect(resolveStateDirectory("/flag", environment, "/home/u", none)).toBe("/flag");
		expect(resolveStateDirectory(undefined, environment, "/home/u", none)).toBe("/new");
		expect(resolveStateDirectory(undefined, { REMOTE_AGENT_HOME: "/old" }, "/home/u", none)).toBe("/old");
	});

	it("defaults to ~/.agentd on a new machine", () => {
		expect(resolveStateDirectory(undefined, {}, "/home/u", none)).toBe("/home/u/.agentd");
	});

	it("keeps using ~/.remote-agent until ~/.agentd exists", () => {
		const onlyLegacy = (path: string) => path === "/home/u/.remote-agent";
		expect(resolveStateDirectory(undefined, {}, "/home/u", onlyLegacy)).toBe("/home/u/.remote-agent");
		expect(resolveStateDirectory(undefined, {}, "/home/u", () => true)).toBe("/home/u/.agentd");
	});
});
