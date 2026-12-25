import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";

const NOW = new Date("2026-12-12T10:00:00.000Z");
// An empty config home, so the operator's real file never leaks into a test.
const ENV = {
	XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "flarestat-cli-")),
	CLOUDFLARE_API_TOKEN: "test-token",
	CLOUDFLARE_ACCOUNT_ID: "account-tag-under-test",
};

const row = (views: number, visits: number, sampleInterval: number, key?: string) => ({
	count: views,
	sum: { visits },
	avg: { sampleInterval },
	...(key === undefined ? {} : { dimensions: { key } }),
});

// Rows recorded from the live API for 2026-09-21T00:00Z to 2026-09-23T00:00Z: totals, then the top 5 paths, referrers, and countries.
const SEPTEMBER = [
	[row(580, 70, 16.571428571428573)],
	[
		row(520, 40, 17.93103448275862, "/posts/we-need-time-to-assimilate/"),
		row(40, 20, 10, "/"),
		row(20, 10, 10, "/posts/josephus-problem/"),
	],
	[row(510, 0, 17.586206896551722, "www.paulvall.dev"), row(40, 40, 10, ""), row(30, 30, 15, "go.bsky.app")],
	[
		row(310, 20, 22.142857142857142, "MX"),
		row(120, 10, 15, "NZ"),
		row(60, 20, 10, "SG"),
		row(60, 10, 12, "US"),
		row(20, 0, 20, "MK"),
	],
];

type Call = {
	query: string;
	filter: { datetime_geq: string; datetime_lt: string; requestPath?: string; OR?: unknown };
};

// A stand-in for Cloudflare: records each request and answers each aliased selection, in order, with the given rows.
function fake(answer: unknown[][] | (() => Response) = SEPTEMBER) {
	const calls: Call[] = [];
	const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body));
		calls.push({ query: body.query, filter: body.variables.filter });
		if (typeof answer === "function") return answer();
		const aliases = [...String(body.query).matchAll(/(\w+): rumPageloadEventsAdaptiveGroups/g)].map((m) => m[1]!);
		return Response.json({
			data: { viewer: { accounts: [Object.fromEntries(aliases.map((alias, i) => [alias, answer[i] ?? []]))] } },
		});
	}) as typeof fetch;
	return { fetchImpl, calls };
}

test("--help and --version report the version in package.json", async () => {
	const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	const { fetchImpl, calls } = fake();
	for (const argv of [["--help"], ["--version"]]) {
		const out = await main(argv, ENV, fetchImpl, NOW);
		assert.equal(out.status, 0);
		assert.match(out.stdout, new RegExp(version.replaceAll(".", "\\.")));
	}
	assert.equal(calls.length, 0);
});

test("summary prints the recorded September totals, the path row, and the sampling, and returns 0", async () => {
	const { fetchImpl, calls } = fake();
	const out = await main(["summary", "--from", "2026-09-21", "--to", "2026-09-22"], ENV, fetchImpl, NOW);
	assert.equal(out.status, 0);
	assert.equal(out.stderr, "");
	assert.equal(calls.length, 1);
	assert.match(out.stdout, /580 page views, 70 visits/);
	assert.match(out.stdout, /^\/posts\/we-need-time-to-assimilate\/\s+520\s+40$/m);
	assert.match(out.stdout, /^www\.paulvall\.dev\s+510\s+0$/m);
	assert.match(out.stdout, /^\(none\)\s+40\s+40$/m);
	assert.match(out.stdout, /^MX\s+310\s+20$/m);
	assert.match(out.stdout, /sampled, about 1 in 17 page views recorded/);
});

test("a date-only --to sends the next UTC midnight as datetime_lt", async () => {
	const { fetchImpl, calls } = fake();
	await main(["summary", "--from", "2026-09-21", "--to", "2026-09-22"], ENV, fetchImpl, NOW);
	assert.equal(calls[0]!.filter.datetime_lt, "2026-09-23T00:00:00.000Z");
});

test("--days 3 starts 72 hours before now", async () => {
	const { fetchImpl, calls } = fake();
	const out = await main(["summary", "--days", "3"], ENV, fetchImpl, NOW);
	assert.equal(out.status, 0);
	assert.equal(calls[0]!.filter.datetime_geq, "2026-12-09T10:00:00.000Z");
	assert.equal(calls[0]!.filter.datetime_lt, NOW.toISOString());
});

