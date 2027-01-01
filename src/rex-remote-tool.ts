import { formatPaneRef, paneServerScope, type PaneRegistry } from "./pane-registry.ts";
import {
	formatManagedForwardSummary,
	forwardTargetHost,
	type ForwardManager,
	type ForwardStartResult,
	type ManagedForward,
} from "./rex-forwards.ts";
import {
	asRecord,
	isValidRexBlock,
	isValidRexHost,
	sameRexHost,
	type RexClient,
	type RexHostCheckEntry,
	type RexHostInfo,
	type RexHomeInfo,
	type RexServerForwardInfo,
} from "./rex.ts";
import {
	renderRexRemoteCall,
	renderRexRemoteResult,
	type RexUiComponent,
	type RexUiTheme,
	type ToolRenderOptions,
} from "./rex-ui.ts";
import { sanitizeSingleLine } from "./text.ts";

const REX_REMOTE_ACTIONS = ["hosts", "open", "forward", "cp"] as const;
const FORWARD_OPS = ["start", "list", "close"] as const;
const COPY_DIRECTIONS = ["to-host", "from-host"] as const;
type ForwardOp = (typeof FORWARD_OPS)[number];
type CopyDirection = (typeof COPY_DIRECTIONS)[number];

export type RexRemoteAction = (typeof REX_REMOTE_ACTIONS)[number];

const MAX_URL_CHARS = 2048;
const MAX_PATH_CHARS = 4096;
/** Bind addresses and tunnel specs. */
const MAX_TOKEN_CHARS = 255;
/** A tracked pane's block ID, short ID, or label. */
const MAX_TARGET_CHARS = 128;
const MAX_DISPLAY_CHARS = 200;
const MAX_ERROR_CHARS = 300;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/;
const TOKEN_FORBIDDEN_RE = /[\s\x00-\x1f\x7f-\x9f]/;
/** A leading URI scheme of two or more characters (so a single-letter Windows drive is not one): `rex open` hands such a path to whatever application handles the scheme. */
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]+:/;
const VALID_FORWARD_OPS: ReadonlySet<string> = new Set(FORWARD_OPS);

export interface RexRemoteToolParams {
	readonly action: RexRemoteAction;
	/** hosts: also test each host's reachability. */
	readonly check?: boolean;
	/** A Rex host label (from rex_remote hosts) or server address; the scope of hosts, open, forward, and cp. */
	readonly host?: string;
	/** forward and cp: the Rex session on `host` (or on the local server) that keeps the forward or copy. */
	readonly session?: string;
	/** open and forward start: a tracked pane whose listening port is forwarded. */
	readonly target?: string;
	readonly url?: string;
	readonly path?: string;
	/** open and forward start: a TCP port on `host`'s localhost, or the pane's port to pick. */
	readonly port?: number;
	readonly bind?: string;
	/** open: the port the forward listens on (0 lets Rex choose). */
	readonly localPort?: number;
	readonly urlOnly?: boolean;
	readonly op?: ForwardOp;
	/** forward start: `-L` specs; a string, or a list for several tunnels in one process. */
	readonly local?: string | readonly string[];
	/** forward start: `-R` specs; a string, or a list for several tunnels in one process. */
	readonly remote?: string | readonly string[];
	readonly forwardId?: string;
	readonly all?: boolean;
	readonly orphaned?: boolean;
	readonly direction?: CopyDirection;
	readonly source?: string;
	readonly destination?: string;
	readonly recursive?: boolean;
}

export interface RexRemoteToolResult {
	readonly content: Array<{ readonly type: "text"; readonly text: string }>;
	readonly details?: Record<string, unknown>;
	readonly isError?: boolean;
}

export interface RexRemoteToolDefinition {
	readonly name: "rex_remote";
	readonly label: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	execute(
		toolCallId: string,
		params: RexRemoteToolParams,
		signal?: AbortSignal,
		onUpdate?: unknown,
		ctx?: unknown,
	): Promise<RexRemoteToolResult>;
	renderCall?: (
		args: RexRemoteToolParams,
		options: ToolRenderOptions | undefined,
		theme?: RexUiTheme,
	) => RexUiComponent | undefined;
	renderResult?: (
		result: RexRemoteToolResult,
		options: ToolRenderOptions | undefined,
		theme?: RexUiTheme,
		args?: RexRemoteToolParams,
	) => RexUiComponent | undefined;
}

export interface RexRemoteToolDeps {
	readonly rex: Pick<
		RexClient,
		| "listHosts"
		| "checkHosts"
		| "openTarget"
		| "queryBlockPorts"
		| "listForwards"
		| "closeForwards"
		| "copyFiles"
	>;
	readonly registry: PaneRegistry;
	readonly forwards: ForwardManager;
	readonly resolveSessionId: () => Promise<string | null>;
}

type Raw = Readonly<Record<string, unknown>>;

type Validated<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly result: RexRemoteToolResult };

function errorResult(message: string): RexRemoteToolResult {
	return { content: [{ type: "text", text: message }], isError: true };
}

function okResult(text: string, details: Record<string, unknown>): RexRemoteToolResult {
	return { content: [{ type: "text", text }], details };
}

function aborted(action: string): RexRemoteToolResult {
	return errorResult(`rex_remote ${action} aborted.`);
}

/** Untrusted or model-supplied text, as one safe display line. */
function clean(value: string, maxChars = MAX_DISPLAY_CHARS): string {
	return sanitizeSingleLine(value, maxChars);
}

function invalid(message: string): { readonly ok: false; readonly result: RexRemoteToolResult } {
	return { ok: false, result: errorResult(message) };
}

/** The names whose flag is set, in declaration order. */
function namesWhere(flags: Readonly<Record<string, boolean>>): string[] {
	return Object.keys(flags).filter((name) => flags[name]);
}

