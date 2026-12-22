/**
 * Serper.dev — https://serper.dev
 * POST https://google.serper.dev/search (X-API-KEY)
 * Returns structured Google SERP data: organic results, knowledge graph, news.
 */

import { fetchJson } from "./http.js";
import {
	ProviderError,
	applyDomainOperators,
	canonicalUrlKey,
	type ProviderConfig,
	type SearchProvider,
	type SearchQuery,
	type WebResult,
} from "./types.js";

interface SerperOrganic {
	position?: number;
	title?: string;
	link?: string;
	snippet?: string;
	date?: string;
}

interface SerperResponse {
	organic?: SerperOrganic[];
	news?: Array<{ title?: string; link?: string; snippet?: string; date?: string }>;
}

const TBS: Record<string, string> = {
	day: "qdr:d",
	week: "qdr:w",
	month: "qdr:m",
	year: "qdr:y",
};

export function createSerperProvider(config: ProviderConfig): SearchProvider {
	const apiKey = config.apiKey;
	if (!apiKey) {
		throw new ProviderError("serper", "missing API key");
	}

	return {
		name: "serper",
		label: "Serper (Google)",
		envVars: ["SERPER_API_KEY"],
		usageUrl: "https://serper.dev/dashboard",

		isConfigured() {
			return Boolean(apiKey);
		},

		async search(query: SearchQuery, signal?: AbortSignal): Promise<WebResult[]> {
			const q = applyDomainOperators(query.query, query.includeDomains, query.excludeDomains);

			const body: Record<string, unknown> = {
				q,
				num: Math.min(query.maxResults, 20),
			};
			if (query.timeRange) body.tbs = TBS[query.timeRange];
			if (typeof config.gl === "string" && config.gl) body.gl = config.gl;
			if (typeof config.hl === "string" && config.hl) body.hl = config.hl;

			const isNews = query.topic === "news";
			const response = await fetchJson<SerperResponse>("serper", {
				url: isNews ? "https://google.serper.dev/news" : "https://google.serper.dev/search",
				method: "POST",
				headers: { "X-API-KEY": apiKey },
				body,
				signal,
				...(query.timeoutMs !== undefined ? { timeoutMs: query.timeoutMs } : {}),
				...(query.retries !== undefined ? { retries: query.retries } : {}),
			});

			const mapResult = (result: { title?: string; link?: string; snippet?: string; date?: string }): WebResult => ({
				title: result.title ?? "",
				url: result.link ?? "",
				snippet: result.snippet ?? "",
				published: result.date,
			});

			// In news mode the news list is primary; otherwise organic is, with news backfill.
			const primary = ((isNews ? response.news : response.organic) ?? []).map(mapResult);
			const backfill = (isNews ? response.organic : response.news) ?? [];

			const seen = new Set(primary.map((result) => canonicalUrlKey(result.url)));
			const results = [...primary];
			for (const item of backfill) {
				if (results.length >= query.maxResults) break;
				if (!item.link) continue;
				const key = canonicalUrlKey(item.link);
				if (seen.has(key)) continue;
				seen.add(key);
				results.push(mapResult(item));
			}

			return results.slice(0, query.maxResults);
		},
	};
}
