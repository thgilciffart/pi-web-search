/**
 * Configuration resolution: defaults < ~/.pi/agent/web-search/config.json < .pi/web-search.json < env vars.
 *
 * Example config file:
 * {
 *   "defaultProvider": "brave",
 *   "maxResults": 8,
 *   "providers": {
 *     "brave": { "apiKey": "..." },
 *     "firecrawl": { "apiKey": "..." },
 *     "searxng": { "baseUrl": "http://localhost:8080" },
 *     "serper": { "enabled": false }
 *   }
 * }
 *
 * The global config file is created with every provider pre-populated on first
 * run, so users can see all options and disable providers with "enabled": false.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PROVIDER_ENV_VARS, PROVIDER_ORDER, type ProviderName } from "./providers/index.js";
import type { ProviderConfig, TimeRange } from "./providers/types.js";

export interface WebSearchSettings {
	/** Explicit default provider; when unset, the first configured provider wins. */
	defaultProvider?: string;
	/** Provider order override for auto-selection and fallback. */
	fallbackOrder?: string[];
	/** Default value for max_results (default 5). */
	maxResults?: number;
	/** Per-provider credentials and options. */
	providers: Partial<Record<ProviderName, ProviderConfig>>;
	/** Config file paths that were found, for status output. */
	configFiles: string[];
}

function readJsonFile(path: string): Record<string, unknown> | undefined {
	try {
		if (!existsSync(path)) return undefined;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** Absolute path of the global web-search config file. */
export function globalConfigPath(): string {
	return join(homedir(), ".pi", "agent", "web-search", "config.json");
}

/** True when `value` is one of the built-in provider names. */
export function isProviderName(value: string): value is ProviderName {
	return (PROVIDER_ORDER as readonly string[]).includes(value);
}

function validProviderList(): string {
	return PROVIDER_ORDER.join(", ");
}

function readConfigObjectForWrite(path: string): Record<string, unknown> {
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// Fall through to the explicit error below.
	}
	throw new Error(`Config file ${path} is not a valid JSON object; refusing to overwrite it.`);
}

function writeConfigObject(path: string, data: Record<string, unknown>): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
}

/**
 * Sets the `defaultProvider` field in the config file, preserving every other
 * key (including `_comment` and per-provider settings).
 */
export function setDefaultProvider(
	provider: ProviderName | "auto",
	path: string = globalConfigPath(),
): void {
	if (provider !== "auto" && !isProviderName(provider)) {
		throw new Error(
			`Invalid provider "${String(provider)}". Valid providers: auto, ${validProviderList()}.`,
		);
	}
	ensureConfigFile(path);
	const data = readConfigObjectForWrite(path);
	data.defaultProvider = provider;
	writeConfigObject(path, data);
}

/**
 * Enables or disables a provider in the config file, preserving all other
 * fields and any existing credentials/options for that provider.
 */
export function setProviderEnabled(
	provider: ProviderName,
	enabled: boolean,
	path: string = globalConfigPath(),
): void {
	if (!isProviderName(provider)) {
		throw new Error(
			`Invalid provider "${String(provider)}". Valid providers: ${validProviderList()}.`,
		);
	}
	ensureConfigFile(path);
	const data = readConfigObjectForWrite(path);
	const rawProviders = data.providers;
	const providers: Record<string, unknown> =
		rawProviders && typeof rawProviders === "object" && !Array.isArray(rawProviders)
			? (rawProviders as Record<string, unknown>)
			: {};
	const rawEntry = providers[provider];
	const entry: Record<string, unknown> =
		rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry)
			? (rawEntry as Record<string, unknown>)
			: {};
	entry.enabled = enabled;
	providers[provider] = entry;
	data.providers = providers;
	writeConfigObject(path, data);
}

/**
 * Sets a provider's API key (or `baseUrl` for SearXNG) in the 0o600 config file,
 * preserving all other fields and provider options.
 */
export function setProviderCredential(
	provider: ProviderName,
	value: string,
	path: string = globalConfigPath(),
): void {
	if (!isProviderName(provider)) {
		throw new Error(
			`Invalid provider "${String(provider)}". Valid providers: ${validProviderList()}.`,
		);
	}
	const trimmed = value.trim();
	if (!trimmed) {
		throw new Error(
			provider === "searxng" ? "Base URL cannot be empty." : "API key cannot be empty.",
		);
	}
	if (provider === "searxng") {
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			throw new Error(`Invalid SearXNG URL "${trimmed}". Expected http:// or https:// URL.`);
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new Error(`Invalid SearXNG URL "${trimmed}". Expected http:// or https:// URL.`);
		}
	}

	ensureConfigFile(path);
	const data = readConfigObjectForWrite(path);
	const rawProviders = data.providers;
	const providers: Record<string, unknown> =
		rawProviders && typeof rawProviders === "object" && !Array.isArray(rawProviders)
			? (rawProviders as Record<string, unknown>)
			: {};
	const rawEntry = providers[provider];
	const entry: Record<string, unknown> =
		rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry)
			? (rawEntry as Record<string, unknown>)
			: {};
	if (provider === "searxng") {
		entry.baseUrl = trimmed;
	} else {
		entry.apiKey = trimmed;
	}
	providers[provider] = entry;
	data.providers = providers;
	writeConfigObject(path, data);
}