function isToken(value: unknown, maxChars: number): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= maxChars &&
		!value.startsWith("-") &&
		!TOKEN_FORBIDDEN_RE.test(value)
	);
}

const TOKEN_RULE = 'a single token without whitespace or control characters, not starting with "-"';

function readHost(raw: Raw, action: string, required: true): Validated<string>;
function readHost(raw: Raw, action: string, required?: boolean): Validated<string | undefined>;
function readHost(raw: Raw, action: string, required = false): Validated<string | undefined> {
	const value = raw.host;
	if (value === undefined) {
		return required
			? invalid(`${action} requires host (a Rex host label from rex_remote hosts, or a server address).`)
			: { ok: true, value };
	}
	return isValidRexHost(value)
		? { ok: true, value }
		: invalid(
				`${action} host must be a Rex host label (from rex_remote hosts) or server address: 1-128 characters, no whitespace or control characters, not starting with "-".`,
			);
}

function readSession(raw: Raw, action: string): Validated<string | undefined> {
	const value = raw.session;
	if (value === undefined) return { ok: true, value };
	return typeof value === "string" && isValidRexBlock(value)
		? { ok: true, value }
		: invalid(
				`${action} session must be a Rex session ID or label: letters, digits, ".", "_", ":" or "-", up to 128 characters.`,
			);
}

function readForwardId(raw: Raw): Validated<string | undefined> {
	const value = raw.forwardId;
	if (value === undefined) return { ok: true, value };
	return typeof value === "string" && isValidRexBlock(value)
		? { ok: true, value }
		: invalid(
				'forward forwardId must be a forward ID from forward list: letters, digits, ".", "_", ":" or "-", up to 128 characters.',
			);
}

/** A non-empty string without control characters (paths and pane labels may hold spaces). */
function readText(raw: Raw, key: string, action: string, maxChars: number, required: true): Validated<string>;
function readText(raw: Raw, key: string, action: string, maxChars: number, required?: boolean): Validated<string | undefined>;
function readText(raw: Raw, key: string, action: string, maxChars: number, required = false): Validated<string | undefined> {
	const value = raw[key];
	if (value === undefined) return required ? invalid(`${action} requires ${key}.`) : { ok: true, value };
	return typeof value === "string" &&
		value.trim().length > 0 &&
		value.length <= maxChars &&
		!CONTROL_CHARS_RE.test(value)
		? { ok: true, value }
		: invalid(`${action} ${key} must be a non-empty string without control characters (up to ${maxChars} characters).`);
}

function readToken(raw: Raw, key: string, action: string, maxChars: number): Validated<string | undefined> {
	const value = raw[key];
	if (value === undefined) return { ok: true, value };
	return isToken(value, maxChars)
		? { ok: true, value }
		: invalid(`${action} ${key} must be ${TOKEN_RULE} (up to ${maxChars} characters).`);
}

/**
 * A `url` that is an absolute http(s) URL with a host. Any other scheme (`file:`, `smb:`, `vscode:`, `javascript:`)
 * would be handed to whatever application the client machine registers for it.
 */
function readHttpUrl(raw: Raw, action: string): Validated<string | undefined> {
	const token = readToken(raw, "url", action, MAX_URL_CHARS);
	if (!token.ok || token.value === undefined) return token;
	let parsed: URL | undefined;
	try {
		parsed = new URL(token.value);
	} catch {
		parsed = undefined;
	}
	if (
		parsed !== undefined &&
		(parsed.protocol === "http:" || parsed.protocol === "https:") &&
		parsed.hostname.length > 0
	) {
		return token;
	}
	return invalid(
		`${action} url must be an absolute http: or https: URL with a host, such as https://example.com/docs; other schemes (file:, smb:, vscode:, javascript:) are refused. To forward a TCP port of a host, pass port instead.`,
	);
}

/** A `path` that names a file: a URI would be handed to whatever application handles its scheme. */
function readPath(raw: Raw, action: string): Validated<string | undefined> {
	const text = readText(raw, "path", action, MAX_PATH_CHARS);
	if (!text.ok || text.value === undefined || !URI_SCHEME_RE.test(text.value.trimStart())) return text;
	return invalid(
		`${action} path must be a file path, not a URI (it starts with a scheme such as file:, smb:, or vscode:); use url for an http(s) link, or ./name for a relative path that holds a colon.`,
	);
}

/** One `-L`/`-R` spec, or a list of them. */
function readSpecs(raw: Raw, key: string, action: string): Validated<readonly string[] | undefined> {
	const value = raw[key];
	if (value === undefined) return { ok: true, value };
	const specs: unknown = typeof value === "string" ? [value] : value;
	return Array.isArray(specs) && specs.length > 0 && specs.every((spec) => isToken(spec, MAX_TOKEN_CHARS))
		? { ok: true, value: specs }
		: invalid(
				`${action} ${key} must be a forward spec such as 8080:127.0.0.1:80 (or a non-empty list of them), each ${TOKEN_RULE}.`,
			);
}

function readInteger(raw: Raw, key: string, action: string, min: number, max: number): Validated<number | undefined> {
	const value = raw[key];
	if (value === undefined) return { ok: true, value };
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
		? { ok: true, value }
		: invalid(`${action} ${key} must be an integer between ${min} and ${max}.`);
}

function readBoolean(raw: Raw, key: string, action: string): Validated<boolean | undefined> {
	const value = raw[key];
	if (value === undefined || typeof value === "boolean") return { ok: true, value };
	return invalid(`${action} ${key} must be a boolean.`);
}

function readChoice<T extends string>(
	raw: Raw,
	key: string,
	action: string,
	choices: readonly T[],
): Validated<T> {
	const value = raw[key];
	if (value === undefined) return invalid(`${action} requires ${key} (one of: ${choices.join(", ")}).`);
	const choice = choices.find((candidate) => candidate === value);
	return choice !== undefined ? { ok: true, value: choice } : invalid(`${action} ${key} must be one of: ${choices.join(", ")}.`);
}

