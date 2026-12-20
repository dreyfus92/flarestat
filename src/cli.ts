#!/usr/bin/env node
// The flarestat entry point: argv in, text and an exit status out.
import { readFileSync } from "node:fs";
import process from "node:process";
import {
	argument,
	command,
	description,
	extend,
	name,
	option,
	parse,
	printErrors,
	printHelp,
	printVersion,
	route,
	schema,
	toggle,
	version,
} from "@bomb.sh/router";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { loadConfig, run, type Env } from "./cloudflare.ts";
import { formatFailure, formatReport, jsonFailure, jsonReport } from "./format.ts";
import { ALL_ROWS, isFailure, parseRange, type Failure } from "./query.ts";
import {
	byPeriod,
	emptyHint,
	PERIODS,
	sectionsFor,
	TOP_DIMENSIONS,
	type Command,
	type Period,
	type TopDimension,
} from "./report.ts";

// The exit statuses are a promise to scripts and agents. Success, including no rows, is 0.
export const EXIT_STATUS: Record<Failure["code"], number> = {
	api: 1,
	network: 1,
	usage: 2,
	auth: 3,
	range_unreachable: 4,
};

// A Standard Schema from a check that returns the value or an Error with the reason.
function standard<T>(check: (value: unknown) => T | Error): StandardSchemaV1<unknown, T> {
	return {
		"~standard": {
			version: 1,
			vendor: "flarestat",
			validate: (value) => {
				const result = check(value);
				return result instanceof Error ? { issues: [{ message: result.message }] } : { value: result };
			},
		},
	};
}

const optionalText = standard((value) =>
	value === undefined || typeof value === "string" ? value : new Error("expected text"),
);
const optionalDays = standard((value) => {
	if (value === undefined) return undefined;
	const days = Number(value);
	return Number.isInteger(days) && days > 0 ? days : new Error("expected a whole number of days above 0");
});
const optionalHost = standard((value) => {
	if (value === undefined) return undefined;
	return typeof value === "string" && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(value)
		? value.toLowerCase()
		: new Error("expected a host name such as example.com");
});

const dimensionNames = Object.keys(TOP_DIMENSIONS) as TopDimension[];
const dimension = standard((value) =>
	dimensionNames.includes(value as TopDimension)
		? (value as TopDimension)
		: new Error(`expected one of ${dimensionNames.join(", ")}`),
);
const limit = standard((value) => {
	if (value === undefined) return 10;
	const rows = Number(value);
	return Number.isInteger(rows) && rows > 0 && rows <= ALL_ROWS
		? rows
		: new Error(`expected a whole number from 1 to ${ALL_ROWS}`);
});
const period = standard((value) => {
	if (value === undefined) return "day";
	return PERIODS.includes(value as Period) ? (value as Period) : new Error(`expected one of ${PERIODS.join(", ")}`);
});
const pagePath = standard((value) =>
	typeof value === "string" && value.startsWith("/")
		? value
		: new Error("expected a path that starts with /, such as /blog/hello-world/"),
);

const shared = extend(
	option(name("days"), description("Look back N days from now. The default is 7."), schema(optionalDays)),
	option(
		name("from"),
		description("Start date YYYY-MM-DD, or an ISO instant with an offset. Dates are UTC."),
		schema(optionalText),
	),
	option(
		name("to"),
		description("End date YYYY-MM-DD, which includes that whole day, or an ISO instant. The default is now."),
		schema(optionalText),
	),
	option(
		name("site"),
		description("Only this host and its subdomains, such as example.com. The default is the whole account."),
		schema(optionalHost),
	),
	toggle(name("bots"), description("Include bot traffic, which is excluded by default.")),
	toggle(
		name("json"),
		description("Print one JSON document on stdout, for success and for failure, and nothing on stderr."),
	),
);

// package.json sits one level above both src/cli.ts and dist/cli.js, so this works from source and from npm.
const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