test("--days with --from returns 2 and sends nothing", async () => {
	const { fetchImpl, calls } = fake();
	const out = await main(["summary", "--days", "3", "--from", "2026-09-21"], ENV, fetchImpl, NOW);
	assert.equal(out.status, 2);
	assert.equal(calls.length, 0);
});

const STATUSES: Array<[string, string[], Record<string, string>, () => Response, number]> = [
	["usage, a bad date", ["summary", "--from", "yesterday"], ENV, () => Response.json({}), 2],
	[
		"auth, no token anywhere",
		["summary"],
		{ XDG_CONFIG_HOME: ENV.XDG_CONFIG_HOME, CLOUDFLARE_ACCOUNT_ID: "a" },
		() => Response.json({}),
		3,
	],
	[
		"auth, HTTP 401",
		["summary"],
		ENV,
		() =>
			Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 401 }),
		3,
	],
	[
		"range_unreachable, a start older than 184 days",
		["summary", "--from", "2026-03-01"],
		ENV,
		() => Response.json({}),
		4,
	],
	[
		"range_unreachable, a quota answer",
		["summary"],
		ENV,
		() => Response.json({ data: null, errors: [{ message: "too old", extensions: { code: "quota" } }] }),
		4,
	],
	["api, a body without data", ["summary"], ENV, () => Response.json({ errors: null }), 1],
	[
		"network, a thrown fetch",
		["summary"],
		ENV,
		() => {
			throw new TypeError("fetch failed");
		},
		1,
	],
];

for (const [name, argv, env, respond, status] of STATUSES) {
	test(`${name} returns ${status} with the message on stderr`, async () => {
		const { fetchImpl } = fake(respond);
		const out = await main(argv, env, fetchImpl, NOW);
		assert.equal(out.status, status);
		assert.equal(out.stdout, "");
		assert.match(out.stderr, /^error: /);
		assert.equal(out.stderr.includes("test-token"), false);
	});
}

test("--help lists summary and no option named token", async () => {
	const out = await main(["--help"], ENV, fake().fetchImpl, NOW);
	assert.equal(out.status, 0);
	assert.match(out.stdout, /^\s+summary\s/m);
	assert.doesNotMatch(out.stdout, /--token/i);
	const summaryHelp = await main(["summary", "--help"], ENV, fake().fetchImpl, NOW);
	assert.match(summaryHelp.stdout, /--days/);
	assert.doesNotMatch(summaryHelp.stdout, /token/i);
});

test("a bare call returns 0 with the same help", async () => {
	const help = await main(["--help"], ENV, fake().fetchImpl, NOW);
	const bare = await main([], ENV, fake().fetchImpl, NOW);
	assert.equal(bare.status, 0);
	assert.equal(bare.stdout, help.stdout);
});

test("an unknown command returns 2", async () => {
	const { fetchImpl, calls } = fake();
	const out = await main(["nope"], ENV, fetchImpl, NOW);
	assert.equal(out.status, 2);
	assert.equal(calls.length, 0);
});

const [TOTALS, , REFERRERS, COUNTRIES] = SEPTEMBER as [unknown[], unknown[], unknown[], unknown[]];

test("top referrers --limit 3 sends one request and prints the three recorded rows in order", async () => {
	const { fetchImpl, calls } = fake([TOTALS, REFERRERS]);
	const out = await main(
		["top", "referrers", "--limit", "3", "--from", "2026-09-21", "--to", "2026-09-22"],
		ENV,
		fetchImpl,
		NOW,
	);
	assert.equal(out.status, 0);
	assert.equal(calls.length, 1);
	const rows = out.stdout.split("\n").filter((line) => /^(www\.paulvall\.dev|\(none\)|go\.bsky\.app)\s/.test(line));
	assert.deepEqual(
		rows.map((line) => line.split(/\s+/).slice(0, 2)),
		[
			["www.paulvall.dev", "510"],
			["(none)", "40"],
			["go.bsky.app", "30"],
		],
	);
});

test("page /x sends requestPath /x, and page x returns 2 and sends nothing", async () => {
	const { fetchImpl, calls } = fake([TOTALS, [], REFERRERS, COUNTRIES]);
	const out = await main(["page", "/x"], ENV, fetchImpl, NOW);
	assert.equal(out.status, 0);
	assert.equal(calls[0]!.filter.requestPath, "/x");
	const bad = await main(["page", "x"], ENV, fetchImpl, NOW);
	assert.equal(bad.status, 2);
	assert.equal(calls.length, 1);
});