type ValidatedValues<T extends Readonly<Record<string, Validated<unknown>>>> = {
	readonly [K in keyof T]: Extract<T[K], { readonly ok: true }>["value"];
};

/** The first failed reader's result, else every value; readers run in declaration order. */
function readAll<T extends Readonly<Record<string, Validated<unknown>>>>(readers: T): Validated<ValidatedValues<T>> {
	const values: Record<string, unknown> = {};
	for (const [key, reader] of Object.entries(readers)) {
		if (!reader.ok) return reader;
		values[key] = reader.value;
	}
	return { ok: true, value: values as ValidatedValues<T> };
}

/** Parameters each action (and forward op) accepts besides `action`; only the forward ops take `op`. */
const ACCEPTED_PARAMS: Readonly<Record<string, readonly string[]>> = {
	hosts: ["check", "host"],
	open: ["target", "url", "path", "port", "host", "bind", "localPort", "urlOnly"],
	"forward start": ["host", "session", "target", "local", "remote", "url", "port", "bind", "urlOnly"],
	"forward list": ["host", "session"],
	"forward close": ["host", "session", "forwardId", "all", "orphaned"],
	cp: ["host", "direction", "source", "destination", "recursive", "session"],
};

/** An error naming the parameters `scope` does not take. An explicit `false` is the default and never counts. */
function misplacedParams(raw: Raw, scope: string): RexRemoteToolResult | undefined {
	const accepted = new Set(ACCEPTED_PARAMS[scope]);
	const misplaced = Object.keys(raw).filter(
		(key) =>
			key !== "action" &&
			!(key === "op" && scope.startsWith("forward ")) &&
			!accepted.has(key) &&
			raw[key] !== undefined &&
			raw[key] !== false,
	);
	return misplaced.length > 0 ? errorResult(`${scope} does not accept ${misplaced.join(", ")}.`) : undefined;
}

function formatHome(home: RexHomeInfo): string {
	const label = clean(home.label, 64) || "(unnamed)";
	const endpoint = clean(home.endpoint);
	const state = `${home.thisMachine ? "this machine" : "another machine"}, ${home.reached ? "reached" : "not reached"}`;
	return `Home: ${label}${endpoint ? ` (${endpoint})` : ""} [${state}]`;
}

function formatHostLine(host: RexHostInfo, check: RexHostCheckEntry | undefined): string {
	const endpoint = clean(host.endpoint);
	const parts = [`- ${clean(host.label, 64)}${endpoint ? ` (${endpoint})` : ""}`];
	if (host.source) parts.push(`source: ${clean(host.source, 64)}`);
	if (check) {
		const detail = check.detail ? ` (${clean(check.detail)})` : "";
		parts.push(`status: ${clean(check.status, 64) || "unknown"}${detail}`);
	}
	return parts.join("  ");
}

async function handleHosts(raw: Raw, deps: RexRemoteToolDeps, signal?: AbortSignal): Promise<RexRemoteToolResult> {
	const misplaced = misplacedParams(raw, "hosts");
	if (misplaced) return misplaced;
	const args = readAll({ check: readBoolean(raw, "check", "hosts"), host: readHost(raw, "hosts") });
	if (!args.ok) return args.result;
	const { check, host } = args.value;

	const listed = await deps.rex.listHosts(signal);
	if (signal?.aborted) return aborted("hosts");
	if (!listed.ok) return errorResult(`Failed to list Rex hosts: ${clean(listed.error, MAX_ERROR_CHARS)}`);

	let hosts = listed.hosts;
	if (host !== undefined) {
		const wanted = host.toLowerCase();
		hosts = hosts.filter((entry) => entry.label.toLowerCase() === wanted);
		if (hosts.length === 0) {
			const configured = listed.hosts.map((entry) => clean(entry.label, 64));
			return errorResult(
				`No configured Rex host is labeled "${clean(host, 64)}" (${
					configured.length > 0 ? `configured: ${configured.join(", ")}` : "no hosts are configured"
				}).`,
			);
		}
	}

	let checks: readonly RexHostCheckEntry[] = [];
	let checkError: string | undefined;
	if (check === true) {
		// A narrowed listing holds the labels as configured, which is how `rex hosts check` knows them.
		const checked = await deps.rex.checkHosts(host !== undefined ? hosts.map((entry) => entry.label) : undefined, signal);
		if (signal?.aborted) return aborted("hosts");
		if (checked.ok) checks = checked.results;
		else checkError = clean(checked.error, MAX_ERROR_CHARS);
	}
	const checkFor = (label: string): RexHostCheckEntry | undefined =>
		checks.find((entry) => entry.label.toLowerCase() === label.toLowerCase());

	const lines: string[] = [];
	if (listed.home) lines.push(formatHome(listed.home));
	lines.push(hosts.length > 0 ? `Configured Rex hosts (${hosts.length}):` : "No configured Rex hosts.");
	for (const entry of hosts) lines.push(formatHostLine(entry, checkFor(entry.label)));
	for (const warning of listed.warnings) lines.push(`warning: ${clean(warning, MAX_ERROR_CHARS)}`);
	if (checkError !== undefined) lines.push(`warning: host check failed: ${checkError}`);
	if (hosts.length > 0) {
		lines.push("Use a host label as host in rex_pane (spawn, worker, agents) or rex_remote (open, forward, cp).");
	}

	return okResult(lines.join("\n"), {
		action: "hosts",
		home: listed.home,
		hosts: hosts.map((entry) => {
			const status = checkFor(entry.label);
			return {
				label: entry.label,
				endpoint: entry.endpoint,
				...(entry.source !== undefined ? { source: entry.source } : {}),
				...(status ? { status: status.status } : {}),
				...(status?.detail !== undefined ? { detail: status.detail } : {}),
			};
		}),
		warnings: [...listed.warnings],
		...(check === true ? { checked: checkError === undefined } : {}),
		...(checkError !== undefined ? { checkError } : {}),
	});
}