export const app = route(
	name("flarestat"),
	description(
		"Read Cloudflare Web Analytics page views and visits. Reads CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID " +
			"from the environment, or from ~/.config/flarestat/.env.",
	),
	version(VERSION),
	command(name("summary"), description("Totals, and the top 5 paths, referrers, and countries."), shared),
	command(
		name("views"),
		description("Totals, and one row per UTC hour, day or ISO week. Missing periods in sampled data are unknown."),
		option(
			name("by"),
			description("Group rows by hour, day or week. Weeks start on Monday. The default is day."),
			schema(period),
		),
		shared,
	),
	command(
		name("top"),
		description(`Totals, and the top values of one dimension: ${dimensionNames.join(", ")}.`),
		argument(name("dimension"), description(`One of ${dimensionNames.join(", ")}.`), schema(dimension)),
		option(name("limit"), description("Show at most N rows. The default is 10."), schema(limit)),
		shared,
	),
	command(
		name("page"),
		description("Totals, views for every day, and the top 10 referrers and countries for one path."),
		argument(
			name("path"),
			description("The exact request path, including any trailing slash, such as /blog/hello-world/."),
			schema(pagePath),
		),
		shared,
	),
	command(name("sites"), description("Totals, and the top 50 hosts that send data."), shared),
);

export type Output = { status: number; stdout: string; stderr: string };

const failed = (failure: Failure, json: boolean): Output =>
	json
		? { status: EXIT_STATUS[failure.code], stdout: jsonFailure(failure), stderr: "" }
		: { status: EXIT_STATUS[failure.code], stdout: "", stderr: formatFailure(failure) };

// Arguments the router rejected have no model, so the format comes from argv. The last of --json and --no-json wins.
const wantsJson = (argv: string[]) => argv.lastIndexOf("--json") > argv.lastIndexOf("--no-json");

export async function main(argv: string[], env: Env, fetchImpl: typeof fetch, now: Date): Promise<Output> {
	const result = parse(app, { argv });
	if (!result.ok) {
		// A bare flarestat asks for nothing, so it gets the help.
		if (result.code === "method-not-allowed" && result.route === "/") return main(["--help"], env, fetchImpl, now);
		return failed(
			{ code: "usage", message: printErrors(result), hint: "Run flarestat --help to see the commands and options." },
			wantsJson(argv),
		);
	}
	if (result.method === "help") return { status: 0, stdout: `${printHelp(result)}\n`, stderr: "" };
	if (result.method === "version") return { status: 0, stdout: `${printVersion(result)}\n`, stderr: "" };

	const cmd = commandOf(result);
	const { days, from, to, site, bots, json } = result.model;
	const range = parseRange({ days, from, to }, now);
	if (isFailure(range)) return failed(range, json);
	const config = loadConfig(env);
	if (isFailure(config)) return failed(config, json);
	const path = cmd.name === "page" ? cmd.path : null;
	const report = await run({ range, site: site ?? null, path, bots, sections: sectionsFor(cmd) }, config, fetchImpl);
	if (isFailure(report)) return failed(report, json);
	// Fill gaps in views and page before rendering either output format.
	const shaped = byPeriod(report, cmd.name === "views" ? cmd.by : "day");
	if (json) return { status: 0, stdout: jsonReport(cmd.name, shaped), stderr: "" };
	const empty = shaped.sections[0]?.rows.length === 0;
	return { status: 0, stdout: formatReport(cmd.name, shaped) + (empty ? `hint: ${emptyHint(cmd)}\n` : ""), stderr: "" };
}

type Executed = Extract<ReturnType<typeof parse<typeof app>>, { ok: true; method: "execute" }>;

function commandOf(result: Executed): Command {
	switch (result.route) {
		case "/summary":
			return { name: "summary" };
		case "/views":
			return { name: "views", by: result.model.by };
		case "/top":
			return { name: "top", dimension: result.model.dimension, limit: result.model.limit };
		case "/page":
			return { name: "page", path: result.model.path };
		case "/sites":
			return { name: "sites" };
	}
}

if (import.meta.main) {
	const output = await main(process.argv.slice(2), process.env, fetch, new Date());
	process.stdout.write(output.stdout);
	process.stderr.write(output.stderr);
	process.exitCode = output.status;
}
