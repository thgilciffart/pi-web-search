/**
 * Exa — https://docs.exa.ai
 * POST https://api.exa.ai/search (x-api-key)
 * POST https://api.exa.ai/contents (x-api-key)
 * Neural/semantic search; returns page text or LLM-picked highlights.
 */

import { fetchJson } from "./http.js";
import {
	canonicalUrlKey,
	ProviderError,
	truncate,
	type FetchRequest,
	type FetchedPage,
	type ProviderConfig,
	type SearchProvider,
	type SearchQuery,
	type WebResult,
} from "./types.js";

interface ExaResult {
	title?: string;
	url?: string;
	publishedDate?: string;
	author?: string;
	text?: string;
	highlights?: string[];
	score?: number;
}

interface ExaResponse {
	results?: ExaResult[];
}

interface ExaContentsResult {
	/** The id/URL as requested. */
	id?: string;
	url?: string;
	title?: string;
	text?: string;
}

interface ExaContentsStatus {
	id?: string;
	status?: string;
	error?: {
		tag?: string;
		httpStatusCode?: number;
	};
}

interface ExaContentsResponse {
	results?: ExaContentsResult[];
	statuses?: ExaContentsStatus[];
}

const CONTENTS_URL = "https://api.exa.ai/contents";
const DEFAULT_MAX_CHARS = 12_000;

function startDateFor(timeRange: string): string {
	const now = Date.now();
	const days = timeRange === "day" ? 1 : timeRange === "week" ? 7 : timeRange === "month" ? 30 : 365;
	return new Date(now - days * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
}

/** Caps extracted content at `maxChars` (default 12,000) and flags the cut. */
function limitContent(
	content: string,
	maxChars?: number,
): { content: string; truncated: boolean } {
	const max = maxChars ?? DEFAULT_MAX_CHARS;
	if (content.length <= max) return { content, truncated: false };
	return { content: content.slice(0, max), truncated: true };
}

function describeContentsFailure(status?: ExaContentsStatus): string {
	const tag = status?.error?.tag;
	const code = status?.error?.httpStatusCode;
	if (tag && code) return `${tag} (HTTP ${code})`;
	if (tag) return tag;
	if (code) return `HTTP ${code}`;
	if (status?.status && status.status !== "success") return `status ${status.status}`;
	return "no content returned";
}

export function createExaProvider(config: ProviderConfig): SearchProvider {
	const apiKey = config.apiKey;
	if (!apiKey) {
		throw new ProviderError("exa", "missing API key");
	}

	return {
		name: "exa",
		label: "Exa",
		envVars: ["EXA_API_KEY"],
		usageUrl: "https://dashboard.exa.ai/usage",

		isConfigured() {
			return Boolean(apiKey);
		},

		async search(query: SearchQuery, signal?: AbortSignal): Promise<WebResult[]> {
			const configuredMax =
				typeof config.maxCharacters === "number" ? config.maxCharacters : 2_000;
			const configuredType = typeof config.type === "string" ? config.type : undefined;

			// Depth tunes both the search mode and how much page text we pull back.
			const textMaxCharacters =
				query.depth === "fast"
					? Math.min(configuredMax, 800)
					: query.depth === "deep"
						? Math.max(configuredMax, 2_500)
						: configuredMax;
			const searchType = query.depth === "fast" ? "fast" : (configuredType ?? "auto");

			const body: Record<string, unknown> = {
				query: query.query,
				numResults: Math.min(query.maxResults, 20),
				type: searchType,
				contents: {
					text: { maxCharacters: textMaxCharacters },
				},
			};
			if (query.topic === "news") body.category = "news";
			if (query.timeRange) body.startPublishedDate = startDateFor(query.timeRange);
			if (query.includeDomains?.length) body.includeDomains = query.includeDomains;
			if (query.excludeDomains?.length) body.excludeDomains = query.excludeDomains;

			const response = await fetchJson<ExaResponse>("exa", {
				url: "https://api.exa.ai/search",
				method: "POST",
				headers: { "x-api-key": apiKey },
				body,
				signal,
				...(query.timeoutMs !== undefined ? { timeoutMs: query.timeoutMs } : {}),
				...(query.retries !== undefined ? { retries: query.retries } : {}),
			});

			return (response.results ?? []).map((result) => {
				const text = result.text ?? result.highlights?.join("\n…\n") ?? "";
				return {
					title: result.title ?? "",
					url: result.url ?? "",
					snippet: truncate(text, 500),
					// Only carry the full text when it genuinely exceeds the snippet.
					content: text.length > 500 ? text : undefined,
					published: result.publishedDate,
					score: result.score,
				};
			});
		},

		async fetch(req: FetchRequest, signal?: AbortSignal): Promise<FetchedPage[]> {
			if (!req.urls.length) return [];

			const maxCharacters = req.maxChars ?? DEFAULT_MAX_CHARS;
			const response = await fetchJson<ExaContentsResponse>("exa", {
				url: CONTENTS_URL,
				method: "POST",
				headers: { "x-api-key": apiKey },
				body: { ids: req.urls, text: { maxCharacters } },
				timeoutMs: req.timeoutMs ?? 15_000,
				...(req.retries !== undefined ? { retries: req.retries } : {}),
				signal,
			});

			const resultById = new Map<string, ExaContentsResult>();
			for (const result of response.results ?? []) {
				if (result.id) {
					resultById.set(result.id, result);
					resultById.set(canonicalUrlKey(result.id), result);
				}
				if (result.url) {
					resultById.set(result.url, result);
					resultById.set(canonicalUrlKey(result.url), result);
				}
			}
			const statusById = new Map<string, ExaContentsStatus>();
			for (const status of response.statuses ?? []) {
				if (status.id) {
					statusById.set(status.id, status);
					statusById.set(canonicalUrlKey(status.id), status);
				}
			}

			// Preserve the caller's URL order across results and statuses.
			const pages = req.urls.map((url): FetchedPage => {
				const key = canonicalUrlKey(url);
				const result = resultById.get(url) ?? resultById.get(key);
				const text = result?.text ?? "";
				if (result && text.trim()) {
					const { content, truncated } = limitContent(text, maxCharacters);
					return {
						url: result.url ?? url,
						...(result.title ? { title: result.title } : {}),
						content,
						...(truncated ? { truncated: true } : {}),
					};
				}
				return { url, content: "", error: describeContentsFailure(statusById.get(url) ?? statusById.get(key)) };
			});

			// No usable text at all: throw so the fetch engine can fail over.
			if (pages.every((page) => page.error !== undefined)) {
				const details = pages.map((page) => `${page.url}: ${page.error}`).join("; ");
				throw new ProviderError("exa", `no page content extracted (${details})`);
			}

			return pages;
		},
	};
}