async function handleCp(raw: Raw, deps: RexRemoteToolDeps, signal?: AbortSignal): Promise<RexRemoteToolResult> {
	const misplaced = misplacedParams(raw, "cp");
	if (misplaced) return misplaced;
	const args = readAll({
		host: readHost(raw, "cp", true),
		direction: readChoice(raw, "direction", "cp", COPY_DIRECTIONS),
		source: readText(raw, "source", "cp", MAX_PATH_CHARS, true),
		destination: readText(raw, "destination", "cp", MAX_PATH_CHARS, true),
		recursive: readBoolean(raw, "recursive", "cp"),
		session: readSession(raw, "cp"),
	});
	if (!args.ok) return args.result;
	const { host, direction, source, destination, recursive, session } = args.value;

	// rex cp reads a ':' before the first '/' as `host:path`, so the local side may not have one.
	const localPath = direction === "to-host" ? source : destination;
	if (/^[^/\\]*:/.test(localPath)) {
		return errorResult(
			`cp local path "${clean(localPath, 80)}" has a ":" before its first "/", which rex cp would read as host:path; use ./${clean(localPath, 80)} or an absolute path.`,
		);
	}

	const copied = await deps.rex.copyFiles(
		{
			host,
			direction,
			source,
			destination,
			...(recursive === true ? { recursive: true } : {}),
			...(session !== undefined ? { sessionId: session } : {}),
		},
		signal,
	);
	const from = direction === "from-host" ? `${host}:${source}` : source;
	const to = direction === "to-host" ? `${host}:${destination}` : destination;
	const route = `${clean(from)} to ${clean(to)}`;
	if (signal?.aborted) return aborted("cp");
	if (!copied.ok) return errorResult(`Failed to copy ${route}: ${clean(copied.error, MAX_ERROR_CHARS)}`);
	return okResult(`Copied ${route}${recursive === true ? " (recursive)" : ""}.`, {
		action: "cp",
		host,
		direction,
		source,
		destination,
		recursive: recursive === true,
		...(session !== undefined ? { session } : {}),
	});
}

interface PaneForwardRequest {
	readonly target: string;
	readonly port: number | undefined;
	readonly bind: string | undefined;
	readonly localPort: number | undefined;
	readonly urlOnly: boolean | undefined;
}

/** What a started forward adds to a result's details, whichever action started it. */
function forwardDetails(forward: ManagedForward): Record<string, unknown> {
	return {
		forwardId: forward.id,
		kind: forward.kind,
		target: forward.target,
		...(forward.host !== undefined ? { host: forward.host } : {}),
		...(forward.sessionId !== undefined ? { sessionId: forward.sessionId } : {}),
		...(forward.sessionLabel !== undefined ? { sessionLabel: forward.sessionLabel } : {}),
		...(forward.serverForwardId !== undefined ? { serverForwardId: forward.serverForwardId } : {}),
		...(forward.serverForwardIds.length > 0 ? { serverForwardIds: [...forward.serverForwardIds] } : {}),
		...(forward.url !== undefined ? { url: forward.url } : {}),
		...(forward.paneBlockId !== undefined ? { paneBlockId: forward.paneBlockId } : {}),
	};
}

function reportStarted(
	base: Record<string, unknown>,
	started: ForwardStartResult,
	opts: { readonly notes?: readonly string[]; readonly urlOnly?: boolean; readonly extraDetails?: Record<string, unknown> } = {},
): RexRemoteToolResult {
	const verb = base.action === "forward" ? "forward start" : "open";
	if (!started.ok) {
		return started.error === "aborted"
			? aborted(verb)
			: errorResult(`Failed to start port forward: ${clean(started.error, MAX_ERROR_CHARS)}`);
	}
	const { forward } = started;
	const lines = [`Started port forward ${formatManagedForwardSummary(forward)}`, ...(opts.notes ?? [])];
	if (forward.kind === "open" && forward.url !== undefined && opts.urlOnly !== true) {
		lines.push("Rex opens the URL unless urlOnly is true.");
	}
	lines.push(`It runs until closed: rex_remote forward close forwardId="${forward.id}".`);
	return okResult(lines.join("\n"), { ...base, ...forwardDetails(forward), ...opts.extraDetails });
}

