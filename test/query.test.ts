import assert from "node:assert/strict";
import { test } from "node:test";
import { run, type Config } from "../src/cloudflare.ts";
import { isFailure, parseRange, type Failure, type Range, type Report, type Section } from "../src/query.ts";
import { byPeriod } from "../src/report.ts";

const NOW = new Date("2026-12-12T10:00:00.000Z");

function instants(result: Range | Failure): [string, string] {
	if (isFailure(result)) assert.fail(`expected a range, got ${JSON.stringify(result)}`);
	return [result.from.toISOString(), result.to.toISOString()];
}

function code(result: Range | Failure): string {
	if (!isFailure(result)) assert.fail("expected a failure, got a range");
	return result.code;
}

test("no input means the 7 days that end now", () => {
	assert.deepEqual(instants(parseRange({}, NOW)), ["2026-12-05T10:00:00.000Z", "2026-12-12T10:00:00.000Z"]);
});

test("--days N starts N times 24 hours before now", () => {
	assert.deepEqual(instants(parseRange({ days: 3 }, NOW)), ["2026-12-09T10:00:00.000Z", "2026-12-12T10:00:00.000Z"]);
});

test("a date-only --to includes that whole UTC day", () => {
	assert.deepEqual(instants(parseRange({ from: "2026-09-21", to: "2026-09-22" }, NOW)), [
		"2026-09-21T00:00:00.000Z",
		"2026-09-23T00:00:00.000Z",
	]);
});

test("instants with an offset are kept as instants", () => {
	assert.deepEqual(instants(parseRange({ from: "2026-12-05T07:00:00Z", to: "2026-12-11T23:00:00-08:00" }, NOW)), [
		"2026-12-05T07:00:00.000Z",
		"2026-12-12T07:00:00.000Z",
	]);
});

test("--from without --to ends now", () => {
	assert.deepEqual(instants(parseRange({ from: "2026-12-10" }, NOW)), [
		"2026-12-10T00:00:00.000Z",
		"2026-12-12T10:00:00.000Z",
	]);
});

test("--days with --from or --to is a usage failure", () => {
	assert.equal(code(parseRange({ days: 3, from: "2026-09-21" }, NOW)), "usage");
	assert.equal(code(parseRange({ days: 3, to: "2026-09-21" }, NOW)), "usage");
});

test("a bad date, an instant without an offset, and an impossible day are usage failures", () => {
	assert.equal(code(parseRange({ from: "yesterday" }, NOW)), "usage");
	assert.equal(code(parseRange({ from: "2026-09-21T00:00:00" }, NOW)), "usage");
	assert.equal(code(parseRange({ from: "2026-02-30" }, NOW)), "usage");
});

test("a range that ends before it starts is a usage failure", () => {
	assert.equal(code(parseRange({ from: "2026-09-22", to: "2026-09-20" }, NOW)), "usage");
	assert.equal(code(parseRange({ from: "2026-09-21T00:00:00Z", to: "2026-09-21T00:00:00Z" }, NOW)), "usage");
});

const DAY_MS = 86_400_000;
const CONFIG: Config = { token: "test-token", accountTag: "account-tag-under-test" };
const TOTALS: Section = { name: "totals", groupBy: null, limit: 1 };

type Call = { filter: { datetime_geq: string; datetime_lt: string }; query: string };

// A stand-in for Cloudflare that records each request and answers request n with answers[n],
// one list of rows per aliased selection, in order.
function fake(answers: unknown[][][] | ((call: Call) => unknown[][]) = []) {
	const calls: Call[] = [];
	const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body));
		const call = { filter: body.variables.filter, query: body.query };
		calls.push(call);
		const aliases = [...body.query.matchAll(/(\w+): rumPageloadEventsAdaptiveGroups/g)].map(
			(m: RegExpMatchArray) => m[1]!,
		);
		const perSection = typeof answers === "function" ? answers(call) : (answers[calls.length - 1] ?? []);
		const account = Object.fromEntries(aliases.map((alias, i) => [alias, perSection[i] ?? []]));
		return Response.json({ data: { viewer: { accounts: [account] } }, errors: null });
	}) as typeof fetch;
	return { fetchImpl, calls };
}

function rangeOf(result: Range | Failure): Range {
	if (isFailure(result)) assert.fail(`expected a range, got ${JSON.stringify(result)}`);
	return result;
}

function report(result: Report | Failure): Report {
	if (isFailure(result)) assert.fail(`expected a report, got ${JSON.stringify(result)}`);
	return result;
}

