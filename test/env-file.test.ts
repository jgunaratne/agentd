import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadEnvFile, parseEnvFile } from "../src/daemon/env-file.ts";

describe("parseEnvFile", () => {
	it("reads assignments and skips comments and blank lines", () => {
		expect(parseEnvFile("# a comment\n\nFIRST=one\nSECOND = two \n")).toEqual({ FIRST: "one", SECOND: "two" });
	});

	it("accepts export, quotes and Windows line endings", () => {
		const text = "export A=1\r\nB=\"two words\"\r\nC='keeps # hash'\r\n";
		expect(parseEnvFile(text)).toEqual({ A: "1", B: "two words", C: "keeps # hash" });
	});

	it("ends an unquoted value at a comment and keeps equals signs in values", () => {
		expect(parseEnvFile("KEY=abc=def # trailing\nURL=http://x/#frag\n")).toEqual({
			KEY: "abc=def",
			URL: "http://x/#frag",
		});
	});

	it("ignores lines that are not assignments", () => {
		expect(parseEnvFile("just text\n=novalue\n1BAD=x\nGOOD=y\n")).toEqual({ GOOD: "y" });
	});

	it("lets a later line win", () => {
		expect(parseEnvFile("K=1\nK=2\n")).toEqual({ K: "2" });
	});
});

describe("loadEnvFile", () => {
	it("returns nothing for a missing file and the variables of an existing one", () => {
		const directory = mkdtempSync(join(tmpdir(), "remote-agent-env-"));
		try {
			const path = join(directory, "node.env");
			expect(loadEnvFile(path)).toEqual({});
			writeFileSync(path, "SOME_SETTING=value\n");
			expect(loadEnvFile(path)).toEqual({ SOME_SETTING: "value" });
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
