import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PAGE_USER, PagePassword } from "../src/daemon/page-password.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "agentd-pw-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("PagePassword", () => {
	it("is open until set, then checks the password", () => {
		const password = new PagePassword(join(root, "state", "page-password"));
		expect(password.isSet()).toBe(false);
		expect(password.verify("anyone", "anything")).toBe(true);
		password.set("correct horse");
		expect(password.isSet()).toBe(true);
		expect(password.user()).toBe(DEFAULT_PAGE_USER);
		expect(password.verify(DEFAULT_PAGE_USER, "correct horse")).toBe(true);
		expect(password.verify(`not-${DEFAULT_PAGE_USER}`, "correct horse")).toBe(false);
		expect(password.verify(DEFAULT_PAGE_USER, "wrong horse")).toBe(false);
		password.clear();
		expect(password.verify("anyone", "wrong horse")).toBe(true);
	});

	it("stores only a hash, readable by the owner alone", () => {
		const password = new PagePassword(join(root, "page-password"));
		password.set("correct horse");
		const stored = readFileSync(password.path, "utf8");
		expect(stored).not.toContain("correct horse");
		expect(stored.startsWith(`${DEFAULT_PAGE_USER}:scrypt$`)).toBe(true);
		expect(statSync(password.path).mode & 0o777).toBe(0o600);
	});

	it("reads a hand-written user:password line and locks on an empty password", () => {
		const password = new PagePassword(join(root, "page-password"));
		writeFileSync(password.path, "# comment\n\nowner:plain text pw\n");
		expect(password.verify("owner", "plain text pw")).toBe(true);
		expect(password.verify("owner", "plain text")).toBe(false);
		expect(password.verify("other", "plain text pw")).toBe(false);
		writeFileSync(password.path, "owner:\n");
		expect(password.verify("owner", "")).toBe(false);
	});

	it("refuses a short password", () => {
		expect(() => new PagePassword(join(root, "page-password")).set("short")).toThrow(/at least/);
	});
});
