// The only module that touches the environment and the network.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import {
	alias,
	compile,
	exactSince,
	hourKey,
	isFailure,
	splitRange,
	toSectionResults,
	warningsFor,
	type Failure,
	type GraphQLRequest,
	type Query,
	type Report,
	type Row,
	type Section,
} from "./query.ts";

export type Env = Readonly<Record<string, string | undefined>>;
export type Config = { token: string; accountTag: string };

const ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
const TIMEOUT_MS = 30_000;
const TOKEN = "CLOUDFLARE_API_TOKEN";
const ACCOUNT = "CLOUDFLARE_ACCOUNT_ID";
// REST error codes for a missing or malformed header (HTTP 400), no access, and a token Cloudflare does not know (HTTP 401).
const AUTH_ERROR_CODES = new Set([9106, 9109, 10000]);

export function envFilePath(env: Env): string {
	return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "flarestat", ".env");
}

// A variable in the environment wins. The file fills only the variables that are missing.
export function loadConfig(env: Env): Config | Failure {
	const file = envFilePath(env);
	let merged: Env = env;
	if ((!env[TOKEN] || !env[ACCOUNT]) && existsSync(file)) {
		const fromFile = parseEnv(readFileSync(file, "utf8"));
		merged = { ...env, [TOKEN]: env[TOKEN] || fromFile[TOKEN], [ACCOUNT]: env[ACCOUNT] || fromFile[ACCOUNT] };
	}
	const token = merged[TOKEN];
	const accountTag = merged[ACCOUNT];
	if (!token) return missing(TOKEN, file);
	if (!accountTag) return missing(ACCOUNT, file);
	return { token, accountTag };
}

function missing(name: string, file: string): Failure {
	return { code: "auth", message: `${name} is not set.`, hint: `Set it in the environment or in ${file}.` };
}

// One request per chunk, in sequence, then one merged report.
export async function run(query: Query, config: Config, fetchImpl: typeof fetch = fetch): Promise<Report | Failure> {
	const chunks = splitRange(query.range);
	const results: Row[][][] = [];
	for (const chunk of chunks) {
		const rows = await send(
			compile(query, chunk, config.accountTag, chunks.length > 1),
			query.sections,
			config.token,
			fetchImpl,
		);
		if (isFailure(rows)) return rows;
		results.push(rows);
	}
	const sections = toSectionResults(query.sections, results);
	return { query, sections, warnings: warningsFor(sections, results), exactSince: exactSince(chunks, results) };
}

async function send(
	request: GraphQLRequest,
	sections: Section[],
	token: string,
	fetchImpl: typeof fetch,
): Promise<Row[][] | Failure> {
	let status: number;
	let text: string;
	try {
		const response = await fetchImpl(ENDPOINT, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify(request),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		status = response.status;
		text = await response.text();
	} catch (error) {
		return { code: "network", message: `Could not reach the Cloudflare API: ${describe(error)}.` };
	}
	if (status === 401 || status === 403) return tokenRejected(status);
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return { code: "api", message: `Cloudflare answered HTTP ${status} with a body that is not JSON.` };
	}
	return parseBody(status, body, sections);
}

function parseBody(status: number, body: unknown, sections: Section[]): Row[][] | Failure {
	const errors = field(body, "errors");
	if (Array.isArray(errors) && errors.length > 0) {
		const first: unknown = errors[0];
		const message = String(field(first, "message") ?? "unknown error");
		const code = field(field(first, "extensions"), "code") ?? field(first, "code");
		if (typeof code === "number" && AUTH_ERROR_CODES.has(code)) return tokenRejected(status);
		if (code === "authz") {
			return {
				code: "auth",
				message: `Cloudflare refused access to the account in ${ACCOUNT}: ${message}`,
				hint: `Check ${ACCOUNT} and that the token has Account Analytics: Read on that account.`,
			};
		}
		if (code === "quota") {
			return {
				code: "range_unreachable",
				message: "Cloudflare refused the range. It keeps 184 days and answers at most 93 days per request.",
				hint: "Use a range that starts within the last 184 days.",
			};
		}
		return {
			code: "api",
			message: `Cloudflare API error${code === undefined ? "" : ` ${String(code)}`} (HTTP ${status}): ${message}`,
		};
	}
	const account: unknown = arrayAt(field(field(field(body, "data"), "viewer"), "accounts"), 0);
	const rows: Row[][] = [];
	for (const [i, section] of sections.entries()) {
		const raw = field(account, alias(i));
		if (!Array.isArray(raw)) return unknownShape(status);
		const parsed = raw.map((item) => parseRow(item, section.groupBy));
		if (parsed.some((row) => row === undefined)) return unknownShape(status);
		rows.push(parsed as Row[]);
	}
	return rows;
}

function parseRow(raw: unknown, groupBy: Section["groupBy"]): Row | undefined {
	const views = field(raw, "count");
	const visits = field(field(raw, "sum"), "visits");
	const sampleInterval = field(field(raw, "avg"), "sampleInterval");
	if (typeof views !== "number" || typeof visits !== "number" || typeof sampleInterval !== "number") return undefined;
	if (groupBy === null) return { key: null, views, visits, sampleInterval };
	const key = field(field(raw, "dimensions"), "key");
	if (typeof key !== "string") return undefined;
	if (groupBy === "hour") {
		// A chunk can end partway through an hour. Give both halves the same key before merging.
		const time = Date.parse(key);
		if (!Number.isFinite(time)) return undefined;
		return { key: hourKey(time), views, visits, sampleInterval };
	}
	return { key, views, visits, sampleInterval };
}

function tokenRejected(status: number): Failure {
	return {
		code: "auth",
		message: `Cloudflare rejected the token in ${TOKEN} (HTTP ${status}).`,
		hint: "The token needs the Account Analytics: Read permission.",
	};
}

function unknownShape(status: number): Failure {
	return { code: "api", message: `Cloudflare answered HTTP ${status} with a shape this tool does not know.` };
}

function field(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function arrayAt(value: unknown, index: number): unknown {
	return Array.isArray(value) ? value[index] : undefined;
}

function describe(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const cause = field(error, "cause");
	const detail = field(cause, "code") ?? field(cause, "message");
	return detail === undefined ? error.message : `${error.message} (${String(detail)})`;
}
