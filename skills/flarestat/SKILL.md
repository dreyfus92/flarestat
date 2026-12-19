---
name: flarestat
description: Read Cloudflare Web Analytics page views, visits, top paths, referrers, and countries with the flarestat CLI. Use when asked about traffic, page views, visits, referrers, or a traffic spike on a site that uses Cloudflare Web Analytics.
---

# flarestat

`flarestat` reads Cloudflare Web Analytics data. It loads its token and account id by itself. Never read or print its config file.

Always pass `--json`. Stdout is one JSON document. Each command accepts `--days N`, or `--from` and `--to` as `YYYY-MM-DD` in UTC. A date-only `--to` includes that day. `--site HOST` limits the data to one host and its subdomains.

| Command                                | Answers                                                                                  |
| -------------------------------------- | ---------------------------------------------------------------------------------------- |
| `flarestat summary`                    | Totals, and the top 5 paths, referrers, and countries.                                   |
| `flarestat views --by hour\|day\|week` | Page views per UTC hour, day or Monday-based week.                                       |
| `flarestat top <dimension> --limit N`  | Top `paths`, `referrers`, `countries`, `devices`, or `browsers`.                         |
| `flarestat page <path>`                | Totals, days, referrers, and countries for one exact path, such as `/blog/hello-world/`. |
| `flarestat sites`                      | The hosts that send data.                                                                |

Run each `flarestat` command on its own, with no `;`, `&&`, pipe, or `echo`. The JSON carries the result, so branch on `ok` and `error.code` first. The exit status matches it.

| Exit | `error.code`        | Meaning                                                                                   |
| ---- | ------------------- | ----------------------------------------------------------------------------------------- |
| 0    | none                | Success. Read the sections.                                                               |
| 1    | `api`, `network`    | Cloudflare or the network failed. Retry once, then report the error.                      |
| 2    | `usage`             | Fix the arguments with `error.hint` or `flarestat <command> --help`.                      |
| 3    | `auth`              | The token or account id is missing or rejected. Tell the user. Do not look for the token. |
| 4    | `range_unreachable` | Cloudflare keeps 184 days. The data is out of reach. Never report it as zero.             |

Before you quote a number:

- Check `sampling` on each section. For `sampled`, say the number is an estimate from a sample. The exception is an hour or day with `sampleInterval` 1, which is exact.
- An hour, day or week with `views` equal to `null` has unknown traffic.
- A `no_rows` warning means unknown, not zero. Report zero only when a retry a few minutes later also returns no rows.
- A `page` result with no rows usually means the path did not match exactly. Check the trailing slash with `flarestat top paths`.
- A visit is a page view whose referrer is another site. Views referred by the site itself have 0 visits.
