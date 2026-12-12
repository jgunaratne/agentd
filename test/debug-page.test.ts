import { describe, expect, it } from "vitest";
import { DEBUG_PAGE_HTML } from "../src/daemon/debug-page.ts";

describe("debug page", () => {
	it("serves a script that parses", () => {
		// The page lives in a template literal, so a lone "\n" in its source
		// becomes a raw newline inside a JS string and breaks the whole page.
		const script = DEBUG_PAGE_HTML.split("<script>")[1]?.split("</script>")[0] ?? "";
		expect(script.length).toBeGreaterThan(0);
		expect(() => new Function(script)).not.toThrow();
	});
});