for (const asJson of [false, true]) {
	test(`top paths${asJson ? " --json" : ""} keeps the sampling label when the limit hides a sampled row`, async () => {
		let request = 0;
		const { fetchImpl, calls } = fake(() => {
			const rows = request++ === 0 ? [row(2, 0, 2, "/b")] : [row(30, 0, 1, "/a")];
			return Response.json({ data: { viewer: { accounts: [{ s0: [row(40, 0, 1)], s1: rows }] } } });
		});
		const argv = ["top", "paths", "--limit", "1", "--days", "14"];
		if (asJson) argv.push("--json");
		const out = await main(argv, ENV, fetchImpl, NOW);
		assert.equal(out.status, 0, out.stderr);
		assert.equal(calls.length, 2);
		if (asJson) {
			const doc = JSON.parse(out.stdout);
			assert.deepEqual(doc.sections[1].rows, [{ key: "/a", views: 30, visits: 0, sampleInterval: 1 }]);
			assert.equal(doc.sections[1].sampling, "sampled");
			assert.ok(doc.warnings.some(({ code }: { code: string }) => code === "sampled"));
		} else {
			assert.match(out.stdout, /^paths.*partly sampled$/m);
			assert.match(out.stdout, /^\/a\s+30\s+0$/m);
			assert.doesNotMatch(out.stdout, /^\/b\s/m);
		}
	});
}

test("top bogus returns 2 and stderr lists the five dimensions", async () => {
	const { fetchImpl, calls } = fake();
	const out = await main(["top", "bogus"], ENV, fetchImpl, NOW);
	assert.equal(out.status, 2);
	assert.equal(calls.length, 0);
	for (const dimension of ["paths", "referrers", "countries", "devices", "browsers"])
		assert.match(out.stderr, new RegExp(dimension));
});

test("page with an empty response returns 0 and ends with the exact-path hint", async () => {
	const { fetchImpl } = fake([[], [], [], []]);
	const out = await main(["page", "/posts/we-need-time-to-assimilate"], ENV, fetchImpl, NOW);
	assert.equal(out.status, 0);
	assert.match(out.stdout, /hint: .*must match exactly, including a trailing slash.*flarestat top paths/);
	assert.match(out.stdout, /hint: .*\n$/);
});

for (const argv of [["summary"], ["top", "paths"], ["page", "/"], ["sites"]]) {
	test(`--site paulvall.dev on ${argv[0]} sends the host OR filter`, async () => {
		const { fetchImpl, calls } = fake();
		const out = await main([...argv, "--site", "paulvall.dev"], ENV, fetchImpl, NOW);
		assert.equal(out.status, 0);
		assert.deepEqual(calls[0]!.filter.OR, [{ requestHost: "paulvall.dev" }, { requestHost_like: "%.paulvall.dev" }]);
	});
}

// The rows of the date table, as [key, views, visits].
const cell = (text: string | undefined) => (text === "unknown" ? text : Number(text));
const dateRows = (stdout: string) =>
	[...stdout.matchAll(/^(\d{4}-\d{2}-\d{2})\s+(\d+|unknown)\s+(\d+|unknown)$/gm)].map((m) => [
		m[1],
		cell(m[2]),
		cell(m[3]),
	]);

test("--by hour requests UTC hours and fills gaps in exact data up to the exclusive end", async () => {
	const { fetchImpl, calls } = fake([
		[row(5, 4, 1)],
		[row(3, 2, 1, "2026-12-08T22:00:00Z"), row(2, 2, 1, "2026-12-09T00:00:00.000Z")],
	]);
	const out = await main(
		["views", "--by", "hour", "--from", "2026-12-08T23:15+01:00", "--to", "2026-12-09T01:00Z", "--json"],
		ENV,
		fetchImpl,
		NOW,
	);
	assert.equal(out.status, 0);
	assert.equal(calls.length, 1);
	assert.match(calls[0]!.query, /orderBy: \[datetimeHour_ASC\]/);
	assert.match(calls[0]!.query, /dimensions \{ key: datetimeHour \}/);
	const [totals, hours] = JSON.parse(out.stdout).sections;
	assert.equal(totals.rows[0].views, 5);
	assert.deepEqual(hours, {
		name: "hours",
		groupBy: "hour",
		sampling: "exact",
		rows: [
			{ key: "2026-12-08T22:00:00Z", views: 3, visits: 2, sampleInterval: 1 },
			{ key: "2026-12-08T23:00:00Z", views: 0, visits: 0, sampleInterval: null },
			{ key: "2026-12-09T00:00:00Z", views: 2, visits: 2, sampleInterval: 1 },
		],
	});
});