/** Forwards a tracked pane's listening port: refreshes its ports, picks one, and runs `rex forward open` on the pane's host. */
async function forwardTrackedPane(
	deps: RexRemoteToolDeps,
	base: Record<string, unknown>,
	request: PaneForwardRequest,
	signal: AbortSignal | undefined,
): Promise<RexRemoteToolResult> {
	const verb = base.action === "forward" ? "forward start" : "open";
	const resolved = deps.registry.resolveTarget(request.target);
	if (!resolved.ok) return errorResult(resolved.error);
	const { entry } = resolved;
	const paneRef = formatPaneRef(entry.label, entry.blockId);
	if (!deps.registry.canRead(entry.blockId, { host: entry.host })) {
		return errorResult(`Pane ${paneRef} cannot be forwarded.`);
	}

	const notes: string[] = [];
	let ports = entry.ports;
	const probed = await deps.rex.queryBlockPorts(entry.blockId, signal, paneServerScope(entry));
	if (signal?.aborted) return aborted(verb);
	if (probed.ok) {
		ports = probed.ports;
		deps.registry.recordPorts(entry.blockId, probed.ports, { host: entry.host });
	} else {
		notes.push(`note: could not refresh listening ports (${clean(probed.error, MAX_ERROR_CHARS)}); used the last known ports.`);
	}

	const listening = [...new Set(ports.map((p) => p.port))];
	const chosen = request.port !== undefined ? ports.find((p) => p.port === request.port) : ports[0];
	if (!chosen) {
		const message =
			request.port !== undefined
				? `Pane ${paneRef} is not listening on port ${request.port} (${
						listening.length > 0 ? `listening: ${listening.join(", ")}` : "no listening ports"
					}).`
				: `Pane ${paneRef} has no listening ports yet; start its server first, or pass port.`;
		return errorResult([message, ...notes].join("\n"));
	}
	const others = listening.filter((port) => port !== chosen.port);
	if (others.length > 0) notes.push(`note: also listening: ${others.join(", ")}.`);

	let sessionId: string | undefined;
	if (entry.host !== undefined) {
		sessionId = entry.sessionId;
	} else {
		sessionId = (await deps.resolveSessionId()) ?? undefined;
		if (signal?.aborted) return aborted(verb);
	}

	const started = await deps.forwards.startOpen(
		{
			...(entry.host !== undefined ? { host: entry.host } : {}),
			...(sessionId !== undefined ? { sessionId } : {}),
			target: `http://${forwardTargetHost(chosen.address)}:${chosen.port}`,
			...(request.bind !== undefined ? { bind: request.bind } : {}),
			...(request.localPort !== undefined ? { port: request.localPort } : {}),
			...(request.urlOnly === true ? { urlOnly: true } : {}),
			paneBlockId: entry.blockId,
		},
		signal,
	);
	return reportStarted(base, started, {
		notes: [`pane ${paneRef} port ${chosen.port}`, ...notes],
		urlOnly: request.urlOnly,
		extraDetails: { port: chosen.port },
	});
}

async function handleOpen(raw: Raw, deps: RexRemoteToolDeps, signal?: AbortSignal): Promise<RexRemoteToolResult> {
	const misplaced = misplacedParams(raw, "open");
	if (misplaced) return misplaced;
	const args = readAll({
		target: readText(raw, "target", "open", MAX_TARGET_CHARS),
		url: readHttpUrl(raw, "open"),
		path: readPath(raw, "open"),
		port: readInteger(raw, "port", "open", 1, 65535),
		host: readHost(raw, "open"),
		bind: readToken(raw, "bind", "open", MAX_TOKEN_CHARS),
		localPort: readInteger(raw, "localPort", "open", 0, 65535),
		urlOnly: readBoolean(raw, "urlOnly", "open"),
	});
	if (!args.ok) return args.result;
	const { target, url, path, port, host, bind, localPort, urlOnly } = args.value;
	const base = { action: "open" };

	if (target !== undefined) {
		if (url !== undefined || path !== undefined || host !== undefined) {
			return errorResult("open target cannot be combined with url, path, or host; a tracked pane already knows where it runs.");
		}
		return forwardTrackedPane(deps, base, { target, port, bind, localPort, urlOnly }, signal);
	}
	if (url !== undefined && path !== undefined) return errorResult("open accepts either url or path, not both.");

	if (host !== undefined) {
		if (path !== undefined) {
			return errorResult(
				"open path opens a file on the Rex client and cannot be combined with host; use rex_remote cp to move files to or from a host.",
			);
		}
		if (url !== undefined && port !== undefined) return errorResult("open accepts either url or port with host, not both.");
		if (url === undefined && port === undefined) return errorResult("open with host needs url or port to forward.");
		const started = await deps.forwards.startOpen(
			{
				host,
				target: url ?? `127.0.0.1:${port}`,
				...(bind !== undefined ? { bind } : {}),
				...(localPort !== undefined ? { port: localPort } : {}),
				...(urlOnly === true ? { urlOnly: true } : {}),
			},
			signal,
		);
		return reportStarted(base, started, { urlOnly });
	}

	const forwardOnly = namesWhere({
		port: port !== undefined,
		bind: bind !== undefined,
		localPort: localPort !== undefined,
		urlOnly: urlOnly === true,
	});
	if (forwardOnly.length > 0) {
		return errorResult(`open ${forwardOnly.join(", ")} only apply when forwarding (target, or host with url or port).`);
	}
	const operand = url ?? path;
	if (operand === undefined) {
		return errorResult(
			"open requires target (a tracked pane), url or path (opened on the Rex client), or host with url or port (forwarded).",
		);
	}

	const opened = await deps.rex.openTarget([operand], signal);
	if (signal?.aborted) return aborted("open");
	if (!opened.ok) {
		if (opened.unsupported) {
			return errorResult(
				"Your Rex CLI does not support `rex open` yet; upgrade Rex CLI to >= 0.1.0-preview.27. To reach a TCP port in the meantime, use rex_remote forward (start with host and port, or url).",
			);
		}
		return errorResult(`Failed to open ${clean(operand)}: ${clean(opened.error, MAX_ERROR_CHARS)}`);
	}
	return okResult(`Asked the Rex client to open ${clean(operand)}.`, { action: "open", mode: "client", target: operand });
}

function formatServerForward(fwd: RexServerForwardInfo, managedId: string | undefined): string {
	const parts = [`- ${clean(fwd.id, 80)} [${clean(fwd.state, 40) || "unknown"}]`];
	if (fwd.direction) parts.push(clean(fwd.direction, 40));
	if (fwd.listen || fwd.target) parts.push(`${clean(fwd.listen ?? "-", 80)} -> ${clean(fwd.target ?? "-", 80)}`);
	const meta: string[] = [];
	if (fwd.sessionId) meta.push(`session: ${clean(fwd.sessionId, 80)}`);
	if (managedId) meta.push(`managed as ${managedId}`);
	if (meta.length > 0) parts.push(`(${meta.join(", ")})`);
	return parts.join(" ");
}

