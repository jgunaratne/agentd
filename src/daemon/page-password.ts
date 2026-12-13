import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";

const KEY_LENGTH = 32;
const COST = 16384;
export const MIN_PASSWORD_CHARS = 8;
/** The user name used when none is given: the account this program runs as. */
export const DEFAULT_PAGE_USER = accountName();

interface Entry {
	user: string;
	secret: string;
}

/**
 * The user name and password that guard the browser pages (/debug and /jtui).
 *
 * The file holds one line, `user:secret`; lines that are blank or start with
 * `#` are ignored. The secret is either the password itself, so the owner can
 * edit the file by hand, or a salted scrypt hash (`scrypt$...`) as `set`
 * writes it. An empty secret locks the pages. The file is read on every check,
 * so a change takes effect without a restart. When the file is absent the
 * pages are open, as before; they still need a bearer token for anything they
 * show.
 */
export class PagePassword {
	readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	isSet(): boolean {
		return existsSync(this.path);
	}

	set(password: string, user: string = DEFAULT_PAGE_USER): void {
		if (password.length < MIN_PASSWORD_CHARS) {
			throw new Error(`The password needs at least ${MIN_PASSWORD_CHARS} characters.`);
		}
		if (!user || user.includes(":")) throw new Error("The user name must be non-empty and contain no colon.");
		const salt = randomBytes(16);
		const hash = scryptSync(password, salt, KEY_LENGTH, { N: COST });
		mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
		const temporary = `${this.path}.${process.pid}.tmp`;
		writeFileSync(temporary, `${user}:scrypt$${COST}$${salt.toString("base64")}$${hash.toString("base64")}\n`, {
			mode: 0o600,
		});
		renameSync(temporary, this.path);
	}

	clear(): void {
		rmSync(this.path, { force: true });
	}

	/** The user name the file names, if any. */
	user(): string | undefined {
		return this.read()?.user;
	}

	/** True when no password file exists, or when this user and password match it. */
	verify(user: string, password: string): boolean {
		if (!this.isSet()) return true;
		const entry = this.read();
		if (!entry?.secret) return false;
		const userMatches = same(user, entry.user);
		let passwordMatches: boolean;
		if (entry.secret.startsWith("scrypt$")) {
			const [, cost, salt, hash] = entry.secret.split("$");
			if (!cost || !salt || !hash) return false;
			const expected = Buffer.from(hash, "base64");
			const actual = scryptSync(password, Buffer.from(salt, "base64"), expected.length, { N: Number(cost) });
			passwordMatches = actual.length === expected.length && timingSafeEqual(actual, expected);
		} else {
			passwordMatches = same(password, entry.secret);
		}
		return userMatches && passwordMatches;
	}

	private read(): Entry | undefined {
		let text: string;
		try {
			text = readFileSync(this.path, "utf8");
		} catch {
			return undefined;
		}
		for (const raw of text.split("\n")) {
			const line = raw.trim();
			if (!line || line.startsWith("#")) continue;
			const colon = line.indexOf(":");
			if (colon === -1) return { user: DEFAULT_PAGE_USER, secret: line };
			return { user: line.slice(0, colon), secret: line.slice(colon + 1) };
		}
		return { user: DEFAULT_PAGE_USER, secret: "" };
	}
}

/** Compares two strings in time that does not depend on where they differ. */
function same(a: string, b: string): boolean {
	const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
	return timingSafeEqual(digest(a), digest(b));
}

/** The name of the account this program runs as, or "admin" when it has no usable name. */
function accountName(): string {
	try {
		const name = userInfo().username;
		if (name && !name.includes(":")) return name;
	} catch {
		// This user ID has no account entry.
	}
	return "admin";
}
