import { extname, isAbsolute, relative, resolve } from "node:path";

/** Maximum characters returned to the model from a single tool call. */
export const MAX_TOOL_OUTPUT = 30_000;

/** Directories that search tools skip. */
export const IGNORED_DIRECTORIES: readonly string[] = [
	"node_modules",
	".git",
	"dist",
	"build",
	".next",
	"__pycache__",
	".venv",
];

/** Trim output to a token-sane size, keeping both ends of long content. */
export function truncateOutput(text: string, limit: number = MAX_TOOL_OUTPUT): string {
	if (text.length <= limit) return text;
	const half = Math.floor(limit / 2);
	const omitted = text.length - limit;
	return `${text.slice(0, half)}\n\n… ${omitted} characters truncated …\n\n${text.slice(-half)}`;
}

/** Resolve a tool path argument against the call's working directory. */
export function resolvePath(cwd: string, path: string): string {
	return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

/** Render a path relative to `cwd` when it is inside it. */
export function displayPath(cwd: string, path: string): string {
	const relativePath = relative(cwd, path);
	return relativePath.startsWith("..") || isAbsolute(relativePath) ? path : relativePath || ".";
}

/** Format a byte count for humans. */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Image formats returned inline, keyed by extension. */
const IMAGE_MIME_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};

/** The image mime type for a path, or undefined if the extension is not a supported image. */
export function imageMimeType(path: string): string | undefined {
	return IMAGE_MIME_TYPES[extname(path).toLowerCase()];
}

/** Heuristic binary check so a tool never dumps binary into the model's context. */
export function looksBinary(buffer: Buffer): boolean {
	const sample = buffer.subarray(0, 4096);
	for (const byte of sample) {
		if (byte === 0) return true;
	}
	return false;
}