/** Where `host` and `session` point, for messages: a host (or the local server) and a session (or its default or all of them). */
function describeScope(host: string | undefined, session: string | undefined, sessionDefault: string): string {
	return `${host !== undefined ? clean(host, 64) : "the local server"}, ${session !== undefined ? `session ${clean(session, 80)}` : sessionDefault}`;
}

/** Whether a managed forward lives in `session`: named by the server's session ID or by the label its start used. */
function inSession(fwd: ManagedForward, session: string): boolean {
	return fwd.sessionId === session || fwd.sessionLabel === session;
}

/** Whether a managed forward runs on `host` (undefined: the local server) and, when given, in `session`. */
function onServer(fwd: ManagedForward, host: string | undefined, session: string | undefined): boolean {
	return sameRexHost(fwd.host, host) && (session === undefined || inSession(fwd, session));
}

async function forwardStart(raw: Raw, deps: RexRemoteToolDeps, signal?: AbortSignal): Promise<RexRemoteToolResult> {
	const args = readAll({
		host: readHost(raw, "forward"),
		session: readSession(raw, "forward"),
		target: readText(raw, "target", "forward", MAX_TARGET_CHARS),
		local: readSpecs(raw, "local", "forward"),
		remote: readSpecs(raw, "remote", "forward"),
		url: readHttpUrl(raw, "forward"),
		port: readInteger(raw, "port", "forward", 1, 65535),
		bind: readToken(raw, "bind", "forward", MAX_TOKEN_CHARS),
		urlOnly: readBoolean(raw, "urlOnly", "forward"),
	});
	if (!args.ok) return args.result;
	const { host, session, target, local, remote, url, port, bind, urlOnly } = args.value;
	const base = { action: "forward", op: "start" };

	if (local !== undefined || remote !== undefined) {
		const clashing = namesWhere({
			target: target !== undefined,
			url: url !== undefined,
			port: port !== undefined,
			bind: bind !== undefined,
			urlOnly: urlOnly === true,
		});
		if (clashing.length > 0) {
			return errorResult(`forward start local/remote (a tunnel) cannot be combined with ${clashing.join(", ")}.`);
		}
		const started = await deps.forwards.startTunnel(
			{
				...(host !== undefined ? { host } : {}),
				...(session !== undefined ? { sessionId: session } : {}),
				...(local !== undefined ? { local } : {}),
				...(remote !== undefined ? { remote } : {}),
			},
			signal,
		);
		return reportStarted(base, started);
	}

	if (target !== undefined) {
		const clashing = namesWhere({ url: url !== undefined, host: host !== undefined, session: session !== undefined });
		if (clashing.length > 0) {
			return errorResult(
				`forward start target cannot be combined with ${clashing.join(", ")}; a tracked pane already knows where it runs.`,
			);
		}
		return forwardTrackedPane(deps, base, { target, port, bind, localPort: undefined, urlOnly }, signal);
	}
	if (url !== undefined && port !== undefined) return errorResult("forward start accepts either url or port, not both.");
	if (url === undefined && port === undefined) {
		return errorResult(
			"forward start requires local or remote (a tunnel), or target, url, or port (an open forward).",
		);
	}
	const started = await deps.forwards.startOpen(
		{
			...(host !== undefined ? { host } : {}),
			...(session !== undefined ? { sessionId: session } : {}),
			target: url ?? `127.0.0.1:${port}`,
			...(bind !== undefined ? { bind } : {}),
			...(urlOnly === true ? { urlOnly: true } : {}),
		},
		signal,
	);
	return reportStarted(base, started, { urlOnly });
}

async function forwardList(raw: Raw, deps: RexRemoteToolDeps, signal?: AbortSignal): Promise<RexRemoteToolResult> {
	const args = readAll({ host: readHost(raw, "forward"), session: readSession(raw, "forward") });
	if (!args.ok) return args.result;
	const { host, session } = args.value;

	// With a host or a session given, the managed forwards shown are those the server query below covers.
	const managed = deps.forwards
		.list()
		.filter((fwd) => (host === undefined && session === undefined) || onServer(fwd, host, session));
	const queried = await deps.rex.listForwards(
		{
			...(host !== undefined ? { server: host } : {}),
			...(session !== undefined ? { sessionId: session } : {}),
			all: session === undefined,
		},
		signal,
	);
	if (signal?.aborted) return aborted("forward list");

	const lines: string[] = [];
	if (managed.length > 0) {
		lines.push(`Managed forwards (${managed.length}):`);
		for (const fwd of managed) lines.push(formatManagedForwardSummary(fwd, "- "));
	} else {
		lines.push("No managed forwards.");
	}
	const scope = describeScope(host, session, "all sessions");
	let server: readonly RexServerForwardInfo[] = [];
	if (queried.ok) {
		server = queried.forwards;
		// A server forward ID is only unique within its server, so only this host's managed forwards can own the IDs listed.
		const managedByServerId = new Map(
			managed.flatMap((fwd) =>
				sameRexHost(fwd.host, host) ? fwd.serverForwardIds.map((serverId) => [serverId, fwd.id] as const) : [],
			),
		);
		if (server.length > 0) {
			lines.push(`Server forwards on ${scope} (${server.length}):`);
			for (const fwd of server) lines.push(formatServerForward(fwd, managedByServerId.get(fwd.id)));
		} else {
			lines.push(`No forwards on ${scope}.`);
		}
	} else {
		lines.push(`warning: could not list server forwards: ${clean(queried.error, MAX_ERROR_CHARS)}`);
	}
	return okResult(lines.join("\n"), {
		action: "forward",
		op: "list",
		managed: [...managed],
		server: [...server],
		...(queried.ok ? {} : { serverError: queried.error }),
	});
}

