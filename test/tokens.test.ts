import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_TOKEN_TTL_MS, MAX_TOKEN_TTL_MS, scopeAllows, TokenStore } from "../src/daemon/tokens.ts";

let directory: string;
let path: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "remote-agent-tokens-"));
	path = join(directory, "state", "tokens.json");
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("scopeAllows", () => {
	it("treats scopes as a ladder", () => {
		expect(scopeAllows("exec", "read")).toBe(true);
		expect(scopeAllows("write", "write")).toBe(true);
		expect(scopeAllows("read", "write")).toBe(false);
		expect(scopeAllows("exec", "admin")).toBe(false);
		expect(scopeAllows("admin", "exec")).toBe(true);
	});
});

describe("TokenStore", () => {
	it("verifies a token it created and rejects others", () => {
		const store = new TokenStore(path);
		const { token, record } = store.create({ name: "laptop", scope: "exec" });
		expect(token.startsWith("ra_")).toBe(true);
		expect(store.verify(token)).toEqual(record);
		expect(store.verify(`${token}x`)).toBeUndefined();
		expect(store.verify("")).toBeUndefined();
	});

	it("stores only a hash, in a file only the owner can read", () => {
		const store = new TokenStore(path);
		const { token } = store.create({ name: "laptop", scope: "read" });
		const onDisk = readFileSync(path, "utf8");
		expect(onDisk).not.toContain(token);
		expect(onDisk).not.toContain(token.slice(3));
		expect(statSync(path).mode & 0o777).toBe(0o600);
	});

	it("rejects an expired token", () => {
		const store = new TokenStore(path);
		const { token, record } = store.create({ name: "short", scope: "read", ttlMs: 1000 }, 5000);
		expect(record.expiresAt).toBe(6000);
		expect(store.verify(token, 5999)).toEqual(record);
		expect(store.verify(token, 6000)).toBeUndefined();
	});

	it("applies the default lifetime and caps a long one", () => {
		const store = new TokenStore(path);
		expect(store.create({ name: "a", scope: "read" }, 0).record.expiresAt).toBe(DEFAULT_TOKEN_TTL_MS);
		expect(store.create({ name: "b", scope: "read", ttlMs: MAX_TOKEN_TTL_MS * 2 }, 0).record.expiresAt).toBe(
			MAX_TOKEN_TTL_MS,
		);
	});

	it("revokes by id", () => {
		const store = new TokenStore(path);
		const kept = store.create({ name: "kept", scope: "read" });
		const dropped = store.create({ name: "dropped", scope: "exec" });
		expect(store.revoke(dropped.record.id)).toBe(true);
		expect(store.revoke(dropped.record.id)).toBe(false);
		expect(store.verify(dropped.token)).toBeUndefined();
		expect(store.verify(kept.token)).toEqual(kept.record);
		expect(store.list()).toEqual([kept.record]);
	});

	it("sees a revocation made through another store on the same file", () => {
		const daemon = new TokenStore(path);
		const { token, record } = daemon.create({ name: "laptop", scope: "exec" });
		expect(daemon.verify(token)).toEqual(record);

		const operator = new TokenStore(path);
		expect(operator.revoke(record.id)).toBe(true);
		expect(daemon.verify(token)).toBeUndefined();
	});

	it("starts empty when the file does not exist", () => {
		expect(new TokenStore(path).list()).toEqual([]);
	});
});
