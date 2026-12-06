import type { RexClient } from "./rex.ts";
import { sanitizeSingleLine } from "./text.ts";

export type RexClientKind = "app" | "cli" | "agent" | "other";
export type RexClientPlatform = "macos" | "ios" | "linux" | "windows" | "freebsd" | "web" | "other";

const CLIENT_KINDS = ["app", "cli", "agent"] as const;
const CLIENT_PLATFORMS = ["macos", "ios", "linux", "windows", "freebsd", "web"] as const;

const DEFAULT_CLIENT_CACHE_TTL_MS = 10_000;
const MAX_CLIENT_LABEL_CHARS = 48;

export interface RexClientInfo {
	readonly kind: RexClientKind;
	readonly platform: RexClientPlatform;
	readonly name?: string;
	readonly version?: string;
	readonly label?: string;
}

export interface RexConnectedClient {
	readonly clientId: string;
	/** `lost` clients dropped their connection but have not been reaped yet; anything else is connected. */
	readonly connectionState: "connected" | "lost";
	readonly connectedAt?: string;
	readonly sessionIds: readonly string[];
	readonly info?: RexClientInfo;
}

export type RexClientListResult =
	| { readonly ok: true; readonly clients: readonly RexConnectedClient[] }
	| { readonly ok: false; readonly error: string };

export interface SessionClientSummary {
	/** Attached app clients that are not lost: the ones a person can actually see panes in. */
	readonly interactiveApps: readonly RexConnectedClient[];
	readonly hasInteractiveApp: boolean;
	/** Every interactive app is an iOS one, so a split-pane layout would be cramped. */
	readonly isMobileOnly: boolean;
	readonly platforms: readonly RexClientPlatform[];
	/** Sanitized one-line summary for prompts and status output. */
	readonly display: string;
}

export interface SessionClientCache {
	getCached(sessionId: string): SessionClientSummary | undefined;
	/** Always queries Rex. Returns null (cache untouched) on failure, abort, or a `clear()` that raced it. */
	refresh(sessionId: string, signal?: AbortSignal): Promise<SessionClientSummary | null>;
	getFreshOrCached(sessionId: string, signal?: AbortSignal): Promise<SessionClientSummary | null>;
	clear(): void;
}

function asObject(raw: unknown): Record<string, unknown> | null {
	return raw && typeof raw === "object" && !Array.isArray(raw)
		? (raw as Record<string, unknown>)
		: null;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseClientInfo(raw: unknown): RexClientInfo | undefined {
	const rec = asObject(raw);
	if (!rec) return undefined;
	const kind: RexClientKind = CLIENT_KINDS.find((k) => k === rec.kind) ?? "other";
	const platform: RexClientPlatform = CLIENT_PLATFORMS.find((p) => p === rec.platform) ?? "other";
	const name = nonEmptyString(rec.name);
	const version = nonEmptyString(rec.version);
	const label = nonEmptyString(rec.label);
	return {
		kind,
		platform,
		...(name !== undefined ? { name } : {}),
		...(version !== undefined ? { version } : {}),
		...(label !== undefined ? { label } : {}),
	};
}

function parseConnectedClient(raw: unknown): RexConnectedClient | null {
	const rec = asObject(raw);
	const clientId = rec ? nonEmptyString(rec.client_id) : undefined;
	if (!rec || clientId === undefined) return null;
	const connectedAt = nonEmptyString(rec.connected_at);
	const info = parseClientInfo(rec.info);
	return {
		clientId,
		connectionState: rec.connection_state === "lost" ? "lost" : "connected",
		...(connectedAt !== undefined ? { connectedAt } : {}),
		sessionIds: Array.isArray(rec.session_ids)
			? rec.session_ids.filter((id): id is string => typeof id === "string" && id.length > 0)
			: [],
		...(info !== undefined ? { info } : {}),
	};
}

/** Parses `rex client ls --json`; null when the payload is not a `{ clients: [...] | null }` object. */
export function parseClientList(raw: unknown): RexConnectedClient[] | null {
	const obj = asObject(raw);
	if (!obj || !("clients" in obj)) return null;
	if (obj.clients === null) return [];
	if (!Array.isArray(obj.clients)) return null;
	const clients: RexConnectedClient[] = [];
	for (const entry of obj.clients) {
		const parsed = parseConnectedClient(entry);
		if (parsed) clients.push(parsed);
	}
	return clients;
}

function formatClientDisplay(client: RexConnectedClient): string {
	const platform = client.info?.platform ?? "other";
	const label = client.info?.label
		? sanitizeSingleLine(client.info.label, MAX_CLIENT_LABEL_CHARS)
		: "";
	return label ? `${platform} (${JSON.stringify(label)})` : platform;
}

export function classifySessionClients(clients: readonly RexConnectedClient[]): SessionClientSummary {
	const interactiveApps = clients.filter(
		(c) => c.info?.kind === "app" && c.connectionState !== "lost",
	);
	const platforms: RexClientPlatform[] = [];
	for (const c of interactiveApps) {
		const platform = c.info?.platform ?? "other";
		if (!platforms.includes(platform)) platforms.push(platform);
	}
	return {
		interactiveApps,
		hasInteractiveApp: interactiveApps.length > 0,
		isMobileOnly:
			interactiveApps.length > 0 && interactiveApps.every((c) => c.info?.platform === "ios"),
		platforms,
		display:
			interactiveApps.length === 0
				? "none (detached)"
				: interactiveApps.map(formatClientDisplay).join(", "),
	};
}

export function createSessionClientCache(
	rex: Pick<RexClient, "listClients">,
	options: { readonly ttlMs?: number; readonly nowMs?: () => number } = {},
): SessionClientCache {
	const ttlMs = options.ttlMs ?? DEFAULT_CLIENT_CACHE_TTL_MS;
	const nowMs = options.nowMs ?? Date.now;
	let entry: { sessionId: string; summary: SessionClientSummary; fetchedAt: number } | null = null;
	// `nextSeq` orders refreshes by start; a result is applied only if no newer refresh has applied and no clear() happened since.
	let nextSeq = 0;
	let appliedSeq = 0;

	async function refresh(
		sessionId: string,
		signal?: AbortSignal,
	): Promise<SessionClientSummary | null> {
		const seq = ++nextSeq;
		const res = await rex.listClients({ sessionId }, signal);
		if (!res.ok || signal?.aborted) return null;
		if (seq > appliedSeq) {
			const summary = classifySessionClients(res.clients);
			appliedSeq = seq;
			entry = { sessionId, summary, fetchedAt: nowMs() };
			return summary;
		}
		// Cleared or superseded by a newer refresh: keep the newer snapshot.
		return entry && entry.sessionId === sessionId ? entry.summary : null;
	}

	return {
		getCached: (sessionId) => (entry?.sessionId === sessionId ? entry.summary : undefined),
		refresh,
		async getFreshOrCached(sessionId, signal) {
			if (entry?.sessionId === sessionId && nowMs() - entry.fetchedAt < ttlMs) {
				return entry.summary;
			}
			return refresh(sessionId, signal);
		},
		clear() {
			appliedSeq = nextSeq;
			entry = null;
		},
	};
}
