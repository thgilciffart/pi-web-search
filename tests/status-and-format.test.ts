import { describe, expect, test } from "bun:test";
import {
	formatBatchResultsForModel,
	formatFetchedPagesForModel,
	formatResultsForModel,
	buildFetchToolDescription,
	buildToolDescription,
} from "../src/format.js";
import { formatStatusReport, formatUsageLink } from "../src/status.js";
import { PROVIDER_ENV_VARS, PROVIDER_ORDER } from "../src/providers/index.js";
import { truncate, type WebResult } from "../src/providers/types.js";

function expectNoEnvVars(text: string): void {
	for (const vars of Object.values(PROVIDER_ENV_VARS)) {
		for (const envVar of vars) {
			expect(text).not.toContain(envVar);
		}
	}
}

describe("formatStatusReport", () => {
	test("renders grouped sections with the configured layout and order", () => {
		const report = formatStatusReport({
			defaultProvider: "tavily",
			configuredNames: new Set(["tavily", "exa"]),
			disabledNames: new Set(["brave"]),
			configFiles: ["/tmp/global-websearch.json", "/tmp/project-websearch.json"],
		});

		expect(report).toContain("Current Default: tavily");
		const sections = ["Current Default:", "[Available]", "[Not configured]", "[Disabled]", "Config:"];
		const positions = sections.map((marker) => report.indexOf(marker));
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect([...positions].sort((a, b) => a - b)).toEqual(positions);

		const lines = report.split("\n");
		expect(lines.some((line) => line.startsWith("  tavily"))).toBe(true);
		expect(lines.some((line) => line.startsWith("  exa"))).toBe(true);
		expect(lines).toContain("  brave");
		expect(lines.some((line) => /^  serper\s+set SERPER_API_KEY/.test(line))).toBe(true);
		expect(report).toContain("Config: /tmp/global-websearch.json, /tmp/project-websearch.json");
	});

	test("prints (none) for empty sections", () => {
		const allConfigured = formatStatusReport({
			configuredNames: new Set(PROVIDER_ORDER),
			disabledNames: new Set(),
			configFiles: [],
		});
		expect(allConfigured).toContain("Current Default: none");
		expect(allConfigured).toContain("[Disabled]\n  (none)");
		expect(allConfigured).toContain("[Not configured]\n  (none)");
		expect(allConfigured).toContain("Config: none");

		const noneConfigured = formatStatusReport({
			configuredNames: new Set(),
			disabledNames: new Set(),
			configFiles: [],
		});
		expect(noneConfigured).toContain("[Available]\n  (none)");
		expect(noneConfigured).toContain("[Disabled]\n  (none)");
		expect(noneConfigured).toContain("Current Default: none");
		expect(noneConfigured).toContain("Config: none");
	});

	test("shows live usage summaries and the cooldown indicator", () => {
		const now = 1_700_000_000_000;
		const report = formatStatusReport({
			defaultProvider: "tavily",
			configuredNames: new Set(["tavily", "brave"]),
			disabledNames: new Set(),
			configFiles: [],
			usageByProvider: new Map([
				["tavily", { summary: "150 / 1,000 credits (850 left)", url: "https://app.tavily.com/home" }],
			]),
			healthByProvider: new Map([
				["tavily", { cooledDownUntil: now + 60_000 }],
				["brave", { cooledDownUntil: now - 1 }],
			]),
			now: () => now,
			hyperlinks: false,
		});

		const lines = report.split("\n");
		const tavilyLine = lines.find((line) => line.startsWith("  tavily"))!;
		expect(tavilyLine).toContain("150 / 1,000 credits (850 left)");
		expect(tavilyLine).toContain("https://app.tavily.com/home");
		expect(tavilyLine).toContain("(cooldown)");
		expect(tavilyLine.indexOf("150 / 1,000")).toBeLessThan(tavilyLine.indexOf("https://app.tavily.com/home"));
		expect(tavilyLine.indexOf("https://app.tavily.com/home")).toBeLessThan(
			tavilyLine.indexOf("(cooldown)"),
		);

		const braveLine = lines.find((line) => line.startsWith("  brave"))!;
		expect(braveLine).not.toContain("(cooldown)");
	});
});

