![flarestat: weekly page views in the terminal, for you and your agents](./.github/assets/banner.svg)

# flarestat

A CLI built for agents to read your [Cloudflare Web Analytics](https://developers.cloudflare.com/web-analytics/). It answers with page views, visits, top paths, referrers, and countries, as one JSON document for an agent or a plain table for you.

flarestat is an unofficial tool. It is not made, endorsed, or supported by Cloudflare, Inc.

## Why

Wrangler has no analytics commands. Cloudflare's `cf sql` reaches about the last 8 days, has no visits column, and returns 0 for a range it no longer holds. flarestat reads the GraphQL Analytics API instead:

- It reaches the full 184 days that Cloudflare keeps, and splits a long range into requests of 93 days or fewer for you.
- It reports visits as well as page views.
- It labels every number as exact or sampled.
- It fails with exit status 4 for a range that Cloudflare no longer holds. It never prints a silent 0.

## Install

flarestat needs Node 24 or later.

```sh
npm install --global flarestat
```

An agent can also run it without an install:

```sh
npx flarestat summary --json
```

## Set up a token

1. In the Cloudflare dashboard, [create an API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) with one permission: **Account** > **Account Analytics** > **Read**.
2. Copy your [account ID](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/).
3. Create `~/.config/flarestat/.env` in your editor with these two lines, then make it readable only by you with `chmod 600 ~/.config/flarestat/.env`:

   ```sh
   CLOUDFLARE_API_TOKEN=<token>
   CLOUDFLARE_ACCOUNT_ID=<account id>
   ```

flarestat reads `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from the environment first, and from `${XDG_CONFIG_HOME:-~/.config}/flarestat/.env` when a variable is missing. The token is never a command-line option, so it stays out of your shell history and the process list. An agent never needs to see it.

## Example

```console
$ flarestat summary --from 2026-09-21 --to 2026-09-22
flarestat summary  2026-09-21T00:00:00Z to 2026-09-23T00:00:00Z UTC  site: all  bots: excluded

580 page views, 70 visits    sampled, about 1 in 17 page views recorded

paths               views  visits    sampled, about 1 in 17 page views recorded
/blog/hello-world/   ~520     ~40
/                     ~40     ~20
/pricing/             ~20     ~10
```

In tables, `~` marks estimated counts. Exact counts have no prefix.

## Commands

| Command                                  | Output                                                                      |
| ---------------------------------------- | --------------------------------------------------------------------------- |
| `flarestat summary`                      | Totals, and the top 5 paths, referrers, and countries.                      |
| `flarestat views [--by hour\|day\|week]` | Totals, and one row per UTC hour, day or ISO week.                          |
| `flarestat top <dimension> [--limit N]`  | Totals, and the top values of one dimension. The default limit is 10.       |
| `flarestat page <path>`                  | Totals, views per day, and the top 10 referrers and countries for one path. |
| `flarestat sites`                        | Totals, and the top 50 hosts that send data.                                |

The dimensions for `flarestat top` are `paths`, `referrers`, `countries`, `devices`, and `browsers`. A week in `flarestat views --by week` starts on Monday, and its key is the date of that Monday.

`flarestat views --by hour` labels each hour with its UTC start, such as `2026-09-21T22:00:00Z`. The first and last hours include only traffic inside the requested range.

Every command accepts these options.

| Option        | Meaning                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `--days N`    | Look back N days from now. The default is 7.                                                                                          |
| `--from DATE` | Start of the range.                                                                                                                   |
| `--to DATE`   | End of the range. The default is now.                                                                                                 |
| `--site HOST` | Only this host and its subdomains. `--site example.com` covers `example.com` and `www.example.com`. The default is the whole account. |
| `--bots`      | Include bot traffic. Bots are excluded by default, as in the dashboard.                                                               |
| `--json`      | Print one JSON document on stdout and nothing on stderr.                                                                              |
| `--help`      | Print help for `flarestat` or for one command.                                                                                        |

Examples:

```sh
flarestat summary --from 2026-09-21 --to 2026-09-22
flarestat top referrers --days 30
flarestat page /blog/hello-world/ --from 2026-09-01
flarestat views --by hour --from 2026-09-21 --to 2026-09-21
flarestat views --by week --from 2026-09-14 --to 2026-09-27 --json
```

## Dates

- All dates are UTC.
- `--from` and `--to` take `YYYY-MM-DD` or an ISO instant with an offset, such as `2026-09-21T07:00:00Z`.
- A date-only `--to` includes that whole day. `--from 2026-09-21 --to 2026-09-22` covers 48 hours.
- `--from` without `--to` ends now.
- An end after now becomes now.
- `--days` together with `--from` or `--to` is a usage failure.

## JSON output

With `--json`, stdout holds exactly one JSON document on one line, and stderr is empty. A success looks like this:

```json
{
	"ok": true,
	"command": "top",
	"range": { "from": "2026-09-21T00:00:00.000Z", "to": "2026-09-23T00:00:00.000Z" },
	"site": null,
	"path": null,
	"bots": false,
	"sections": [
		{
			"name": "totals",
			"groupBy": null,
			"sampling": "sampled",
			"rows": [{ "key": null, "views": 580, "visits": 70, "sampleInterval": 16.571428571428573 }]
		},
		{
			"name": "paths",
			"groupBy": "path",
			"sampling": "sampled",
			"rows": [{ "key": "/blog/hello-world/", "views": 520, "visits": 40, "sampleInterval": 17.93103448275862 }]
		}
	],
	"warnings": [{ "code": "sampled", "message": "Numbers are estimates from a sample of recorded page views." }]
}
```

- `range` is half-open. It includes `from` and excludes `to`.
- The first section is always `totals`, with `groupBy` equal to `null` and at most one row.
- `sampling` is `exact` when every page view in the range was recorded, `sampled` when any part of the range is an estimate, and `none` when the API returned no rows.
- `sampleInterval` is the number of page views that each recorded event stands for. It is `null` on a row that `flarestat views` or `flarestat page` filled in because the API returned nothing for it.
- In `flarestat views` and `flarestat page`, a missing hour, day or week has `views` and `visits` equal to 0 when its data is exact. A sample can miss traffic, so missing periods in the sampled part of the range have `null` counts. The table prints `unknown`.
- In a `sampled` section, an hour or day with `sampleInterval` 1 is exact. An empty hour or day in the exact part of the range still shows 0. Other rows can miss views from the sampled part of the range.
- `warnings` holds zero or more of `sampled`, `coarse_sample`, and `no_rows`.

A failure looks like this:

```json
{
	"ok": false,
	"error": {
		"code": "range_unreachable",
		"message": "Cloudflare keeps 184 days. The earliest reachable instant is 2026-06-11T16:00:00.000Z.",
		"hint": "Use a --from on or after 2026-06-12."
	}
}
```

`error.hint` is present only when `flarestat` has a next step to suggest.

## Exit statuses

| Exit | `error.code`        | When                                                                      |
| ---- | ------------------- | ------------------------------------------------------------------------- |
| 0    | none                | Success, including a result with no rows.                                 |
| 1    | `api`, `network`    | The API returned an error or an unknown shape, or the request failed.     |
| 2    | `usage`             | Bad arguments, a bad date, or a range that ends before it starts.         |
| 3    | `auth`              | The token or the account id is missing, or Cloudflare rejected them.      |
| 4    | `range_unreachable` | The range starts more than 184 days ago, or Cloudflare refused the range. |

## Limits

- Cloudflare keeps 184 days of history. A range that starts earlier fails with exit 4 before `flarestat` sends a request.
- Most numbers are estimates. Cloudflare records every page view for about the last week and a sample of about 1 in 10 before that. The server picks the sample rate for each request, so `flarestat` asks for the days since midnight UTC 7 days ago on their own when a range starts more than 8 days ago. Those days stay exact, and the older ones are estimates.
- A coarse sample can return no rows for a range that has traffic. `flarestat` then prints the `no_rows` warning, not zero.
- `flarestat page` matches the path exactly. `/blog/hello-world` and `/blog/hello-world/` are different paths. Run `flarestat top paths` to see the recorded paths.
- Cloudflare answers at most 93 days per request. `flarestat` splits a longer range into requests of 93 days or fewer, plus one for the recent days, and merges the results.
- Each grouped section returns at most 10000 groups per 93 days. A dimension with more groups is cut off.

## Use with a coding agent

flarestat ships an [agent skill](./skills/flarestat/SKILL.md) that teaches an agent the commands and the rules below. To install it for Claude Code, link it into your skills folder:

```sh
ln -s "$(npm root --global)/flarestat/skills/flarestat" ~/.claude/skills/flarestat
```

The rules, if your agent does not read skills:

- Pass `--json` and parse stdout as one JSON document.
- Run each `flarestat` command on its own, with no `;`, `&&`, or pipe. Branch on `ok` and `error.code`. `range_unreachable` means the data is out of reach, not zero.
- Read `sampling` and `warnings` before you quote a number. Say "about" for a `sampled` number.
- Treat a `no_rows` warning as unknown. Retry a few minutes later before you report zero traffic.
- A visit is a page view whose referrer is another site. Page views that a visitor reaches from inside the site have 0 visits.

## Development

```sh
npm ci
npm run lint    # oxlint and oxfmt --check
npm run check   # tsc
npm test        # unit tests, no network
```

- `FLARESTAT_LIVE=1 npm test` also runs the live tests against your own account.
- `scripts/smoke.sh` packs the package, installs the tarball, and runs the installed command with no credentials.
- `scripts/probe.sh <from> <to> [graphql-dimension]` sends one raw GraphQL request with `curl`, to check flarestat against the API.
- A change in `src` or `skills` needs a changeset: run `npx changeset`. If a user would not notice the change, run `npx changeset add --empty`.

## License

[MIT](./LICENSE)

---

Cloudflare and the Cloudflare logo are trademarks and/or registered trademarks of Cloudflare, Inc. in the United States and other jurisdictions.
