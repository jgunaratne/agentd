import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { truncateOutput } from "../src/tools/common.ts";
import { editTool, listTool, readTool, writeTool } from "../src/tools/file-tools.ts";
import { globTool, grepTool } from "../src/tools/search-tools.ts";
import type { ToolContext } from "../src/tools/types.ts";

let workspace: string;
let context: ToolContext;

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "remote-agent-tools-"));
	context = { cwd: workspace, signal: new AbortController().signal };
});

afterEach(() => {
	rmSync(workspace, { recursive: true, force: true });
});

function write(relativePath: string, content: string): string {
	const path = join(workspace, relativePath);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content, "utf8");
	return path;
}

describe("read", () => {
	it("returns numbered lines", async () => {
		write("a.txt", "one\ntwo\nthree");
		const result = await readTool.execute({ path: "a.txt" }, context);
		expect(result.isError).toBeUndefined();
		expect(result.content).toContain("1\tone");
		expect(result.content).toContain("3\tthree");
	});

	it("pages with offset and limit", async () => {
		write("a.txt", Array.from({ length: 100 }, (_, index) => `line${index + 1}`).join("\n"));
		const result = await readTool.execute({ path: "a.txt", offset: 50, limit: 2 }, context);
		expect(result.content).toContain("50\tline50");
		expect(result.content).toContain("51\tline51");
		expect(result.content).not.toContain("\tline52");
		expect(result.content).toContain("49 more lines. Continue with offset 52.");
	});

	it("errors on a missing file", async () => {
		const result = await readTool.execute({ path: "nope.txt" }, context);
		expect(result.isError).toBe(true);
	});

	it("refuses binary files", async () => {
		writeFileSync(join(workspace, "bin"), Buffer.from([0x00, 0x01, 0x02, 0x00]));
		const result = await readTool.execute({ path: "bin" }, context);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("binary");
	});

	it("returns image files as inline image content", async () => {
		const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
		writeFileSync(join(workspace, "pic.png"), bytes);
		const result = await readTool.execute({ path: "pic.png" }, context);
		expect(result.content).toEqual([
			{ type: "text", text: "Image pic.png (6 B):" },
			{ type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
		]);
	});
});

describe("write", () => {
	it("creates parent directories and reports creation", async () => {
		const result = await writeTool.execute({ path: "deep/dir/new.txt", content: "hello\n" }, context);
		expect(result.content).toContain("Created deep/dir/new.txt");
		expect(readFileSync(join(workspace, "deep/dir/new.txt"), "utf8")).toBe("hello\n");
	});

	it("overwrites, keeps the file mode, and leaves no temporary file", async () => {
		const path = write("script.sh", "old");
		rmSync(path);
		writeFileSync(path, "old", { mode: 0o755 });
		const result = await writeTool.execute({ path: "script.sh", content: "new" }, context);
		expect(result.content).toContain("Updated script.sh");
		expect(readFileSync(path, "utf8")).toBe("new");
		expect(statSync(path).mode & 0o777).toBe(0o755);
		expect(readdirSync(workspace)).toEqual(["script.sh"]);
	});
});

describe("edit", () => {
	it("replaces a unique match", async () => {
		const path = write("m.js", "return a - b;\n");
		const result = await editTool.execute({ path: "m.js", old_text: "a - b", new_text: "a + b" }, context);
		expect(result.content).toBe("Edited m.js (1 replacement).");
		expect(readFileSync(path, "utf8")).toBe("return a + b;\n");
	});

	it("refuses an ambiguous match and changes nothing", async () => {
		const path = write("m.js", "x\nx\n");
		const result = await editTool.execute({ path: "m.js", old_text: "x", new_text: "y" }, context);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("appears 2 times");
		expect(readFileSync(path, "utf8")).toBe("x\nx\n");
	});

	it("replaces every match with replace_all", async () => {
		const path = write("m.js", "x\nx\n");
		await editTool.execute({ path: "m.js", old_text: "x", new_text: "y", replace_all: true }, context);
		expect(readFileSync(path, "utf8")).toBe("y\ny\n");
	});

	it("inserts replacement text literally, including dollar patterns", async () => {
		const path = write("m.js", "PRICE\n");
		await editTool.execute({ path: "m.js", old_text: "PRICE", new_text: "$& and $1" }, context);
		expect(readFileSync(path, "utf8")).toBe("$& and $1\n");
	});

	it("reports text that is not present", async () => {
		write("m.js", "abc\n");
		const result = await editTool.execute({ path: "m.js", old_text: "zzz", new_text: "y" }, context);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("not found");
	});
});

describe("list", () => {
	it("lists directories first and hides dotfiles", async () => {
		write("b.txt", "12345");
		write("sub/c.txt", "x");
		write(".hidden", "x");
		const result = await listTool.execute({}, context);
		expect(result.content).toBe("sub/\nb.txt  5 B");
	});
});

describe("glob", () => {
	it("finds files by pattern and skips ignored directories", async () => {
		write("src/a.ts", "x");
		write("src/deep/b.ts", "x");
		write("node_modules/pkg/c.ts", "x");
		const result = await globTool.execute({ pattern: "**/*.ts" }, context);
		const lines = String(result.content).split("\n").sort();
		expect(lines).toEqual(["src/a.ts", "src/deep/b.ts"]);
	});

	it("says so when nothing matches", async () => {
		const result = await globTool.execute({ pattern: "*.nope" }, context);
		expect(result.content).toBe('No files matching "*.nope".');
	});
});

describe("grep", () => {
	it("returns file:line matches", async () => {
		write("src/a.ts", "const alpha = 1;\nconst beta = 2;\n");
		write("src/b.ts", "const gamma = 3;\n");
		const result = await grepTool.execute({ pattern: "beta" }, context);
		expect(result.isError).toBeUndefined();
		expect(String(result.content)).toMatch(/a\.ts:2:.*const beta = 2;/);
		expect(String(result.content)).not.toContain("gamma");
	});

	it("honours case_insensitive", async () => {
		write("a.txt", "Hello\n");
		const miss = await grepTool.execute({ pattern: "hello" }, context);
		expect(miss.content).toBe('No matches for "hello".');
		const hit = await grepTool.execute({ pattern: "hello", case_insensitive: true }, context);
		expect(String(hit.content)).toContain("a.txt:1:");
	});

	it("rejects an invalid pattern", async () => {
		const result = await grepTool.execute({ pattern: "(" }, context);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("Invalid regular expression");
	});
});

describe("truncateOutput", () => {
	it("keeps both ends and states what was dropped", () => {
		const text = `${"a".repeat(100)}${"b".repeat(100)}`;
		const result = truncateOutput(text, 20);
		expect(result.startsWith("aaaaaaaaaa\n")).toBe(true);
		expect(result.endsWith("\nbbbbbbbbbb")).toBe(true);
		expect(result).toContain("180 characters truncated");
	});
});