describe("formatUsageLink", () => {
	test("emits a uniform OSC-8 usage ↗ hyperlink by default when hyperlinks are enabled", () => {
		const shortUrl = "https://app.tavily.com/home";
		const longUrl = "https://api-dashboard.search.brave.com/app/dashboard";
		expect(formatUsageLink(shortUrl, { hyperlinks: true })).toBe(
			`\x1b]8;;${shortUrl}\x1b\\usage ↗\x1b]8;;\x1b\\`,
		);
		expect(formatUsageLink(longUrl, { hyperlinks: true })).toBe(
			`\x1b]8;;${longUrl}\x1b\\usage ↗\x1b]8;;\x1b\\`,
		);
	});

	test("supports custom hyperlink labels", () => {
		const url = "https://www.firecrawl.dev/app/usage";
		expect(formatUsageLink(url, { hyperlinks: true, label: "dashboard ↗" })).toBe(
			`\x1b]8;;${url}\x1b\\dashboard ↗\x1b]8;;\x1b\\`,
		);
	});

	test("falls back to the plain URL when hyperlinks are disabled", () => {
		const url = "https://api-dashboard.search.brave.com/app/dashboard";
		const plain = formatUsageLink(url, { hyperlinks: false });
		expect(plain).toBe(url);
		expect(plain).not.toContain("\x1b]8;;");
	});

	test("formatStatusReport uses uniform usage ↗ and dashboard ↗ labels with hyperlinks", () => {
		const report = formatStatusReport({
			defaultProvider: "tavily",
			configuredNames: new Set(["tavily", "exa", "brave"]),
			disabledNames: new Set(["serper", "searxng"]),
			configFiles: [],
			hyperlinks: true,
		});
		const lines = report.split("\n");
		for (const name of ["tavily", "exa", "brave"]) {
			const line = lines.find((l) => l.startsWith(`  ${name}`))!;
			expect(line).toContain("usage ↗\x1b]8;;\x1b\\");
		}
		for (const name of ["firecrawl", "contextdev"]) {
			const line = lines.find((l) => l.startsWith(`  ${name}`))!;
			expect(line).toContain("dashboard ↗\x1b]8;;\x1b\\");
		}
	});
});

describe("formatResultsForModel", () => {
	test("prints Exa superset content once, truncated to 1,200 chars", () => {
		const fullText = `Exa full text: ${"abcdefghij ".repeat(150)}`;
		const snippet = truncate(fullText, 500);
		const output = formatResultsForModel("exa", "superset query", [
			{
				title: "Superset result",
				url: "https://exa.example/doc",
				published: "2026-01-15",
				snippet,
				content: fullText,
			},
		]);

		expect(output.startsWith("provider=exa results=1\n")).toBe(true);
		expect(output).toContain("[1] Superset result | https://exa.example/doc | 2026-01-15");
		expect(output).toContain(truncate(fullText, 1_200));
		expect(output).not.toContain(fullText);
		// The shared prefix is emitted once, not as both a snippet and content line.
		expect(output.split("Exa full text:").length - 1).toBe(1);
		expect(output).not.toContain("\ncontent: ");
	});

	test("prints Firecrawl's distinct snippet and content without duplication", () => {
		const output = formatResultsForModel("firecrawl", "firecrawl query", [
			{
				title: "Firecrawl result",
				url: "https://firecrawl.example/result",
				snippet: "Firecrawl web description",
				content: "Scraped markdown\n\nSecond paragraph",
			},
		]);

		expect(output).toContain("[1] Firecrawl result | https://firecrawl.example/result\n");
		expect(output).toContain("\nFirecrawl web description\n");
		expect(output).toContain("\ncontent: Scraped markdown Second paragraph");
		expect(output.split("Firecrawl web description").length - 1).toBe(1);
		expect(output.split("Scraped markdown Second paragraph").length - 1).toBe(1);
	});

	test("prints Context.dev's distinct snippet and content without duplication", () => {
		const output = formatResultsForModel("contextdev", "context query", [
			{
				title: "Context.dev result",
				url: "https://context.dev/result",
				snippet: "Short description",
				content: "Highlight passage one\n\nHighlight passage two",
			},
		]);

		expect(output).toContain("\nShort description\n");
		expect(output).toContain("\ncontent: Highlight passage one Highlight passage two");
		expect(output.split("Short description").length - 1).toBe(1);
		expect(output.split("Highlight passage one Highlight passage two").length - 1).toBe(1);
	});

	test("includes a cached marker in the compact header", () => {
		const output = formatResultsForModel(
			"brave",
			"cached query",
			[{ title: "Cached", url: "https://cached.example", snippet: "snip" }],
			{ cached: true },
		);
		expect(output.startsWith("provider=brave results=1 cached\n")).toBe(true);
	});
});