const daysBefore = (days: number) => new Date(NOW.getTime() - days * DAY_MS).toISOString();
const row = (views: number, sampleInterval: number, key?: string) =>
	key === undefined
		? { count: views, sum: { visits: 0 }, avg: { sampleInterval } }
		: { count: views, sum: { visits: 0 }, avg: { sampleInterval }, dimensions: { key } };

for (const [days, requests] of [
	[8, 1],
	[9, 2],
	[100, 2],
	[101, 3],
	[184, 3],
] as const) {
	test(`a range of ${days} days sends ${requests} request(s) that cover it with no gap and no overlap`, async () => {
		const range = rangeOf(parseRange({ from: daysBefore(days) }, NOW));
		const { fetchImpl, calls } = fake();
		report(await run({ range, site: null, path: null, bots: false, sections: [TOTALS] }, CONFIG, fetchImpl));
		assert.equal(calls.length, requests);
		assert.equal(calls[0]!.filter.datetime_geq, daysBefore(days));
		assert.equal(calls.at(-1)!.filter.datetime_lt, NOW.toISOString());
		for (const [i, call] of calls.entries()) {
			const width = Date.parse(call.filter.datetime_lt) - Date.parse(call.filter.datetime_geq);
			assert.ok(width > 0 && width <= 93 * DAY_MS, `chunk ${i} is ${width / DAY_MS} days`);
			if (i > 0) {
				assert.equal(call.filter.datetime_geq, calls[i - 1]!.filter.datetime_lt);
				assert.match(call.filter.datetime_geq, /T00:00:00\.000Z$/);
			}
		}
	});
}

test("a start 185 days before now fails with range_unreachable before any request", () => {
	const { calls } = fake();
	const result = parseRange({ from: daysBefore(185) }, NOW);
	assert.equal(code(result), "range_unreachable");
	assert.match((result as Failure).message, /2026-06-11T10:00:00\.000Z/);
	assert.match((result as Failure).hint ?? "", /2026-06-12/);
	assert.equal(calls.length, 0);
});

for (const includeAfternoon of [false, true]) {
	test(`a day at the request boundary includes its early view (afternoon view: ${includeAfternoon})`, async () => {
		const range = rangeOf(parseRange({ days: 110 }, NOW));
		const day = daysBefore(17).slice(0, 10);
		const previousDay = daysBefore(18).slice(0, 10);
		const views = [`${day}T05:00:00.000Z`, ...(includeAfternoon ? [`${day}T15:00:00.000Z`] : [])];
		const sections: Section[] = [{ name: "views", groupBy: "date", limit: 184 }];
		const { fetchImpl, calls } = fake(({ filter }) => {
			// The oldest request is sampled and misses the target day's early view.
			if (filter.datetime_geq === range.from.toISOString()) return [[row(5, 5, previousDay)]];
			const count = views.filter((at) => at >= filter.datetime_geq && at < filter.datetime_lt).length;
			// Keep the later chunks exact, even when they have no views on the target day.
			const nextDay = new Date(Date.parse(filter.datetime_geq) + DAY_MS).toISOString().slice(0, 10);
			return [[row(1, 1, nextDay), ...(count > 0 ? [row(count, 1, day)] : [])]];
		});
		const result = report(await run({ range, site: null, path: null, bots: false, sections }, CONFIG, fetchImpl));
		const daily = byPeriod(result, "day").sections[0]!;
		assert.deepEqual(
			daily.rows.find((entry) => entry.key === day),
			{
				key: day,
				views: views.length,
				visits: 0,
				sampleInterval: 1,
			},
		);
		assert.equal(calls[0]!.filter.datetime_lt, `${day}T00:00:00.000Z`);
	});
}

test("an end one day after now sends datetime_lt equal to now", async () => {
	const tomorrow = new Date(NOW.getTime() + DAY_MS).toISOString();
	const range = rangeOf(parseRange({ from: "2026-12-10", to: tomorrow }, NOW));
	const { fetchImpl, calls } = fake();
	report(await run({ range, site: null, path: null, bots: false, sections: [TOTALS] }, CONFIG, fetchImpl));
	assert.equal(calls[0]!.filter.datetime_lt, NOW.toISOString());
});

