import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	clearProviderCredential,
	configFilesFingerprint,
	disabledProviderNames,
	effectiveFallbackOrder,
	ensureConfigFile,
	inspectProviderCredentials,
	pickDefaultProvider,
	resolveSettings as resolveConfig,
	setDefaultProvider,
	setProviderCredential,
	setProviderEnabled,
} from "../src/config.js";
import {
	buildProviders,
	PROVIDER_ORDER,
	PROVIDER_ENV_VARS,
	type ProviderName,
} from "../src/providers/index.js";
import { createBraveProvider } from "../src/providers/brave.js";
import { createContextDevProvider } from "../src/providers/contextdev.js";
import { createExaProvider } from "../src/providers/exa.js";
import { createFirecrawlProvider } from "../src/providers/firecrawl.js";
import { createSearxngProvider } from "../src/providers/searxng.js";
import { createSerperProvider } from "../src/providers/serper.js";
import { createTavilyProvider } from "../src/providers/tavily.js";
import {
	applyDomainOperators,
	canonicalUrlKey,
	cleanUrl,
	truncate,
	decodeHtmlEntities,
	normalizeDomains,
	ProviderError,
} from "../src/providers/types.js";

const originalFetch = globalThis.fetch;

const tempDirs: string[] = [];
afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
	globalThis.fetch = originalFetch;
});

function makeProjectDir(config?: Record<string, unknown>): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-web-search-test-"));
	tempDirs.push(dir);
	if (config) {
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(join(dir, ".pi", "web-search.json"), JSON.stringify(config));
	}
	return dir;
}

const SAVED_ENV: Record<string, string | undefined> = {};
const ENV_KEYS = Object.values(PROVIDER_ENV_VARS).flat();
let globalPath: string;

beforeEach(() => {
	globalPath = join(makeProjectDir(), "global.json");
	for (const key of ENV_KEYS) {
		SAVED_ENV[key] = process.env[key];
		delete process.env[key];
	}
});
afterEach(restoreEnv);

function resolveSettings(cwd: string) {
	return resolveConfig(cwd, globalPath);
}

function withEnv(overrides: Record<string, string | undefined>): void {
	for (const key of ENV_KEYS) {
		if (key in overrides) {
			if (overrides[key] === undefined) delete process.env[key];
			else process.env[key] = overrides[key];
		}
	}
}

function restoreEnv(): void {
	for (const key of ENV_KEYS) {
		if (SAVED_ENV[key] === undefined) delete process.env[key];
		else process.env[key] = SAVED_ENV[key];
	}
}

describe("text helpers", () => {
	test("truncate keeps short strings and cuts long ones", () => {
		expect(truncate("short", 10)).toBe("short");
		expect(truncate("a".repeat(100), 10)).toHaveLength(10);
		expect(truncate("a".repeat(100), 10).endsWith("…")).toBe(true);
	});

	test("decodeHtmlEntities handles common entities", () => {
		expect(decodeHtmlEntities("&amp;lt; &#x27;quotes&#39; &quot;d&quot;")).toBe("< 'quotes' \"d\"");
	});
});

describe("url, domain, and config helpers", () => {
	test("applyDomainOperators OR-groups multiple includes and appends excludes", () => {
		expect(applyDomainOperators("rust async")).toBe("rust async");
		expect(applyDomainOperators("rust async", ["docs.rs"])).toBe("site:docs.rs rust async");
		expect(applyDomainOperators("rust async", ["a.com", "b.com"])).toBe(
			"(site:a.com OR site:b.com) rust async",
		);
		expect(applyDomainOperators("rust async", undefined, ["spam.com", "ads.com"])).toBe(
			"rust async -site:spam.com -site:ads.com",
		);
		expect(applyDomainOperators("rust async", ["a.com", "b.com"], ["spam.com"])).toBe(
			"(site:a.com OR site:b.com) rust async -site:spam.com",
		);
	});

	test("normalizeDomains strips protocols, paths, ports, query/hash, dots, and whitespace, and deduplicates", () => {
		expect(normalizeDomains(undefined)).toBeUndefined();
		expect(normalizeDomains([])).toBeUndefined();
		expect(normalizeDomains(["", "   "])).toBeUndefined();

		expect(
			normalizeDomains([
				"  https://Example.com/a/b?x=1#frag  ",
				"example.com:8080/path",
				".example.com.",
				"EXAMPLE.com",
				"sub.example.com/",
			]),
		).toEqual(["example.com", "sub.example.com"]);

		// Explicit http:// with port, path, and query is normalized to the bare host too.
		expect(normalizeDomains(["http://weird.test:9999/x?q=1"])).toEqual(["weird.test"]);
		// Deduplication keeps the first occurrence and the original order.
		expect(normalizeDomains(["b.com", "a.com", "B.COM", "A.com"])).toEqual(["b.com", "a.com"]);
	});

	test("cleanUrl strips tracking params and leaves other URLs untouched", () => {
		expect(
			cleanUrl("https://example.com/page?id=1&utm_source=x&utm_medium=y&fbclid=z&gclid=g"),
		).toBe("https://example.com/page?id=1");
		expect(cleanUrl("https://example.com/page?mc_cid=1&mc_eid=2&msclkid=3&keep=4")).toBe(
			"https://example.com/page?keep=4",
		);
		expect(cleanUrl("https://example.com/page?id=1")).toBe("https://example.com/page?id=1");
		expect(cleanUrl("not a url")).toBe("not a url");
		expect(cleanUrl("")).toBe("");
	});

	test("canonicalUrlKey normalizes tracking params, case, trailing slash, and hash", () => {
		expect(canonicalUrlKey("HTTPS://Example.com/Path/?utm_source=news#section")).toBe(
			"https://example.com/path",
		);
		expect(canonicalUrlKey("https://example.com/a?fbclid=1")).toBe(
			canonicalUrlKey("https://example.com/a/"),
		);
		expect(canonicalUrlKey("Not A URL")).toBe("not a url");
	});

	test("configFilesFingerprint reports missing files and changes when files change", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-search-fp-"));
		tempDirs.push(dir);
		const globalPath = join(dir, "global.json");
		const projectDir = join(dir, "project");
		mkdirSync(projectDir, { recursive: true });
		const projectPath = resolve(projectDir, ".pi", "web-search.json");

		expect(configFilesFingerprint(projectDir, globalPath)).toBe(
			`${globalPath}:missing|${projectPath}:missing`,
		);

		writeFileSync(globalPath, '{"a":1}');
		const globalStats = statSync(globalPath);
		const withGlobal = configFilesFingerprint(projectDir, globalPath);
		expect(withGlobal).toBe(
			`${globalPath}:${globalStats.mtimeMs}:${globalStats.size}|${projectPath}:missing`,
		);

		writeFileSync(globalPath, '{"a":1,"b":2}');
		const changed = configFilesFingerprint(projectDir, globalPath);
		expect(changed).not.toBe(withGlobal);
		expect(changed.endsWith(`|${projectPath}:missing`)).toBe(true);

		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(projectPath, '{"providers":{}}');
		const projectStats = statSync(projectPath);
		const withProject = configFilesFingerprint(projectDir, globalPath);
		expect(withProject).not.toContain(":missing");
		expect(withProject).toContain(`${projectPath}:${projectStats.mtimeMs}:${projectStats.size}`);
	});
});