test("--by hour lists all 24 hours of a UTC day and marks sampled gaps as unknown", async () => {
	const argv = ["views", "--by", "hour", "--from", "2026-09-21", "--to", "2026-09-21"];
	const answer = [[row(20, 10, 10)], [row(20, 10, 10, "2026-09-21T22:00:00Z")]];
	const { status, doc } = await json(argv, answer);
	assert.equal(status, 0);
	const hours = doc.sections[1].rows;
	assert.equal(hours.length, 24);
	assert.deepEqual(hours[0], { key: "2026-09-21T00:00:00Z", views: null, visits: null, sampleInterval: null });
	assert.deepEqual(hours[22], { key: "2026-09-21T22:00:00Z", views: 20, visits: 10, sampleInterval: 10 });
	assert.equal(hours[23].key, "2026-09-21T23:00:00Z");

	const out = await main(argv, ENV, fake(answer).fetchImpl, NOW);
	assert.match(out.stdout, /^2026-09-21T21:00:00Z\s+unknown\s+unknown$/m);
	assert.match(out.stdout, /^2026-09-21T22:00:00Z\s+20\s+10$/m);
});

test("--by hour keeps a partial last hour unknown when the API returns no rows", async () => {
	const { status, doc } = await json(
		["views", "--by", "hour", "--from", "2026-12-09T04:00Z", "--to", "2026-12-09T04:15Z"],
		[[], []],
	);
	assert.equal(status, 0);
	assert.deepEqual(doc.sections[1].rows, [
		{ key: "2026-12-09T04:00:00Z", views: null, visits: null, sampleInterval: null },
	]);
});

test("views prints the days a sample omitted as unknown, in date order", async () => {
	const { fetchImpl } = fake([[row(20, 20, 10)], [row(10, 10, 10, "2026-10-13"), row(10, 10, 10, "2026-10-17")]]);
	const out = await main(["views", "--from", "2026-10-13", "--to", "2026-10-17"], ENV, fetchImpl, NOW);
	assert.equal(out.status, 0);
	assert.deepEqual(dateRows(out.stdout), [
		["2026-10-13", 10, 10],
		["2026-10-14", "unknown", "unknown"],
		["2026-10-15", "unknown", "unknown"],
		["2026-10-16", "unknown", "unknown"],
		["2026-10-17", 10, 10],
	]);
});

test("views prints the days exact data omitted as 0", async () => {
	const { fetchImpl } = fake([[row(5, 4, 1)], [row(3, 2, 1, "2026-12-08"), row(2, 2, 1, "2026-12-10")]]);
	const out = await main(["views", "--from", "2026-12-08", "--to", "2026-12-10"], ENV, fetchImpl, NOW);
	assert.equal(out.status, 0);
	assert.deepEqual(dateRows(out.stdout), [
		["2026-12-08", 3, 2],
		["2026-12-09", 0, 0],
		["2026-12-10", 2, 2],
	]);
});

test("--by week over 14 recorded days prints two weeks keyed by their Mondays", async () => {
	// Monday 2026-09-14 to Sunday 2026-09-27: the first week sums to 230 and 80, the second to 770 and 100.
	const days = Array.from({ length: 14 }, (_, i) => {
		const key = new Date(Date.UTC(2026, 8, 14 + i)).toISOString().slice(0, 10);
		return i < 7
			? row(i === 0 ? 50 : 30, i === 0 ? 20 : 10, 10, key)
			: row(i === 7 ? 180 : i === 8 ? 400 : 38, i === 7 ? 20 : i === 8 ? 50 : 6, 10, key);
	});
	const { fetchImpl } = fake([[row(1000, 180, 10)], days]);
	const out = await main(["views", "--by", "week", "--from", "2026-09-14", "--to", "2026-09-27"], ENV, fetchImpl, NOW);
	assert.equal(out.status, 0);
	assert.deepEqual(dateRows(out.stdout), [
		["2026-09-14", 230, 80],
		["2026-09-21", 770, 100],
	]);
});

