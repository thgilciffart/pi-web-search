/**
 * Fetch engine: URL extraction with automatic provider fallback and a
 * zero-key direct HTTP fetcher (SSRF-guarded, with a lightweight
 * HTML-to-readable-text converter), plus result caching with in-flight
 * deduplication and fast failover. Self-contained module with zero
 * external dependencies.
 */

import type { ProviderName } from "./providers/index.js";
import type { FetchedPage, FetchRequest, SearchProvider } from "./providers/types.js";
import { canonicalUrlKey, cleanUrl, decodeHtmlEntities, ProviderError } from "./providers/types.js";

/** Default maximum characters of extracted text per URL. */
export const DEFAULT_FETCH_MAX_CHARS = 12_000;
/** Hard upper limit for `maxChars`, regardless of caller input. */
export const MAX_FETCH_CHARS_CAP = 50_000;
/** Maximum URLs fetched in a single request. */
export const MAX_FETCH_URLS = 5;

/** Options controlling cache sizes, TTLs, and the clock (injectable for tests). */
export interface FetchEngineOptions {
	/** TTL for cached fetch results. Default: 10 minutes. */
	cacheTtlMs?: number;
	/** Maximum number of cached fetch results (LRU eviction). Default: 50. */
	maxCacheEntries?: number;
	/** Injectable clock for tests. Default: Date.now. */
	now?: () => number;
}

/** A single fetch request; `provider` may name a provider or `"direct"`. */
export interface RunFetchRequest {
	/** Explicit provider or "direct"; when omitted the engine picks and falls back automatically. */
	provider?: ProviderName | "direct";
	urls: string[];
	maxChars?: number;
}

/** Result of a single fetch, possibly served from cache or a fallback provider. */
export interface RunFetchResult {
	provider: string;
	pages: FetchedPage[];
	/** Provider that failed before falling back, when a fallback was used. */
	fallbackFrom?: string;
	cached?: boolean;
}

/** Resolved provider registry and fallback preferences passed in per call. */
export interface FetchContext {
	providerByName: Map<string, SearchProvider>;
	defaultProvider?: ProviderName;
	fallbackOrder: ProviderName[];
}

/** Per-call hooks: cancellation and progress reporting. */
export interface FetchHooks {
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
}

interface NormalizedFetchRequest {
	provider?: ProviderName | "direct";
	urls: string[];
	maxChars: number;
}

interface CacheEntry {
	entry: Omit<RunFetchResult, "cached">;
	expiresAt: number;
}

type FetchCandidate = SearchProvider | "direct";

const DEFAULT_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_CACHE_ENTRIES = 50;
/** Lower bound for the `maxChars` clamp. */
const MIN_FETCH_CHARS = 500;
/** Timeout for direct HTTP fetches. */
const DIRECT_FETCH_TIMEOUT_MS = 10_000;
/** Hard byte cap while reading a direct fetch response body. */
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
/** Maximum providers tried for one fetch before the direct fallback. */
const MAX_PROVIDER_CANDIDATES = 2;
/** A `<main>`/`<article>` region shorter than this is considered trivial. */
const MAIN_CONTENT_MIN_CHARS = 200;

/** Hosts that serve raw text/markdown by nature. */
const PLAIN_TEXT_HOSTS = new Set(["raw.githubusercontent.com", "gist.githubusercontent.com"]);
/** Path suffixes that mark naturally plain-text resources. */
const PLAIN_TEXT_EXTENSIONS = [".md", ".txt", ".json", ".yaml", ".yml", ".toml"];
/** Well-known plain-text resource paths. */
const PLAIN_TEXT_PATHS = new Set(["/llms.txt", "/llms-full.txt"]);

/** Tags whose entire blocks are removed before text extraction. */
const STRIPPED_BLOCK_TAGS = ["script", "style", "noscript", "svg", "iframe", "nav", "header", "footer"];
const STRIP_BLOCKS_RE = new RegExp(
	STRIPPED_BLOCK_TAGS.map((tag) => `<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>|<${tag}\\b[^>]*\\/>`).join("|"),
	"gi",
);