describe("formatBatchResultsForModel", () => {
	test("formats deduplicated merged results and notes partial failures", () => {
		const r1: WebResult = { title: "One", url: "https://one.example", snippet: "s1" };
		const r2: WebResult = { title: "Two", url: "https://two.example", snippet: "s2" };
		const r3: WebResult = { title: "Three", url: "https://three.example", snippet: "s3" };

		const output = formatBatchResultsForModel({
			results: [
				{ query: "first", provider: "exa", results: [r1, r2] },
				{ query: "second", provider: "exa", results: [r3], cached: true },
				{ query: "broken", results: [], error: "HTTP 500: boom" },
			],
			mergedResults: [r1, r2, r3],
		});

		expect(
			output.startsWith('provider=exa results=3 queries="first" | "second" | "broken"'),
		).toBe(true);
		expect(output).toContain('Note: query "broken" failed (HTTP 500: boom).');
		expect(output.match(/^\[\d+\] /gm)).toHaveLength(3);
		expect(output).toContain("[1] One | https://one.example");
		expect(output).toContain("[2] Two | https://two.example");
		expect(output).toContain("[3] Three | https://three.example");
	});
});

describe("buildToolDescription", () => {
	test("mentions only the single configured provider and no env vars", () => {
		const description = buildToolDescription(new Set(["tavily"]), "tavily");
		expect(description).toContain("Omit optional fields unless clearly needed.");
		expect(description).toContain("Provider: tavily (general).");
		for (const name of PROVIDER_ORDER) {
			if (name !== "tavily") expect(description).not.toContain(`${name}=`);
		}
		expectNoEnvVars(description);
	});

	test("lists multiple configured providers inline with default tag and hides the rest", () => {
		const description = buildToolDescription(new Set(["tavily", "brave"]), "brave");
		expect(description).toContain("Providers: tavily=general, brave=default.");
		for (const name of PROVIDER_ORDER) {
			if (name !== "tavily" && name !== "brave") {
				expect(description).not.toContain(`${name}=`);
			}
		}
		expectNoEnvVars(description);
	});

	test("handles no configured providers without leaking env vars", () => {
		const description = buildToolDescription(new Set());
		expect(description).toContain("No providers configured. Run /websearch.");
		expect(description).not.toContain("Providers:");
		expectNoEnvVars(description);
	});
});

describe("buildFetchToolDescription", () => {
	test("with no extractors mentions only the direct HTTP extractor", () => {
		const description = buildFetchToolDescription(new Set());
		expect(description).toContain("Extractor: direct (HTTP).");
		expect(description).not.toContain("Extractors:");
		expect(description).not.toContain("fallback");
		expectNoEnvVars(description);
	});

	test("lists configured extractors in priority order with =default tag and the HTTP fallback", () => {
		const description = buildFetchToolDescription(
			new Set(["firecrawl", "tavily", "contextdev"]),
			"firecrawl",
		);
		expect(description).toContain(
			"Extractors: tavily, firecrawl=default, contextdev, direct (HTTP fallback).",
		);
		for (const name of PROVIDER_ORDER) {
			if (!["tavily", "firecrawl", "contextdev"].includes(name)) {
				expect(description).not.toContain(`${name}`);
			}
		}
		expectNoEnvVars(description);
	});

	test("omits the =default tag when the default is not an available extractor", () => {
		const description = buildFetchToolDescription(new Set(["exa"]), "tavily");
		expect(description).toContain("Extractors: exa, direct (HTTP fallback).");
		expect(description).not.toContain("=default");
		expect(description).not.toContain("tavily");
		expectNoEnvVars(description);
	});
});

describe("formatFetchedPagesForModel", () => {
	test("renders header, per-page blocks with truncated/error/empty states, cached marker, and notice", () => {
		const output = formatFetchedPagesForModel(
			"exa",
			[
				{
					url: "https://a.example",
					title: "Page A",
					content: "Body A",
					truncated: true,
				},
				{ url: "https://b.example", content: "", error: "HTTP 404: missing" },
				{ url: "https://c.example", title: "Empty", content: "   " },
			],
			{ cached: true, notice: "Using cached pages." },
		);

		expect(output).toBe(
			[
				"Using cached pages.",
				"provider=exa pages=3 cached",
				"[1] Page A | https://a.example | truncated",
				"Body A",
				"",
				"[2] (untitled) | https://b.example",
				"error: HTTP 404: missing",
				"",
				"[3] Empty | https://c.example",
				"(empty content)",
			].join("\n"),
		);
	});

	test("omits cached and notice when not provided and trims page content", () => {
		const output = formatFetchedPagesForModel("direct", [
			{ url: "https://a.example", content: "  Body A  \n" },
		]);
		expect(output).toBe(
			[
				"provider=direct pages=1",
				"[1] (untitled) | https://a.example",
				"Body A",
			].join("\n"),
		);
	});
});
