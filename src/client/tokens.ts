import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Normalize a server URL or hostname into a canonical lookup key.
 *
 * For HTTP(S) URLs this lowercases the scheme and host, drops default ports,
 * and removes trailing slashes. Bare hostnames are trimmed and lowercased.
 */
export function normalizeServerKey(raw: string): string {
	const trimmed = raw.trim();
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol === "http:" || parsed.protocol === "https:") {
			const path = parsed.pathname.replace(/\/+$/, "");
			return `${parsed.origin}${path}`;
		}
	} catch {
		// Fall through to bare host key.
	}
	return trimmed.replace(/\/+$/, "").toLowerCase();
}

function candidateKeys(baseUrl: string): string[] {
	const keys: string[] = [];
	const add = (key: string): void => {
		if (key && !keys.includes(key)) keys.push(key);
	};
	add(normalizeServerKey(baseUrl));
	try {
		const parsed = new URL(baseUrl.trim());
		if (parsed.protocol === "http:" || parsed.protocol === "https:") {
			add(parsed.origin);
			add(parsed.host.toLowerCase());
			add(parsed.hostname.toLowerCase());
		}
	} catch {
		// Non-URL string; normalized key is already added.
	}
	return keys;
}

/** Find a token for `baseUrl` in a map keyed by URL or hostname. */
export function lookupTokenInMap(entries: Record<string, unknown>, baseUrl: string): string | undefined {
	const normalized = new Map<string, string>();
	for (const [key, value] of Object.entries(entries)) {
		if (typeof value !== "string") continue;
		const token = value.trim();
		if (!token) continue;
		normalized.set(normalizeServerKey(key), token);
	}
	for (const candidate of candidateKeys(baseUrl)) {
		const found = normalized.get(candidate);
		if (found !== undefined) return found;
	}
	return undefined;
}

/**
 * Parse a client token file for `baseUrl`.
 *
 * Accepts either a plain single-token file (one token string) or a JSON file
 * mapping server URLs/hostnames to tokens, in either flat (`{"https://a": "..."}`)
 * or wrapped (`{"tokens": {"https://a": "..."}}`) form.
 */
export function parseTokenFileContent(content: string, baseUrl: string): string | undefined {
	const trimmed = content.trim();
	if (!trimmed) return undefined;
	if (!trimmed.startsWith("{")) return trimmed;

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		throw new Error("Token file contains invalid JSON.");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Token file JSON must be an object.");
	}
	const record = parsed as Record<string, unknown>;
	const map =
		typeof record.tokens === "object" && record.tokens !== null && !Array.isArray(record.tokens)
			? (record.tokens as Record<string, unknown>)
			: record;
	return lookupTokenInMap(map, baseUrl);
}

/**
 * Client tokens for multiple remote nodes, stored in one JSON file readable
 * only by its owner (`~/.agentd/client-tokens.json` by default).
 */
export class ClientTokenStore {
	private readonly path: string;
	private tokens: Record<string, string> = {};
	private fingerprint = "";

	constructor(path: string) {
		this.path = path;
		this.reload();
	}

	/** Sorted list of configured server URLs/hosts (never returns secrets). */
	list(): string[] {
		this.reload();
		return Object.keys(this.tokens).sort();
	}

	/** Look up the token for a remote server URL. */
	get(url: string): string | undefined {
		this.reload();
		return lookupTokenInMap(this.tokens, url);
	}

	/** Store or replace the token for a remote server URL. Returns the normalized key. */
	set(url: string, token: string): string {
		const key = normalizeServerKey(url);
		if (!key) throw new Error("Server URL cannot be empty.");
		const trimmed = token.trim();
		if (!trimmed) throw new Error("Token cannot be empty.");
		this.reload();
		this.tokens = { ...this.tokens, [key]: trimmed };
		this.save();
		return key;
	}

	/** Remove the stored token for a server URL. Returns false when not found. */
	remove(url: string): boolean {
		const key = normalizeServerKey(url);
		this.reload();
		if (!(key in this.tokens)) return false;
		const next = { ...this.tokens };
		delete next[key];
		this.tokens = next;
		this.save();
		return true;
	}

	private stamp(): string {
		try {
			const info = statSync(this.path);
			return `${info.mtimeMs}:${info.size}`;
		} catch {
			return "";
		}
	}

	private reload(): void {
		const stamp = this.stamp();
		if (stamp === this.fingerprint) return;
		this.fingerprint = stamp;
		if (stamp === "") {
			this.tokens = {};
			return;
		}
		const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
		const raw =
			typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		const source =
			typeof raw.tokens === "object" && raw.tokens !== null && !Array.isArray(raw.tokens)
				? (raw.tokens as Record<string, unknown>)
				: raw;
		const next: Record<string, string> = {};
		for (const [key, value] of Object.entries(source)) {
			if (typeof value !== "string") continue;
			const token = value.trim();
			const normalized = normalizeServerKey(key);
			if (normalized && token) next[normalized] = token;
		}
		this.tokens = next;
	}

	private save(): void {
		mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
		const temporary = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
		writeFileSync(temporary, `${JSON.stringify({ tokens: this.tokens }, null, "\t")}\n`, { mode: 0o600 });
		renameSync(temporary, this.path);
		this.fingerprint = this.stamp();
	}
}
