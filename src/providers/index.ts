/**
 * Provider registry: builds configured provider instances from resolved config,
 * in a stable priority order used for defaults and fallbacks.
 */

import { createBraveProvider } from "./brave.js";
import { createContextDevProvider } from "./contextdev.js";
import { createExaProvider } from "./exa.js";
import { createFirecrawlProvider } from "./firecrawl.js";
import { createSerperProvider } from "./serper.js";
import { createSearxngProvider } from "./searxng.js";
import { createTavilyProvider } from "./tavily.js";
import type { ProviderConfig, SearchProvider } from "./types.js";

export type ProviderName =
	| "tavily"
	| "firecrawl"
	| "exa"
	| "brave"
	| "serper"
	| "contextdev"
	| "searxng";

/** Default priority for auto-selection and fallback. */
export const PROVIDER_ORDER: readonly ProviderName[] = [
	"tavily",
	"firecrawl",
	"exa",
	"brave",
	"serper",
	"contextdev",
	"searxng",
];

/** Env vars checked for each provider's API key, in priority order. */
export const PROVIDER_ENV_VARS: Record<ProviderName, readonly string[]> = {
	tavily: ["TAVILY_API_KEY"],
	firecrawl: ["FIRECRAWL_API_KEY"],
	exa: ["EXA_API_KEY"],
	brave: ["BRAVE_SEARCH_API_KEY", "BRAVE_API_KEY"],
	serper: ["SERPER_API_KEY"],
	contextdev: ["CONTEXT_DEV_API_KEY", "CONTEXT_API_KEY"],
	searxng: ["SEARXNG_URL"],
};

type ProviderFactory = (config: ProviderConfig) => SearchProvider | null;

/** Official usage / billing / API dashboard URL for each provider. */
export const PROVIDER_USAGE_URLS: Record<ProviderName, string> = {
	tavily: "https://app.tavily.com/home",
	firecrawl: "https://www.firecrawl.dev/app/usage",
	exa: "https://dashboard.exa.ai/usage",
	brave: "https://api-dashboard.search.brave.com/app/dashboard",
	serper: "https://serper.dev/dashboard",
	contextdev: "https://www.context.dev/dashboard/usage",
	searxng: "https://docs.searxng.org",
};

/** Ultra-short strength tags used in the lean tool description when several providers are configured. */
export const PROVIDER_HINTS: Record<ProviderName, string> = {
	tavily: "general",
	firecrawl: "search+scrape",
	exa: "semantic/docs",
	brave: "web",
	serper: "google",
	contextdev: "agent web",
	searxng: "metasearch",
};

const FACTORIES: Record<ProviderName, ProviderFactory> = {
	tavily: (config) => (config.apiKey ? createTavilyProvider(config) : null),
	firecrawl: (config) => (config.apiKey ? createFirecrawlProvider(config) : null),
	exa: (config) => (config.apiKey ? createExaProvider(config) : null),
	brave: (config) => (config.apiKey ? createBraveProvider(config) : null),
	serper: (config) => (config.apiKey ? createSerperProvider(config) : null),
	contextdev: (config) => (config.apiKey ? createContextDevProvider(config) : null),
	searxng: (config) => (config.baseUrl ? createSearxngProvider(config) : null),
};

/**
 * Builds all providers that have credentials configured and are not disabled.
 * Key sources (env var wins over config file) are merged per provider.
 */
export function buildProviders(
	providerConfigs: Partial<Record<ProviderName, ProviderConfig>>,
): SearchProvider[] {
	const providers: SearchProvider[] = [];
	for (const name of PROVIDER_ORDER) {
		const config = providerConfigs[name] ?? {};
		if (config.enabled === false) continue;
		const provider = safeCreate(name, FACTORIES[name], config);
		if (provider) providers.push(provider);
	}
	return providers;
}

function safeCreate(
	name: ProviderName,
	factory: ProviderFactory,
	config: ProviderConfig,
): SearchProvider | null {
	try {
		return factory(config);
	} catch {
		// A provider whose credentials are missing/invalid is simply unavailable.
		return null;
	}
}

/** Human-readable summary of one provider's key sources, for status output. */
export function describeProviderSetup(
	name: ProviderName,
	config: ProviderConfig | undefined,
	envValue: string | undefined,
): string {
	if (envValue) {
		return `env ${PROVIDER_ENV_VARS[name].find((v) => process.env[v]) ?? PROVIDER_ENV_VARS[name][0]}`;
	}
	if (name === "searxng") return config?.baseUrl ? "config file" : "not configured";
	return config?.apiKey ? "config file" : "not configured";
}

