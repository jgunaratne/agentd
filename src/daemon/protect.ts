import { realpath } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import type { PathGuard } from "../tools/index.ts";

/** Env-file names that hold no keys by convention. */
const HARMLESS_SUFFIXES = [".example", ".sample", ".template"];

/** Whether a file name is an env file that may hold keys: `.env`, `.env.local`, and so on. */
export function isEnvFileName(name: string): boolean {
	if (name === ".env") return true;
	if (!name.startsWith(".env.")) return false;
	return !HARMLESS_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/**
 * Where a path really points, following symlinks. For a path that does not
 * exist yet, the real location of its nearest existing parent plus the rest.
 */
async function realLocation(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch {
		const parent = dirname(path);
		if (parent === path) return path;
		return join(await realLocation(parent), basename(path));
	}
}

export interface ProtectOptions {
	/** The env file whose variables agent runs receive, whatever its name. */
	envFile?: string;
	/** The node's state directory, which holds its tokens and agent list. */
	stateDirectory?: string;
}

/**
 * Build the guard that keeps the file tools away from keys and from the node's
 * own state.
 *
 * It covers the file tools only. A caller that can run shell commands or start
 * an agent can still read any file this account can read.
 */
export function createPathGuard(options: ProtectOptions): PathGuard {
	return async (path) => {
		const real = await realLocation(path);
		const refusal = `${path} is protected on this node and cannot be read or changed through its tools.`;
		if (isEnvFileName(basename(path)) || isEnvFileName(basename(real))) return refusal;
		if (options.envFile !== undefined && real === (await realLocation(options.envFile))) return refusal;
		if (options.stateDirectory !== undefined) {
			const state = await realLocation(options.stateDirectory);
			if (real === state || real.startsWith(state + sep)) return refusal;
		}
		return undefined;
	};
}
