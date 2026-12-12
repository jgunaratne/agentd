import { spawn } from "node:child_process";
import { glob, readFile, stat } from "node:fs/promises";
import { relative } from "node:path";
import { IGNORED_DIRECTORIES, looksBinary, resolvePath, truncateOutput } from "./common.ts";
import type { PathGuard, ToolDefinition } from "./types.ts";

const IGNORED_GLOBS = IGNORED_DIRECTORIES.map((name) => `**/${name}/**`);
const MAX_GLOB_RESULTS = 1000;
const DEFAULT_GREP_RESULTS = 200;
/** Files larger than this are skipped by the built-in scan. */
const MAX_SCAN_BYTES = 2_000_000;

export interface GlobArgs {
	pattern: string;
	path?: string;
}

/** Find files by glob pattern, newest first. */
export const globTool: ToolDefinition<GlobArgs> = {
	name: "glob",
	scope: "read",
	description:
		'Find files matching a glob pattern, for example "src/**/*.ts". Results are sorted by modification time, ' +
		"newest first. Use this to locate files by name.",
	parameters: {
		type: "object",
		properties: {
			pattern: { type: "string", description: "Glob pattern to match against file paths." },
			path: { type: "string", description: "Directory to search in. Defaults to the working directory." },
		},
		required: ["pattern"],
	},
	async execute(args, context) {
		const root = resolvePath(context.cwd, args.path ?? ".");
		const matches: string[] = [];
		try {
			for await (const entry of glob(args.pattern, { cwd: root, exclude: IGNORED_GLOBS })) {
				matches.push(entry);
				if (matches.length >= MAX_GLOB_RESULTS) break;
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return { content: `Glob failed: ${message}`, isError: true };
		}
		if (matches.length === 0) return { content: `No files matching "${args.pattern}".` };

		const withTimes = await Promise.all(
			matches.map(async (match) => ({
				match,
				mtime: await stat(resolvePath(root, match)).then(
					(info) => info.mtimeMs,
					() => 0,
				),
			})),
		);
		withTimes.sort((a, b) => b.mtime - a.mtime);
		return {
			content: truncateOutput(withTimes.map((entry) => entry.match).join("\n")),
			details: { count: matches.length },
		};
	},
};

export interface GrepArgs {
	pattern: string;
	path?: string;
	glob?: string;
	case_insensitive?: boolean;
	max_results?: number;
}

/** Drop control characters that would corrupt a terminal. Tab and newline stay. */
function sanitize(text: string): string {
	let clean = "";
	for (const character of text) {
		const code = character.codePointAt(0) ?? 0;
		if (code === 0x09 || code === 0x0a || (code >= 0x20 && code !== 0x7f)) clean += character;
	}
	return clean;
}

/** Run ripgrep when it is installed. Resolves undefined when it is missing or fails. */
function ripgrep(args: GrepArgs, root: string, limit: number, signal: AbortSignal): Promise<string | undefined> {
	const parameters = ["--line-number", "--no-heading", "--color=never", `--max-count=${limit}`];
	if (args.case_insensitive) parameters.push("--ignore-case");
	if (args.glob) parameters.push("--glob", args.glob);
	parameters.push("--regexp", args.pattern, ".");

	return new Promise((resolvePromise) => {
		const child = spawn("rg", parameters, { cwd: root, signal });
		let stdout = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.on("error", () => resolvePromise(undefined));
		child.on("close", (code) => {
			// 0 = matches, 1 = no matches; anything else means rg failed.
			resolvePromise(code === 0 || code === 1 ? stdout : undefined);
		});
	});
}

/** Scan files in-process when ripgrep is unavailable. */
async function scanFiles(
	args: GrepArgs,
	root: string,
	limit: number,
	signal: AbortSignal,
	guard: PathGuard | undefined,
): Promise<string> {
	const expression = new RegExp(args.pattern, args.case_insensitive ? "i" : "");
	const results: string[] = [];
	for await (const entry of glob(args.glob ?? "**/*", { cwd: root, exclude: IGNORED_GLOBS })) {
		if (signal.aborted) break;
		const path = resolvePath(root, entry);
		if (guard && (await guard(path)) !== undefined) continue;
		const info = await stat(path).catch(() => undefined);
		if (!info?.isFile() || info.size > MAX_SCAN_BYTES) continue;
		const buffer = await readFile(path).catch(() => undefined);
		if (buffer === undefined || looksBinary(buffer)) continue;
		const lines = buffer.toString("utf8").split("\n");
		for (let index = 0; index < lines.length; index++) {
			const line = lines[index] ?? "";
			if (!expression.test(line)) continue;
			results.push(`${relative(root, path)}:${index + 1}:${line.trim().slice(0, 300)}`);
			if (results.length >= limit) return results.join("\n");
		}
	}
	return results.join("\n");
}

/** Search file contents by regular expression. */
export const grepTool: ToolDefinition<GrepArgs> = {
	name: "grep",
	scope: "read",
	description:
		"Search file contents with a regular expression. Returns matching lines prefixed with file:line. " +
		"Use this to find where something is defined or used.",
	parameters: {
		type: "object",
		properties: {
			pattern: { type: "string", description: "Regular expression to search for." },
			path: { type: "string", description: "Directory to search. Defaults to the working directory." },
			glob: { type: "string", description: 'Restrict to files matching this glob, e.g. "*.ts".' },
			case_insensitive: { type: "boolean", description: "Ignore case when matching." },
			max_results: {
				type: "number",
				description: `Maximum matching lines to return. Defaults to ${DEFAULT_GREP_RESULTS}.`,
			},
		},
		required: ["pattern"],
	},
	async execute(args, context) {
		const root = resolvePath(context.cwd, args.path ?? ".");
		const refusal = await context.guard?.(root);
		if (refusal) return { content: refusal, isError: true };
		const limit = Math.max(1, args.max_results ?? DEFAULT_GREP_RESULTS);
		try {
			new RegExp(args.pattern);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return { content: `Invalid regular expression: ${message}`, isError: true };
		}

		// ripgrep cannot ask the guard about each file, so a guarded search always
		// uses the in-process scan.
		const fast = context.guard ? undefined : await ripgrep(args, root, limit, context.signal);
		const output = fast ?? (await scanFiles(args, root, limit, context.signal, context.guard));
		if (output.trim().length === 0) return { content: `No matches for "${args.pattern}".` };
		const lines = output.trimEnd().split("\n").slice(0, limit);
		return { content: sanitize(truncateOutput(lines.join("\n"))), details: { matches: lines.length } };
	},
};
