import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPathGuard, isEnvFileName } from "../src/daemon/protect.ts";

let root: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "remote-agent-protect-")));
	mkdirSync(join(root, "state"));
	mkdirSync(join(root, "project"));
	writeFileSync(join(root, "state", "tokens.json"), "{}");
	writeFileSync(join(root, "keys.txt"), "KEY=secret\n");
	writeFileSync(join(root, "project", ".env"), "KEY=secret\n");
	writeFileSync(join(root, "project", "a.txt"), "plain\n");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("isEnvFileName", () => {
	it("matches env files that may hold keys and not their examples", () => {
		expect([".env", ".env.local", ".env.production"].map(isEnvFileName)).toEqual([true, true, true]);
		expect([".env.example", ".env.sample", ".env.template", "env", ".envrc", "a.env"].map(isEnvFileName)).toEqual([
			false,
			false,
			false,
			false,
			false,
			false,
		]);
	});
});

describe("createPathGuard", () => {
	const guard = () => createPathGuard({ envFile: join(root, "keys.txt"), stateDirectory: join(root, "state") });

	it("allows an ordinary file, including one that does not exist yet", async () => {
		expect(await guard()(join(root, "project", "a.txt"))).toBeUndefined();
		expect(await guard()(join(root, "project", "new", "file.txt"))).toBeUndefined();
	});

	it("refuses env files by name, existing or not", async () => {
		expect(await guard()(join(root, "project", ".env"))).toContain("protected");
		expect(await guard()(join(root, "project", ".env.local"))).toContain("protected");
	});

	it("refuses the configured env file whatever it is called", async () => {
		expect(await guard()(join(root, "keys.txt"))).toContain("protected");
	});

	it("refuses the state directory and everything in it", async () => {
		expect(await guard()(join(root, "state"))).toContain("protected");
		expect(await guard()(join(root, "state", "tokens.json"))).toContain("protected");
		expect(await guard()(join(root, "state", "new.json"))).toContain("protected");
		expect(await guard()(join(root, "state-other"))).toBeUndefined();
	});

	it("follows symlinks to a protected file or directory", async () => {
		symlinkSync(join(root, "project", ".env"), join(root, "project", "innocent.txt"));
		symlinkSync(join(root, "keys.txt"), join(root, "project", "alias.txt"));
		symlinkSync(join(root, "state"), join(root, "project", "shortcut"));
		expect(await guard()(join(root, "project", "innocent.txt"))).toContain("protected");
		expect(await guard()(join(root, "project", "alias.txt"))).toContain("protected");
		expect(await guard()(join(root, "project", "shortcut", "tokens.json"))).toContain("protected");
	});
});
