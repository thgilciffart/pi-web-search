/**
 * Formatter for the `/websearch` status report, matching Pi's terminal UI style
 * (section headers like `[Skills]` / `[Extensions]`, aligned provider columns,
 * OSC-8 hyperlinks when the terminal supports them, plain URLs otherwise).
 *
 * Kept free of runtime Pi-TUI imports so it can be unit-tested directly without
 * Pi's transitive TUI dependencies installed.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import {
	PROVIDER_ENV_VARS,
	PROVIDER_ORDER,
	PROVIDER_USAGE_URLS,
	type ProviderName,
} from "./providers/index.js";
import type { ProviderUsage } from "./providers/types.js";

export interface StatusFormatInput {
	defaultProvider?: string;
	configuredNames: Set<string>;
	disabledNames: Set<string>;
	configFiles: string[];
	usageByProvider?: Map<string, ProviderUsage>;
	usageUrls?: Partial<Record<string, string>>;
	healthByProvider?: Map<string, { cooledDownUntil?: number }>;
	theme?: Theme;
	/** Emit OSC-8 hyperlinks (caller passes `getCapabilities().hyperlinks` in UI mode). */
	hyperlinks?: boolean;
	/** Injectable clock for cooldown formatting tests. Default: Date.now. */
	now?: () => number;
}

type FgColor = Parameters<Theme["fg"]>[0];

/** Applies a theme foreground color when a theme is available; plain text otherwise. */
function fg(theme: Theme | undefined, color: FgColor, text: string): string {
	return theme ? theme.fg(color, text) : text;
}

/** Wraps visible text in an OSC 8 terminal hyperlink escape sequence. */
function osc8Hyperlink(text: string, url: string): string {
	return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}

/** Shortens a path under the user's home directory to `~/...`. */
function shortenHome(path: string): string {
	const home = homedir();
	if (!home || home === "/" || home === path) return home === path ? "~" : path;
	const prefix = home.endsWith("/") || home.endsWith("\\") ? home : `${home}/`;
	const winPrefix = home.endsWith("\\") ? home : `${home}\\`;
	if (path.startsWith(prefix)) return `~/${path.slice(prefix.length)}`;
	if (path.startsWith(winPrefix)) return `~\\${path.slice(winPrefix.length)}`;
	return path;
}

/**
 * Formats a clickable terminal link.
 *
 * - With `hyperlinks` (OSC 8 terminals): renders a uniform short label
 *   (default `"usage ↗"`) wrapped in an OSC 8 hyperlink to `url`.
 * - Without `hyperlinks` (plain/RPC/print mode): shows the raw URL so it stays
 *   copyable and clickable via the terminal's own URL detection.
 */
export function formatUsageLink(
	url: string,
	options: { hyperlinks: boolean; theme?: Theme; label?: string },
): string {
	const { hyperlinks, theme, label = "usage ↗" } = options;
	if (!hyperlinks) {
		return theme ? theme.fg("mdLinkUrl", url) : url;
	}
	const styled = theme ? theme.fg("mdLink", label) : label;
	return osc8Hyperlink(styled, url);
}

/** Renders the full `/websearch` status report. */
export function formatStatusReport(input: StatusFormatInput): string {
	const { theme } = input;
	const hyperlinks = input.hyperlinks ?? false;
	const now = input.now ?? Date.now;
	const usageUrls: Partial<Record<string, string>> = {
		...PROVIDER_USAGE_URLS,
		...input.usageUrls,
	};

	const isConfigured = (name: ProviderName) => input.configuredNames.has(name);
	const isDisabled = (name: ProviderName) => input.disabledNames.has(name);

	const availableNames = PROVIDER_ORDER.filter((n) => isConfigured(n) && !isDisabled(n));
	const disabledNames = PROVIDER_ORDER.filter((n) => isDisabled(n));
	const notConfiguredNames = PROVIDER_ORDER.filter((n) => !isConfigured(n) && !isDisabled(n));

	const lines: string[] = [];

	// Current default provider.
	const defaultLabel = fg(theme, "muted", "Current Default:");
	if (input.defaultProvider) {
		const styledName = theme ? theme.fg("accent", theme.bold(input.defaultProvider)) : input.defaultProvider;
		lines.push(`${defaultLabel} ${styledName}`);
	} else {
		lines.push(`${defaultLabel} ${fg(theme, "warning", "none")}`);
	}

	// [Available]
	lines.push("");
	lines.push(fg(theme, "mdHeading", "[Available]"));
	if (availableNames.length === 0) {
		lines.push("  (none)");
	} else {
		const width = Math.max(...availableNames.map((n) => n.length)) + 2;
		for (const name of availableNames) {
			const usage = input.usageByProvider?.get(name);
			const health = input.healthByProvider?.get(name);
			const cooledDown =
				health?.cooledDownUntil !== undefined && health.cooledDownUntil > now();

			const parts: string[] = [fg(theme, "text", name.padEnd(width))];
			if (usage) {
				parts.push(fg(theme, cooledDown ? "muted" : "success", usage.summary));
			}
			const url = usage?.url ?? usageUrls[name];
			if (url) parts.push(formatUsageLink(url, { hyperlinks, theme, label: "usage ↗" }));
			if (cooledDown) parts.push(fg(theme, "dim", "(cooldown)"));
			lines.push(`  ${parts.join("  ")}`);
		}
	}

	// [Not configured]
	lines.push("");
	lines.push(fg(theme, "mdHeading", "[Not configured]"));
	if (notConfiguredNames.length === 0) {
		lines.push("  (none)");
	} else {
		const nameWidth = Math.max(...notConfiguredNames.map((n) => n.length)) + 2;
		const envWidth = Math.max(
			...notConfiguredNames.map((n) => `set ${PROVIDER_ENV_VARS[n][0]}`.length),
		);
		for (const name of notConfiguredNames) {
			const envHint = `set ${PROVIDER_ENV_VARS[name][0]}`.padEnd(envWidth);
			const parts: string[] = [
				fg(theme, "text", name.padEnd(nameWidth)),
				fg(theme, "muted", envHint),
			];
			const url = usageUrls[name];
			if (url) parts.push(formatUsageLink(url, { hyperlinks, theme, label: "dashboard ↗" }));
			lines.push(`  ${parts.join("  ")}`);
		}
	}

	// [Disabled]
	lines.push("");
	lines.push(fg(theme, "mdHeading", "[Disabled]"));
	lines.push(disabledNames.length > 0 ? `  ${disabledNames.join(", ")}` : "  (none)");

	// Footer: config file paths.
	lines.push("");
	const configValue =
		input.configFiles.length > 0
			? input.configFiles.map(shortenHome).join(", ")
			: fg(theme, "muted", "none");
	lines.push(`${fg(theme, "muted", "Config:")} ${configValue}`);

	return lines.join("\n");
}