/** Closes one managed forward by its own ID: a server forward ID could just as well name another host's forward. */
async function closeManagedForward(
	deps: Pick<RexRemoteToolDeps, "forwards">,
	fwd: ManagedForward,
	base: Record<string, unknown>,
	signal: AbortSignal | undefined,
): Promise<RexRemoteToolResult> {
	const closed = await deps.forwards.close(fwd.id, signal);
	if (!closed.ok) return errorResult(`Failed to close managed forward ${fwd.id}: ${clean(closed.error, MAX_ERROR_CHARS)}`);
	const lines = [`Closed managed forward ${formatManagedForwardSummary(closed.closed)}.`];
	if (closed.warning) lines.push(`warning: ${clean(closed.warning, MAX_ERROR_CHARS)}`);
	return okResult(lines.join("\n"), { ...base, forwardId: closed.closed.id, managed: true });
}

async function forwardClose(raw: Raw, deps: RexRemoteToolDeps, signal?: AbortSignal): Promise<RexRemoteToolResult> {
	const args = readAll({
		host: readHost(raw, "forward"),
		session: readSession(raw, "forward"),
		forwardId: readForwardId(raw),
		all: readBoolean(raw, "all", "forward"),
		orphaned: readBoolean(raw, "orphaned", "forward"),
	});
	if (!args.ok) return args.result;
	const { host, session, forwardId } = args.value;
	const all = args.value.all === true;
	const orphaned = args.value.orphaned === true;
	const base = { action: "forward", op: "close" };

	const selectors = namesWhere({ forwardId: forwardId !== undefined, all, orphaned });
	if (selectors.length === 0) return errorResult("forward close requires forwardId, all: true, or orphaned: true.");
	if (selectors.length > 1) return errorResult("forward close accepts only one of forwardId, all, or orphaned.");
	const serverScope = {
		...(host !== undefined ? { server: host } : {}),
		...(session !== undefined ? { sessionId: session } : {}),
	};

	if (forwardId !== undefined) {
		const managed = deps.forwards.list();
		// A managed ID (fwd-N) names one forward wherever it runs, so a host or session given with it must agree.
		const byHandle = managed.find((fwd) => fwd.id === forwardId);
		if (byHandle) {
			if ((host !== undefined && !sameRexHost(byHandle.host, host)) || (session !== undefined && !inSession(byHandle, session))) {
				const requested = [
					...(host !== undefined ? [`host ${clean(host, 64)}`] : []),
					...(session !== undefined ? [`session ${clean(session, 80)}`] : []),
				].join(" and ");
				return errorResult(
					`Managed forward ${byHandle.id} is on ${describeScope(byHandle.host, byHandle.sessionId, "the default session")}, not the requested ${requested}; it was not closed. Omit host and session to close it by its ID.`,
				);
			}
			return closeManagedForward(deps, byHandle, base, signal);
		}
		// A server forward ID only means something on its own server (and in its session, when one is given):
		// a managed forward that shares the ID on another host or session is not the forward named.
		const byServerId = managed.find((fwd) => fwd.serverForwardIds.includes(forwardId) && onServer(fwd, host, session));
		if (byServerId) return closeManagedForward(deps, byServerId, base, signal);

		const res = await deps.rex.closeForwards({ ...serverScope, ids: [forwardId] }, signal);
		if (signal?.aborted) return aborted("forward close");
		if (!res.ok) return errorResult(`Failed to close forward ${clean(forwardId, 80)}: ${clean(res.error, MAX_ERROR_CHARS)}`);
		return okResult(`Closed forward ${clean(forwardId, 80)} on ${describeScope(host, session, "its session")}.`, {
			...base,
			forwardId,
			managed: false,
		});
	}

	if (orphaned) {
		const res = await deps.rex.closeForwards({ ...serverScope, orphaned: true }, signal);
		if (signal?.aborted) return aborted("forward close");
		if (!res.ok) return errorResult(`Failed to close orphaned forwards: ${clean(res.error, MAX_ERROR_CHARS)}`);
		return okResult(`Closed orphaned forwards on ${describeScope(host, session, "the default session")}.`, {
			...base,
			orphaned: true,
		});
	}

	if (host === undefined && session === undefined) {
		const closed = await deps.forwards.closeAll(signal);
		if (signal?.aborted) return aborted("forward close");
		const lines = [
			closed.closedCount > 0
				? `Closed ${closed.closedCount} managed forward${closed.closedCount === 1 ? "" : "s"}.`
				: "No managed forwards to close.",
		];
		for (const warning of closed.warnings) lines.push(`warning: ${clean(warning, MAX_ERROR_CHARS)}`);
		return okResult(lines.join("\n"), { ...base, all: true, closedManaged: closed.closedCount });
	}

	// An explicit scope also sweeps the server's own forwards there, so its managed forwards go first.
	const inScope = deps.forwards.list().filter((fwd) => onServer(fwd, host, session));
	const results = await Promise.all(inScope.map((fwd) => deps.forwards.close(fwd.id, signal)));
	const warnings = results.flatMap((res, index) =>
		res.ok
			? res.warning
				? [`${inScope[index]?.id}: ${res.warning}`]
				: []
			: [`${inScope[index]?.id}: ${res.error}`],
	);
	const closedManaged = results.filter((res) => res.ok).length;
	const swept = await deps.rex.closeForwards({ ...serverScope, all: true }, signal);
	if (signal?.aborted) return aborted("forward close");
	const scope = describeScope(host, session, "the default session");
	if (!swept.ok) {
		return errorResult(
			`Closed ${closedManaged} managed forward${closedManaged === 1 ? "" : "s"}, but closing every forward on ${scope} failed: ${clean(swept.error, MAX_ERROR_CHARS)}`,
		);
	}
	const lines = [
		`Closed every forward on ${scope} (${closedManaged} managed here, plus the server's own).`,
		...warnings.map((warning) => `warning: ${clean(warning, MAX_ERROR_CHARS)}`),
	];
	return okResult(lines.join("\n"), { ...base, all: true, closedManaged, serverClosed: true });
}

