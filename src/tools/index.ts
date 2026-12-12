import { editTool, listTool, readTool, writeTool } from "./file-tools.ts";
import { globTool, grepTool } from "./search-tools.ts";
import type { ToolDefinition } from "./types.ts";

export {
	displayPath,
	formatBytes,
	IGNORED_DIRECTORIES,
	imageMimeType,
	looksBinary,
	MAX_TOOL_OUTPUT,
	resolvePath,
	truncateOutput,
} from "./common.ts";
export type { EditArgs, ListArgs, ReadArgs, WriteArgs } from "./file-tools.ts";
export { editTool, listTool, readTool, writeTool } from "./file-tools.ts";
export type { GlobArgs, GrepArgs } from "./search-tools.ts";
export { globTool, grepTool } from "./search-tools.ts";
export type {
	ImageContent,
	JsonSchema,
	PathGuard,
	TextContent,
	ToolContent,
	ToolContext,
	ToolDefinition,
	ToolOutput,
	ToolScope,
} from "./types.ts";

/**
 * The file and search tools, in the order they are advertised.
 *
 * The shell tool is not here: commands run as server-side tasks that outlive a
 * single request, so the server package owns it.
 */
export const FILE_TOOLS: readonly ToolDefinition<never>[] = [
	readTool,
	writeTool,
	editTool,
	listTool,
	globTool,
	grepTool,
] as unknown as readonly ToolDefinition<never>[];
