import { describe, expect, it } from "vitest";
import { HOME_PAGE_HTML } from "../src/daemon/home-page.ts";

describe("home page", () => {
	it("serves a script that parses", () => {
		const script = HOME_PAGE_HTML.split("<script>")[1]?.split("</script>")[0] ?? "";
		expect(script.length).toBeGreaterThan(0);
		expect(() => new Function(script)).not.toThrow();
	});

	it("makes no network requests", () => {
		expect(HOME_PAGE_HTML).not.toMatch(/fetch\(|XMLHttpRequest|WebSocket/);
	});
});