/** Returns true when the (already lowercased) hostname is private or local. */
function isPrivateHost(hostname: string): boolean {
	let host = hostname;
	// Normalize IPv6 brackets: URL keeps them in `hostname`.
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
	// Strip trailing DNS root dots (e.g. "localhost.") so they cannot bypass checks.
	host = host.replace(/\.+$/, "");
	// Normalize IPv4-mapped IPv6 in both dotted-decimal and WHATWG hex forms
	// (e.g. [::ffff:127.0.0.1] is canonicalized to [::ffff:7f00:1]).
	const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
	if (mapped) {
		host = mapped[1];
	} else {
		const hexMapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
		if (hexMapped) {
			const hi = Number.parseInt(hexMapped[1], 16);
			const lo = Number.parseInt(hexMapped[2], 16);
			host = `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
		}
	}

	if (host === "localhost" || host.endsWith(".localhost")) return true;
	if (host === "metadata.google.internal") return true;
	if (host === "::" || host === "::1") return true;
	if (/^(0|10|127)\./.test(host)) return true;
	if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return true; // 100.64.0.0/10 (CGNAT/Tailscale)
	if (/^169\.254\./.test(host)) return true;
	if (/^192\.168\./.test(host)) return true;
	if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
	if (/^(fc|fd)[0-9a-f]{2}:/.test(host)) return true; // fc00::/7
	if (/^fe[89ab][0-9a-f]:/.test(host)) return true; // fe80::/10
	return false;
}

/**
 * Parses a fetch URL and enforces the SSRF guard: only http/https URLs
 * pointing at public hosts are allowed. Throws ProviderError otherwise.
 */
export function validateFetchUrl(raw: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new ProviderError("direct", `invalid URL: ${raw}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new ProviderError("direct", `blocked private or non-HTTP URL: ${raw}`);
	}
	if (isPrivateHost(url.hostname)) {
		throw new ProviderError("direct", `blocked private or non-HTTP URL: ${raw}`);
	}
	return url;
}

/** Returns true for URLs that are naturally raw text or markdown. */
export function isPlainTextUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		if (PLAIN_TEXT_HOSTS.has(parsed.hostname.toLowerCase())) return true;
		const path = parsed.pathname.toLowerCase();
		if (PLAIN_TEXT_PATHS.has(path)) return true;
		return PLAIN_TEXT_EXTENSIONS.some((ext) => path.endsWith(ext));
	} catch {
		return false;
	}
}

/** Matches the inner content of a paired tag (first occurrence). */
function extractRegion(html: string, tag: string): string | undefined {
	const match = html.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, "i"));
	return match?.[1];
}

/** Strips every tag without any conversion (used for length probes). */
function stripTagsFast(html: string): string {
	return html.replace(/<[^>]*>/g, "");
}

/** Converts structural tags to newlines/markdown markers before the final strip. */
function convertBlockTags(html: string): string {
	return html
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(
			/<h([1-6])\b[^>]*>/gi,
			(_match, level: string) => `\n${"#".repeat(Number.parseInt(level, 10))} `,
		)
		.replace(/<\/h[1-6]\s*>/gi, "\n")
		.replace(/<li\b[^>]*>/gi, "\n- ")
		.replace(/<\/li\s*>/gi, "")
		.replace(/<(?:p|div|tr|pre|blockquote)\b[^>]*>/gi, "\n")
		.replace(/<\/(?:p|div|tr|pre|blockquote)\s*>/gi, "\n");
}

/**
 * Lightweight, zero-dependency HTML-to-readable-text converter: extracts the
 * title, drops non-content blocks, prefers main/article content, converts
 * headings/lists/blocks to markdown-ish text, and normalizes whitespace.
 */
export function htmlToText(html: string): { title?: string; text: string } {
	const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
	const title = titleMatch
		? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, " ").trim() || undefined
		: undefined;

	const cleaned = html.replace(STRIP_BLOCKS_RE, "");

	// Prefer the main content region when it is non-trivial, else <body>, else everything.
	let source = cleaned;
	for (const tag of ["main", "article"]) {
		const region = extractRegion(cleaned, tag);
		if (region && stripTagsFast(region).length > MAIN_CONTENT_MIN_CHARS) {
			source = region;
			break;
		}
	}
	if (source === cleaned) {
		const body = extractRegion(cleaned, "body");
		if (body !== undefined) source = body;
	}

	const text = decodeHtmlEntities(convertBlockTags(source).replace(/<[^>]*>/g, ""))
		.replace(/[ \t]+/g, " ")
		.replace(/ ?\n ?/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

	return { title, text };
}

