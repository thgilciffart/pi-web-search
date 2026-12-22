import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import * as Value from "typebox/value";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setProviderEnabled } from "../src/config.js";
import { formatFetchedPagesForModel } from "../src/format.js";
import { PROVIDER_ENV_VARS, PROVIDER_ORDER } from "../src/providers/index.js";

// Pi's TUI/AI packages pull in optional transitive dependencies that are not
// installed in this repo, and the extension only needs two trivial symbols.
mock.module("@earendil-works/pi-tui", () => ({
	getCapabilities: () => ({ hyperlinks: false }),
	Text: class {
		constructor(
			public text: string,
			public paddingX = 0,
			public paddingY = 0,
		) {}
	},
}));

mock.module("@earendil-works/pi-ai", () => ({
	StringEnum: (values: readonly string[], options: Record<string, unknown> = {}) =>
		Type.Unsafe<string>({ type: "string", enum: [...values], ...options }),
}));

// Imported after the mocks so the extension binds to the mocked modules.
const { registerWebSearchExtension } = await import("../src/index.js");

const originalFetch = globalThis.fetch;
const ENV_KEYS = [...new Set(Object.values(PROVIDER_ENV_VARS).flat())];
const originalEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) originalEnv[key] = process.env[key];

let tmpRoot: string;
let globalPath: string;
let projectCwd: string;

beforeAll(() => {
	tmpRoot = mkdtempSync(join(tmpdir(), "pi-websearch-index-"));
	globalPath = join(tmpRoot, "agent", "web-search", "config.json");
	projectCwd = join(tmpRoot, "project");
	mkdirSync(projectCwd, { recursive: true });
});

afterAll(() => {
	rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
	for (const key of ENV_KEYS) delete process.env[key];
	// Fresh global config for every test; registerWebSearchExtension recreates it.
	rmSync(globalPath, { force: true });
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	for (const key of ENV_KEYS) {
		if (originalEnv[key] === undefined) delete process.env[key];
		else process.env[key] = originalEnv[key];
	}
});

// Mirror of the schemas declared in src/index.ts, used to validate structuredContent.
const SearchOutputSchema = Type.Object({
	provider: Type.String(),
	query: Type.String(),
	results: Type.Array(
		Type.Object({
			title: Type.String(),
			url: Type.String(),
			snippet: Type.String(),
			content: Type.Optional(Type.String()),
			published: Type.Optional(Type.String()),
			score: Type.Optional(Type.Number()),
		}),
	),
});

const FetchOutputSchema = Type.Object({
	provider: Type.String(),
	pages: Type.Array(
		Type.Object({
			url: Type.String(),
			title: Type.Optional(Type.String()),
			content: Type.String(),
			truncated: Type.Optional(Type.Boolean()),
			error: Type.Optional(Type.String()),
		}),
	),
});

interface FetchCall {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: any;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function textResponse(body: string, contentType = "text/plain; charset=utf-8"): Response {
	return new Response(body, { status: 200, headers: { "content-type": contentType } });
}

/** Replaces globalThis.fetch with a routing stub that records every call. */
function installFetch(handler: (call: FetchCall) => Response | Promise<Response>): FetchCall[] {
	const calls: FetchCall[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url =
			typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		let body: unknown;
		if (typeof init?.body === "string") {
			try {
				body = JSON.parse(init.body);
			} catch {
				body = init.body;
			}
		}
		const call: FetchCall = {
			url,
			method: init?.method ?? "GET",
			headers: (init?.headers ?? {}) as Record<string, string>,
			body,
		};
		calls.push(call);
		return handler(call);
	}) as unknown as typeof fetch;
	return calls;
}

interface ToolResult {
	content: Array<{ type: string; text: string }>;
	structuredContent?: any;
	details?: any;
	isError?: boolean;
}

