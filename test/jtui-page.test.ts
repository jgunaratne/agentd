import { describe, expect, it } from "vitest";
import { JTUI_PAGE_HTML } from "../src/daemon/jtui-page.ts";

describe("jtui page", () => {
	it("keeps all page text the same size without locking zoom", () => {
		expect(JTUI_PAGE_HTML).toContain("html, body { font-size: 16px; }");
		expect(JTUI_PAGE_HTML).toContain("touch-action: manipulation");
		expect(JTUI_PAGE_HTML).not.toMatch(/maximum-scale|user-scalable/);
	});

	it("serves a script that parses", () => {
		// The page lives in a template literal, so a lone "\n" in its source
		// becomes a raw newline inside a JS string and breaks the whole page.
		const script = JTUI_PAGE_HTML.split("<script>")[1]?.split("</script>")[0] ?? "";
		expect(script.length).toBeGreaterThan(0);
		expect(() => new Function(script)).not.toThrow();
	});

	it("uses monospaced white-on-black terminal styling and bearer auth", () => {
		expect(JTUI_PAGE_HTML).toContain("--bg: #000000");
		expect(JTUI_PAGE_HTML).toContain("--text: #ffffff");
		expect(JTUI_PAGE_HTML).toContain("monospace");
		expect(JTUI_PAGE_HTML).toContain('type="password"');
		expect(JTUI_PAGE_HTML).toContain("/v1/agents/");
		expect(JTUI_PAGE_HTML).toContain("block-caret");
		expect(JTUI_PAGE_HTML).toContain("caret-color: transparent");
	});

	it("persists the transcript, history, and active task across page refreshes", () => {
		expect(JTUI_PAGE_HTML).toContain("agentd_jtui_active_task");
		expect(JTUI_PAGE_HTML).toContain("agentd_jtui_transcript");
		expect(JTUI_PAGE_HTML).toContain("agentd_jtui_history");
		expect(JTUI_PAGE_HTML).toContain("reattachTask");
		expect(JTUI_PAGE_HTML).toContain("findRunningAgentTask");
		expect(JTUI_PAGE_HTML).toContain("pagehide");
		expect(JTUI_PAGE_HTML).toContain("stdout_offset=0&stderr_offset=0");
	});

	it("keeps the prompt editable and queues follow-up messages while jtui is running", () => {
		expect(JTUI_PAGE_HTML).toContain("promptInput.disabled = !connected;");
		expect(JTUI_PAGE_HTML).toContain("agentd_jtui_queue");
		expect(JTUI_PAGE_HTML).toContain("agentd_jtui_draft");
		expect(JTUI_PAGE_HTML).toContain("enqueuePrompt");
		expect(JTUI_PAGE_HTML).toContain("drainQueue");
	});

	it("includes prior conversation history from the transcript in follow-up prompts", () => {
		expect(JTUI_PAGE_HTML).toContain("buildPromptWithHistory");
		expect(JTUI_PAGE_HTML).toContain("<conversation_history>");
		expect(JTUI_PAGE_HTML).toContain("<latest_user_message>");
		expect(JTUI_PAGE_HTML).toContain("{ prompt: requestPrompt, cwd, wait_ms: 0 }");
	});
});
