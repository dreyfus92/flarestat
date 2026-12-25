// Pure query model: the types every command shares, range parsing, and the GraphQL document.
// Nothing here touches the environment, the clock, or the network.

export const DIMENSIONS = {
	date: "date",
	hour: "datetimeHour",
	path: "requestPath",
	referrer: "refererHost",
	country: "countryName",
	host: "requestHost",
	device: "deviceType",
	browser: "userAgentBrowser",
} as const;
export type Dimension = keyof typeof DIMENSIONS;

export const hourKey = (time: number) => new Date(time).toISOString().replace(".000Z", "Z");
const isTimeDimension = (dimension: Dimension | null) => dimension === "date" || dimension === "hour";

export const MAX_CHUNK_DAYS = 93;
export const MAX_AGE_DAYS = 184;
// With more than one chunk, a grouped section asks for every row so the merge can rank across chunks.
export const ALL_ROWS = 10_000;
export const DEFAULT_DAYS = 7;
// Cloudflare answers exactly when a request starts within about the last 8 days, and samples the whole request when it
// starts earlier. Midnight UTC 7 days ago is at most 8 days old, and it cuts no day in half.
const RECENT_DAYS = 7;
const EXACT_DAYS = 8;
const DAY_MS = 86_400_000;

// Half-open [from, to) in UTC. Only parseRange returns a Range. Only splitRange returns a Chunk.
export type Range = { readonly from: Date; readonly to: Date; readonly recentFrom: Date } & {
	readonly __brand: "Range";
};
export type Chunk = { readonly from: Date; readonly to: Date } & { readonly __brand: "Chunk" };

export type Section = { name: string; groupBy: Dimension | null; limit: number };
export type Query = {
	range: Range;
	site: string | null; // a host and its subdomains
	path: string | null; // exact requestPath
	bots: boolean; // false adds bot: 0
	sections: Section[];
};

export type Row = { key: string | null; views: number; visits: number; sampleInterval: number | null };
// An hour, day or week with no rows in a sample. It may have had traffic, so it is never 0.
export type UnknownRow = { key: string; views: null; visits: null; sampleInterval: null };
export type Sampling = "exact" | "sampled" | "none";
export type SectionResult = { name: string; groupBy: Dimension | null; sampling: Sampling; rows: (Row | UnknownRow)[] };
export type Warning = { code: "sampled" | "coarse_sample" | "no_rows"; message: string };
// Missing hours and days from exactSince on had no traffic. Null when the newest chunk is sampled.
export type Report = { query: Query; sections: SectionResult[]; warnings: Warning[]; exactSince: Date | null };

export type Failure = {
	code: "usage" | "auth" | "range_unreachable" | "api" | "network";
	message: string;
	hint?: string;
};

export function isFailure(value: object): value is Failure {
	return "code" in value;
}

export type RangeInput = { days?: number | undefined; from?: string | undefined; to?: string | undefined };

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

// A date-only --to includes that whole UTC day, so it ends at the next midnight.
function parseInstant(text: string, flag: "--from" | "--to"): Date | Failure {
	if (DATE_ONLY.test(text)) {
		const day = new Date(`${text}T00:00:00.000Z`);
		if (!Number.isNaN(day.getTime()) && day.toISOString().startsWith(text)) {
			return flag === "--to" ? new Date(day.getTime() + DAY_MS) : day;
		}
	} else if (INSTANT.test(text)) {
		const instant = new Date(text);
		if (!Number.isNaN(instant.getTime())) return instant;
	}
	return {
		code: "usage",
		message: `${flag}: "${text}" is not a date.`,
		hint: "Use YYYY-MM-DD or an ISO instant with an offset, such as 2026-09-21T07:00:00Z.",
	};
}