test("a range that starts on a Wednesday puts its first days under the Monday before it", async () => {
	const { fetchImpl } = fake([[row(30, 30, 10)], [row(10, 10, 10, "2026-09-16"), row(20, 20, 10, "2026-09-21")]]);
	const out = await main(["views", "--by", "week", "--from", "2026-09-16", "--to", "2026-09-22"], ENV, fetchImpl, NOW);
	assert.deepEqual(dateRows(out.stdout), [
		["2026-09-14", 10, 10],
		["2026-09-21", 20, 20],
	]);
});

test("--by week prints a week with no rows in a sample as unknown, and keeps the sum of a partly empty week", async () => {
	const { fetchImpl } = fake([[row(30, 30, 10)], [row(20, 20, 10, "2026-07-01"), row(10, 10, 10, "2026-07-03")]]);
	const out = await main(["views", "--by", "week", "--from", "2026-06-22", "--to", "2026-07-05"], ENV, fetchImpl, NOW);
	assert.equal(out.status, 0);
	assert.deepEqual(dateRows(out.stdout), [
		["2026-06-22", "unknown", "unknown"],
		["2026-06-29", 30, 30],
	]);
});

test("--by week prints a week with no rows in exact data as 0", async () => {
	const { fetchImpl } = fake([[row(3, 2, 1)], [row(3, 2, 1, "2026-12-09")]]);
	const out = await main(["views", "--by", "week", "--from", "2026-12-05", "--to", "2026-12-10"], ENV, fetchImpl, NOW);
	assert.deepEqual(dateRows(out.stdout), [
		["2026-11-30", 0, 0],
		["2026-12-07", 3, 2],
	]);
});

test("page lists every day in the range: unknown when a sample omitted it, 0 when exact data did", async () => {
	const sampled = fake([[row(20, 20, 10)], [row(20, 20, 10, "2026-12-03")], [], []]);
	const out = await main(["page", "/", "--from", "2026-12-02", "--to", "2026-12-04"], ENV, sampled.fetchImpl, NOW);
	assert.equal(out.status, 0);
	assert.deepEqual(dateRows(out.stdout), [
		["2026-12-02", "unknown", "unknown"],
		["2026-12-03", 20, 20],
		["2026-12-04", "unknown", "unknown"],
	]);
	const exact = fake([[row(2, 2, 1)], [row(2, 2, 1, "2026-12-09")], [], []]);
	const quiet = await main(["page", "/", "--from", "2026-12-08", "--to", "2026-12-09"], ENV, exact.fetchImpl, NOW);
	assert.deepEqual(dateRows(quiet.stdout), [
		["2026-12-08", 0, 0],
		["2026-12-09", 2, 2],
	]);
});

// Answers the older days with the first list of rows per section, and the recent days with the second.
function inTurn(...answers: unknown[][][]) {
	let request = 0;
	return () => {
		const account = Object.fromEntries((answers[request++] ?? []).map((rows, i) => [`s${i}`, rows]));
		return Response.json({ data: { viewer: { accounts: [account] } } });
	};
}

test("--by hour keeps empty hours unknown before the exact window and zero from its start", async () => {
	const older = [[row(10, 10, 10)], [row(10, 10, 10, "2026-12-04T22:00:00Z")]];
	const recent = [[row(3, 2, 1)], [row(3, 2, 1, "2026-12-05T01:00:00Z")]];
	const { status, doc } = await json(
		["views", "--by", "hour", "--from", "2026-12-04T09:00Z", "--to", "2026-12-05T02:00Z"],
		inTurn(older, recent),
	);
	assert.equal(status, 0);
	const hours = doc.sections[1];
	assert.equal(hours.sampling, "sampled");
	assert.deepEqual(hours.rows.slice(-4), [
		{ key: "2026-12-04T22:00:00Z", views: 10, visits: 10, sampleInterval: 10 },
		{ key: "2026-12-04T23:00:00Z", views: null, visits: null, sampleInterval: null },
		{ key: "2026-12-05T00:00:00Z", views: 0, visits: 0, sampleInterval: null },
		{ key: "2026-12-05T01:00:00Z", views: 3, visits: 2, sampleInterval: 1 },
	]);
});