/**
 * Clears a provider's stored API key (or `baseUrl` for SearXNG) in the config file,
 * preserving `enabled` and any other provider options.
 */
export function clearProviderCredential(
	provider: ProviderName,
	path: string = globalConfigPath(),
): void {
	if (!isProviderName(provider)) {
		throw new Error(
			`Invalid provider "${String(provider)}". Valid providers: ${validProviderList()}.`,
		);
	}
	ensureConfigFile(path);
	const data = readConfigObjectForWrite(path);
	const rawProviders = data.providers;
	const providers: Record<string, unknown> =
		rawProviders && typeof rawProviders === "object" && !Array.isArray(rawProviders)
			? (rawProviders as Record<string, unknown>)
			: {};
	const rawEntry = providers[provider];
	const entry: Record<string, unknown> =
		rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry)
			? (rawEntry as Record<string, unknown>)
			: {};
	if (provider === "searxng") {
		entry.baseUrl = "";
	} else {
		entry.apiKey = "";
	}
	providers[provider] = entry;
	data.providers = providers;
	writeConfigObject(path, data);
}

/** Returns the first active env var name providing credentials for `name`, if any. */
export function activeEnvVar(name: ProviderName): string | undefined {
	for (const envVar of PROVIDER_ENV_VARS[name]) {
		const value = process.env[envVar];
		if (typeof value === "string" && value.trim()) return envVar;
	}
	return undefined;
}

/**
 * Returns the raw credential stored in config files (global merged with project)
 * and any overriding env var name for each provider, without letting env vars
 * hide whether a config-file value is present.
 */
export function inspectProviderCredentials(
	cwd: string = process.cwd(),
	globalPath: string = globalConfigPath(),
): Record<ProviderName, { envVar?: string; configValue?: string }> {
	const projectPath = resolve(cwd, ".pi", "web-search.json");
	const global = normalizeProviderConfigs(readJsonFile(globalPath)?.providers);
	const project = normalizeProviderConfigs(readJsonFile(projectPath)?.providers);

	const result = {} as Record<ProviderName, { envVar?: string; configValue?: string }>;
	for (const name of PROVIDER_ORDER) {
		const merged = { ...global[name], ...project[name] };
		const raw = name === "searxng" ? merged.baseUrl : merged.apiKey;
		const configValue = typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
		result[name] = {
			envVar: activeEnvVar(name),
			configValue,
		};
	}
	return result;
}

/**
 * Cheap fingerprint of the two config files: path + mtimeMs + size for each
 * (or "missing" when a file does not exist). Lets callers detect a config edit
 * or a cwd change without re-reading and re-parsing the files.
 */
export function configFilesFingerprint(
	cwd: string = process.cwd(),
	globalPath: string = globalConfigPath(),
): string {
	const files = [globalPath, resolve(cwd, ".pi", "web-search.json")];
	return files
		.map((path) => {
			try {
				const stats = statSync(path);
				return `${path}:${stats.mtimeMs}:${stats.size}`;
			} catch {
				return `${path}:missing`;
			}
		})
		.join("|");
}

/** True when a provider is explicitly disabled with "enabled": false. */
export function isProviderDisabled(
	providers: Partial<Record<ProviderName, ProviderConfig>>,
	name: ProviderName,
): boolean {
	return providers[name]?.enabled === false;
}

/** Names of all providers explicitly disabled in the resolved config. */
export function disabledProviderNames(settings: WebSearchSettings): Set<ProviderName> {
	const disabled = new Set<ProviderName>();
	for (const name of PROVIDER_ORDER) {
		if (isProviderDisabled(settings.providers, name)) disabled.add(name);
	}
	return disabled;
}

function normalizeProviderConfigs(
	providers: unknown,
): Partial<Record<ProviderName, ProviderConfig>> {
	const result: Partial<Record<ProviderName, ProviderConfig>> = {};
	if (!providers || typeof providers !== "object" || Array.isArray(providers)) return result;
	for (const [name, value] of Object.entries(providers as Record<string, unknown>)) {
		if (!isProviderName(name)) continue;
		if (!value || typeof value !== "object" || Array.isArray(value)) continue;
		const config: ProviderConfig = {};
		for (const [key, option] of Object.entries(value as Record<string, unknown>)) {
			if (
				typeof option === "string" ||
				typeof option === "number" ||
				typeof option === "boolean"
			) {
				config[key] = option;
			}
		}
		result[name] = config;
	}
	return result;
}