async function handleForward(raw: Raw, deps: RexRemoteToolDeps, signal?: AbortSignal): Promise<RexRemoteToolResult> {
	const { op } = raw;
	if (typeof op !== "string" || !VALID_FORWARD_OPS.has(op)) {
		return errorResult('forward requires op: "start", "list", or "close".');
	}
	const misplaced = misplacedParams(raw, `forward ${op}`);
	if (misplaced) return misplaced;
	switch (op) {
		case "start":
			return forwardStart(raw, deps, signal);
		case "list":
			return forwardList(raw, deps, signal);
		default:
			return forwardClose(raw, deps, signal);
	}
}

export function createRexRemoteTool(deps: RexRemoteToolDeps): RexRemoteToolDefinition {
	return {
		name: "rex_remote",
		label: "Rex Remote",
		description:
			"Work across Rex hosts and the Rex client. hosts: list configured Rex hosts (check: true tests reachability). open: open a url or path on the Rex client, or forward a tracked pane's listening port (target) or a host's url or port (host with url/port) to a local URL and open it. forward: start (a -L/-R tunnel, or an open-style forward of a pane, url, or port), list, or close session-managed TCP port forwards; managed forwards run until closed. cp: copy files or directories between this machine and a host with rex cp.",
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: [...REX_REMOTE_ACTIONS],
					description: "Operation to perform.",
				},
				check: {
					type: "boolean",
					description: "For hosts: also test whether each host is reachable (default false).",
				},
				host: {
					type: "string",
					description:
						"A Rex host label (from hosts) or server address. For hosts: show only that host. For open (with url or port), forward, and cp: the host the operation runs on. Omit for the local server.",
				},
				session: {
					type: "string",
					description:
						"For forward and cp: the Rex session ID or label on host (or on the local server) that keeps the forward or copy. Default: the host's default session; forward list shows every session unless set.",
				},
				target: {
					type: "string",
					description:
						"For open and forward start: a tracked pane (block ID, short ID, or label) whose listening port is forwarded. Its host and session are used; do not pass host.",
				},
				url: {
					type: "string",
					description:
						"For open: an http(s) URL to open on the Rex client (needs Rex CLI >= 0.1.0-preview.27), or with host an http(s) URL to forward as the host sees it. For forward start: the http(s) URL to forward. Other schemes (file:, smb:, vscode:, javascript:) are refused.",
				},
				path: {
					type: "string",
					description:
						"For open: a file path (not a URI) to open on the Rex client (needs Rex CLI >= 0.1.0-preview.27). Not with host.",
				},
				port: {
					type: "number",
					description:
						"For open and forward start: a TCP port (1-65535) on host's localhost to forward, or with target the pane's listening port to pick (default: its first listening port).",
				},
				bind: {
					type: "string",
					description: "For forwards that open a URL: address the forward listens on (default 127.0.0.1; * for every interface).",
				},
				localPort: {
					type: "number",
					description: "For open with target or host: port the forward listens on (0-65535; 0 or omitted lets Rex pick a free one).",
				},
				urlOnly: {
					type: "boolean",
					description: "For forwards that open a URL: only print the local URL instead of opening it (default false).",
				},
				op: {
					type: "string",
					enum: [...FORWARD_OPS],
					description: "For forward: start, list, or close.",
				},
				local: {
					anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
					description:
						"For forward start: a -L tunnel [bind:]port:host:hostport that listens on this machine and connects from the server, or a list of them for several tunnels in one forward. Not with target, url, or port.",
				},
				remote: {
					anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
					description:
						"For forward start: a -R tunnel [bind:]port:host:hostport that listens on the server and connects from this machine, or a list of them for several tunnels in one forward. Not with target, url, or port.",
				},
				forwardId: {
					type: "string",
					description:
						"For forward close: a managed forward ID (fwd-1) or a server forward ID from forward list. host and session scope a server forward ID.",
				},
				all: {
					type: "boolean",
					description:
						"For forward close: without host or session, close every managed forward; with them, also close every forward in that session on the server.",
				},
				orphaned: {
					type: "boolean",
					description: "For forward close: close the server's orphaned forwards in that host and session.",
				},
				direction: {
					type: "string",
					enum: [...COPY_DIRECTIONS],
					description: "For cp: to-host copies source (here) to destination (on host); from-host copies source (on host) to destination (here).",
				},
				source: {
					type: "string",
					description: "For cp: the path to copy from. On the host it is relative to the home directory unless absolute; ~ works.",
				},
				destination: {
					type: "string",
					description: "For cp: the path to copy to. If it is a directory the source goes inside it.",
				},
				recursive: {
					type: "boolean",
					description: "For cp: copy directories and everything in them (default false).",
				},
			},
			required: ["action"],
		},

		renderCall(args, options, theme) {
			return renderRexRemoteCall(args, options, theme);
		},

		renderResult(result, options, theme, args) {
			return renderRexRemoteResult(result, options, theme, args);
		},

		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) return errorResult("rex_remote operation aborted.");
			const raw = asRecord(params);
			if (!raw) return errorResult("rex_remote requires an object parameter payload.");
			switch (raw.action) {
				case "hosts":
					return handleHosts(raw, deps, signal);
				case "open":
					return handleOpen(raw, deps, signal);
				case "forward":
					return handleForward(raw, deps, signal);
				case "cp":
					return handleCp(raw, deps, signal);
				default:
					return errorResult(
						`Unknown rex_remote action "${clean(String(raw.action), 40)}". Expected hosts, open, forward, or cp.`,
					);
			}
		},
	};
}