test("views keeps the recent days exact in a longer range, and an empty one is 0", async () => {
	const older = [[row(10, 10, 10)], [row(10, 10, 10, "2026-12-03")]];
	const recent = [[row(3, 2, 1)], [row(3, 2, 1, "2026-12-06")]];
	const { fetchImpl } = fake(inTurn(older, recent));
	const out = await main(["views", "--from", "2026-12-03", "--to", "2026-12-06"], ENV, fetchImpl, NOW);
	assert.equal(out.status, 0);
	assert.deepEqual(dateRows(out.stdout), [
		["2026-12-03", 10, 10],
		["2026-12-04", "unknown", "unknown"],
		["2026-12-05", 0, 0],
		["2026-12-06", 3, 2],
	]);
});

test("--by week prints a week as unknown when its only known days are empty", async () => {
	const { fetchImpl } = fake(inTurn([[], []], [[row(3, 2, 1)], [row(3, 2, 1, "2026-12-08")]]));
	const out = await main(["views", "--by", "week", "--from", "2026-11-30", "--to", "2026-12-08"], ENV, fetchImpl, NOW);
	assert.deepEqual(dateRows(out.stdout), [
		["2026-11-30", "unknown", "unknown"],
		["2026-12-07", 3, 2],
	]);
	assert.match(out.stdout, /partly sampled/);
	assert.doesNotMatch(out.stdout, /1 in 1 /);
});

test("--by month returns 2 and sends nothing", async () => {
	const { fetchImpl, calls } = fake();
	const out = await main(["views", "--by", "month"], ENV, fetchImpl, NOW);
	assert.equal(out.status, 2);
	assert.equal(calls.length, 0);
});

// The --json contract that agents parse. Each run must leave stderr empty and stdout as exactly one document.
async function json(argv: string[], answer?: Parameters<typeof fake>[0], env: Record<string, string> = ENV) {
	const out = await main([...argv, "--json"], env, fake(answer).fetchImpl, NOW);
	assert.equal(out.stderr, "");
	assert.match(out.stdout, /^[^\n]*\n$/);
	return { status: out.status, doc: JSON.parse(out.stdout) };
}

const ENVELOPE = ["bots", "command", "ok", "path", "range", "sections", "site", "warnings"];
const ROW_KEYS = ["key", "sampleInterval", "views", "visits"];
const R = ["--from", "2026-09-21", "--to", "2026-09-22"];

for (const argv of [
	["summary"],
	["views"],
	["top", "paths"],
	["page", "/posts/we-need-time-to-assimilate/"],
	["sites"],
]) {
	test(`${argv[0]} --json prints one document with the envelope keys and full rows`, async () => {
		const { status, doc } = await json([...argv, ...R]);
		assert.equal(status, 0);
		assert.deepEqual(Object.keys(doc).toSorted(), ENVELOPE);
		assert.equal(doc.ok, true);
		assert.equal(doc.command, argv[0]);
		assert.deepEqual(doc.range, { from: "2026-09-21T00:00:00.000Z", to: "2026-09-23T00:00:00.000Z" });
		for (const section of doc.sections) {
			assert.deepEqual(Object.keys(section).toSorted(), ["groupBy", "name", "rows", "sampling"]);
			for (const r of section.rows) assert.deepEqual(Object.keys(r).toSorted(), ROW_KEYS);
		}
	});
}

test("summary --json carries the recorded totals, the sampling, and the sampled warning", async () => {
	const { doc } = await json(["summary", ...R]);
	assert.deepEqual(doc.sections[0], {
		name: "totals",
		groupBy: null,
		sampling: "sampled",
		rows: [{ key: null, views: 580, visits: 70, sampleInterval: 16.571428571428573 }],
	});
	assert.equal(doc.site, null);
	assert.equal(doc.path, null);
	assert.equal(doc.bots, false);
	assert.deepEqual(
		doc.warnings.map((w: { code: string }) => w.code),
		["sampled"],
	);
});

test("--json gives a day the sample omitted null views and visits", async () => {
	const { doc } = await json(
		["views", "--from", "2026-10-13", "--to", "2026-10-14"],
		[[row(10, 10, 10)], [row(10, 10, 10, "2026-10-13")]],
	);
	assert.deepEqual(doc.sections[1].rows, [
		{ key: "2026-10-13", views: 10, visits: 10, sampleInterval: 10 },
		{ key: "2026-10-14", views: null, visits: null, sampleInterval: null },
	]);
});

