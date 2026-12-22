/**
 * Interactive TUI configuration dialog for `/websearch configure`.
 *
 * Lets the user:
 * - navigate all 7 providers (`↑`/`↓` or `j`/`k`)
 * - toggle providers enabled/disabled (`Space`)
 * - set the highlighted provider as default (`d`) or reset to `auto` (`a`)
 * - set or edit API keys (masked input + bracketed paste) or SearXNG URL (`Enter`)
 * - clear stored credentials (`x` / `Delete`)
 *
 * Kept free of runtime `@earendil-works/pi-tui` imports so it can be unit-tested
 * directly without Pi's optional TUI transitive dependencies.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	PROVIDER_ENV_VARS,
	PROVIDER_HINTS,
	PROVIDER_ORDER,
	PROVIDER_USAGE_URLS,
	type ProviderName,
} from "./providers/index.js";

export interface ConfigureProviderRow {
	name: ProviderName;
	enabled: boolean;
	configured: boolean;
	isDefault: boolean;
	/** Active environment variable name if credentials come from env. */
	envVar?: string;
	/** Credential stored in config.json (masked before rendering for API keys). */
	configValue?: string;
}

export interface ConfigureSnapshot {
	/** Effective active default provider (resolved). */
	defaultProvider?: ProviderName;
	/** Configured default setting ("auto" or a pinned provider name). */
	defaultSetting: string;
	rows: ConfigureProviderRow[];
}

export interface ConfigureDialogCallbacks {
	getSnapshot: () => ConfigureSnapshot;
	onToggleEnabled: (provider: ProviderName, enabled: boolean) => string;
	onSetDefault: (provider: ProviderName | "auto") => string;
	onSetCredential: (provider: ProviderName, value: string) => string;
	onClearCredential: (provider: ProviderName) => string;
	onDone: () => void;
	requestRender?: () => void;
}

type FgColor = Parameters<Theme["fg"]>[0];

function fg(theme: Theme | undefined, color: FgColor, text: string): string {
	return theme ? theme.fg(color, text) : text;
}

function bold(theme: Theme | undefined, text: string): string {
	return theme ? theme.bold(text) : text;
}

/** Strips ANSI escape codes to measure visible terminal width. */
function visibleLength(text: string): number {
	return text.replace(/\x1b(?:\][^\x1b]*(?:\x1b\\|\x07)|\[[0-9;?]*[ -/]*[@-~])/g, "").length;
}

/** Truncates a line cleanly to `maxWidth` visible columns without wrapping broken borders. */
function clampLine(line: string, maxWidth: number): string {
	const vis = visibleLength(line);
	if (vis <= maxWidth) return line;
	const plain = line.replace(/\x1b(?:\][^\x1b]*(?:\x1b\\|\x07)|\[[0-9;?]*[ -/]*[@-~])/g, "");
	return plain.slice(0, Math.max(0, maxWidth - 1)) + (maxWidth > 0 ? "…" : "");
}

/** Masks an API key so only its last 4 characters are shown. */
export function maskSecret(value: string): string {
	const trimmed = value.trim();
	if (!trimmed) return "";
	if (trimmed.length <= 4) return "•".repeat(trimmed.length);
	return `••••${trimmed.slice(-4)}`;
}

/** Formats the credential column for a provider row without ever exposing a raw API key. */
export function formatCredentialBadge(row: ConfigureProviderRow): string {
	const prefix = row.name === "searxng" ? "url: " : "key: ";
	if (row.envVar) {
		return `${prefix}env (${row.envVar})`;
	}
	if (row.configValue?.trim()) {
		return row.name === "searxng"
			? `${prefix}${row.configValue.trim()}`
			: `${prefix}${maskSecret(row.configValue)}`;
	}
	return `${prefix}not set`;
}

/**
 * Normalizes raw terminal input (standard ANSI + Kitty CSI-u + bracketed paste)
 * into semantic actions or text chunks.
 */