test("two chunk answers of 1300 views at 12.745 and 210 at 10 merge to 1510 views at 12.276", async () => {
	const range = rangeOf(parseRange({ from: daysBefore(121) }, NOW));
	const { fetchImpl } = fake([[[row(1300, 12.745)]], [[row(210, 10)]]]);
	const result = report(
		await run({ range, site: null, path: null, bots: false, sections: [TOTALS] }, CONFIG, fetchImpl),
	);
	const totals = result.sections[0]!.rows;
	assert.equal(totals.length, 1);
	assert.equal(totals[0]!.views, 1510);
	assert.equal(totals[0]!.sampleInterval!.toFixed(3), "12.276");
	assert.equal(result.sections[0]!.sampling, "sampled");
});

test("a range that starts before the exact window asks for the days since midnight UTC 7 days ago on their own", async () => {
	const range = rangeOf(parseRange({ from: daysBefore(14) }, NOW));
	const { fetchImpl, calls } = fake();
	report(await run({ range, site: null, path: null, bots: false, sections: [TOTALS] }, CONFIG, fetchImpl));
	assert.equal(calls[1]!.filter.datetime_geq, "2026-12-05T00:00:00.000Z");
});

test("a range that ends before the recent days is one request", async () => {
	const range = rangeOf(parseRange({ from: "2026-11-01", to: "2026-11-30" }, NOW));
	const { fetchImpl, calls } = fake();
	report(await run({ range, site: null, path: null, bots: false, sections: [TOTALS] }, CONFIG, fetchImpl));
	assert.equal(calls.length, 1);
});

test("exact recent days do not make the total exact when the older days returned no rows", async () => {
	const range = rangeOf(parseRange({ from: daysBefore(14) }, NOW));
	const { fetchImpl } = fake([[[]], [[row(50, 1)]]]);
	const result = report(
		await run({ range, site: null, path: null, bots: false, sections: [TOTALS] }, CONFIG, fetchImpl),
	);
	assert.equal(result.sections[0]!.rows[0]!.views, 50);
	assert.equal(result.sections[0]!.sampling, "sampled");
	assert.deepEqual(
		result.warnings.map((w) => w.code),
		["sampled"],
	);
});

test("exact recent days do not hide a coarse sample in the older days", async () => {
	const range = rangeOf(parseRange({ from: daysBefore(14) }, NOW));
	const { fetchImpl } = fake([[[row(900, 225)]], [[row(50, 1)]]]);
	const result = report(
		await run({ range, site: null, path: null, bots: false, sections: [TOTALS] }, CONFIG, fetchImpl),
	);
	const coarse = result.warnings.find((w) => w.code === "coarse_sample");
	assert.match(coarse?.message ?? "", /1 in 225/);
});

test("grouped rows merge by key, rank again, and keep the section limit", async () => {
	const range = rangeOf(parseRange({ from: daysBefore(100) }, NOW));
	const paths: Section = { name: "paths", groupBy: "path", limit: 2 };
	const { fetchImpl } = fake([
		[[row(90, 1)], [row(50, 1, "/a"), row(40, 1, "/b")]],
		[[row(75, 1)], [row(45, 1, "/c"), row(30, 1, "/b")]],
	]);
	const result = report(
		await run({ range, site: null, path: null, bots: false, sections: [TOTALS, paths] }, CONFIG, fetchImpl),
	);
	assert.deepEqual(
		result.sections[1]!.rows.map((r) => [r.key, r.views]),
		[
			["/b", 70],
			["/a", 50],
		],
	);
	assert.equal(result.sections[0]!.rows[0]!.views, 165);
	assert.equal(result.sections[0]!.sampling, "exact");
});

test("a chunk boundary inside an hour merges both halves and keeps chronological order", async () => {
	const range = rangeOf(parseRange({ from: "2026-09-01T00:30Z", to: "2026-12-03T01:00Z" }, NOW));
	const hours: Section = { name: "hours", groupBy: "hour", limit: 10_000 };
	const { fetchImpl } = fake([
		[[row(1, 1, "2026-12-02T23:00:00Z"), row(2, 1, "2026-12-03T00:00:00Z")]],
		[[row(3, 1, "2026-12-03T00:00:00.000Z")]],
	]);
	const result = report(
		await run({ range, site: null, path: null, bots: false, sections: [hours] }, CONFIG, fetchImpl),
	);
	assert.deepEqual(
		result.sections[0]!.rows.map((r) => [r.key, r.views]),
		[
			["2026-12-02T23:00:00Z", 1],
			["2026-12-03T00:00:00Z", 5],
		],
	);
});
