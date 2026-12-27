// Renders a Report or a Failure as plain text for a person or as one JSON document for an agent.
// No colour, and no escape sequences, even when a path or an API message carries control characters.
import type { Failure, Report, Row, SectionResult, UnknownRow } from "./query.ts";

const hex = (char: string) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
// C0 controls except the newline, DEL, and the C1 controls, which some terminals read as CSI.
// oxlint-disable-next-line no-control-regex -- matching control characters is the point, each one gets escaped
const printable = (text: string) => text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, hex);

const instant = (date: Date) => date.toISOString().replace(".000Z", "Z");

function samplingWords(section: SectionResult): string {
	if (section.sampling === "none") return "no rows returned";
	if (section.sampling === "exact") return "exact, every page view recorded";
	const interval = Math.round(recordedInterval(section.rows));
	return interval === 1 ? "partly sampled" : `sampled, about 1 in ${interval} page views recorded`;
}

// The interval of the section as a whole: total views over the number of recorded events.
function recordedInterval(rows: (Row | UnknownRow)[]): number {
	const views = rows.reduce((sum, row) => sum + (row.views ?? 0), 0);
	const recorded = rows.reduce((sum, row) => sum + (row.views ?? 0) / (row.sampleInterval ?? 1), 0);
	return recorded === 0 ? 1 : views / recorded;
}

function table(section: SectionResult): string[] {
	const header = [section.name, "views", "visits"];
	const body = section.rows.map((row) => {
		const prefix = (row.sampleInterval ?? 1) > 1 ? "~" : "";
		const count = (value: number | null) => (value === null ? "unknown" : prefix + value);
		return [row.key === null || row.key === "" ? "(none)" : row.key, count(row.views), count(row.visits)];
	});
	const widths = header.map((cell, i) => Math.max(cell.length, ...body.map((r) => r[i]!.length)));
	const line = (cells: string[]) =>
		cells
			.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!)))
			.join("  ")
			.trimEnd();
	return [`${line(header)}    ${samplingWords(section)}`, ...body.map(line)];
}

export function formatReport(command: string, report: Report): string {
	const { query } = report;
	const lines = [
		`flarestat ${command}  ${instant(query.range.from)} to ${instant(query.range.to)} UTC  site: ${query.site ?? "all"}  bots: ${query.bots ? "included" : "excluded"}`,
	];
	for (const section of report.sections) {
		lines.push("");
		if (section.groupBy === null) {
			const totals = section.rows[0];
			// An empty answer is not zero traffic, so it never prints as 0.
			lines.push(
				totals === undefined
					? "no rows returned, see the warning below"
					: `${totals.views} page views, ${totals.visits} visits    ${samplingWords(section)}`,
			);
		} else {
			lines.push(...table(section));
		}
	}
	if (report.warnings.length > 0) lines.push("");
	for (const warning of report.warnings) lines.push(`warning: ${warning.message}`);
	return printable(`${lines.join("\n")}\n`);
}

export function formatFailure(failure: Failure): string {
	return printable(`error: ${failure.message}\n${failure.hint === undefined ? "" : `hint: ${failure.hint}\n`}`);
}

// JSON.stringify escapes C0 controls. Escaping the rest keeps the document valid and the terminal untouched.
const document = (value: unknown) => `${printable(JSON.stringify(value))}\n`;

export function jsonReport(command: string, report: Report): string {
	const { query } = report;
	return document({
		ok: true,
		command,
		range: { from: query.range.from.toISOString(), to: query.range.to.toISOString() },
		site: query.site,
		path: query.path,
		bots: query.bots,
		sections: report.sections.map(({ name, groupBy, sampling, rows }) => ({ name, groupBy, sampling, rows })),
		warnings: report.warnings,
	});
}

export function jsonFailure(failure: Failure): string {
	return document({ ok: false, error: failure });
}