/** Reads a response body as text, enforcing a hard byte cap while streaming. */
async function readBodyCapped(response: Response, maxBytes: number): Promise<string> {
	if (!response.body) {
		return (await response.text()).slice(0, maxBytes);
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let received = 0;
	try {
		while (received < maxBytes) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			let chunk: Uint8Array = value;
			if (received + chunk.byteLength > maxBytes) chunk = chunk.slice(0, maxBytes - received);
			chunks.push(chunk);
			received += chunk.byteLength;
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder("utf-8").decode(bytes);
}

/**
 * Fetches one URL directly over HTTP with the SSRF guard applied before and
 * after redirects, converts HTML to readable text, and truncates to
 * `maxChars`. Zero API keys required.
 */
export async function directFetchPage(
	rawUrl: string,
	maxChars: number,
	signal?: AbortSignal,
): Promise<FetchedPage> {
	const url = validateFetchUrl(rawUrl);

	const controller = new AbortController();
	const onAbort = () => controller.abort();
	if (signal) {
		if (signal.aborted) controller.abort();
		else signal.addEventListener("abort", onAbort, { once: true });
	}
	const timer = setTimeout(() => controller.abort(), DIRECT_FETCH_TIMEOUT_MS);

	try {
		const response = await fetch(url.toString(), {
			headers: {
				Accept: "text/markdown, text/plain;q=0.9, text/html;q=0.8",
				"User-Agent": "pi-web-search/0.3 (+https://pi.dev)",
			},
			redirect: "follow",
			signal: controller.signal,
		});
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			const statusText = response.statusText ? `: ${response.statusText}` : "";
			throw new ProviderError("direct", `HTTP ${response.status}${statusText}`, response.status);
		}
		// Re-validate the final (post-redirect) URL to block open-redirect SSRF.
		const finalUrl = validateFetchUrl(response.url || url.toString());

		const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
		const mediaType = contentType.split(";")[0]?.trim() ?? "";
		if (
			mediaType.startsWith("image/") ||
			mediaType.startsWith("audio/") ||
			mediaType.startsWith("video/") ||
			mediaType.startsWith("font/") ||
			mediaType === "application/pdf" ||
			mediaType === "application/octet-stream" ||
			mediaType === "application/zip" ||
			mediaType === "application/gzip" ||
			mediaType === "application/x-tar" ||
			mediaType === "application/wasm"
		) {
			await response.body?.cancel().catch(() => {});
			throw new ProviderError("direct", `unsupported binary content-type: ${mediaType}`);
		}
		const raw = await readBodyCapped(response, MAX_FETCH_BYTES);
		const isHtml = contentType.includes("text/html") || contentType.includes("application/xhtml+xml");

		let title: string | undefined;
		let content: string;
		if (isHtml) {
			const parsed = htmlToText(raw);
			title = parsed.title;
			content = parsed.text;
		} else {
			// Markdown, llms.txt, JSON, and plain text are returned as-is.
			content = raw;
		}

		if (content.length > maxChars) {
			return { url: finalUrl.toString(), title, content: content.slice(0, maxChars), truncated: true };
		}
		return { url: finalUrl.toString(), title, content };
	} catch (error) {
		if (signal?.aborted) throw new ProviderError("direct", "request aborted");
		if (controller.signal.aborted) {
			throw new ProviderError("direct", `direct fetch timed out after ${DIRECT_FETCH_TIMEOUT_MS} ms`);
		}
		if (error instanceof ProviderError) throw error;
		throw new ProviderError("direct", error instanceof Error ? error.message : String(error));
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

/** Trims, deduplicates (by canonical URL), and caps the URL list. */
function normalizeUrls(rawUrls: string[]): string[] {
	const seen = new Set<string>();
	const urls: string[] = [];
	for (const raw of rawUrls) {
		if (typeof raw !== "string") continue;
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const key = canonicalUrlKey(trimmed);
		if (seen.has(key)) continue;
		seen.add(key);
		urls.push(trimmed);
		if (urls.length >= MAX_FETCH_URLS) break;
	}
	return urls;
}

/** Clamps the requested `maxChars` between 500 and the hard cap. */
function clampMaxChars(maxChars: number | undefined): number {
	if (typeof maxChars !== "number" || !Number.isFinite(maxChars)) return DEFAULT_FETCH_MAX_CHARS;
	return Math.min(MAX_FETCH_CHARS_CAP, Math.max(MIN_FETCH_CHARS, Math.floor(maxChars)));
}

/** Cleans the URL and enforces `maxChars` truncation on one returned page. */
function postProcessPage(page: FetchedPage, maxChars: number): FetchedPage {
	const url = cleanUrl(page.url);
	const content = typeof page.content === "string" ? page.content : "";
	const cut = content.length > maxChars;
	const processed: FetchedPage = {
		url,
		content: cut ? content.slice(0, maxChars) : content,
	};
	if (page.title) processed.title = page.title;
	if (cut || page.truncated) processed.truncated = true;
	if (page.error) processed.error = page.error;
	return processed;
}

/** True when at least one page carries actual content (no per-URL error). */
function hasUsablePage(pages: FetchedPage[]): boolean {
	return pages.some((page) => !page.error);
}

/** Fetches every URL directly, in parallel, mapping failures to per-URL errors. */
async function fetchDirectPages(urls: string[], maxChars: number, signal?: AbortSignal): Promise<FetchedPage[]> {
	return Promise.all(
		urls.map(async (url): Promise<FetchedPage> => {
			try {
				const page = await directFetchPage(url, maxChars, signal);
				return postProcessPage(page, maxChars);
			} catch (error) {
				if (signal?.aborted) throw error;
				return { url, content: "", error: error instanceof Error ? error.message : String(error) };
			}
		}),
	);
}

/** Runs one provider's extractor and post-processes its pages. */
async function fetchViaProvider(
	provider: SearchProvider,
	req: NormalizedFetchRequest,
	hasMoreFallbacks: boolean,
	signal?: AbortSignal,
): Promise<FetchedPage[]> {
	if (typeof provider.fetch !== "function") {
		throw new Error(`provider "${provider.name}" does not support fetching URLs`);
	}
	const pages = await provider.fetch(
		{
			urls: req.urls,
			maxChars: req.maxChars,
			// Fail over immediately when a fallback is waiting; only the
			// last candidate gets an HTTP retry.
			retries: hasMoreFallbacks ? 0 : 1,
		},
		signal,
	);
	if (!Array.isArray(pages)) return [];
	return pages.map((page) => postProcessPage(page, req.maxChars));
}

/** Awaits `promise`, rejecting early with an abort error if `signal` fires. */
function raceAbortSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new Error("request aborted"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new Error("request aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/**
 * Creates a fetch engine instance. All state (cache, in-flight map) is
 * per-instance and isolated from other engines.
 */
export function createFetchEngine(options: FetchEngineOptions = {}): {
	fetch: (ctx: FetchContext, req: RunFetchRequest, hooks?: FetchHooks) => Promise<RunFetchResult>;
	clearCache: () => void;
} {
	const now = options.now ?? Date.now;
	const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
	const maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;

	const cache = new Map<string, CacheEntry>();
	const inFlight = new Map<string, { promise: Promise<RunFetchResult>; signal?: AbortSignal }>();

	function setCache(key: string, entry: Omit<RunFetchResult, "cached">): void {
		cache.delete(key);
		cache.set(key, { entry, expiresAt: now() + cacheTtlMs });
		while (cache.size > maxCacheEntries) {
			const oldest = cache.keys().next().value;
			if (oldest === undefined) break;
			cache.delete(oldest);
		}
	}

	/**
	 * Builds the candidate chain: "direct" alone, one strictly honored
	 * provider, or (auto) up to 2 fetch-capable providers plus the zero-key
	 * direct fallback — direct first when every URL is naturally plain text.
	 */
	function buildCandidates(ctx: FetchContext, req: NormalizedFetchRequest): FetchCandidate[] {
		if (req.provider === "direct") return ["direct"];

		// Explicit provider: honor it strictly without falling back.
		if (req.provider) {
			const provider = ctx.providerByName.get(req.provider);
			if (!provider || !provider.isConfigured()) {
				throw new Error(`fetch provider "${req.provider}" is not configured`);
			}
			return [provider];
		}

		const names: ProviderName[] = [];
		if (ctx.defaultProvider) names.push(ctx.defaultProvider);
		for (const name of ctx.fallbackOrder) {
			if (!names.includes(name)) names.push(name);
		}
		const providers = names
			.map((name) => ctx.providerByName.get(name))
			.filter(
				(provider): provider is SearchProvider =>
					!!provider && provider.isConfigured() && typeof provider.fetch === "function",
			)
			.slice(0, MAX_PROVIDER_CANDIDATES);

		// All plain-text URLs: direct costs nothing and is instant; try it first.
		const allPlainText = req.urls.length > 0 && req.urls.every((url) => isPlainTextUrl(url));
		return allPlainText ? ["direct", ...providers] : [...providers, "direct"];
	}

	/** Runs the fetch against the candidate chain with fast failover. */
	async function runFetch(
		ctx: FetchContext,
		req: NormalizedFetchRequest,
		hooks?: FetchHooks,
	): Promise<Omit<RunFetchResult, "cached">> {
		const candidates = buildCandidates(ctx, req);
		if (candidates.length === 0) {
			throw new Error("no configured fetch provider available");
		}

		let fallbackFrom: string | undefined;
		let lastError: unknown;
		// Last candidate that produced only per-URL errors; its pages are
		// returned instead of a generic error when every candidate fails.
		let lastErroredPages: { provider: string; pages: FetchedPage[] } | undefined;

		for (let i = 0; i < candidates.length; i++) {
			const candidate = candidates[i];
			const name = typeof candidate === "string" ? candidate : candidate.name;
			const hasMoreFallbacks = i < candidates.length - 1;

			if (hooks?.signal?.aborted) throw new Error("request aborted");

			try {
				const pages =
					typeof candidate === "string"
						? await fetchDirectPages(req.urls, req.maxChars, hooks?.signal)
						: await fetchViaProvider(candidate, req, hasMoreFallbacks, hooks?.signal);
				if (hooks?.signal?.aborted) throw new Error("request aborted");
				if (!hasUsablePage(pages)) {
					lastErroredPages = { provider: name, pages };
					throw new Error(`${name} returned no usable pages`);
				}
				const result: Omit<RunFetchResult, "cached"> = { provider: name, pages };
				if (fallbackFrom !== undefined) result.fallbackFrom = fallbackFrom;
				return result;
			} catch (error) {
				if (hooks?.signal?.aborted) throw error;
				lastError = error;
				if (hasMoreFallbacks) {
					fallbackFrom ??= name;
					const next = candidates[i + 1];
					const nextName = typeof next === "string" ? next : next.name;
					hooks?.onProgress?.(`${name} failed, falling back to ${nextName}…`);
					continue;
				}
			}
		}

		if (lastErroredPages) {
			const result: Omit<RunFetchResult, "cached"> = {
				provider: lastErroredPages.provider,
				pages: lastErroredPages.pages,
			};
			if (fallbackFrom !== undefined) result.fallbackFrom = fallbackFrom;
			return result;
		}
		throw lastError instanceof Error ? lastError : new Error(String(lastError));
	}

	async function fetch(ctx: FetchContext, req: RunFetchRequest, hooks?: FetchHooks): Promise<RunFetchResult> {
		if (hooks?.signal?.aborted) throw new Error("request aborted");

		const urls = normalizeUrls(req.urls);
		if (urls.length === 0) throw new Error("no URLs to fetch");
		// Enforce SSRF & scheme validation upfront before hitting any remote extractor.
		for (const url of urls) validateFetchUrl(url);
		const maxChars = clampMaxChars(req.maxChars);

		const key = [req.provider ?? "auto", ...urls, String(maxChars)].join("|");

		const cached = cache.get(key);
		if (cached && cached.expiresAt > now()) {
			// Refresh LRU order.
			cache.delete(key);
			cache.set(key, cached);
			return { ...cached.entry, cached: true };
		}

		// Coalesce identical in-flight requests (unless the original was aborted).
		const existing = inFlight.get(key);
		if (existing && !existing.signal?.aborted) {
			return raceAbortSignal(existing.promise, hooks?.signal);
		}

		const promise = runFetch(ctx, { provider: req.provider, urls, maxChars }, hooks)
			.then((entry) => {
				// Never cache responses where every URL failed (e.g. transient 503/timeout).
				if (hasUsablePage(entry.pages)) setCache(key, entry);
				return entry as RunFetchResult;
			})
			.finally(() => {
				inFlight.delete(key);
			});
		inFlight.set(key, { promise, signal: hooks?.signal });
		return promise;
	}

	function clearCache(): void {
		cache.clear();
		inFlight.clear();
	}

	return { fetch, clearCache };
}