export function parseRange(input: RangeInput, now: Date): Range | Failure {
	if (input.days !== undefined && (input.from !== undefined || input.to !== undefined)) {
		return { code: "usage", message: "--days cannot be combined with --from or --to." };
	}
	const requestedTo = input.to === undefined ? now : parseInstant(input.to, "--to");
	if (isFailure(requestedTo)) return requestedTo;
	const from =
		input.from === undefined
			? new Date(requestedTo.getTime() - (input.days ?? DEFAULT_DAYS) * DAY_MS)
			: parseInstant(input.from, "--from");
	if (isFailure(from)) return from;
	const to = new Date(Math.min(requestedTo.getTime(), now.getTime()));
	if (from.getTime() >= to.getTime()) {
		return { code: "usage", message: `The range ends before it starts: ${from.toISOString()} to ${to.toISOString()}.` };
	}
	const earliest = new Date(now.getTime() - MAX_AGE_DAYS * DAY_MS);
	if (from.getTime() < earliest.getTime()) {
		const firstFullDay = new Date(Math.ceil(earliest.getTime() / DAY_MS) * DAY_MS);
		return {
			code: "range_unreachable",
			message: `Cloudflare keeps ${MAX_AGE_DAYS} days. The earliest reachable instant is ${earliest.toISOString()}.`,
			hint: `Use a --from on or after ${firstFullDay.toISOString().slice(0, 10)}.`,
		};
	}
	const midnight = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
	// A range inside the exact window is one request, which is exact as it is.
	const inside = from.getTime() >= now.getTime() - EXACT_DAYS * DAY_MS;
	const recentFrom = inside ? from : new Date(midnight - RECENT_DAYS * DAY_MS);
	return { from, to, recentFrom } as Range;
}

// Consecutive chunks of at most MAX_CHUNK_DAYS that cover the range with no gap and no overlap. The recent days get a
// chunk of their own, so an older start does not turn them into estimates.
export function splitRange(range: Range): Chunk[] {
	const chunks: Chunk[] = [];
	const recent = range.recentFrom.getTime();
	const end = range.to.getTime();
	let from = range.from.getTime();
	while (from < end) {
		const limit = from + MAX_CHUNK_DAYS * DAY_MS;
		let to = Math.min(end, from < recent ? recent : Infinity);
		// Split only at UTC midnight so one day's rows cannot mix sampled and exact chunks.
		if (to > limit) to = Math.floor(limit / DAY_MS) * DAY_MS;
		chunks.push({ from: new Date(from), to: new Date(to) } as Chunk);
		from = to;
	}
	return chunks;
}

type Filter = {
	datetime_geq: string;
	datetime_lt: string;
	bot?: 0;
	requestPath?: string;
	OR?: [{ requestHost: string }, { requestHost_like: string }];
};
export type GraphQLRequest = { query: string; variables: { accountTag: string; filter: Filter } };

// The response key that holds section i.
export const alias = (i: number) => `s${i}`;

// User text travels only in variables. The document holds dimension names from DIMENSIONS and integers.
export function compile(query: Query, chunk: Chunk, accountTag: string, allRows = false): GraphQLRequest {
	const selections = query.sections.map((section, i) => {
		const limit = allRows && section.groupBy !== null ? ALL_ROWS : section.limit;
		if (section.groupBy === null) {
			return `${alias(i)}: rumPageloadEventsAdaptiveGroups(limit: ${limit}, filter: $filter) { count sum { visits } avg { sampleInterval } }`;
		}
		const order = isTimeDimension(section.groupBy) ? `${DIMENSIONS[section.groupBy]}_ASC` : "count_DESC";
		return (
			`${alias(i)}: rumPageloadEventsAdaptiveGroups(limit: ${limit}, filter: $filter, orderBy: [${order}]) ` +
			`{ count sum { visits } avg { sampleInterval } dimensions { key: ${DIMENSIONS[section.groupBy]} } }`
		);
	});
	const filter: Filter = { datetime_geq: chunk.from.toISOString(), datetime_lt: chunk.to.toISOString() };
	if (!query.bots) filter.bot = 0;
	if (query.path !== null) filter.requestPath = query.path;
	if (query.site !== null) filter.OR = [{ requestHost: query.site }, { requestHost_like: `%.${query.site}` }];
	return {
		query:
			`query ($accountTag: String!, $filter: AccountRumPageloadEventsAdaptiveGroupsFilter_InputObject) ` +
			`{ viewer { accounts(filter: { accountTag: $accountTag }) { ${selections.join(" ")} } } }`,
		variables: { accountTag, filter },
	};
}