interface RegisteredTool {
	name: string;
	description: string;
	parameters: any;
	outputSchema: any;
	executionMode?: string;
	annotations?: Record<string, unknown>;
	execute: (
		toolCallId: string,
		params: unknown,
		signal?: AbortSignal,
		onUpdate?: (partial: unknown) => void,
		ctx?: { cwd?: string },
	) => Promise<ToolResult>;
	renderCall: (args: unknown, theme: any) => unknown;
	renderResult: (result: any, options: { expanded: boolean }, theme: any) => unknown;
}

interface RegisteredCommand {
	description: string;
	getArgumentCompletions?: (
		argumentPrefix: string,
	) => Array<{ value: string; label: string; description?: string }> | null;
	handler: (args: string, ctx: any) => Promise<void>;
}

function createPi() {
	const tools = new Map<string, RegisteredTool>();
	const commands = new Map<string, RegisteredCommand>();
	const pi = {
		registerTool: (tool: RegisteredTool) => {
			tools.set(tool.name, tool);
		},
		registerCommand: (name: string, command: RegisteredCommand) => {
			commands.set(name, command);
		},
	} as unknown as ExtensionAPI;
	registerWebSearchExtension(pi, { globalPath, cwd: projectCwd });
	return { tools, commands };
}

function makeCommandCtx() {
	const notifications: Array<{ message: string; level: string }> = [];
	const ctx = {
		cwd: projectCwd,
		hasUI: true,
		ui: {
			notify: (message: string, level = "info") => {
				notifications.push({ message, level });
			},
			theme: undefined,
		},
	};
	return { ctx, notifications };
}

function readConfig(): any {
	return JSON.parse(readFileSync(globalPath, "utf8"));
}

function runSearch(tool: RegisteredTool, params: Record<string, unknown>): Promise<ToolResult> {
	return tool.execute("call-search", params, undefined, undefined, { cwd: projectCwd });
}

function runFetch(tool: RegisteredTool, params: Record<string, unknown>): Promise<ToolResult> {
	return tool.execute("call-fetch", params, undefined, undefined, { cwd: projectCwd });
}