/** Reads the API key for a provider from env vars (first hit wins). */
function envApiKey(name: ProviderName): string | undefined {
	for (const envVar of PROVIDER_ENV_VARS[name]) {
		const value = process.env[envVar];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

/**
 * Resolves settings from config files and environment variables.
 * @param cwd project directory checked for .pi/web-search.json
 * @param globalPath global config path (override for isolated configuration/tests)
 */
export function resolveSettings(cwd: string = process.cwd(), globalPath: string = globalConfigPath()): WebSearchSettings {
	const projectPath = resolve(cwd, ".pi", "web-search.json");

	const global = readJsonFile(globalPath);
	const project = readJsonFile(projectPath);
	const configFiles = [globalPath, projectPath].filter((p) => existsSync(p));

	const merged: Record<string, unknown> = { ...(global ?? {}), ...(project ?? {}) };

	const providerConfigs = normalizeProviderConfigs(global?.providers);
	const projectProviders = normalizeProviderConfigs(project?.providers);
	for (const name of PROVIDER_ORDER) {
		if (projectProviders[name]) {
			providerConfigs[name] = { ...providerConfigs[name], ...projectProviders[name] };
		}
	}
	const settings: WebSearchSettings = {
		providers: providerConfigs,
		configFiles,
	};

	if (typeof merged.defaultProvider === "string") settings.defaultProvider = merged.defaultProvider;
	if (Array.isArray(merged.fallbackOrder)) {
		settings.fallbackOrder = merged.fallbackOrder.filter((v): v is string => typeof v === "string");
	}
	if (typeof merged.maxResults === "number" && merged.maxResults >= 1) {
		settings.maxResults = Math.min(Math.floor(merged.maxResults), 20);
	}

	// Env vars override config-file credentials, and fill in the rest.
	for (const name of PROVIDER_ORDER) {
		const envValue = envApiKey(name);
		if (name === "searxng") {
			const baseUrl = envValue ?? settings.providers.searxng?.baseUrl;
			if (baseUrl) {
				settings.providers.searxng = { ...settings.providers.searxng, baseUrl };
			}
		} else if (envValue) {
			settings.providers[name] = { ...settings.providers[name], apiKey: envValue };
		}
	}

	return settings;
}

/** Effective fallback order: user override first, then built-in priority. Disabled providers are omitted. */
export function effectiveFallbackOrder(settings: WebSearchSettings): ProviderName[] {
	const order: ProviderName[] = [];
	const candidates = [...(settings.fallbackOrder ?? []), ...PROVIDER_ORDER];
	for (const name of candidates) {
		if (!isProviderName(name) || order.includes(name)) continue;
		if (isProviderDisabled(settings.providers, name)) continue;
		order.push(name);
	}
	return order;
}

/** The provider used when the tool call does not name one. */
export function pickDefaultProvider(
	settings: WebSearchSettings,
	configuredNames: readonly string[],
): ProviderName | undefined {
	const order = effectiveFallbackOrder(settings);
	const disabled = (name: ProviderName) => isProviderDisabled(settings.providers, name);
	if (
		settings.defaultProvider &&
		isProviderName(settings.defaultProvider) &&
		!disabled(settings.defaultProvider) &&
		configuredNames.includes(settings.defaultProvider)
	) {
		return settings.defaultProvider;
	}
	return order.find((name) => configuredNames.includes(name));
}

/** Builds the auto-populated global config template: one entry per provider. */
function buildConfigTemplate(): Record<string, unknown> {
	const providers: Record<string, unknown> = {};
	for (const name of PROVIDER_ORDER) {
		if (name === "searxng") providers[name] = { enabled: true, baseUrl: "" };
		else providers[name] = { enabled: true, apiKey: "" };
	}
	return {
		_comment:
			'pi-web-search configuration. Set "enabled": false for a provider to disable it. ' +
			"Environment variables override apiKey values. Leave defaultProvider as \"auto\" to use the first configured provider.",
		defaultProvider: "auto",
		maxResults: 5,
		fallbackOrder: [],
		providers,
	};
}

/**
 * Creates the global config file with all providers pre-populated when it does
 * not exist yet. Existing files are never touched.
 *
 * @returns true when the file was created, false when it already existed or could not be written.
 */
export function ensureConfigFile(path: string = globalConfigPath()): boolean {
	try {
		if (existsSync(path)) return false;
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify(buildConfigTemplate(), null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
		return true;
	} catch {
		// A read-only or otherwise unavailable path is not fatal: the tool still works with env vars.
		return false;
	}
}

export type { TimeRange };