// Sums views and visits by key across chunks. The interval is total views over the sum of views / interval,
// the number of recorded events, so it matches what one query over the whole range reports.
export function mergeChunks(results: Row[][][], sections: Section[]): Row[][] {
	if (results.length === 1) return results[0]!;
	return sections.map((section, i) => {
		const byKey = new Map<string | null, { views: number; visits: number; recorded: number }>();
		for (const row of results.flatMap((chunk) => chunk[i] ?? [])) {
			const sum = byKey.get(row.key) ?? { views: 0, visits: 0, recorded: 0 };
			sum.views += row.views;
			sum.visits += row.visits;
			sum.recorded += row.views / (row.sampleInterval ?? 1);
			byKey.set(row.key, sum);
		}
		const rows: Row[] = [...byKey].map(([key, sum]) => ({
			key,
			views: sum.views,
			visits: sum.visits,
			sampleInterval: sum.recorded === 0 ? 1 : sum.views / sum.recorded,
		}));
		rows.sort(
			isTimeDimension(section.groupBy)
				? (a, b) => String(a.key).localeCompare(String(b.key))
				: (a, b) => b.views - a.views || String(a.key).localeCompare(String(b.key)),
		);
		return rows.slice(0, section.limit);
	});
}

function samplingOf(rows: Row[]): Sampling {
	if (rows.length === 0) return "none";
	return rows.every((row) => row.sampleInterval === 1) ? "exact" : "sampled";
}

// A chunk with no rows is unknown, so a section is exact only when every chunk answered.
export function toSectionResults(sections: Section[], results: Row[][][]): SectionResult[] {
	const merged = mergeChunks(results, sections);
	return sections.map((section, i) => {
		const rows = merged[i] ?? [];
		const missing = rows.length > 0 && results.some((chunk) => (chunk[i] ?? []).length === 0);
		return { name: section.name, groupBy: section.groupBy, sampling: missing ? "sampled" : samplingOf(rows), rows };
	});
}

// The start of the newest chunks that answered exactly.
export function exactSince(chunks: Chunk[], results: Row[][][]): Date | null {
	const sampled = results.findLastIndex((chunk) => samplingOf(chunk.flat()) !== "exact");
	return chunks[sampled + 1]?.from ?? null;
}

const COARSE_INTERVAL = 100;

// The coarsest interval comes from the chunks, because merging with exact days averages it away.
export function warningsFor(results: SectionResult[], chunks: Row[][][]): Warning[] {
	const warnings: Warning[] = [];
	if (results.some((result) => result.sampling === "sampled")) {
		warnings.push({ code: "sampled", message: "Numbers are estimates from a sample of recorded page views." });
	}
	const coarsest = Math.max(0, ...chunks.flat(2).map((row) => row.sampleInterval ?? 0));
	if (coarsest >= COARSE_INTERVAL) {
		warnings.push({
			code: "coarse_sample",
			message: `Some numbers come from a coarse sample, about 1 in ${Math.round(coarsest)} page views recorded, and can be far off. Retry in a few minutes.`,
		});
	}
	if (results.some((result) => result.groupBy === null && result.rows.length === 0)) {
		warnings.push({
			code: "no_rows",
			message:
				"The API returned no rows. This is not proof of zero traffic: a coarse sample can return nothing " +
				"for a range that has traffic. Retry in a few minutes before reporting zero.",
		});
	}
	return warnings;
}
