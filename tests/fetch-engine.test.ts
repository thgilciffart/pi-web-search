import { afterEach, describe, expect, test } from "bun:test";
import {
	createFetchEngine,
	DEFAULT_FETCH_MAX_CHARS,
	directFetchPage,
	htmlToText,
	isPlainTextUrl,
	MAX_FETCH_CHARS_CAP,
	MAX_FETCH_URLS,
	validateFetchUrl,
	type FetchContext,
} from "../src/fetch-engine.js";
import type { ProviderName } from "../src/providers/index.js";
import {
	ProviderError,
	type FetchedPage,
	type FetchRequest,
	type SearchProvider,
} from "../src/providers/types.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

interface FetchCall {
	url: string;
	init?: RequestInit;
}

/** Replaces globalThis.fetch with a stub that records every call. */
function installFetch(
	handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): FetchCall[] {
	const calls: FetchCall[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url =
			typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		calls.push({ url, init });
		return handler(url, init);
	}) as unknown as typeof fetch;
	return calls;
}

/** Builds a Response with an optionally overridden (post-redirect) `url`. */
function makeResponse(
	body: string,
	options: { status?: number; statusText?: string; contentType?: string; url?: string } = {},
): Response {
	const {
		status = 200,
		statusText,
		contentType = "text/html; charset=utf-8",
		url,
	} = options;
	const init: ResponseInit = { status, headers: { "content-type": contentType } };
	if (statusText !== undefined) init.statusText = statusText;
	const response = new Response(body, init);
	if (url !== undefined) {
		Object.defineProperty(response, "url", { value: url, configurable: true });
	}
	return response;
}

function makeProvider(
	name: ProviderName,
	options: {
		configured?: boolean;
		fetchImpl?: (req: FetchRequest, signal?: AbortSignal) => Promise<FetchedPage[]>;
	} = {},
): SearchProvider {
	const provider: SearchProvider = {
		name,
		label: name,
		envVars: [],
		isConfigured: () => options.configured ?? true,
		search: async () => [],
	};
	if (options.fetchImpl) provider.fetch = options.fetchImpl;
	return provider;
}