describe("config resolution", () => {
	test("project provider options preserve global credentials and disabled flags", () => {
		writeFileSync(globalPath, JSON.stringify({ providers: {
			brave: { apiKey: "global-key", enabled: false },
			exa: { apiKey: "exa-key", type: "auto" },
		} }));
		const settings = resolveSettings(makeProjectDir({ providers: {
			brave: { gl: "au" }, exa: { type: "fast" },
		} }));
		expect(settings.providers.brave).toEqual({ apiKey: "global-key", enabled: false, gl: "au" });
		expect(settings.providers.exa).toEqual({ apiKey: "exa-key", type: "fast" });
		expect(buildProviders(settings.providers).map((provider) => provider.name)).toEqual(["exa"]);
	});

	test("project credentials override global credentials and env overrides both", () => {
		writeFileSync(globalPath, JSON.stringify({ providers: { brave: { apiKey: "global-key", enabled: false } } }));
		const dir = makeProjectDir({ providers: { brave: { apiKey: "project-key", enabled: true } } });
		expect(resolveSettings(dir).providers.brave).toEqual({ apiKey: "project-key", enabled: true });
		withEnv({ BRAVE_API_KEY: "env-key" });
		expect(resolveSettings(dir).providers.brave).toEqual({ apiKey: "env-key", enabled: true });
	});
	test("env vars activate providers", () => {
		withEnv({ TAVILY_API_KEY: "tvly-test", SEARXNG_URL: "http://localhost:8888" });
		const settings = resolveSettings(makeProjectDir());
		expect(settings.providers.tavily?.apiKey).toBe("tvly-test");
		expect(settings.providers.searxng?.baseUrl).toBe("http://localhost:8888");
	});

	test("project config file provides keys and defaults", () => {
		withEnv({ TAVILY_API_KEY: undefined, BRAVE_SEARCH_API_KEY: undefined, SEARXNG_URL: undefined });
		const dir = makeProjectDir({
			defaultProvider: "brave",
			maxResults: 8,
			providers: { brave: { apiKey: "brave-key" }, searxng: { baseUrl: "http://searx:8080" } },
		});
		const settings = resolveSettings(dir);
		expect(settings.defaultProvider).toBe("brave");
		expect(settings.maxResults).toBe(8);
		expect(settings.providers.brave?.apiKey).toBe("brave-key");
		expect(settings.providers.searxng?.baseUrl).toBe("http://searx:8080");
		expect(settings.configFiles).toHaveLength(1);
	});

	test("invalid config entries are ignored gracefully", () => {
		const dir = makeProjectDir({
			defaultProvider: 42,
			maxResults: -3,
			providers: { notaprovider: { apiKey: "x" }, tavily: "bad-value" },
		});
		const settings = resolveSettings(dir);
		expect(settings.defaultProvider).toBeUndefined();
		expect(settings.maxResults).toBeUndefined();
		expect(settings.providers.tavily).toBeUndefined();
		expect(settings.providers.notaprovider).toBeUndefined();
	});

	test("fallback order and default provider selection", () => {
		withEnv({ TAVILY_API_KEY: undefined, BRAVE_SEARCH_API_KEY: "brave-key" });
		const settings = resolveSettings(makeProjectDir());
		const order = effectiveFallbackOrder(settings);
		expect(order[0]).toBe("tavily");
		expect(order).toContain("searxng");
		// Only brave is configured, so it becomes the default.
		expect(pickDefaultProvider(settings, ["brave"])).toBe("brave");
	});

	test("enabled: false disables a provider even when a key is present", () => {
		withEnv({ TAVILY_API_KEY: "tvly-test", BRAVE_SEARCH_API_KEY: undefined });
		const dir = makeProjectDir({ providers: { tavily: { enabled: false } } });
		const settings = resolveSettings(dir);
		// The env key is still resolved, but the provider stays disabled.
		expect(settings.providers.tavily?.apiKey).toBe("tvly-test");
		expect(settings.providers.tavily?.enabled).toBe(false);
		expect(disabledProviderNames(settings).has("tavily")).toBe(true);
		expect(buildProviders(settings.providers).map((p) => p.name)).not.toContain("tavily");
	});

	test("disabled providers are excluded from default and fallback selection", () => {
		withEnv({ TAVILY_API_KEY: "tvly-test", BRAVE_SEARCH_API_KEY: "brave-test" });
		const dir = makeProjectDir({ providers: { tavily: { enabled: false } } });
		const settings = resolveSettings(dir);
		expect(effectiveFallbackOrder(settings)).not.toContain("tavily");
		// Tavily would normally win, but brave is now the first usable provider.
		expect(pickDefaultProvider(settings, ["brave"])).toBe("brave");
		expect(pickDefaultProvider(settings, ["tavily", "brave"])).toBe("brave");
	});

	test("returns no default provider when none are configured", () => {
		const settings = resolveSettings(makeProjectDir());
		expect(pickDefaultProvider(settings, [])).toBeUndefined();
	});

	test("ensureConfigFile creates a pre-populated template and leaves existing files alone", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-search-cfg-"));
		tempDirs.push(dir);
		const path = join(dir, "nested", "config.json");

		expect(ensureConfigFile(path)).toBe(true);
		if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
		const created = JSON.parse(readFileSync(path, "utf8")) as {
			providers: Record<string, { enabled?: boolean }>;
		};
		for (const name of PROVIDER_ORDER) {
			expect(created.providers[name]).toBeDefined();
			expect(created.providers[name].enabled).toBe(true);
		}

		writeFileSync(path, JSON.stringify({ providers: { tavily: { enabled: false, apiKey: "x" } } }));
		expect(ensureConfigFile(path)).toBe(false);
		const untouched = JSON.parse(readFileSync(path, "utf8")) as {
			providers: Record<string, { enabled?: boolean; apiKey?: string }>;
		};
		expect(untouched.providers.tavily.enabled).toBe(false);
		expect(untouched.providers.tavily.apiKey).toBe("x");
	});

	test("setDefaultProvider creates a 0o600 config, preserves comments and credentials, and rejects invalid names", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-search-setdefault-"));
		tempDirs.push(dir);
		const path = join(dir, "config.json");

		// Fresh path: creates the template with secure permissions and sets the default.
		setDefaultProvider("brave", path);
		if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
		const created = JSON.parse(readFileSync(path, "utf8")) as {
			_comment?: string;
			defaultProvider?: string;
			providers: Record<string, unknown>;
		};
		expect(created.defaultProvider).toBe("brave");
		expect(typeof created._comment).toBe("string");
		for (const name of PROVIDER_ORDER) expect(created.providers[name]).toBeDefined();

		// Existing file: comments, credentials, and unrelated settings survive.
		const existingPath = join(dir, "existing.json");
		writeFileSync(
			existingPath,
			JSON.stringify(
				{
					_comment: "keep me",
					maxResults: 8,
					providers: {
						tavily: { apiKey: "tvly-secret", enabled: false },
						brave: { apiKey: "brave-secret", gl: "au" },
					},
				},
				null,
				2,
			),
		);
		setDefaultProvider("tavily", existingPath);
		const updated = JSON.parse(readFileSync(existingPath, "utf8")) as {
			_comment?: string;
			maxResults?: number;
			defaultProvider?: string;
			providers: Record<string, unknown>;
		};
		expect(updated.defaultProvider).toBe("tavily");
		expect(updated._comment).toBe("keep me");
		expect(updated.maxResults).toBe(8);
		expect(updated.providers.tavily).toEqual({ apiKey: "tvly-secret", enabled: false });
		expect(updated.providers.brave).toEqual({ apiKey: "brave-secret", gl: "au" });

		// "auto" is a valid value.
		setDefaultProvider("auto", existingPath);
		expect(JSON.parse(readFileSync(existingPath, "utf8")).defaultProvider).toBe("auto");

		// Invalid provider names throw and leave the file untouched.
		const before = readFileSync(existingPath, "utf8");
		expect(() => setDefaultProvider("nope" as ProviderName, existingPath)).toThrow(
			/Invalid provider "nope"/,
		);
		expect(readFileSync(existingPath, "utf8")).toBe(before);
	});

	test("setProviderEnabled toggles a provider while preserving comments, credentials, and other providers", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-search-setenabled-"));
		tempDirs.push(dir);
		const path = join(dir, "config.json");

		// Fresh path: creates the file with secure permissions.
		setProviderEnabled("exa", false, path);
		if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
		const created = JSON.parse(readFileSync(path, "utf8")) as {
			providers: Record<string, { enabled?: boolean }>;
		};
		expect(created.providers.exa.enabled).toBe(false);
		expect(created.providers.tavily.enabled).toBe(true);

		// Existing file: comments, credentials, options, and unrelated providers survive.
		const existingPath = join(dir, "existing.json");
		writeFileSync(
			existingPath,
			JSON.stringify(
				{
					_comment: "keep me",
					defaultProvider: "auto",
					providers: {
						tavily: { apiKey: "tvly-secret", enabled: true, searchDepth: "advanced" },
						searxng: { baseUrl: "http://searx:8080" },
					},
				},
				null,
				2,
			),
		);

		setProviderEnabled("tavily", false, existingPath);
		const disabled = JSON.parse(readFileSync(existingPath, "utf8")) as {
			_comment?: string;
			defaultProvider?: string;
			providers: Record<string, Record<string, unknown>>;
		};
		expect(disabled._comment).toBe("keep me");
		expect(disabled.defaultProvider).toBe("auto");
		expect(disabled.providers.tavily).toEqual({
			apiKey: "tvly-secret",
			enabled: false,
			searchDepth: "advanced",
		});
		expect(disabled.providers.searxng).toEqual({ baseUrl: "http://searx:8080" });

		// Re-enabling flips the flag back without dropping credentials; a new provider entry is created when absent.
		setProviderEnabled("tavily", true, existingPath);
		setProviderEnabled("brave", true, existingPath);
		const enabled = JSON.parse(readFileSync(existingPath, "utf8")) as {
			providers: Record<string, Record<string, unknown>>;
		};
		expect(enabled.providers.tavily).toEqual({
			apiKey: "tvly-secret",
			enabled: true,
			searchDepth: "advanced",
		});
		expect(enabled.providers.brave).toEqual({ enabled: true });

		// Invalid provider names throw and leave the file untouched.
		const before = readFileSync(existingPath, "utf8");
		expect(() => setProviderEnabled("nope" as ProviderName, false, existingPath)).toThrow(
			/Invalid provider "nope"/,
		);
		expect(readFileSync(existingPath, "utf8")).toBe(before);
	});

	test("setProviderCredential, clearProviderCredential, and inspectProviderCredentials manage keys and SearXNG URL", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-search-creds-"));
		tempDirs.push(dir);
		const path = join(dir, "config.json");

		setProviderCredential("tavily", "  tvly-live-1234  ", path);
		if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(path, "utf8")).providers.tavily.apiKey).toBe("tvly-live-1234");

		setProviderCredential("searxng", "https://search.example.com", path);
		expect(JSON.parse(readFileSync(path, "utf8")).providers.searxng.baseUrl).toBe(
			"https://search.example.com",
		);

		// Invalid SearXNG URLs and empty keys are rejected.
		expect(() => setProviderCredential("searxng", "not-a-url", path)).toThrow(/Invalid SearXNG URL/);
		expect(() => setProviderCredential("searxng", "file:///etc/hosts", path)).toThrow(/Invalid SearXNG URL/);
		expect(() => setProviderCredential("exa", "   ", path)).toThrow(/API key cannot be empty/);

		// inspectProviderCredentials separates env overrides from config-file values.
		process.env.EXA_API_KEY = "env-exa-key";
		const inspected = inspectProviderCredentials(dir, path);
		expect(inspected.tavily).toEqual({ envVar: undefined, configValue: "tvly-live-1234" });
		expect(inspected.exa).toEqual({ envVar: "EXA_API_KEY", configValue: undefined });
		expect(inspected.searxng).toEqual({ envVar: undefined, configValue: "https://search.example.com" });

		clearProviderCredential("tavily", path);
		clearProviderCredential("searxng", path);
		const afterClear = inspectProviderCredentials(dir, path);
		expect(afterClear.tavily.configValue).toBeUndefined();
		expect(afterClear.searxng.configValue).toBeUndefined();
	});
});

