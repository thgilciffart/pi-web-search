/**
 * Shared types and helpers for all search providers.
 */

/** Time window for filtering results by publication/recency. */
export type TimeRange = "day" | "week" | "month" | "year";

/** Search depth / content richness hint. */
export type SearchDepth = "fast" | "deep";

/** High-level search topic / vertical. */
export type SearchTopic = "general" | "news";

/** Normalized query sent to every provider. */
export interface SearchQuery {
	query: string;
	maxResults: number;
	timeRange?: TimeRange;
	includeDomains?: string[];
	excludeDomains?: string[];
	depth?: SearchDepth;
	topic?: SearchTopic;
	/** Per-attempt HTTP timeout override in ms. */
	timeoutMs?: number;
	/** Number of HTTP retries on transient failures (0 disables retries for fast failover). */
	retries?: number;
}

/** Normalized result returned by every provider. */
export interface WebResult {
	title: string;
	url: string;
	/** Short summary of the page (typically <= 500 chars). */
	snippet: string;
	/** Additional or longer extracted content when the provider returns it. */
	content?: string;
	/** Publication or last-updated date, as returned by the provider. */
	published?: string;
	/** Relevance score, when the provider returns one. */
	score?: number;
}

/** Live usage / quota snapshot returned by providers that expose a usage API. */
export interface ProviderUsage {
	/** Human-readable usage summary (e.g. "150 / 1,000 credits (850 left)"). */
	summary: string;
	/** Direct URL to the provider's usage or billing dashboard. */
	url?: string;
}

/** Normalized URL extraction request for providers supporting page fetching. */
export interface FetchRequest {
	urls: string[];
	/** Maximum characters of extracted text per URL. Default: 12,000. */
	maxChars?: number;
	/** Per-attempt HTTP timeout override in ms. */
	timeoutMs?: number;
	/** Number of HTTP retries on transient failures. */
	retries?: number;
}

/** Extracted page content returned by `web_fetch` / provider extractors. */
export interface FetchedPage {
	url: string;
	title?: string;
	content: string;
	/** True when `content` was truncated to fit `maxChars`. */
	truncated?: boolean;
	/** Error description when a specific URL failed in a multi-URL fetch. */
	error?: string;
}

/** Provider-specific credentials and options resolved from env vars and config files. */
export interface ProviderConfig {
	/** When false, the provider is never used, even when credentials are present. */
	enabled?: boolean;
	/** API key (SearXNG usually runs without one). */
	apiKey?: string;
	/** Base URL override (used by SearXNG, optionally others). */
	baseUrl?: string;
	/** Additional provider-specific settings. */
	[key: string]: unknown;
}

/** A search provider implementation. */
export interface SearchProvider {
	/** Stable id used in the tool's `provider` parameter and config files. */
	readonly name: string;
	/** Human-readable label. */
	readonly label: string;
	/** Environment variables that provide the API key, in priority order. */
	readonly envVars: string[];
	/** Link to the provider's usage / billing / API dashboard. */
	readonly usageUrl?: string;
	/** Returns true when the provider has everything it needs to run. */
	isConfigured(): boolean;
	/** Executes a search and returns normalized results. */
	search(query: SearchQuery, signal?: AbortSignal): Promise<WebResult[]>;
	/** Optional URL extraction for providers with scrape/extract/contents endpoints. */
	fetch?(req: FetchRequest, signal?: AbortSignal): Promise<FetchedPage[]>;
	/** Optional live usage lookup for providers with a usage endpoint. */
	checkUsage?(signal?: AbortSignal): Promise<ProviderUsage | null>;
}

/** Error thrown by providers, carrying provider context, HTTP status, and optional Retry-After. */
export class ProviderError extends Error {
	readonly provider: string;
	readonly status?: number;
	readonly retryAfterMs?: number;

	constructor(provider: string, message: string, status?: number, retryAfterMs?: number) {
		super(message);
		this.name = "ProviderError";
		this.provider = provider;
		this.status = status;
		this.retryAfterMs = retryAfterMs;
	}
}

/** Truncates a string to `max` characters, appending an ellipsis when cut. */
export function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Decodes the handful of HTML entities providers like Brave leave in snippets. */
export function decodeHtmlEntities(text: string): string {
	return text
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#x27;|&#39;/g, "'")
		.replace(/&nbsp;/g, " ")
		.replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 10)));
}

/**
 * Normalizes LLM-supplied domain filter entries into clean bare hostnames
 * (strips protocols, paths, query/hash, leading/trailing dots, whitespace, and duplicates).
 */
export function normalizeDomains(domains?: string[]): string[] | undefined {
	if (!domains?.length) return undefined;
	const seen = new Set<string>();
	const cleaned: string[] = [];
	for (const raw of domains) {
		if (typeof raw !== "string") continue;
		const trimmed = raw.trim();
		if (!trimmed) continue;
		let host = trimmed;
		try {
			const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
			host = new URL(withScheme).hostname;
		} catch {
			host = trimmed
				.replace(/^https?:\/\//i, "")
				.split(/[/?#]/)[0]
				.replace(/:\d+$/, "");
		}
		host = host.toLowerCase().replace(/^\.+|\.+$/g, "");
		if (!host || seen.has(host)) continue;
		seen.add(host);
		cleaned.push(host);
	}
	return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Applies `site:` and `-site:` query operators for providers without native
 * include/exclude domain parameters. Multiple included domains are OR-grouped.
 */
export function applyDomainOperators(
	query: string,
	includeDomains?: string[],
	excludeDomains?: string[],
): string {
	let q = query;
	if (includeDomains?.length === 1) {
		q = `site:${includeDomains[0]} ${q}`;
	} else if (includeDomains && includeDomains.length > 1) {
		q = `(${includeDomains.map((d) => `site:${d}`).join(" OR ")}) ${q}`;
	}
	for (const domain of excludeDomains ?? []) {
		q = `${q} -site:${domain}`;
	}
	return q;
}

const TRACKING_PARAM_PREFIXES = ["utm_"];
const TRACKING_PARAMS = new Set(["fbclid", "gclid", "mc_cid", "mc_eid", "msclkid"]);

/** Strips common tracking query params and normalizes trailing slashes for deduplication. */
export function cleanUrl(raw: string): string {
	if (!raw) return raw;
	try {
		const url = new URL(raw);
		let changed = false;
		for (const key of [...url.searchParams.keys()]) {
			const lower = key.toLowerCase();
			if (TRACKING_PARAMS.has(lower) || TRACKING_PARAM_PREFIXES.some((p) => lower.startsWith(p))) {
				url.searchParams.delete(key);
				changed = true;
			}
		}
		return changed ? url.toString() : raw;
	} catch {
		return raw;
	}
}

/** Produces a canonical deduplication key for a URL. */
export function canonicalUrlKey(raw: string): string {
	const cleaned = cleanUrl(raw);
	try {
		const url = new URL(cleaned);
		url.hash = "";
		const normalizedPath = url.pathname.replace(/\/+$/, "") || "/";
		url.pathname = normalizedPath;
		return url.toString().toLowerCase();
	} catch {
		return cleaned.toLowerCase();
	}
}
