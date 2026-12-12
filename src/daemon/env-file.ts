import { existsSync, readFileSync } from "node:fs";

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse `NAME=value` lines.
 *
 * Blank lines and lines starting with `#` are skipped. A leading `export ` is
 * allowed. A value in matching single or double quotes is taken as written;
 * an unquoted value ends at ` #`. Lines that are not assignments are ignored.
 */
export function parseEnvFile(text: string): Record<string, string> {
	const variables: Record<string, string> = {};
	for (const rawLine of text.split(/\r?\n/)) {
		let line = rawLine.trim();
		if (line.length === 0 || line.startsWith("#")) continue;
		if (line.startsWith("export ")) line = line.slice("export ".length).trimStart();
		const equals = line.indexOf("=");
		if (equals <= 0) continue;
		const name = line.slice(0, equals).trim();
		if (!VARIABLE_NAME.test(name)) continue;
		let value = line.slice(equals + 1).trim();
		const quote = value[0];
		if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
			value = value.slice(1, -1);
		} else {
			const comment = value.search(/\s#/);
			if (comment !== -1) value = value.slice(0, comment).trimEnd();
		}
		variables[name] = value;
	}
	return variables;
}

/** Variables from an env file, or none when the file does not exist. */
export function loadEnvFile(path: string): Record<string, string> {
	if (!existsSync(path)) return {};
	return parseEnvFile(readFileSync(path, "utf8"));
}