describe("provider registry", () => {
	test("builds only providers with credentials", () => {
		const providers = buildProviders({
			tavily: { apiKey: "tvly-x" },
			brave: {}, // no key
		});
		const names = providers.map((p) => p.name);
		expect(names).toContain("tavily");
		expect(names).not.toContain("brave");
		expect(names).toHaveLength(1);
	});

	test("buildProviders skips disabled providers even with credentials", () => {
		const providers = buildProviders({
			tavily: { apiKey: "tvly-x", enabled: false },
			searxng: { baseUrl: "http://localhost:8080", enabled: false },
			brave: { apiKey: "brave-x" },
		});
		expect(providers.map((p) => p.name)).toEqual(["brave"]);
	});

	test("registry covers every provider in PROVIDER_ORDER", () => {
		const all = buildProviders(
			Object.fromEntries(
				PROVIDER_ORDER.map((name) => [
					name,
					name === "searxng" ? { baseUrl: "http://localhost:8080" } : { apiKey: "test" },
				]),
			),
		);
		expect(all.map((p) => p.name)).toEqual([...PROVIDER_ORDER]);
	});
});

interface CapturedRequest {
	url: string;
	init?: RequestInit;
}

function jsonResponse(payload: unknown): Response {
	return new Response(JSON.stringify(payload), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

function parseBody(init?: RequestInit): Record<string, unknown> {
	return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

function expectedStartDate(daysAgo: number): string {
	return new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
}

describe("provider request mappings", () => {
	test("Tavily checkUsage prefers plan usage/limit, falls back to key usage, and returns null on error", async () => {
		const provider = createTavilyProvider({ apiKey: "tvly-key" });
		let calls: CapturedRequest[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			return jsonResponse({
				account: { current_plan: "Researcher", plan_usage: 150, plan_limit: 1000 },
				key: { usage: 5, limit: 100 },
			});
		}) as typeof fetch;

		expect(await provider.checkUsage?.()).toEqual({
			summary: "150 / 1,000 credits (850 left) · Researcher",
			url: "https://app.tavily.com/home",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe("https://api.tavily.com/usage");
		expect(calls[0].init?.method).toBe("GET");
		expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer tvly-key");

		calls = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			return jsonResponse({
				account: { plan_usage: 10, plan_limit: null },
				key: { usage: 42, limit: 100 },
			});
		}) as typeof fetch;
		expect(await provider.checkUsage?.()).toEqual({
			summary: "42 / 100 credits (58 left)",
			url: "https://app.tavily.com/home",
		});

		globalThis.fetch = (async () => new Response("usage down", { status: 500 })) as typeof fetch;
		expect(await provider.checkUsage?.()).toBeNull();
	});

	test("Tavily maps depth deep to advanced and sends topic news", async () => {
		let captured: CapturedRequest | undefined;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			captured = { url: String(input), init };
			return jsonResponse({
				results: [
					{
						title: "News",
						url: "https://news.example/1",
						content: "short",
						raw_content: "long raw",
						score: 0.87,
						published_date: "2024-02-03",
					},
				],
			});
		}) as typeof fetch;

		const provider = createTavilyProvider({ apiKey: "tvly-key" });
		const results = await provider.search({
			query: "latest",
			maxResults: 5,
			depth: "deep",
			topic: "news",
		});

		expect(captured?.url).toBe("https://api.tavily.com/search");
		expect(captured?.init?.method).toBe("POST");
		const body = parseBody(captured?.init);
		expect(body.query).toBe("latest");
		expect(body.search_depth).toBe("advanced");
		expect(body.topic).toBe("news");
		expect(body.max_results).toBe(5);
		expect(body.include_published_date).toBe(true);
		expect(results[0]).toMatchObject({
			title: "News",
			url: "https://news.example/1",
			snippet: "short",
			content: "long raw",
			published: "2024-02-03",
			score: 0.87,
		});
	});

	test("Exa returns truncated snippet plus full content, maps depth, and sends news category", async () => {
		const longText = `Exa document text ${"x".repeat(700)}`;
		const bodies: Record<string, unknown>[] = [];
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			bodies.push(parseBody(init));
			return jsonResponse({
				results: [
					{
						title: "Exa",
						url: "https://exa.example/1",
						text: longText,
						publishedDate: "2024-05-06",
						score: 0.9,
					},
				],
			});
		}) as typeof fetch;

		const provider = createExaProvider({ apiKey: "exa-key" });
		const deepResults = await provider.search({
			query: "semantic",
			maxResults: 3,
			depth: "deep",
			topic: "news",
		});

		expect(bodies[0].category).toBe("news");
		expect(bodies[0].type).toBe("auto");
		expect(bodies[0].numResults).toBe(3);
		expect(bodies[0].contents).toEqual({ text: { maxCharacters: 2_500 } });
		expect(deepResults[0].snippet).toBe(truncate(longText, 500));
		expect(deepResults[0].snippet).toHaveLength(500);
		expect(deepResults[0].snippet.endsWith("…")).toBe(true);
		expect(deepResults[0].content).toBe(longText);
		expect(deepResults[0].content!.length).toBeGreaterThan(500);
		expect(deepResults[0].published).toBe("2024-05-06");

		await provider.search({ query: "fast", maxResults: 2, depth: "fast" });
		expect(bodies[1].type).toBe("fast");
		expect(bodies[1].contents).toEqual({ text: { maxCharacters: 800 } });
	});



	test("SearXNG OR-groups multiple includeDomains and maps news to categories=news", async () => {
		let captured: CapturedRequest | undefined;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			captured = { url: String(input), init };
			return jsonResponse({
				results: [
					{
						title: "Rust",
						url: "https://docs.rs/rust",
						content: "docs",
						publishedDate: 1_700_000_000,
					},
					{ title: "Missing URL" },
				],
			});
		}) as typeof fetch;

		const provider = createSearxngProvider({ baseUrl: "http://searx.local:8080/" });
		const results = await provider.search({
			query: "rust async",
			maxResults: 5,
			includeDomains: ["a.com", "b.com"],
			topic: "news",
			timeRange: "week",
		});

		const url = new URL(captured!.url);
		expect(url.origin).toBe("http://searx.local:8080");
		expect(url.pathname).toBe("/search");
		expect(url.searchParams.get("q")).toBe("(site:a.com OR site:b.com) rust async");
		expect(url.searchParams.get("categories")).toBe("news");
		expect(url.searchParams.get("time_range")).toBe("week");
		expect(url.searchParams.get("format")).toBe("json");
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({
			title: "Rust",
			url: "https://docs.rs/rust",
			snippet: "docs",
			published: "2023-11-14",
		});
	});


	test("Serper uses the news endpoint for topic news and the search endpoint otherwise", async () => {
		let captured: CapturedRequest | undefined;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			captured = { url: String(input), init };
			return jsonResponse({
				news: [
					{
						title: "News result",
						link: "https://news.example/1",
						snippet: "news snippet",
						date: "2024-01-01",
					},
				],
				organic: [
					{
						title: "Organic",
						link: "https://organic.example/1",
						snippet: "org",
					},
				],
			});
		}) as typeof fetch;

		const provider = createSerperProvider({ apiKey: "serper-key" });
		const newsResults = await provider.search({ query: "breaking", maxResults: 5, topic: "news" });
		expect(captured?.url).toBe("https://google.serper.dev/news");
		expect(captured?.init?.method).toBe("POST");
		const body = parseBody(captured?.init);
		expect(body.q).toBe("breaking");
		expect(body.num).toBe(5);
		expect(newsResults[0]).toMatchObject({
			title: "News result",
			url: "https://news.example/1",
			snippet: "news snippet",
			published: "2024-01-01",
		});

		await provider.search({ query: "normal", maxResults: 5 });
		expect(captured?.url).toBe("https://google.serper.dev/search");
	});

	test("Brave topic news sets result_filter=news and reads news.results", async () => {
		let captured: CapturedRequest | undefined;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			captured = { url: String(input), init };
			return jsonResponse({
				web: {
					results: [
						{ title: "Web only", url: "https://web.example/1", description: "web desc" },
					],
				},
				news: {
					results: [
						{
							title: "News &amp; More",
							url: "https://news.example/1",
							description: "Fast &lt;news&gt;",
							page_age: "2024-06-07",
						},
					],
				},
			});
		}) as typeof fetch;

		const provider = createBraveProvider({ apiKey: "brave-key" });
		const results = await provider.search({ query: "headlines", maxResults: 5, topic: "news" });

		const url = new URL(captured!.url);
		expect(url.searchParams.get("q")).toBe("headlines");
		expect(url.searchParams.get("result_filter")).toBe("news");
		expect(url.searchParams.get("count")).toBe("5");
		expect((captured?.init?.headers as Record<string, string>)["X-Subscription-Token"]).toBe(
			"brave-key",
		);
		expect(results).toHaveLength(1);
		expect(results[0]).toEqual({
			title: "News & More",
			url: "https://news.example/1",
			snippet: "Fast <news>",
			published: "2024-06-07",
		});
	});

	test("Firecrawl web/fast search sends native domain filters with a clean query, maps timeRange to tbs, and omits scrapeOptions", async () => {
		const longMarkdown = `Firecrawl markdown ${"m".repeat(600)}`;
		let captured: CapturedRequest | undefined;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			captured = { url: String(input), init };
			return jsonResponse({
				success: true,
				data: {
					web: [
						{
							url: "https://firecrawl.example/1",
							title: "Firecrawl Web",
							description: "Web description",
							markdown: longMarkdown,
							date: "2024-07-08",
						},
						{
							url: "https://firecrawl.example/2",
							title: "Firecrawl Markdown only",
							markdown: longMarkdown,
							publishedDate: "2024-07-09",
						},
					],
				},
			});
		}) as typeof fetch;

		const provider = createFirecrawlProvider({ apiKey: "fc-key" });
		const results = await provider.search({
			query: "rust async",
			maxResults: 50,
			includeDomains: ["docs.rs", "rust-lang.org"],
			// "docs.rs" overlaps with includeDomains; include wins and it is dropped from excludeDomains.
			excludeDomains: ["spam.com", "docs.rs"],
			timeRange: "week",
			depth: "fast",
		});

		expect(captured?.url).toBe("https://api.firecrawl.dev/v2/search");
		expect(captured?.init?.method).toBe("POST");
		expect((captured?.init?.headers as Record<string, string>).Authorization).toBe("Bearer fc-key");
		const body = parseBody(captured?.init);
		expect(body.query).toBe("rust async");
		expect(body.includeDomains).toEqual(["docs.rs", "rust-lang.org"]);
		expect(body.excludeDomains).toEqual(["spam.com"]);
		expect(body.limit).toBe(20);
		expect(body.sources).toEqual(["web"]);
		expect(body.tbs).toBe("qdr:w");
		expect("scrapeOptions" in body).toBe(false);

		expect(results).toHaveLength(2);
		expect(results[0]).toEqual({
			title: "Firecrawl Web",
			url: "https://firecrawl.example/1",
			snippet: "Web description",
			content: longMarkdown,
			published: "2024-07-08",
		});
		expect(results[1].snippet).toBe(truncate(longMarkdown, 500));
		expect(results[1].content).toBe(longMarkdown);
		expect(results[1].published).toBe("2024-07-09");

		// When every excluded domain is also included, excludeDomains is omitted entirely.
		await provider.search({
			query: "clean query",
			maxResults: 1,
			includeDomains: ["a.com"],
			excludeDomains: ["a.com"],
		});
		const overlapBody = parseBody(captured?.init);
		expect(overlapBody.query).toBe("clean query");
		expect(overlapBody.includeDomains).toEqual(["a.com"]);
		expect("excludeDomains" in overlapBody).toBe(false);

		const tbsByRange: Array<["day" | "week" | "month" | "year", string]> = [
			["day", "qdr:d"],
			["week", "qdr:w"],
			["month", "qdr:m"],
			["year", "qdr:y"],
		];
		for (const [timeRange, expectedTbs] of tbsByRange) {
			await provider.search({ query: "q", maxResults: 1, timeRange });
			expect(parseBody(captured?.init).tbs).toBe(expectedTbs);
		}
	});

	test("Firecrawl news/deep search requests news sources and markdown scraping, and handles flat data", async () => {
		const longMarkdown = `Firecrawl news markdown ${"n".repeat(600)}`;
		const captured: CapturedRequest[] = [];
		let mode: "nested" | "flat" = "nested";
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			captured.push({ url: String(input), init });
			if (mode === "flat") {
				return jsonResponse({
					success: true,
					data: [
						{
							url: "https://flat.example/1",
							title: "Flat Item",
							snippet: "Flat snippet",
							markdown: longMarkdown,
						},
					],
				});
			}
			return jsonResponse({
				success: true,
				data: {
					web: [],
					news: [
						{
							url: "https://news.example/1",
							title: "News One",
							snippet: "News snippet",
							markdown: longMarkdown,
							date: "2024-08-09",
						},
						{
							url: "https://news.example/2",
							title: "News Two",
							snippet: "Only snippet",
						},
					],
				},
			});
		}) as typeof fetch;

		const provider = createFirecrawlProvider({ apiKey: "fc-key" });
		const results = await provider.search({
			query: "breaking",
			maxResults: 5,
			topic: "news",
			depth: "deep",
		});

		const body = parseBody(captured[0].init);
		expect(body.sources).toEqual(["news"]);
		expect(body.scrapeOptions).toEqual({ formats: ["markdown"], onlyMainContent: true });
		expect(body.limit).toBe(5);
		expect("tbs" in body).toBe(false);

		expect(results).toHaveLength(2);
		expect(results[0]).toEqual({
			title: "News One",
			url: "https://news.example/1",
			snippet: "News snippet",
			content: longMarkdown,
			published: "2024-08-09",
		});
		expect(results[1].title).toBe("News Two");
		expect(results[1].snippet).toBe("Only snippet");
		expect(results[1].content).toBeUndefined();
		expect(results[1].published).toBeUndefined();

		mode = "flat";
		const flatResults = await provider.search({ query: "flat", maxResults: 3, topic: "news" });
		expect(parseBody(captured[1].init).sources).toEqual(["news"]);
		expect(flatResults).toHaveLength(1);
		expect(flatResults[0].title).toBe("Flat Item");
		expect(flatResults[0].snippet).toBe("Flat snippet");
		expect(flatResults[0].content).toBe(longMarkdown);
	});

	test("Firecrawl checkUsage formats camelCase and snake_case credits, falls back to remaining-only, and returns null on error", async () => {
		const provider = createFirecrawlProvider({ apiKey: "fc-key" });
		const calls: CapturedRequest[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			return jsonResponse({ success: true, data: { remainingCredits: 850, planCredits: 1000 } });
		}) as typeof fetch;

		expect(await provider.checkUsage?.()).toEqual({
			summary: "150 / 1,000 credits (850 left)",
			url: "https://www.firecrawl.dev/app/usage",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe("https://api.firecrawl.dev/v2/team/credit-usage");
		expect(calls[0].init?.method).toBe("GET");
		expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer fc-key");

		globalThis.fetch = (async () =>
			jsonResponse({ success: true, data: { remaining_credits: 20, plan_credits: 100 } })) as typeof fetch;
		expect(await provider.checkUsage?.()).toEqual({
			summary: "80 / 100 credits (20 left)",
			url: "https://www.firecrawl.dev/app/usage",
		});

		globalThis.fetch = (async () =>
			jsonResponse({ success: true, data: { remainingCredits: 42, planCredits: 0 } })) as typeof fetch;
		expect(await provider.checkUsage?.()).toEqual({
			summary: "42 credits left",
			url: "https://www.firecrawl.dev/app/usage",
		});

		globalThis.fetch = (async () =>
			jsonResponse({ success: true, data: { remaining_credits: 7 } })) as typeof fetch;
		expect(await provider.checkUsage?.()).toEqual({
			summary: "7 credits left",
			url: "https://www.firecrawl.dev/app/usage",
		});

		globalThis.fetch = (async () => jsonResponse({ success: true, data: {} })) as typeof fetch;
		expect(await provider.checkUsage?.()).toBeNull();

		globalThis.fetch = (async () => new Response("usage down", { status: 500 })) as typeof fetch;
		expect(await provider.checkUsage?.()).toBeNull();
	});

	test("Context.dev web search sends native domain/date filters, enables highlights for deep depth, and maps description + highlights", async () => {
		const longHighlight = `Context highlight ${"h".repeat(600)}`;
		const captured: CapturedRequest[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			captured.push({ url: String(input), init });
			return jsonResponse({
				results: [
					{
						url: "https://ctx.example/1",
						title: "Distinct",
						description: "Short description",
						highlights: ["Passage one", "Passage two"],
						published_at: "2024-09-10",
					},
					{
						url: "https://ctx.example/2",
						title: "Same",
						description: "Already described",
						highlights: ["Already described"],
					},
					{
						url: "https://ctx.example/3",
						title: "Highlights only",
						highlights: [longHighlight],
					},
				],
			});
		}) as typeof fetch;

		const provider = createContextDevProvider({ apiKey: "ctx-key" });
		const before = expectedStartDate(7);
		const results = await provider.search({
			query: "rust async",
			maxResults: 5,
			includeDomains: ["docs.rs"],
			excludeDomains: ["spam.com"],
			timeRange: "week",
			depth: "deep",
		});
		const after = expectedStartDate(7);

		expect(captured[0].url).toBe("https://api.context.dev/v1/search");
		expect(captured[0].init?.method).toBe("POST");
		expect((captured[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer ctx-key");
		const body = parseBody(captured[0].init);
		expect(body.query).toBe("rust async");
		expect(body.limit).toBe(5);
		const index = body.index as Record<string, unknown>;
		expect(index.id).toBe("web");
		expect(index.includeDomains).toEqual(["docs.rs"]);
		expect(index.excludeDomains).toEqual(["spam.com"]);
		expect([before, after]).toContain((index.date as Record<string, string>).from);
		expect(index.highlights).toEqual({});

		expect(results[0]).toEqual({
			title: "Distinct",
			url: "https://ctx.example/1",
			snippet: "Short description",
			content: "Passage one\n\nPassage two",
			published: "2024-09-10",
		});
		expect(results[1].snippet).toBe("Already described");
		expect(results[1].content).toBeUndefined();
		expect(results[2].snippet).toBe(truncate(longHighlight, 500));
		expect(results[2].content).toBe(longHighlight);

		await provider.search({ query: "fast", maxResults: 2, depth: "fast" });
		const fastIndex = parseBody(captured[1].init).index as Record<string, unknown>;
		expect(fastIndex.id).toBe("web");
		expect(fastIndex.highlights).toBeUndefined();
		expect(fastIndex.includeDomains).toBeUndefined();
		expect(fastIndex.date).toBeUndefined();
	});

	test("Context.dev news search uses the news index and falls back to domain operators for >3 includeDomains and excludes", async () => {
		const captured: CapturedRequest[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			captured.push({ url: String(input), init });
			return jsonResponse({ results: [] });
		}) as typeof fetch;

		const provider = createContextDevProvider({ apiKey: "ctx-key" });
		await provider.search({
			query: "breaking",
			maxResults: 4,
			topic: "news",
			includeDomains: ["a.com", "b.com", "c.com"],
			excludeDomains: ["spam.com"],
			timeRange: "day",
		});
		const firstBody = parseBody(captured[0].init);
		expect(firstBody.query).toBe("breaking -site:spam.com");
		const firstIndex = firstBody.index as Record<string, unknown>;
		expect(firstIndex.id).toBe("news");
		expect(firstIndex.includeDomains).toEqual(["a.com", "b.com", "c.com"]);
		expect(firstIndex.excludeDomains).toBeUndefined();
		expect((firstIndex.date as Record<string, string>).from).toMatch(/^\d{4}-\d{2}-\d{2}$/);

		await provider.search({
			query: "breaking",
			maxResults: 4,
			topic: "news",
			includeDomains: ["a.com", "b.com", "c.com", "d.com"],
			excludeDomains: ["spam.com", "ads.com"],
		});
		const secondBody = parseBody(captured[1].init);
		expect(secondBody.query).toBe(
			"(site:a.com OR site:b.com OR site:c.com OR site:d.com) breaking -site:spam.com -site:ads.com",
		);
		const secondIndex = secondBody.index as Record<string, unknown>;
		expect(secondIndex.id).toBe("news");
		expect(secondIndex.includeDomains).toBeUndefined();
		expect(secondIndex.excludeDomains).toBeUndefined();
	});

	test("Context.dev checkUsage formats usage with plan, falls back to remaining-only, and returns null on error", async () => {
		const provider = createContextDevProvider({ apiKey: "ctx-key" });
		const calls: CapturedRequest[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			return jsonResponse({
				credits_remaining: 850,
				period: { start: "2024-09-01", credits_used: 150 },
				plan: { name: "Pro" },
			});
		}) as typeof fetch;

		expect(await provider.checkUsage?.()).toEqual({
			summary: "150 / 1,000 credits (850 left) · Pro",
			url: "https://www.context.dev/dashboard/usage",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe("https://api.context.dev/v1/org/usage");
		expect(calls[0].init?.method).toBe("GET");
		expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer ctx-key");

		globalThis.fetch = (async () =>
			jsonResponse({ credits_remaining: 42, period: null, plan: null })) as typeof fetch;
		expect(await provider.checkUsage?.()).toEqual({
			summary: "42 credits left",
			url: "https://www.context.dev/dashboard/usage",
		});

		globalThis.fetch = (async () =>
			jsonResponse({ credits_remaining: 42, period: null, plan: { name: "Starter" } })) as typeof fetch;
		expect(await provider.checkUsage?.()).toEqual({
			summary: "42 credits left · Starter",
			url: "https://www.context.dev/dashboard/usage",
		});

		globalThis.fetch = (async () => jsonResponse({ credits_remaining: null })) as typeof fetch;
		expect(await provider.checkUsage?.()).toBeNull();

		globalThis.fetch = (async () => new Response("usage down", { status: 500 })) as typeof fetch;
		expect(await provider.checkUsage?.()).toBeNull();
	});
});

describe("provider fetch mappings", () => {
	test("Tavily fetch posts a batch to /extract, merges failed_results, preserves URL order, and throws when all fail", async () => {
		const provider = createTavilyProvider({ apiKey: "tvly-key" });
		const calls: CapturedRequest[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			return jsonResponse({
				results: [
					{ url: "https://b.example", title: "B", raw_content: "B content" },
					{ url: "https://a.example", title: "A", raw_content: "A".repeat(30) },
				],
				failed_results: [{ url: "https://c.example", error: "not found" }],
			});
		}) as typeof fetch;

		const urls = [
			"https://a.example",
			"https://b.example",
			"https://c.example",
			"https://d.example",
		];
		const pages = await provider.fetch!({ urls, maxChars: 10 });

		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe("https://api.tavily.com/extract");
		expect(calls[0].init?.method).toBe("POST");
		expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer tvly-key");
		expect(parseBody(calls[0].init)).toEqual({ urls, format: "markdown" });

		expect(pages).toEqual([
			{ url: "https://a.example", title: "A", content: "A".repeat(10), truncated: true },
			{ url: "https://b.example", title: "B", content: "B content" },
			{ url: "https://c.example", content: "", error: "not found" },
			{ url: "https://d.example", content: "", error: "extract failed" },
		]);

		// Empty URL list short-circuits without hitting the network.
		calls.length = 0;
		expect(await provider.fetch!({ urls: [] })).toEqual([]);
		expect(calls).toHaveLength(0);

		// All URLs failed: throw so the fetch engine can fail over.
		globalThis.fetch = (async () =>
			jsonResponse({
				results: [],
				failed_results: [{ url: "https://a.example", error: "blocked" }],
			})) as typeof fetch;
		await expect(provider.fetch!({ urls: ["https://a.example"] })).rejects.toThrow(
			/extract failed for all URLs \(https:\/\/a\.example: blocked\)/,
		);

		// Trailing-slash normalization from the API still matches the requested URL.
		globalThis.fetch = (async () =>
			jsonResponse({
				results: [{ url: "https://a.example/", title: "Slash", raw_content: "matched" }],
			})) as typeof fetch;
		expect(await provider.fetch!({ urls: ["https://a.example"] })).toEqual([
			{ url: "https://a.example", title: "Slash", content: "matched" },
		]);

		// Whitespace-only raw_content is treated as failure so failover triggers.
		globalThis.fetch = (async () =>
			jsonResponse({
				results: [{ url: "https://a.example", title: "Blank", raw_content: "   \n  " }],
			})) as typeof fetch;
		await expect(provider.fetch!({ urls: ["https://a.example"] })).rejects.toThrow(
			/extract failed for all URLs/,
		);
	});

	test("Firecrawl fetch scrapes URLs in parallel via /v2/scrape, merges partial failures, truncates, and throws when all fail", async () => {
		const provider = createFirecrawlProvider({ apiKey: "fc-key" });
		const calls: CapturedRequest[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			const { url } = parseBody(init) as { url: string };
			if (url === "https://bad.example") {
				return new Response("scrape boom", { status: 500 });
			}
			if (url === "https://soft.example") {
				return jsonResponse({ success: false });
			}
			return jsonResponse({
				success: true,
				data: {
					markdown: url === "https://a.example" ? "A".repeat(25) : "B content",
					metadata: {
						title: url === "https://a.example" ? "Title A" : "Title B",
						...(url === "https://a.example" ? { sourceURL: "https://a.example/final" } : {}),
					},
				},
			});
		}) as typeof fetch;

		const urls = [
			"https://a.example",
			"https://bad.example",
			"https://b.example",
			"https://soft.example",
		];
		const pages = await provider.fetch!({ urls, maxChars: 10, retries: 0 });

		expect(calls).toHaveLength(4);
		for (const call of calls) {
			expect(call.url).toBe("https://api.firecrawl.dev/v2/scrape");
			expect(call.init?.method).toBe("POST");
			expect((call.init?.headers as Record<string, string>).Authorization).toBe("Bearer fc-key");
			const body = parseBody(call.init) as { url: string; formats: string[]; onlyMainContent: boolean };
			expect(body.formats).toEqual(["markdown"]);
			expect(body.onlyMainContent).toBe(true);
			expect(urls).toContain(body.url);
		}

		expect(pages).toEqual([
			{
				url: "https://a.example/final",
				title: "Title A",
				content: "A".repeat(10),
				truncated: true,
			},
			{ url: "https://bad.example", content: "", error: "HTTP 500: scrape boom" },
			{ url: "https://b.example", title: "Title B", content: "B content" },
			{ url: "https://soft.example", content: "", error: "scrape failed" },
		]);

		// All URLs failed: rethrow the first ProviderError (preserving status).
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const { url } = parseBody(init) as { url: string };
			if (url === "https://bad.example") return new Response("down", { status: 503 });
			return jsonResponse({ success: false });
		}) as typeof fetch;
		const allFailed = provider.fetch!({
			urls: ["https://bad.example", "https://soft.example"],
			retries: 0,
		});
		await expect(allFailed).rejects.toBeInstanceOf(ProviderError);
		await expect(allFailed).rejects.toMatchObject({
			provider: "firecrawl",
			status: 503,
			message: "HTTP 503: down",
		});

		// All soft failures throw a generic ProviderError.
		globalThis.fetch = (async () => jsonResponse({ success: false })) as typeof fetch;
		await expect(provider.fetch!({ urls: ["https://soft.example"], retries: 0 })).rejects.toThrow(
			/scrape failed/,
		);

		// Whitespace-only markdown triggers failover.
		globalThis.fetch = (async () =>
			jsonResponse({ success: true, data: { markdown: "   \n" } })) as typeof fetch;
		await expect(provider.fetch!({ urls: ["https://empty.example"], retries: 0 })).rejects.toThrow(
			/empty content/,
		);
	});

	test("Exa fetch posts ids with maxCharacters, maps statuses errors, and throws when all pages are empty", async () => {
		const provider = createExaProvider({ apiKey: "exa-key" });
		const calls: CapturedRequest[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			return jsonResponse({
				results: [
					{
						id: "https://a.example",
						url: "https://a.example/final",
						title: "Title A",
						text: "1234567890",
					},
					{ id: "https://b.example", url: "https://b.example", text: "   " },
					{ id: "https://c.example", url: "https://c.example" },
				],
				statuses: [
					{
						id: "https://b.example",
						status: "error",
						error: { tag: "CRAWL_NOT_FOUND", httpStatusCode: 404 },
					},
					{
						id: "https://c.example",
						status: "error",
						error: { httpStatusCode: 500 },
					},
					{ id: "https://d.example", status: "error" },
				],
			});
		}) as typeof fetch;

		const urls = [
			"https://a.example",
			"https://b.example",
			"https://c.example",
			"https://d.example",
			"https://e.example",
		];
		const pages = await provider.fetch!({ urls, maxChars: 8, retries: 0 });

		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe("https://api.exa.ai/contents");
		expect(calls[0].init?.method).toBe("POST");
		expect((calls[0].init?.headers as Record<string, string>)["x-api-key"]).toBe("exa-key");
		expect(parseBody(calls[0].init)).toEqual({ ids: urls, text: { maxCharacters: 8 } });

		expect(pages).toEqual([
			{
				url: "https://a.example/final",
				title: "Title A",
				content: "12345678",
				truncated: true,
			},
			{ url: "https://b.example", content: "", error: "CRAWL_NOT_FOUND (HTTP 404)" },
			{ url: "https://c.example", content: "", error: "HTTP 500" },
			{ url: "https://d.example", content: "", error: "status error" },
			{ url: "https://e.example", content: "", error: "no content returned" },
		]);

		// Default maxCharacters when maxChars is omitted.
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			return jsonResponse({ results: [{ id: "https://a.example", url: "https://a.example", text: "ok" }] });
		}) as typeof fetch;
		calls.length = 0;
		await provider.fetch!({ urls: ["https://a.example"], retries: 0 });
		expect(parseBody(calls[0].init)).toEqual({
			ids: ["https://a.example"],
			text: { maxCharacters: 12_000 },
		});

		// All pages empty: throw so the fetch engine can fail over.
		globalThis.fetch = (async () =>
			jsonResponse({
				results: [],
				statuses: [
					{
						id: "https://a.example",
						status: "error",
						error: { tag: "CRAWL_NOT_FOUND", httpStatusCode: 404 },
					},
				],
			})) as typeof fetch;
		await expect(provider.fetch!({ urls: ["https://a.example"], retries: 0 })).rejects.toThrow(
			/no page content extracted \(https:\/\/a\.example: CRAWL_NOT_FOUND \(HTTP 404\)\)/,
		);

		// Trailing-slash normalization from Exa still matches the requested URL.
		globalThis.fetch = (async () =>
			jsonResponse({
				results: [{ id: "https://a.example/", url: "https://a.example/", title: "Slash", text: "matched" }],
			})) as typeof fetch;
		expect(await provider.fetch!({ urls: ["https://a.example"], retries: 0 })).toEqual([
			{ url: "https://a.example/", title: "Slash", content: "matched" },
		]);
	});

	test("Context.dev fetch scrapes each URL in parallel with markdown/sharedParams, reports per-output failures, and throws when all fail", async () => {
		const provider = createContextDevProvider({ apiKey: "ctx-key" });
		const calls: CapturedRequest[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			const { url } = parseBody(init) as { url: string };
			if (url === "https://a.example") {
				return jsonResponse({
					url: "https://a.example/final",
					markdown: { requested: true, success: true, data: "A".repeat(20) },
					metadata: { title: "Title A" },
				});
			}
			if (url === "https://b.example") {
				return jsonResponse({
					markdown: {
						requested: true,
						success: false,
						error_code: "BLOCKED",
						message: "blocked by site",
					},
				});
			}
			if (url === "https://c.example") {
				return jsonResponse({
					markdown: { requested: true, success: false, error_code: "EMPTY_OUTPUT" },
				});
			}
			if (url === "https://d.example") {
				return jsonResponse({
					markdown: { requested: true, success: false, message: "content unavailable" },
				});
			}
			return new Response("scrape down", { status: 500 });
		}) as typeof fetch;

		const urls = [
			"https://a.example",
			"https://b.example",
			"https://c.example",
			"https://d.example",
			"https://e.example",
		];
		const pages = await provider.fetch!({ urls, maxChars: 10, retries: 0 });

		expect(calls).toHaveLength(5);
		for (const call of calls) {
			expect(call.url).toBe("https://api.context.dev/v1/web/scrape");
			expect(call.init?.method).toBe("POST");
			expect((call.init?.headers as Record<string, string>).Authorization).toBe("Bearer ctx-key");
			const body = parseBody(call.init) as {
				url: string;
				formats: Record<string, boolean>;
				sharedParams: Record<string, boolean>;
			};
			expect(body.formats).toEqual({ markdown: true });
			expect(body.sharedParams).toEqual({ mainContentOnly: true });
			expect(urls).toContain(body.url);
		}

		expect(pages).toEqual([
			{
				url: "https://a.example/final",
				title: "Title A",
				content: "A".repeat(10),
				truncated: true,
			},
			{ url: "https://b.example", content: "", error: "BLOCKED: blocked by site" },
			{ url: "https://c.example", content: "", error: "EMPTY_OUTPUT" },
			{ url: "https://d.example", content: "", error: "content unavailable" },
			{ url: "https://e.example", content: "", error: "HTTP 500: scrape down" },
		]);

		// All URLs failed: rethrow the first ProviderError.
		globalThis.fetch = (async () =>
			jsonResponse({ markdown: { requested: true, success: false } })) as typeof fetch;
		await expect(provider.fetch!({ urls: ["https://a.example", "https://b.example"], retries: 0 })).rejects.toThrow(
			/scrape failed/,
		);
	});
});