function makeContext(
	providers: SearchProvider[],
	defaultProvider?: ProviderName,
	fallbackOrder?: ProviderName[],
): FetchContext {
	const ctx: FetchContext = {
		providerByName: new Map(providers.map((provider) => [provider.name, provider])),
		fallbackOrder: fallbackOrder ?? providers.map((provider) => provider.name as ProviderName),
	};
	if (defaultProvider) ctx.defaultProvider = defaultProvider;
	return ctx;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

describe("validateFetchUrl", () => {
	const blockedUrls = [
		"file:///etc/passwd",
		"ftp://example.com/file.txt",
		"http://localhost/",
		"http://localhost:8080/admin",
		"http://api.localhost/",
		"http://127.0.0.1/",
		"http://127.0.0.1:3000/secret",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.1/",
		"http://192.168.1.1/",
		"http://172.16.0.1/",
		"http://[::1]/",
		"http://[::ffff:127.0.0.1]/",
		"http://0.0.0.0/",
		"http://0.1.2.3/",
		"http://localhost./api",
		"http://100.64.0.1/",
		"http://metadata.google.internal/computeMetadata/v1/",
		"http://[fd00::1]/",
	];

	for (const raw of blockedUrls) {
		test(`blocks ${raw}`, () => {
			expect(() => validateFetchUrl(raw)).toThrow(ProviderError);
			expect(() => validateFetchUrl(raw)).toThrow(/blocked private or non-HTTP URL/);
		});
	}

	test("rejects malformed URLs", () => {
		expect(() => validateFetchUrl("not a url")).toThrow(ProviderError);
		expect(() => validateFetchUrl("not a url")).toThrow(/invalid URL/);
	});

	test("allows normal public http(s) URLs", () => {
		const allowed = [
			"https://docs.astro.build/en/",
			"https://example.com/path?q=1#frag",
			"http://example.com/",
			"https://raw.githubusercontent.com/owner/repo/main/README.md",
		];
		for (const raw of allowed) {
			const parsed = validateFetchUrl(raw);
			expect(parsed).toBeInstanceOf(URL);
			expect(parsed.protocol).toMatch(/^https?:$/);
		}
		expect(validateFetchUrl("https://docs.astro.build/en/").hostname).toBe("docs.astro.build");
	});
});

describe("htmlToText", () => {
	test("extracts and decodes the title", () => {
		const parsed = htmlToText(
			"<html><head><title>Tom &amp; Jerry&#39;s &lt;Guide&gt;</title></head><body><p>Hi</p></body></html>",
		);
		expect(parsed.title).toBe("Tom & Jerry's <Guide>");
		expect(htmlToText("<html><body><p>No title</p></body></html>").title).toBeUndefined();
		expect(htmlToText("<html><head><title>   </title></head><body></body></html>").title).toBeUndefined();
	});

	test("strips script, style, nav, header, and footer blocks", () => {
		const html = `<html>
			<head>
				<title>Page</title>
				<style>.x { color: red; }</style>
				<script>const secret = "do-not-leak";</script>
			</head>
			<body>
				<nav>Navigation links</nav>
				<header>Site header</header>
				<p>Visible content.</p>
				<footer>Footer text</footer>
			</body>
		</html>`;
		const { text } = htmlToText(html);
		expect(text).toContain("Visible content.");
		for (const hidden of ["Navigation links", "Site header", "Footer text", "color: red", "do-not-leak"]) {
			expect(text).not.toContain(hidden);
		}
	});

	test("prefers <main> content when it is longer than 200 chars", () => {
		const filler = "Main content sentence. ".repeat(20);
		const html = `<html><body>
			<nav>Navigation</nav>
			<main><h1>Heading</h1><p>${filler}</p></main>
			<p>Outside main content.</p>
			<footer>Footer</footer>
		</body></html>`;
		const { title, text } = htmlToText(html);
		expect(title).toBeUndefined();
		expect(text).toContain("# Heading");
		expect(text).toContain("Main content sentence.");
		expect(text).not.toContain("Outside main content.");
		expect(text).not.toContain("Navigation");
		expect(text).not.toContain("Footer");
	});

	test("prefers <article> content when it is longer than 200 chars", () => {
		const filler = "Article body sentence. ".repeat(20);
		const html = `<html><body><article><h1>Article</h1><p>${filler}</p></article><p>Outside article.</p></body></html>`;
		const { text } = htmlToText(html);
		expect(text).toContain("# Article");
		expect(text).toContain("Article body sentence.");
		expect(text).not.toContain("Outside article.");
	});

	test("falls back to the full document when <main> is trivial", () => {
		const { text } = htmlToText(
			"<html><body><main>tiny</main><p>Body text here.</p></body></html>",
		);
		expect(text).toContain("tiny");
		expect(text).toContain("Body text here.");
	});

	test("converts headings, list items, and paragraphs cleanly", () => {
		const { text } = htmlToText(
			"<html><body><h1>Title</h1><h2>Section</h2><p>First para.</p><p>Second para.</p><ul><li>alpha</li><li>beta</li></ul></body></html>",
		);
		expect(text).toBe(
			"# Title\n\n## Section\n\nFirst para.\n\nSecond para.\n\n- alpha\n- beta",
		);
		expect(text).not.toContain("<");
	});

	test("normalizes whitespace and decodes entities in body text", () => {
		const { text } = htmlToText(
			"<body><p>Hello&nbsp;&nbsp;   world &amp; friends</p>\n\n\n\n<p>Second</p></body>",
		);
		expect(text).toBe("Hello world & friends\n\nSecond");
	});
});

describe("isPlainTextUrl", () => {
	test("detects raw text hosts, markdown files, and llms.txt", () => {
		expect(isPlainTextUrl("https://raw.githubusercontent.com/owner/repo/main/README")).toBe(true);
		expect(isPlainTextUrl("https://gist.githubusercontent.com/owner/id/raw/file")).toBe(true);
		expect(isPlainTextUrl("https://example.com/docs/README.md")).toBe(true);
		expect(isPlainTextUrl("https://example.com/llms.txt")).toBe(true);
		expect(isPlainTextUrl("https://example.com/llms-full.txt")).toBe(true);
		expect(isPlainTextUrl("https://example.com/data.json")).toBe(true);
		expect(isPlainTextUrl("https://example.com/config.yaml")).toBe(true);
	});

	test("returns false for regular HTML pages", () => {
		expect(isPlainTextUrl("https://example.com/")).toBe(false);
		expect(isPlainTextUrl("https://docs.astro.build/en/")).toBe(false);
		expect(isPlainTextUrl("https://example.com/page.html")).toBe(false);
		expect(isPlainTextUrl("https://example.com/llms.txt/extra")).toBe(false);
		expect(isPlainTextUrl("not a url")).toBe(false);
	});
});

describe("directFetchPage", () => {
	test("converts HTML responses to readable text and extracts the title", async () => {
		const filler = "Body copy. ".repeat(40);
		const calls = installFetch(() =>
			makeResponse(
				`<html><head><title>Hello &amp; Welcome</title></head><body><main><h1>Heading</h1><p>${filler}</p></main></body></html>`,
				{ contentType: "text/html; charset=utf-8" },
			),
		);

		const page = await directFetchPage("https://example.com/page", 12_000);

		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe("https://example.com/page");
		const headers = calls[0].init?.headers as Record<string, string>;
		expect(headers.Accept).toContain("text/markdown");
		expect(headers["User-Agent"]).toContain("pi-web-search");
		expect(page.url).toBe("https://example.com/page");
		expect(page.title).toBe("Hello & Welcome");
		expect(page.content).toContain("# Heading");
		expect(page.content).toContain("Body copy.");
		expect(page.content).not.toContain("<");
		expect(page.truncated).toBeUndefined();
	});

	test("passes raw markdown through untouched", async () => {
		const markdown = "# Title\n\nSome *markdown* text.\n\n- item one\n- item two\n";
		installFetch(() => makeResponse(markdown, { contentType: "text/plain; charset=utf-8" }));

		const page = await directFetchPage("https://example.com/doc.md", 12_000);

		expect(page.title).toBeUndefined();
		expect(page.content).toBe(markdown);
		expect(page.truncated).toBeUndefined();
	});

	test("truncates content longer than maxChars and flags truncated", async () => {
		installFetch(() => makeResponse("a".repeat(1_000), { contentType: "text/plain" }));

		const page = await directFetchPage("https://example.com/long.txt", 100);

		expect(page.content).toHaveLength(100);
		expect(page.content).toBe("a".repeat(100));
		expect(page.truncated).toBe(true);
	});

	test("rejects when a redirect resolves to a private address", async () => {
		const calls = installFetch(() =>
			makeResponse("secret metadata", {
				contentType: "text/plain",
				url: "http://127.0.0.1/",
			}),
		);

		await expect(directFetchPage("https://example.com/redirect", 12_000)).rejects.toThrow(
			ProviderError,
		);
		await expect(directFetchPage("https://example.com/redirect", 12_000)).rejects.toThrow(
			/blocked private or non-HTTP URL/,
		);
		// Both attempts reached the network (redirects are followed by fetch),
		// and the post-redirect URL was rejected.
		expect(calls.length).toBeGreaterThan(0);
	});

	test("blocks private URLs before issuing any request", async () => {
		const calls = installFetch(() => {
			throw new Error("fetch must not be called for blocked URLs");
		});

		await expect(
			directFetchPage("http://169.254.169.254/latest/meta-data/", 12_000),
		).rejects.toThrow(/blocked private or non-HTTP URL/);
		await expect(directFetchPage("http://localhost:8080/", 12_000)).rejects.toThrow(
			/blocked private or non-HTTP URL/,
		);
		expect(calls).toHaveLength(0);
	});

	test("throws a ProviderError carrying the HTTP status on non-OK responses", async () => {
		installFetch(() =>
			makeResponse("nope", { status: 404, statusText: "Not Found", contentType: "text/plain" }),
		);

		let caught: unknown;
		try {
			await directFetchPage("https://example.com/missing", 12_000);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(ProviderError);
		expect((caught as ProviderError).provider).toBe("direct");
		expect((caught as ProviderError).status).toBe(404);
		expect((caught as ProviderError).message).toContain("HTTP 404");
	});

	test("rejects binary content types cleanly instead of decoding raw bytes", async () => {
		installFetch(() => makeResponse("%PDF-1.7 binary", { contentType: "application/pdf" }));
		await expect(directFetchPage("https://example.com/spec.pdf", 12_000)).rejects.toThrow(
			/unsupported binary content-type: application\/pdf/,
		);

		installFetch(() => makeResponse("PNGDATA", { contentType: "image/png; charset=binary" }));
		await expect(directFetchPage("https://example.com/logo.png", 12_000)).rejects.toThrow(
			/unsupported binary content-type: image\/png/,
		);
	});
});

describe("createFetchEngine", () => {
	test("auto mode tries the configured extractor first and uses it when it succeeds", async () => {
		const requests: FetchRequest[] = [];
		const extractor = makeProvider("firecrawl", {
			fetchImpl: async (req) => {
				requests.push(req);
				return [
					{
						url: "https://example.com/article?utm_source=newsletter",
						title: "Extracted",
						content: "x".repeat(700),
					},
				];
			},
		});
		const calls = installFetch(() => {
			throw new Error("direct fetch must not run when the extractor succeeds");
		});
		const engine = createFetchEngine();
		const ctx = makeContext([extractor], "firecrawl", ["firecrawl"]);

		const result = await engine.fetch(ctx, {
			urls: ["https://example.com/article?utm_source=newsletter"],
			maxChars: 500,
		});

		expect(result.provider).toBe("firecrawl");
		expect(result.fallbackFrom).toBeUndefined();
		expect(result.cached).toBeUndefined();
		expect(requests).toHaveLength(1);
		expect(requests[0].urls).toEqual(["https://example.com/article?utm_source=newsletter"]);
		expect(requests[0].maxChars).toBe(500);
		// Auto mode keeps direct as a last-resort fallback, so the extractor
		// fails over immediately without HTTP retries.
		expect(requests[0].retries).toBe(0);
		// Post-processing cleans tracking params and truncates.
		expect(result.pages[0].url).toBe("https://example.com/article");
		expect(result.pages[0].content).toHaveLength(500);
		expect(result.pages[0].truncated).toBe(true);
		expect(calls).toHaveLength(0);
	});

	test("auto mode falls back to direct on extractor failure and reports progress", async () => {
		const extractor = makeProvider("firecrawl", {
			fetchImpl: async () => {
				throw new ProviderError("firecrawl", "scrape failed");
			},
		});
		installFetch(() =>
			makeResponse("# Direct result\n\nFetched over HTTP.", { contentType: "text/plain" }),
		);
		const engine = createFetchEngine();
		const ctx = makeContext([extractor], "firecrawl", ["firecrawl"]);
		const progress: string[] = [];

		const result = await engine.fetch(
			ctx,
			{ urls: ["https://example.com/article"] },
			{ onProgress: (message) => progress.push(message) },
		);

		expect(result.provider).toBe("direct");
		expect(result.fallbackFrom).toBe("firecrawl");
		expect(result.pages).toHaveLength(1);
		expect(result.pages[0].content).toContain("# Direct result");
		expect(progress).toEqual(["firecrawl failed, falling back to direct…"]);
	});

	test("plain-text URLs try direct first with zero extractor calls", async () => {
		const plainUrls = [
			"https://raw.githubusercontent.com/owner/repo/main/README.md",
			"https://example.com/docs/guide.md",
			"https://example.com/llms.txt",
		];

		for (const url of plainUrls) {
			let extractorCalls = 0;
			const extractor = makeProvider("firecrawl", {
				fetchImpl: async () => {
					extractorCalls += 1;
					return [{ url, content: "from extractor" }];
				},
			});
			const calls = installFetch(() =>
				makeResponse("# Raw markdown\n\nplain text body", { contentType: "text/plain" }),
			);
			const engine = createFetchEngine();
			const ctx = makeContext([extractor], "firecrawl", ["firecrawl"]);

			const result = await engine.fetch(ctx, { urls: [url] });

			expect(result.provider).toBe("direct");
			expect(result.fallbackFrom).toBeUndefined();
			expect(extractorCalls).toBe(0);
			expect(calls).toHaveLength(1);
			expect(calls[0].url).toBe(url);
			expect(result.pages[0].content).toContain("# Raw markdown");
		}
	});

	test("mixed plain-text and HTML URLs still prefer the extractor first", async () => {
		let extractorCalls = 0;
		const extractor = makeProvider("firecrawl", {
			fetchImpl: async (req) => {
				extractorCalls += 1;
				return req.urls.map((url) => ({ url, content: `extracted ${url}` }));
			},
		});
		const calls = installFetch(() => {
			throw new Error("direct fetch must not run");
		});
		const engine = createFetchEngine();
		const ctx = makeContext([extractor], "firecrawl", ["firecrawl"]);

		const result = await engine.fetch(ctx, {
			urls: ["https://example.com/article", "https://example.com/notes.md"],
		});

		expect(result.provider).toBe("firecrawl");
		expect(extractorCalls).toBe(1);
		expect(calls).toHaveLength(0);
	});

	test("explicit provider is honored strictly without falling back", async () => {
		let extractorCalls = 0;
		const extractor = makeProvider("firecrawl", {
			fetchImpl: async () => {
				extractorCalls += 1;
				throw new ProviderError("firecrawl", "scrape failed");
			},
		});
		const calls = installFetch(() => {
			throw new Error("direct fetch must not run when an explicit provider fails");
		});
		const engine = createFetchEngine();
		const ctx = makeContext([extractor], "firecrawl", ["firecrawl"]);

		await expect(
			engine.fetch(ctx, { provider: "firecrawl", urls: ["https://example.com/page"] }),
		).rejects.toThrow(/scrape failed/);
		expect(extractorCalls).toBe(1);
		expect(calls).toHaveLength(0);
	});

	test("explicit provider 'direct' skips configured extractors", async () => {
		let extractorCalls = 0;
		const extractor = makeProvider("firecrawl", {
			fetchImpl: async () => {
				extractorCalls += 1;
				return [{ url: "https://example.com/page", content: "from extractor" }];
			},
		});
		installFetch(() => makeResponse("direct body", { contentType: "text/plain" }));
		const engine = createFetchEngine();
		const ctx = makeContext([extractor], "firecrawl", ["firecrawl"]);

		const result = await engine.fetch(ctx, {
			provider: "direct",
			urls: ["https://example.com/page"],
		});

		expect(result.provider).toBe("direct");
		expect(result.pages[0].content).toBe("direct body");
		expect(extractorCalls).toBe(0);
	});

	test("explicit provider that is unconfigured or missing throws a clear error", async () => {
		const calls = installFetch(() => {
			throw new Error("direct fetch must not run");
		});
		const engine = createFetchEngine();

		const unconfigured = makeProvider("firecrawl", {
			configured: false,
			fetchImpl: async () => [{ url: "https://example.com", content: "x" }],
		});
		// Provider missing from the registry entirely.
		await expect(
			engine.fetch(makeContext([]), { provider: "exa", urls: ["https://example.com"] }),
		).rejects.toThrow('fetch provider "exa" is not configured');

		// Provider present but not configured.
		await expect(
			engine.fetch(makeContext([unconfigured]), {
				provider: "firecrawl",
				urls: ["https://example.com"],
			}),
		).rejects.toThrow('fetch provider "firecrawl" is not configured');

		// Configured provider without a `.fetch` implementation.
		const noFetch = makeProvider("brave");
		await expect(
			engine.fetch(makeContext([noFetch]), { provider: "brave", urls: ["https://example.com"] }),
		).rejects.toThrow('provider "brave" does not support fetching URLs');

		expect(calls).toHaveLength(0);
	});

	test("returns per-URL errors when every candidate fails", async () => {
		const extractor = makeProvider("firecrawl", {
			fetchImpl: async () => {
				throw new ProviderError("firecrawl", "scrape failed");
			},
		});
		installFetch(() =>
			makeResponse("blocked", { status: 403, statusText: "Forbidden", contentType: "text/plain" }),
		);
		const engine = createFetchEngine();
		const ctx = makeContext([extractor], "firecrawl", ["firecrawl"]);

		const result = await engine.fetch(ctx, { urls: ["https://example.com/private"] });

		expect(result.provider).toBe("direct");
		expect(result.fallbackFrom).toBe("firecrawl");
		expect(result.pages).toHaveLength(1);
		expect(result.pages[0].error).toContain("HTTP 403");
		expect(result.pages[0].content).toBe("");
	});

	test("blocks private/non-HTTP URLs upfront before calling any remote extractor", async () => {
		let extractorCalls = 0;
		const extractor = makeProvider("firecrawl", {
			fetchImpl: async () => {
				extractorCalls += 1;
				return [{ url: "http://localhost:3000/api/health", content: "should never run" }];
			},
		});
		const httpCalls = installFetch(() => {
			throw new Error("network must not be touched");
		});
		const engine = createFetchEngine();
		const ctx = makeContext([extractor], "firecrawl", ["firecrawl"]);

		await expect(
			engine.fetch(ctx, { urls: ["http://localhost:3000/api/health"] }),
		).rejects.toThrow(/blocked private or non-HTTP URL/);
		expect(extractorCalls).toBe(0);
		expect(httpCalls).toHaveLength(0);
	});

	test("never caches all-errored fetch responses", async () => {
		let attempts = 0;
		installFetch(() => {
			attempts += 1;
			if (attempts === 1) {
				return makeResponse("temporarily unavailable", {
					status: 503,
					statusText: "Service Unavailable",
					contentType: "text/plain",
				});
			}
			return makeResponse("recovered body", { contentType: "text/plain" });
		});
		const engine = createFetchEngine();
		const ctx = makeContext([]);

		const first = await engine.fetch(ctx, { urls: ["https://example.com/flaky"] });
		expect(first.pages[0].error).toContain("HTTP 503");
		expect(attempts).toBe(1);

		const second = await engine.fetch(ctx, { urls: ["https://example.com/flaky"] });
		expect(second.cached).toBeUndefined();
		expect(second.pages[0].error).toBeUndefined();
		expect(second.pages[0].content).toBe("recovered body");
		expect(attempts).toBe(2);
	});

	test("caches results within TTL and expires them at the TTL boundary", async () => {
		let clock = 1_000_000;
		let calls = 0;
		const extractor = makeProvider("firecrawl", {
			fetchImpl: async (req) => {
				calls += 1;
				return req.urls.map((url) => ({ url, title: "T", content: "cached body" }));
			},
		});
		const engine = createFetchEngine({ now: () => clock, cacheTtlMs: 1_000 });
		const ctx = makeContext([extractor], "firecrawl", ["firecrawl"]);

		const first = await engine.fetch(ctx, { urls: ["https://example.com/a"] });
		expect(first.cached).toBeUndefined();
		expect(calls).toBe(1);

		clock += 999;
		const hit = await engine.fetch(ctx, { urls: ["https://example.com/a"] });
		expect(hit.cached).toBe(true);
		expect(hit.provider).toBe("firecrawl");
		expect(hit.pages).toEqual(first.pages);
		expect(calls).toBe(1);

		// At exactly TTL the entry is expired.
		clock += 1;
		const expired = await engine.fetch(ctx, { urls: ["https://example.com/a"] });
		expect(expired.cached).toBeUndefined();
		expect(calls).toBe(2);
	});

	test("evicts least-recently-used entries beyond maxCacheEntries", async () => {
		const clock = 1_000_000;
		const callsByUrl = new Map<string, number>();
		const extractor = makeProvider("firecrawl", {
			fetchImpl: async (req) => {
				for (const url of req.urls) callsByUrl.set(url, (callsByUrl.get(url) ?? 0) + 1);
				return req.urls.map((url) => ({ url, content: "body" }));
			},
		});
		const engine = createFetchEngine({ now: () => clock, maxCacheEntries: 2 });
		const ctx = makeContext([extractor], "firecrawl", ["firecrawl"]);
		const fetchUrl = (url: string) => engine.fetch(ctx, { urls: [url] });

		await fetchUrl("https://example.com/a");
		await fetchUrl("https://example.com/b");
		// Refresh A so B becomes the least recently used.
		expect((await fetchUrl("https://example.com/a")).cached).toBe(true);
		await fetchUrl("https://example.com/c");

		expect(callsByUrl.get("https://example.com/a")).toBe(1);
		expect((await fetchUrl("https://example.com/a")).cached).toBe(true);
		expect(callsByUrl.get("https://example.com/a")).toBe(1);

		// B was evicted and must be refetched.
		const refetchedB = await fetchUrl("https://example.com/b");
		expect(refetchedB.cached).toBeUndefined();
		expect(callsByUrl.get("https://example.com/b")).toBe(2);
	});

	test("coalesces identical in-flight requests", async () => {
		let calls = 0;
		const gate = deferred<FetchedPage[]>();
		const extractor = makeProvider("firecrawl", {
			fetchImpl: async () => {
				calls += 1;
				return gate.promise;
			},
		});
		const engine = createFetchEngine();
		const ctx = makeContext([extractor], "firecrawl", ["firecrawl"]);

		const first = engine.fetch(ctx, { urls: ["https://example.com/slow"] });
		const second = engine.fetch(ctx, { urls: ["https://example.com/slow"] });
		expect(calls).toBe(1);

		gate.resolve([{ url: "https://example.com/slow", title: "Slow", content: "eventually" }]);
		const [a, b] = await Promise.all([first, second]);

		expect(calls).toBe(1);
		expect(a.provider).toBe("firecrawl");
		expect(b.pages).toEqual(a.pages);
		expect(b.cached).toBeUndefined();

		// Once settled, the result is cached for the next caller.
		const third = await engine.fetch(ctx, { urls: ["https://example.com/slow"] });
		expect(third.cached).toBe(true);
		expect(calls).toBe(1);
	});

	test("clearCache() drops cached results", async () => {
		let calls = 0;
		const extractor = makeProvider("firecrawl", {
			fetchImpl: async (req) => {
				calls += 1;
				return req.urls.map((url) => ({ url, content: "body" }));
			},
		});
		const engine = createFetchEngine();
		const ctx = makeContext([extractor], "firecrawl", ["firecrawl"]);

		await engine.fetch(ctx, { urls: ["https://example.com/a"] });
		expect((await engine.fetch(ctx, { urls: ["https://example.com/a"] })).cached).toBe(true);
		expect(calls).toBe(1);

		engine.clearCache();

		const afterClear = await engine.fetch(ctx, { urls: ["https://example.com/a"] });
		expect(afterClear.cached).toBeUndefined();
		expect(calls).toBe(2);
	});

	test("normalizes, deduplicates, and caps URLs, and clamps maxChars", async () => {
		const requests: FetchRequest[] = [];
		const extractor = makeProvider("firecrawl", {
			fetchImpl: async (req) => {
				requests.push(req);
				return req.urls.map((url) => ({ url, content: "body" }));
			},
		});
		const engine = createFetchEngine();
		const ctx = makeContext([extractor], "firecrawl", ["firecrawl"]);

		await engine.fetch(ctx, {
			urls: [
				"  https://example.com/a?utm_source=newsletter  ",
				"https://example.com/a",
				"",
				"https://example.com/b",
				"https://example.com/c",
				"https://example.com/d",
				"https://example.com/e",
				"https://example.com/f",
			],
			maxChars: 10,
		});

		expect(requests[0].urls).toEqual([
			"https://example.com/a?utm_source=newsletter",
			"https://example.com/b",
			"https://example.com/c",
			"https://example.com/d",
			"https://example.com/e",
		]);
		expect(requests[0].urls).toHaveLength(MAX_FETCH_URLS);
		// maxChars is clamped up to the 500-char floor.
		expect(requests[0].maxChars).toBe(500);

		await engine.fetch(ctx, { urls: ["https://example.com/other"], maxChars: 999_999 });
		expect(requests[1].maxChars).toBe(MAX_FETCH_CHARS_CAP);

		await engine.fetch(ctx, { urls: ["https://example.com/defaults"] });
		expect(requests[2].maxChars).toBe(DEFAULT_FETCH_MAX_CHARS);

		await expect(engine.fetch(ctx, { urls: ["", "   "] })).rejects.toThrow(/no URLs to fetch/);
	});
});
