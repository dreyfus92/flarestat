# flarestat

## 0.2.0

### Minor Changes

- [#22](https://github.com/dreyfus92/flarestat/pull/22) [`5348381`](https://github.com/dreyfus92/flarestat/commit/5348381e4db81e28a0de75e730c8cea29ffdf558) Thanks [@Sonike](https://github.com/Sonike)! - Adds `flarestat views --by hour` to show page views and visits for every UTC hour in a range

## 0.1.2

### Patch Changes

- [#14](https://github.com/dreyfus92/flarestat/pull/14) [`a95fcf8`](https://github.com/dreyfus92/flarestat/commit/a95fcf825621b354b872d9ea938159173919cf31) Thanks [@dreyfus92](https://github.com/dreyfus92)! - Shows a sampled week with no rows as unknown in `flarestat views --by week`, instead of 0. With `--json`, `views` and `visits` are `null` on those weeks

- [#15](https://github.com/dreyfus92/flarestat/pull/15) [`bd2abff`](https://github.com/dreyfus92/flarestat/commit/bd2abff08327a53fa9e27496d0f43d05c13b2f19) Thanks [@dreyfus92](https://github.com/dreyfus92)! - Lists every day of the range in `flarestat page`, instead of only the days with rows. A missing day is 0 when the data is exact and unknown when it is sampled

- [#12](https://github.com/dreyfus92/flarestat/pull/12) [`ac3fc7b`](https://github.com/dreyfus92/flarestat/commit/ac3fc7b04613a2005bf09af8a0feb7382d03f0fa) Thanks [@dreyfus92](https://github.com/dreyfus92)! - Shows a sampled day with no rows as unknown in `flarestat views --by day`, instead of 0. With `--json`, `views` and `visits` are `null` on those days

- [#23](https://github.com/dreyfus92/flarestat/pull/23) [`f6ddf1a`](https://github.com/dreyfus92/flarestat/commit/f6ddf1a1e172e1be7009b44e7b5dc0819749ad62) Thanks [@dreyfus92](https://github.com/dreyfus92)! - Keeps the last 7 days exact when the range starts more than 8 days ago, instead of returning estimates for the whole range

## 0.1.1

### Patch Changes

- [#3](https://github.com/dreyfus92/flarestat/pull/3) [`16fa809`](https://github.com/dreyfus92/flarestat/commit/16fa8095290c6d144ad065278a0885604c11cc1b) Thanks [@dreyfus92](https://github.com/dreyfus92)! - Fixes `flarestat --help` and `flarestat --version` reporting 0.0.0 instead of the installed version

## 0.1.0

### Minor Changes

- [`927c414`](https://github.com/dreyfus92/flarestat/commit/927c414227ff7e962ddcf405a2c9b919cc98340f) Thanks [@dreyfus92](https://github.com/dreyfus92)! - Adds the first release of flarestat, a CLI built for agents to read Cloudflare Web Analytics. It ships the `summary`, `views`, `top`, `page`, and `sites` commands, `--json` output for agents, and an agent skill in `skills/flarestat`.