describe("registerWebSearchExtension registration", () => {
	test("registers web_search, web_fetch (parallel execution) and the /websearch command", () => {
		const { tools, commands } = createPi();

		expect([...tools.keys()].sort()).toEqual(["web_fetch", "web_search"]);

		const searchTool = tools.get("web_search")!;
		const fetchTool = tools.get("web_fetch")!;
		expect(searchTool.executionMode).toBe("parallel");
		expect(fetchTool.executionMode).toBe("parallel");
		expect(searchTool.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
		expect(fetchTool.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
		expect(typeof searchTool.execute).toBe("function");
		expect(typeof searchTool.renderCall).toBe("function");
		expect(typeof searchTool.renderResult).toBe("function");
		expect(typeof fetchTool.execute).toBe("function");
		expect(typeof fetchTool.renderCall).toBe("function");
		expect(typeof fetchTool.renderResult).toBe("function");

		// Parameter schemas expose the documented inputs.
		expect(searchTool.parameters.type).toBe("object");
		expect(Object.keys(searchTool.parameters.properties)).toEqual(
			expect.arrayContaining(["query", "queries", "max_results", "time_range", "include_domains", "exclude_domains", "depth", "topic"]),
		);
		expect(fetchTool.parameters.type).toBe("object");
		expect(Object.keys(fetchTool.parameters.properties)).toEqual(
			expect.arrayContaining(["url", "urls", "max_chars"]),
		);
		expect(searchTool.outputSchema.type).toBe("object");
		expect(fetchTool.outputSchema.type).toBe("object");

		// First run auto-populates the global config with every provider.
		const config = readConfig();
		expect(config.defaultProvider).toBe("auto");
		expect(config.maxResults).toBe(5);
		expect(Object.keys(config.providers).sort()).toEqual([...PROVIDER_ORDER].sort());

		const command = commands.get("websearch");
		expect(command).toBeDefined();
		expect(typeof command!.handler).toBe("function");
		expect(command!.description).toContain("status");
	});

	test("renderCall and renderResult produce Text components", () => {
		process.env.TAVILY_API_KEY = "test-tavily-key";
		const { tools } = createPi();
		const searchTool = tools.get("web_search")!;
		const fetchTool = tools.get("web_fetch")!;
		const theme = {
			fg: (_color: string, text: string) => text,
			bold: (text: string) => text,
		};

		const call = searchTool.renderCall({ query: "astro docs", provider: "tavily" }, theme) as {
			text: string;
		};
		expect(call.text).toContain("web_search");
		expect(call.text).toContain('"astro docs"');
		expect(call.text).toContain("[tavily]");

		const rendered = searchTool.renderResult(
			{
				content: [{ type: "text", text: "ignored" }],
				details: {
					provider: "tavily",
					query: "astro docs",
					resultCount: 2,
					results: [
						{ title: "Astro Docs", url: "https://docs.astro.build/en/", snippet: "framework" },
						{ title: "Second", url: "https://example.com/2", snippet: "two" },
					],
				},
			},
			{ expanded: false },
			theme,
		) as { text: string };
		expect(rendered.text).toContain("2 result(s) via tavily");
		expect(rendered.text).toContain("Astro Docs");

		const fetchCall = fetchTool.renderCall({ url: "https://example.com/page" }, theme) as {
			text: string;
		};
		expect(fetchCall.text).toContain("web_fetch");
		expect(fetchCall.text).toContain("https://example.com/page");

		const fetchRendered = fetchTool.renderResult(
			{
				content: [{ type: "text", text: "ignored" }],
				details: {
					provider: "direct",
					urls: ["https://example.com/page"],
					pageCount: 1,
					pages: [{ url: "https://example.com/page", title: "Page", chars: 1234, truncated: true }],
				},
			},
			{ expanded: false },
			theme,
		) as { text: string };
		expect(fetchRendered.text).toContain("1 page(s) via direct");
		expect(fetchRendered.text).toContain("1,234 chars, truncated");
	});
});

describe("web_search tool", () => {
	test("runs a single search, normalizes domains, and returns schema-valid structuredContent", async () => {
		process.env.TAVILY_API_KEY = "test-tavily-key";
		process.env.FIRECRAWL_API_KEY = "test-firecrawl-key";
		const { tools } = createPi();
		const searchTool = tools.get("web_search")!;

		const calls = installFetch(() => {
			return jsonResponse({
				results: [
					{
						title: "Astro Docs",
						url: "https://docs.astro.build/en/",
						content: "Astro is a web framework for content-driven sites.",
						score: 0.91,
						published_date: "2025-02-01",
					},
					{
						title: "Astro Guide",
						url: "https://docs.astro.build/en/guides/?utm_source=newsletter",
						content: "Guide content",
						score: 0.8,
					},
				],
			});
		});

		const result = await runSearch(searchTool, {
			query: "astro docs",
			include_domains: ["https://docs.astro.build/en/"],
			exclude_domains: ["https://spam.example.com/path?x=1", "SPAM.example.com"],
			max_results: 3,
		});

		// Request shape: tavily is the default (first configured) provider.
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe("https://api.tavily.com/search");
		expect(calls[0].method).toBe("POST");
		expect(calls[0].headers.Authorization).toBe("Bearer test-tavily-key");
		expect(calls[0].body.query).toBe("astro docs");
		expect(calls[0].body.max_results).toBe(3);
		// normalizeDomains cleaned the full URL down to a bare hostname and deduped.
		expect(calls[0].body.include_domains).toEqual(["docs.astro.build"]);
		expect(calls[0].body.exclude_domains).toEqual(["spam.example.com"]);

		expect(result.isError).toBeUndefined();

		// O7-style flat text format.
		const text = result.content[0].text;
		expect(text).toContain("provider=tavily results=2");
		expect(text).toContain("[1] Astro Docs | https://docs.astro.build/en/ | 2025-02-01");
		expect(text).toContain("Astro is a web framework for content-driven sites.");
		// Tracking params are stripped from result URLs.
		expect(text).toContain("[2] Astro Guide | https://docs.astro.build/en/guides/");

		// structuredContent matches the declared output schema.
		expect(Value.Check(SearchOutputSchema, result.structuredContent)).toBe(true);
		expect(result.structuredContent.provider).toBe("tavily");
		expect(result.structuredContent.query).toBe("astro docs");
		expect(result.structuredContent.results).toHaveLength(2);
		expect(result.structuredContent.results[0]).toEqual({
			title: "Astro Docs",
			url: "https://docs.astro.build/en/",
			snippet: "Astro is a web framework for content-driven sites.",
			published: "2025-02-01",
			score: 0.91,
		});

		// details are compact (snippets truncated, no content field).
		expect(result.details.provider).toBe("tavily");
		expect(result.details.query).toBe("astro docs");
		expect(result.details.resultCount).toBe(2);
		expect(result.details.results).toHaveLength(2);
		expect(result.details.fallbackFrom).toBeUndefined();

		// Second identical call is served from the search cache.
		const cached = await runSearch(searchTool, {
			query: "astro docs",
			include_domains: ["https://docs.astro.build/en/"],
			exclude_domains: ["https://spam.example.com/path?x=1", "SPAM.example.com"],
			max_results: 3,
		});
		expect(calls).toHaveLength(1);
		expect(cached.details.cached).toBe(true);
		expect(cached.content[0].text).toContain("provider=tavily results=2 cached");
	});

	test("runs a batch search, merging and deduplicating results across queries", async () => {
		process.env.TAVILY_API_KEY = "test-tavily-key";
		const { tools } = createPi();
		const searchTool = tools.get("web_search")!;

		const calls = installFetch((call) => {
			if (call.body?.query === "astro docs") {
				return jsonResponse({
					results: [
						{ title: "Astro Docs", url: "https://docs.astro.build/en/", content: "Astro framework" },
						{ title: "Shared", url: "https://shared.example.com/post", content: "shared result" },
					],
				});
			}
			if (call.body?.query === "bun test") {
				return jsonResponse({
					results: [
						{ title: "Shared", url: "https://shared.example.com/post/", content: "shared result" },
						{ title: "Bun Test Docs", url: "https://bun.sh/docs/cli/test", content: "bun test runner" },
					],
				});
			}
			return jsonResponse({ results: [] });
		});

		const result = await runSearch(searchTool, { queries: ["astro docs", "bun test"] });

		expect(calls).toHaveLength(2);
		expect(calls.map((call) => call.body.query).sort()).toEqual(["astro docs", "bun test"]);
		for (const call of calls) expect(call.body.max_results).toBe(5);

		expect(result.isError).toBeUndefined();
		const text = result.content[0].text;
		expect(text).toContain('provider=tavily results=3 queries="astro docs" | "bun test"');
		expect(text).toContain("[1] Astro Docs | https://docs.astro.build/en/");
		expect(text).toContain("[2] Shared | https://shared.example.com/post");
		expect(text).toContain("[3] Bun Test Docs | https://bun.sh/docs/cli/test");
		// The duplicate shared URL (with trailing slash) was merged away.
		expect(text.match(/Shared \|/g)).toHaveLength(1);

		expect(Value.Check(SearchOutputSchema, result.structuredContent)).toBe(true);
		expect(result.structuredContent.provider).toBe("tavily");
		expect(result.structuredContent.query).toBe("astro docs | bun test");
		expect(result.structuredContent.results).toHaveLength(3);
		expect(result.details.queries).toEqual(["astro docs", "bun test"]);
		expect(result.details.resultCount).toBe(3);
	});

	test("rejects an empty request with a helpful error", async () => {
		const { tools } = createPi();
		const result = await runSearch(tools.get("web_search")!, {});
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("provide a non-empty `query` or `queries` array");
	});

	test("returns isError mentioning /websearch config when a disabled provider is requested", async () => {
		process.env.TAVILY_API_KEY = "test-tavily-key";
		process.env.FIRECRAWL_API_KEY = "test-firecrawl-key";
		const { tools } = createPi();
		const searchTool = tools.get("web_search")!;
		const calls = installFetch(() => {
			throw new Error("no HTTP request should be made for a disabled provider");
		});

		setProviderEnabled("firecrawl", false, globalPath);
		expect(readConfig().providers.firecrawl.enabled).toBe(false);

		const result = await runSearch(searchTool, { query: "astro", provider: "firecrawl" });

		expect(result.isError).toBe(true);
		const text = result.content[0].text;
		expect(text).toContain('Provider "firecrawl" is disabled');
		expect(text).toContain("/websearch config");
		expect(text).toContain(`edit ${globalPath}`);
		expect(text).toContain("Configured providers: tavily");
		expect(result.details.provider).toBe("firecrawl");
		expect(result.details.resultCount).toBe(0);
		expect(calls).toHaveLength(0);
	});

	test("returns isError with an env-var hint when an unconfigured provider is requested", async () => {
		process.env.TAVILY_API_KEY = "test-tavily-key";
		const { tools } = createPi();
		const calls = installFetch(() => {
			throw new Error("no HTTP request should be made for an unconfigured provider");
		});

		const result = await runSearch(tools.get("web_search")!, { query: "astro", provider: "exa" });

		expect(result.isError).toBe(true);
		const text = result.content[0].text;
		expect(text).toContain('Provider "exa" is not configured');
		expect(text).toContain("Set EXA_API_KEY");
		expect(text).toContain("Configured providers: tavily");
		expect(calls).toHaveLength(0);
	});
});

describe("web_fetch tool", () => {
	test("fetches plain-text URLs directly, bypassing configured extractors", async () => {
		process.env.TAVILY_API_KEY = "test-tavily-key";
		const { tools } = createPi();
		const fetchTool = tools.get("web_fetch")!;
		const url = "https://raw.githubusercontent.com/owner/repo/main/README.md";
		const markdown = "# pi-web-search\n\nFetch and extract readable content from web URLs.";

		const calls = installFetch((call) => {
			if (call.url === url) return textResponse(markdown);
			throw new Error(`unexpected fetch ${call.url}`);
		});

		const result = await runFetch(fetchTool, { url });

		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe(url);
		expect(result.isError).toBeUndefined();

		// structuredContent matches the declared output schema.
		expect(Value.Check(FetchOutputSchema, result.structuredContent)).toBe(true);
		expect(result.structuredContent).toEqual({
			provider: "direct",
			pages: [{ url, content: markdown }],
		});

		// O7 flat text format, identical to formatFetchedPagesForModel.
		expect(result.content[0].text).toBe(
			formatFetchedPagesForModel("direct", [{ url, content: markdown }]),
		);
		expect(result.content[0].text).toBe(`provider=direct pages=1\n[1] (untitled) | ${url}\n${markdown}`);

		expect(result.details.provider).toBe("direct");
		expect(result.details.pageCount).toBe(1);
		expect(result.details.pages[0]).toMatchObject({ url, chars: markdown.length });
	});

	test("uses a configured extractor when it succeeds", async () => {
		process.env.TAVILY_API_KEY = "test-tavily-key";
		const { tools } = createPi();
		const fetchTool = tools.get("web_fetch")!;
		const url = "https://example.com/article";

		const calls = installFetch((call) => {
			if (call.url === "https://api.tavily.com/extract") {
				expect(call.headers.Authorization).toBe("Bearer test-tavily-key");
				expect(call.body.urls).toEqual([url]);
				return jsonResponse({
					results: [{ url, title: "Extracted Article", raw_content: "# Extracted\n\nBody." }],
				});
			}
			throw new Error(`unexpected fetch ${call.url}`);
		});

		const result = await runFetch(fetchTool, { url });

		expect(calls).toHaveLength(1);
		expect(Value.Check(FetchOutputSchema, result.structuredContent)).toBe(true);
		expect(result.structuredContent).toEqual({
			provider: "tavily",
			pages: [{ url, title: "Extracted Article", content: "# Extracted\n\nBody." }],
		});
		expect(result.content[0].text).toContain("provider=tavily pages=1");
		expect(result.content[0].text).toContain("[1] Extracted Article | https://example.com/article");
		expect(result.details.provider).toBe("tavily");
		expect(result.details.fallbackFrom).toBeUndefined();
	});

	test("falls back from a failing extractor to direct HTTP and converts HTML", async () => {
		process.env.TAVILY_API_KEY = "test-tavily-key";
		const { tools } = createPi();
		const fetchTool = tools.get("web_fetch")!;
		const url = "https://example.com/article";
		const filler = "Body copy. ".repeat(40);

		const calls = installFetch((call) => {
			if (call.url === "https://api.tavily.com/extract") {
				return jsonResponse({ detail: "extract service unavailable" }, 500);
			}
			if (call.url === url) {
				return textResponse(
					`<html><head><title>Example Article</title></head><body><main><h1>Heading</h1><p>${filler}</p></main></body></html>`,
					"text/html; charset=utf-8",
				);
			}
			throw new Error(`unexpected fetch ${call.url}`);
		});

		const result = await runFetch(fetchTool, { url });

		// First the extractor (no retries: fast failover), then the direct fetch.
		expect(calls.map((call) => call.url)).toEqual(["https://api.tavily.com/extract", url]);
		expect(result.isError).toBeUndefined();

		expect(Value.Check(FetchOutputSchema, result.structuredContent)).toBe(true);
		expect(result.structuredContent.provider).toBe("direct");
		expect(result.structuredContent.pages).toHaveLength(1);
		const page = result.structuredContent.pages[0];
		expect(page.url).toBe(url);
		expect(page.title).toBe("Example Article");
		expect(page.content).toContain("# Heading");
		expect(page.content).toContain("Body copy.");
		expect(page.content).not.toContain("<p>");

		const text = result.content[0].text;
		expect(text).toContain("Note: extractor tavily failed. Fell back to direct.");
		expect(text).toContain("provider=direct pages=1");
		expect(text).toContain(`[1] Example Article | ${url}`);

		expect(result.details.provider).toBe("direct");
		expect(result.details.fallbackFrom).toBe("tavily");
		expect(result.details.pageCount).toBe(1);
	});

	test("rejects an empty request with a helpful error", async () => {
		const { tools } = createPi();
		const result = await runFetch(tools.get("web_fetch")!, {});
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("provide a non-empty `url` or `urls` array");
	});

	test("returns isError with setup hints for disabled/unconfigured explicit extractors and when all pages fail", async () => {
		process.env.TAVILY_API_KEY = "test-tavily-key";
		process.env.FIRECRAWL_API_KEY = "test-firecrawl-key";
		const { tools } = createPi();
		const fetchTool = tools.get("web_fetch")!;

		setProviderEnabled("firecrawl", false, globalPath);
		const disabledRes = await runFetch(fetchTool, {
			url: "https://example.com",
			provider: "firecrawl",
		});
		expect(disabledRes.isError).toBe(true);
		expect(disabledRes.content[0].text).toContain("/websearch config");
		expect(disabledRes.content[0].text).toContain('"direct"');

		const unconfRes = await runFetch(fetchTool, {
			url: "https://example.com",
			provider: "exa",
		});
		expect(unconfRes.isError).toBe(true);
		expect(unconfRes.content[0].text).toContain("Set EXA_API_KEY");

		installFetch(() => new Response("missing", { status: 404, statusText: "Not Found" }));
		const allFailed = await runFetch(fetchTool, {
			url: "https://example.com/404",
			provider: "direct",
		});
		expect(allFailed.isError).toBe(true);
		expect(allFailed.content[0].text).toContain("HTTP 404");
	});
});

describe("/websearch command", () => {
	test("/websearch config opens the inline selector to toggle providers, set default, set/clear keys, and hot-reload", async () => {
		process.env.TAVILY_API_KEY = "test-tavily-key";
		const { tools, commands } = createPi();
		const handler = commands.get("websearch")!.handler;
		const searchTool = tools.get("web_search")!;

		const calls = installFetch((call) => {
			if (call.url === "https://api.firecrawl.dev/v2/search") {
				return jsonResponse({
					success: true,
					data: { web: [{ title: "Firecrawl Live", url: "https://example.com/f", description: "from firecrawl" }] },
				});
			}
			throw new Error(`unexpected fetch ${call.url}`);
		});

		const { ctx, notifications } = makeCommandCtx();
		let usedInlineSelector = false;
		const interactiveCtx = {
			...ctx,
			ui: {
				...ctx.ui,
				custom: async (factory: any, opts: any) => {
					usedInlineSelector = opts?.overlay !== true;
					let closed = false;
					const dialog = factory(
						{ requestRender: () => {} },
						undefined,
						undefined,
						() => {
							closed = true;
						},
					);
					// Down to firecrawl (index 1), Enter -> paste key -> Enter to save.
					dialog.handleInput("\x1b[B");
					dialog.handleInput("\r");
					dialog.handleInput("\x1b[200~fc-key-5678\x1b[201~");
					dialog.handleInput("\r");
					// Pin firecrawl as default with `d`.
					dialog.handleInput("d");
					// Up to tavily (index 0) and disable it with Space.
					dialog.handleInput("\x1b[A");
					dialog.handleInput(" ");
					// Close with Esc.
					dialog.handleInput("\x1b");
					expect(closed).toBe(true);
				},
			},
		};

		await handler("config", interactiveCtx);
		expect(usedInlineSelector).toBe(true);

		const cfg = readConfig();
		expect(cfg.defaultProvider).toBe("firecrawl");
		expect(cfg.providers.firecrawl.apiKey).toBe("fc-key-5678");
		expect(cfg.providers.tavily.enabled).toBe(false);

		// Tools hot-reload immediately and use the newly configured firecrawl provider.
		const result = await runSearch(searchTool, { query: "firecrawl check" });
		expect(result.isError).toBeUndefined();
		expect(result.details.provider).toBe("firecrawl");
		expect(result.content[0].text).toContain("Firecrawl Live");
		expect(calls).toHaveLength(1);

		// `config` alias also opens the dialog, and `x` clears the key + `a` resets default to auto.
		await handler("config", {
			...ctx,
			ui: {
				...ctx.ui,
				custom: async (factory: any) => {
					const dialog = factory({ requestRender: () => {} }, undefined, undefined, () => {});
					dialog.handleInput("\x1b[B"); // firecrawl
					dialog.handleInput("x"); // clear key
					dialog.handleInput("a"); // reset default to auto
					dialog.handleInput(" "); // toggle firecrawl off
					dialog.handleInput("\x1b");
				},
			},
		});
		const afterClear = readConfig();
		expect(afterClear.defaultProvider).toBe("auto");
		expect(afterClear.providers.firecrawl.apiKey).toBe("");
		expect(afterClear.providers.firecrawl.enabled).toBe(false);

		// Without ctx.ui.custom (headless/non-UI mode), reports config file path cleanly.
		await handler("configure", { ...ctx, hasUI: false });
		expect(notifications.at(-1)?.message).toBeUndefined(); // console.log path
		await handler("configure", ctx);
		expect(notifications.at(-1)?.message).toContain(globalPath);
	});

	test("/websearch reload clears caches and picks up external config edits", async () => {
		process.env.TAVILY_API_KEY = "test-tavily-key";
		const { tools, commands } = createPi();
		const { ctx, notifications } = makeCommandCtx();
		const handler = commands.get("websearch")!.handler;
		const searchTool = tools.get("web_search")!;

		let searchCalls = 0;
		installFetch(() => {
			searchCalls += 1;
			return jsonResponse({
				results: [{ title: "T", url: "https://example.com/r", content: "cached result" }],
			});
		});

		const first = await runSearch(searchTool, { query: "cache me" });
		expect(first.details.cached).toBeUndefined();
		const second = await runSearch(searchTool, { query: "cache me" });
		expect(second.details.cached).toBe(true);
		expect(searchCalls).toBe(1);

		await handler("reload", ctx);
		expect(notifications.at(-1)?.level).toBe("info");
		expect(notifications.at(-1)?.message).toBe(
			"Reloaded web_search config (1 available, default: tavily). Cache cleared.",
		);

		const third = await runSearch(searchTool, { query: "cache me" });
		expect(third.details.cached).toBeUndefined();
		expect(searchCalls).toBe(2);

		// An external edit to the config file is detected on the next tool call
		// (fingerprint change) without an explicit reload.
		const config = readConfig();
		config.providers.tavily.enabled = false;
		writeFileSync(globalPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
		const future = new Date(Date.now() + 5_000);
		utimesSync(globalPath, future, future);

		const afterExternalEdit = await runSearch(searchTool, { query: "after external edit" });
		expect(afterExternalEdit.isError).toBe(true);
		expect(afterExternalEdit.content[0].text).toContain("Web search failed");
		expect(afterExternalEdit.content[0].text).toContain("no configured search provider available");
		expect(searchCalls).toBe(2);
	});

	test("/websearch with no arguments prints the status report with usage", async () => {
		process.env.TAVILY_API_KEY = "test-tavily-key";
		const { commands } = createPi();
		const { ctx, notifications } = makeCommandCtx();
		const handler = commands.get("websearch")!.handler;

		const calls = installFetch((call) => {
			if (call.url === "https://api.tavily.com/usage") {
				return jsonResponse({ key: { usage: 12, limit: 100 } });
			}
			throw new Error(`unexpected fetch ${call.url}`);
		});

		await handler("", ctx);

		expect(calls.map((call) => call.url)).toEqual(["https://api.tavily.com/usage"]);
		expect(notifications.at(-1)?.level).toBe("info");
		const output = notifications.at(-1)!.message;

		expect(output).toContain("Current Default: tavily");
		expect(output).toContain("[Available]");
		expect(output).toContain("tavily");
		expect(output).toContain("12 / 100 credits (88 left)");
		expect(output).toContain("https://app.tavily.com/home");
		expect(output).toContain("[Not configured]");
		expect(output).toContain("set FIRECRAWL_API_KEY");
		expect(output).toContain("[Disabled]\n  (none)");
		const configLine = output.split("\n").at(-1)!;
		expect(configLine).toContain("Config:");
		expect(configLine).toContain("config.json");
	});

	test("/websearch provides live argument autocomplete for consolidated subcommands", () => {
		const { commands } = createPi();
		const command = commands.get("websearch")!;
		expect(typeof command.getArgumentCompletions).toBe("function");

		const root = command.getArgumentCompletions!("")!;
		expect(root.map((item) => item.value)).toEqual(["status", "config", "reload", "help"]);

		expect(command.getArgumentCompletions!("co")?.map((i) => i.value)).toEqual(["config"]);
		expect(command.getArgumentCompletions!("st")?.map((i) => i.value)).toEqual(["status"]);
		// Free-form queries and already-completed commands return null.
		expect(command.getArgumentCompletions!("bun sqlite")).toBeNull();
		expect(command.getArgumentCompletions!("config ")).toBeNull();
	});

	test("/websearch status and help work without accidental test searches", async () => {
		process.env.TAVILY_API_KEY = "test-tavily-key";
		const { commands } = createPi();
		const handler = commands.get("websearch")!.handler;

		const calls = installFetch((call) => {
			if (call.url === "https://api.tavily.com/usage") {
				return jsonResponse({ key: { usage: 5, limit: 100 } });
			}
			throw new Error(`unexpected fetch ${call.url}`);
		});

		const { ctx, notifications } = makeCommandCtx();
		await handler("status", ctx);
		expect(notifications.at(-1)?.message).toContain("Current Default: tavily");
		expect(calls.map((c) => c.url)).toEqual(["https://api.tavily.com/usage"]);

		await handler("help", ctx);
		expect(notifications.at(-1)?.message).toContain("/websearch config");
		expect(notifications.at(-1)?.message).toContain("/websearch reload");
	});
});
