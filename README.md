# bbta: black-box UX testing agent

bbta tests a web app the way a user does: from the outside, with no access to its source code. It drives a real Chrome browser through the app, learns the app's pages and flows across runs, and reports the defects a user would actually hit, each one with the evidence and a way to replay it.

Most end-to-end suites only check the paths someone remembered to script. bbta explores on its own, remembers what it found, and flags what changed the next time it looks.

> **Status: experimental.** bbta works end to end on the bundled example app (it plants a bug, detects it and replays it) and has been run against a real staging app with an authenticated login. It currently runs on macOS and drives Chrome through the [Interceptor](#requirements) CLI. Expect rough edges and breaking changes.

## What it does

- **Explores.** `bbta explore` crawls an app breadth-first, clicking, filling and submitting as a user would, within a policy you set (for example, never press "Delete account").

- **Learns across runs.** Every run adds to a persistent vault for the app: a site map of the states it has seen, named user flows, and timing baselines. Coverage and novelty are tracked, so you can see when exploration has saturated.

- **Finds defects with oracles.** Each step runs a set of checks that need no knowledge of the code:

  | Oracle | Catches |
  |---|---|
  | Console errors | JavaScript errors and warnings a user's browser logs |
  | Network errors | Failed or 5xx requests behind an action |
  | Duration drift | An action that has become much slower than its baseline |
  | DOM shape drift | A page whose structure changed unexpectedly between runs |
  | Vanished selectors | Controls that existed before and are now gone |
  | Inconsistency | The same element working in one state and dead in another |

- **Re-runs approved flows.** `bbta regress` replays the flows you've approved and reports drift and new defects, with exit codes you can use as a CI gate.

- **Watches on a schedule.** `bbta watch` does one full pass (health check, login, explore, inconsistency check) and alerts through Slack or a macOS notification when it finds something. `bbta schedule` installs it as a nightly job.

## Quick start

```sh
bun install

# Start the bundled example app (a small to-do list with plantable bugs)
bun examples/todo-app/server.ts            # http://localhost:18800

# In another terminal: create a vault for the app, explore it, list defects
bun bin/bbta.ts init todo http://localhost:18800
bun bin/bbta.ts explore todo
bun bin/bbta.ts defects todo

# Plant a bug and watch bbta catch it
#   http://localhost:18800/?plant=console-error   console error on "Add"
#   http://localhost:18800/?plant=network-500     /api/items fails on submit
#   http://localhost:18800/?plant=slow-add        2 s delay on "Add"
```

## Commands

| Command | What it does |
|---|---|
| `init <app> <base-url>` | Create a vault for an app |
| `probe <url> --vault <app>` | Check one URL and run the oracles |
| `explore <app>` | Crawl the app breadth-first, running oracles at each step |
| `regress <app>` | Re-run approved flows and report drift and defects |
| `defects <app>` | List defects, grouped (`--raw` for every occurrence) |
| `replay <defect-id>` | Open the page where a defect fired |
| `map <app>` | Draw the discovered site map |
| `coverage <app>` | States visited, novelty trend and saturation |
| `flows <app>` / `policy <app>` | Manage named flows and what actions are allowed |
| `inconsistency <app>` | Find elements that work in one state and fail in another |
| `watch <app>` / `schedule <app>` | One monitoring pass / install it as a nightly job |
| `auth <app>` | Store login credentials in the OS keychain for `watch` |
| `notify <app>` | Send alerts to a Slack webhook |
| `doctor` | Check the browser connection before a run |

Run `bun bin/bbta.ts --help` for every flag.

## How it's built

- **TypeScript on Bun**, strict mode, four runtime dependencies.

- **A narrow browser interface.** All browser control goes through one `BrowserDriver` interface, so adding a driver (Playwright, CDP) doesn't touch the rest of the system.

- **One writer for state.** Only `src/vault/accessors/` may write to disk, and every write is validated against a JSON schema. A check script enforces the boundary.

- **Tested.** Around 700 tests across 64 files, including acceptance tests that plant a bug in the example app and require bbta to detect and replay it. Some tests cover macOS-only pieces (launchd, Keychain).

```sh
bun run check    # typecheck, license headers, vault-boundary check, tests
```

## Requirements

- [Bun](https://bun.sh) 1.3 or later

- macOS, for scheduling (launchd) and credential storage (Keychain)

- Chrome, driven through the Interceptor CLI

## License

Apache-2.0. See [LICENSE](./LICENSE).