test("--json gives a day exact data omitted 0 views and visits", async () => {
	const { doc } = await json(
		["views", "--from", "2026-12-08", "--to", "2026-12-09"],
		[[row(3, 2, 1)], [row(3, 2, 1, "2026-12-08")]],
	);
	assert.deepEqual(doc.sections[1].rows, [
		{ key: "2026-12-08", views: 3, visits: 2, sampleInterval: 1 },
		{ key: "2026-12-09", views: 0, visits: 0, sampleInterval: null },
	]);
});

test("--json gives every day null views and visits when the API returned no rows", async () => {
	const { doc } = await json(["views", "--from", "2026-10-13", "--to", "2026-10-14"], [[], []]);
	assert.deepEqual(doc.sections[1].rows, [
		{ key: "2026-10-13", views: null, visits: null, sampleInterval: null },
		{ key: "2026-10-14", views: null, visits: null, sampleInterval: null },
	]);
});

test("--by week --json gives a week the sample omitted null views and visits", async () => {
	const { doc } = await json(
		["views", "--by", "week", "--from", "2026-06-22", "--to", "2026-07-05"],
		[[row(20, 20, 10)], [row(20, 20, 10, "2026-07-01")]],
	);
	assert.deepEqual(doc.sections[1].rows, [
		{ key: "2026-06-22", views: null, visits: null, sampleInterval: null },
		{ key: "2026-06-29", views: 20, visits: 20, sampleInterval: 10 },
	]);
});

test("page --json has one row per day and leaves the referrers and countries as returned", async () => {
	const { doc } = await json(
		["page", "/", "--from", "2026-12-02", "--to", "2026-12-03"],
		[[row(20, 20, 10)], [row(20, 20, 10, "2026-12-03")], [row(20, 20, 10, "go.bsky.app")], [row(20, 20, 10, "US")]],
	);
	assert.deepEqual(doc.sections[1].rows, [
		{ key: "2026-12-02", views: null, visits: null, sampleInterval: null },
		{ key: "2026-12-03", views: 20, visits: 20, sampleInterval: 10 },
	]);
	assert.deepEqual(
		doc.sections.slice(2).map((s: { rows: { key: string }[] }) => s.rows.map((r) => r.key)),
		[["go.bsky.app"], ["US"]],
	);
});

// The design table: the five failure codes and their exit statuses.
const CONTRACT: Record<string, number> = { usage: 2, auth: 3, range_unreachable: 4, api: 1, network: 1 };

for (const [name, argv, env, respond] of STATUSES) {
	const code = name.split(",")[0]!;
	test(`--json: ${name} gives ok false, error.code ${code}, and exit ${CONTRACT[code]}`, async () => {
		const { status, doc } = await json(argv, respond, env);
		assert.equal(doc.ok, false);
		assert.equal(doc.error.code, code);
		assert.equal(status, CONTRACT[code]);
		assert.equal(typeof doc.error.message, "string");
	});
}

test("top bogus --json returns 2 with error.code usage", async () => {
	const { status, doc } = await json(["top", "bogus"]);
	assert.equal(status, 2);
	assert.deepEqual(doc.error.code, "usage");
});

test("an empty response gives ok true, sampling none, and a no_rows warning", async () => {
	const { status, doc } = await json(["summary"], [[], [], [], []]);
	assert.equal(status, 0);
	assert.equal(doc.ok, true);
	assert.equal(doc.sections[0].sampling, "none");
	assert.ok(doc.warnings.some((w: { code: string }) => w.code === "no_rows"));
});

test("control characters in a recorded path never reach the terminal, in the table or in JSON", async () => {
	const answer = [[row(10, 0, 1)], [row(10, 0, 1, "/\u001b[2J\u009b31m")], [], []];
	const table = await main(["summary"], ENV, fake(answer).fetchImpl, NOW);
	const doc = await main(["summary", "--json"], ENV, fake(answer).fetchImpl, NOW);
	// oxlint-disable-next-line no-control-regex -- the test asserts no control character survives
	for (const out of [table.stdout, doc.stdout]) assert.doesNotMatch(out, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
	assert.equal(JSON.parse(doc.stdout).sections[1].rows[0].key, "/\u001b[2J\u009b31m");
});