function parseTerminalInput(
	data: string,
):
	| { type: "up" | "down" | "enter" | "escape" | "backspace" | "delete" | "ctrl_u" | "ctrl_c" | "space" }
	| { type: "text"; value: string }
	| { type: "ignore" } {
	if (!data) return { type: "ignore" };

	// Bracketed paste: `\x1b[200~<content>\x1b[201~`
	if (data.startsWith("\x1b[200~")) {
		const pasted = data.replace(/^\x1b\[200~/, "").replace(/\x1b\[201~$/, "");
		const cleaned = pasted.replace(/[\r\n]+/g, "").trim();
		return cleaned ? { type: "text", value: cleaned } : { type: "ignore" };
	}

	// Ignore Kitty key-release events (e.g. `\x1b[97;1:3u`).
	if (/^\x1b\[\d+(?:;\d+(?::3)?)?[u~]$/.test(data) && data.includes(":3")) {
		return { type: "ignore" };
	}

	if (data === "\x03" || data === "\x1b[99;5u") return { type: "ctrl_c" };
	if (data === "\x15" || data === "\x1b[117;5u") return { type: "ctrl_u" };
	if (data === "\x1b" || data === "\x1b[27u" || data === "\x1b[27;1u") return { type: "escape" };
	if (data === "\r" || data === "\n" || data === "\x1b[13u" || data === "\x1b[13;1u") {
		return { type: "enter" };
	}
	if (data === "\x7f" || data === "\x08" || data === "\x1b[127u" || data === "\x1b[127;1u") {
		return { type: "backspace" };
	}
	if (data === "\x1b[3~" || data === "\x1b[3;1~") return { type: "delete" };
	if (data === "\x1b[A" || data === "\x1bOA" || data === "\x1b[1;1A") return { type: "up" };
	if (data === "\x1b[B" || data === "\x1bOB" || data === "\x1b[1;1B") return { type: "down" };
	if (data === " " || data === "\x1b[32u" || data === "\x1b[32;1u") return { type: "space" };

	// Kitty CSI-u printable character (e.g. `\x1b[100u` -> 'd', `\x1b[68;2u` -> 'D').
	const csiU = data.match(/^\x1b\[(\d+)(?:;(\d+)(?::\d+)?)?u$/);
	if (csiU) {
		const codepoint = Number.parseInt(csiU[1], 10);
		const mods = csiU[2] ? Number.parseInt(csiU[2], 10) : 1;
		// Only decode unmodified or Shift-modified printable codepoints.
		if (codepoint >= 32 && codepoint !== 127 && (mods === 1 || mods === 2)) {
			const ch = String.fromCodePoint(codepoint);
			return { type: "text", value: mods === 2 ? ch.toUpperCase() : ch };
		}
		return { type: "ignore" };
	}

	// Ignore any other unrecognized escape sequences (arrow left/right, mouse, etc.).
	if (data.startsWith("\x1b")) return { type: "ignore" };

	// Filter control chars (keep printable ASCII + Unicode).
	const printable = [...data].filter((ch) => {
		const cp = ch.codePointAt(0) ?? 0;
		return cp >= 32 && cp !== 127;
	}).join("");
	return printable ? { type: "text", value: printable } : { type: "ignore" };
}

/**
 * Native Pi TUI overlay component for `/websearch configure`.
 */
export class WebSearchConfigureDialog {
	private selectedIndex = 0;
	private mode: "list" | "edit" = "list";
	private editBuffer = "";
	private feedback: { text: string; isError?: boolean } | undefined;
	private snapshot: ConfigureSnapshot;

	constructor(
		private readonly callbacks: ConfigureDialogCallbacks,
		private readonly theme?: Theme,
	) {
		this.snapshot = callbacks.getSnapshot();
	}

	private refresh(): void {
		this.snapshot = this.callbacks.getSnapshot();
		if (this.snapshot.rows.length > 0) {
			this.selectedIndex = Math.min(this.selectedIndex, this.snapshot.rows.length - 1);
		} else {
			this.selectedIndex = 0;
		}
		this.callbacks.requestRender?.();
	}

	private currentRow(): ConfigureProviderRow | undefined {
		return this.snapshot.rows[this.selectedIndex];
	}

	invalidate(): void {
		// Stateless rendering; nothing cached.
	}

	handleInput(data: string): void {
		const event = parseTerminalInput(data);
		if (event.type === "ignore") return;

		if (this.mode === "edit") {
			this.handleEditInput(event);
			return;
		}

		this.handleListInput(event);
	}

	private handleListInput(event: ReturnType<typeof parseTerminalInput>): void {
		const rows = this.snapshot.rows;
		if (event.type === "escape" || event.type === "ctrl_c") {
			this.callbacks.onDone();
			return;
		}

		if (event.type === "up" || (event.type === "text" && event.value === "k")) {
			if (rows.length > 0) {
				this.selectedIndex = (this.selectedIndex - 1 + rows.length) % rows.length;
			}
			this.callbacks.requestRender?.();
			return;
		}

		if (event.type === "down" || (event.type === "text" && event.value === "j")) {
			if (rows.length > 0) {
				this.selectedIndex = (this.selectedIndex + 1) % rows.length;
			}
			this.callbacks.requestRender?.();
			return;
		}

		const row = this.currentRow();
		if (!row) return;

		if (event.type === "space") {
			try {
				const message = this.callbacks.onToggleEnabled(row.name, !row.enabled);
				this.feedback = { text: message };
			} catch (error) {
				this.feedback = {
					text: error instanceof Error ? error.message : String(error),
					isError: true,
				};
			}
			this.refresh();
			return;
		}

		if (event.type === "text" && (event.value === "d" || event.value === "D")) {
			try {
				const message = this.callbacks.onSetDefault(row.name);
				this.feedback = { text: message };
			} catch (error) {
				this.feedback = {
					text: error instanceof Error ? error.message : String(error),
					isError: true,
				};
			}
			this.refresh();
			return;
		}

		if (event.type === "text" && (event.value === "a" || event.value === "A")) {
			try {
				const message = this.callbacks.onSetDefault("auto");
				this.feedback = { text: message };
			} catch (error) {
				this.feedback = {
					text: error instanceof Error ? error.message : String(error),
					isError: true,
				};
			}
			this.refresh();
			return;
		}

		if (event.type === "enter") {
			this.mode = "edit";
			// Pre-fill SearXNG URL for convenience; keep API key editor blank for safety.
			this.editBuffer = row.name === "searxng" ? (row.configValue?.trim() ?? "") : "";
			this.feedback = undefined;
			this.callbacks.requestRender?.();
			return;
		}

		if (event.type === "delete" || (event.type === "text" && (event.value === "x" || event.value === "X"))) {
			try {
				const message = this.callbacks.onClearCredential(row.name);
				this.feedback = { text: message };
			} catch (error) {
				this.feedback = {
					text: error instanceof Error ? error.message : String(error),
					isError: true,
				};
			}
			this.refresh();
			return;
		}

		if (event.type === "text" && (event.value === "q" || event.value === "Q")) {
			this.callbacks.onDone();
		}
	}

	private handleEditInput(event: ReturnType<typeof parseTerminalInput>): void {
		const row = this.currentRow();
		if (!row) {
			this.mode = "list";
			this.callbacks.requestRender?.();
			return;
		}

		if (event.type === "escape" || event.type === "ctrl_c") {
			this.mode = "list";
			this.editBuffer = "";
			this.feedback = { text: "Cancelled." };
			this.callbacks.requestRender?.();
			return;
		}

		if (event.type === "ctrl_u") {
			this.editBuffer = "";
			this.callbacks.requestRender?.();
			return;
		}

		if (event.type === "backspace") {
			this.editBuffer = this.editBuffer.slice(0, -1);
			this.callbacks.requestRender?.();
			return;
		}

		if (event.type === "enter") {
			const value = this.editBuffer.trim();
			if (!value) {
				this.feedback = {
					text: row.name === "searxng" ? "Base URL cannot be empty." : "API key cannot be empty.",
					isError: true,
				};
				this.callbacks.requestRender?.();
				return;
			}
			try {
				const message = this.callbacks.onSetCredential(row.name, value);
				this.mode = "list";
				this.editBuffer = "";
				this.feedback = { text: message };
				this.refresh();
			} catch (error) {
				this.feedback = {
					text: error instanceof Error ? error.message : String(error),
					isError: true,
				};
				this.callbacks.requestRender?.();
			}
			return;
		}

		if (event.type === "space") {
			this.editBuffer += " ";
			this.callbacks.requestRender?.();
			return;
		}

		if (event.type === "text") {
			this.editBuffer += event.value;
			this.callbacks.requestRender?.();
		}
	}

	render(width: number): string[] {
		const theme = this.theme;
		const ruleWidth = Math.max(20, width);
		const rule = fg(theme, "borderAccent", "─".repeat(ruleWidth));
		const lines: string[] = [rule, ""];

		lines.push(fg(theme, "accent", bold(theme, "Web Search Configuration")));

		if (this.mode === "list") {
			const defaultActive = this.snapshot.defaultProvider ?? "none";
			const defaultMode =
				this.snapshot.defaultSetting === "auto"
					? "auto"
					: `pinned: ${this.snapshot.defaultSetting}`;
			lines.push(fg(theme, "muted", `Default: ${defaultActive} (${defaultMode})`));
			lines.push("");

			for (let i = 0; i < this.snapshot.rows.length; i++) {
				const row = this.snapshot.rows[i];
				const selected = i === this.selectedIndex;
				const cursor = selected ? fg(theme, "accent", "→ ") : "  ";
				const check = row.enabled ? fg(theme, "accent", "✓ ") : "  ";
				const name = selected ? fg(theme, "accent", row.name) : row.name;

				const tags: string[] = [];
				if (row.isDefault) tags.push(fg(theme, "accent", "[default]"));
				if (!row.enabled) tags.push(fg(theme, "dim", "[disabled]"));
				const cred = formatCredentialBadge(row);
				tags.push(fg(theme, row.envVar || row.configValue?.trim() ? "muted" : "dim", `(${cred})`));

				lines.push(clampLine(`${cursor}${check}${name} ${tags.join(" ")}`, ruleWidth));
			}

			const selected = this.currentRow();
			if (selected) {
				const envName = PROVIDER_ENV_VARS[selected.name][0];
				const hint = PROVIDER_HINTS[selected.name];
				const url = PROVIDER_USAGE_URLS[selected.name];
				lines.push("");
				lines.push(
					clampLine(
						fg(theme, "muted", `  ${selected.name} · ${hint} · ${envName} · ${url}`),
						ruleWidth,
					),
				);
			}

			lines.push("");
			if (this.feedback) {
				lines.push(
					clampLine(
						fg(theme, this.feedback.isError ? "error" : "warning", `  ${this.feedback.text}`),
						ruleWidth,
					),
				);
			}

			const enabledCount = this.snapshot.rows.filter((r) => r.enabled).length;
			const footer = [
				"Space toggle",
				"d default",
				"a auto",
				"Enter key",
				"x clear",
				"Esc close",
				`${enabledCount}/${this.snapshot.rows.length} enabled`,
			].join(" · ");
			lines.push(clampLine(fg(theme, "dim", `  ${footer}`), ruleWidth));
		} else {
			const row = this.currentRow()!;
			const isSearxng = row.name === "searxng";
			const envName = PROVIDER_ENV_VARS[row.name][0];
			const dashboard = PROVIDER_USAGE_URLS[row.name];

			lines.push(
				clampLine(
					fg(
						theme,
						"muted",
						`${isSearxng ? "Set SearXNG base URL" : `Set ${row.name} API key`} · ${envName} · ${dashboard}`,
					),
					ruleWidth,
				),
			);
			if (row.envVar) {
				lines.push(
					clampLine(
						fg(theme, "warning", `Note: ${row.envVar} in env currently overrides config.json.`),
						ruleWidth,
					),
				);
			}
			lines.push("");

			const renderedInput = isSearxng ? this.editBuffer : "•".repeat(this.editBuffer.length);
			const placeholder = isSearxng ? "https://search.example.com" : "paste or type API key…";
			const fieldText = this.editBuffer
				? `${fg(theme, "text", renderedInput)}${fg(theme, "accent", "▌")}`
				: `${fg(theme, "accent", "▌")}${fg(theme, "dim", placeholder)}`;
			lines.push(clampLine(`${fg(theme, "muted", ">")} ${fieldText}`, ruleWidth));

			lines.push("");
			if (this.feedback) {
				lines.push(
					clampLine(
						fg(theme, this.feedback.isError ? "error" : "warning", `  ${this.feedback.text}`),
						ruleWidth,
					),
				);
			}
			lines.push(clampLine(fg(theme, "dim", "  Enter save · Ctrl+U clear · Esc cancel"), ruleWidth));
		}

		lines.push(rule);
		return lines;
	}
}
