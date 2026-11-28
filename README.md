# work

[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D20.12-brightgreen.svg)](https://nodejs.org)
[![status](https://img.shields.io/badge/status-experimental-yellow.svg)](#install)
[![deps](https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg)](package.json)

A workflow CLI for parallel git worktrees.

## The problem

You hit "new worktree" in Codex, or start Claude Code with `--worktree`. Now you want to actually _see_ what it built. So:

- install deps — easy
- get the env vars right — maybe
- get the supporting services (db, queue, sync server, …) isolated from the other worktrees — meh
- and now those isolated services need their own URLs and credentials threaded back into the env — urgh
- open a terminal for each long-running process — times every worktree you're juggling

Your agent runs for 30+ minutes, so you'd like to spin up the next worktree in parallel. Instead you have a pile of terminals open per workspace and you've lost track of which one is which.

The individual pieces are already solved:

| Tool                   | Solves                                            |
| ---------------------- | ------------------------------------------------- |
| `git worktree`         | coexisting checkouts per branch                   |
| [`portless`][portless] | stable `*.localhost` URLs, no port collisions     |

`work` is the glue: a per-workspace setup script, a config of long-running commands, a tiny supervisor, and a single CLI to drive it.

Zero runtime dependencies — just Node ≥ 20.12 stdlib. The full CLI ships as one ~30 KB JS file.

[portless]: https://github.com/vercel-labs/portless

## What you get

```sh
work create feature-x       # create a worktree without setup or processes
work create feature-x --remote origin  # fetch + track a remote branch
work up feature-x --create   # create worktree, run setup, start configured servers
work urls feature-x          # see where everything is reachable
work logs -f web             # tail one service
work down feature-x          # tear it all down
work slot -- npm test        # take turns with other agents on expensive jobs
```

Routed commands get a stable URL of the form:

```
https://{command}-{workspace}-{project}.localhost[:port]
# e.g. https://web-feature-x-tilly.localhost, https://sync-feature-x-tilly.localhost
```

The port is the one Portless listens on, left out when it is 443 (Portless on
`:1355` gives `https://web-feature-x-tilly.localhost:1355`). A name longer than
63 characters is shortened exactly like Portless shortens it, so the printed URL
is always the host Portless serves. Commands get these URLs as `WORK_URL` and
`WORK_<ID>_URL`; use those rather than building URLs by hand.

Logs and state live as plain files in `~/.work-cli/` so you can `cat`, `tail`, `jq` them.

## Install

Not on npm yet — clone and link locally with [Bun](https://bun.sh):

```sh
git clone https://github.com/ccssmnn/work-cli.git
cd work-cli
bun install
bun run build
bun link
```

Optional but recommended: install [`portless`][portless] (for `route: true` commands). Verify with `work doctor`.
When its proxy is down on an unprivileged port, `work up`, `run` and `restart` start it with `portless proxy start -p 1355 --https`. On Linux it runs in its own `work-portless-*` systemd scope, so it outlives the terminal or agent thread that started it. When that start fails, or the proxy needs sudo or its startup service, they start no routed command and print the exact command to run.

Shell integration (completion + `work cd`) — add to `~/.zshrc` or `~/.bashrc`:

```sh
eval "$(work shell-init zsh)"    # or: bash
```

## Remote HTTPS with Cloudflare Tunnel

Opt in per invocation; existing commands and setup scripts stay unchanged:

```sh
work setup --cloudflare
work up --cloudflare
```

Every routed command gets one stable HTTPS label:

```text
https://{machine}-{command}-{workspace}-{project}.example.com
```

`WORK_URL`, every `WORK_<ID>_URL`, WebSocket variants, and both JSON maps use these URLs. Normal commands remain on `*.localhost`.

One-time machine setup:

```sh
brew install cloudflared
cloudflared tunnel login
cloudflared tunnel create work-cbook
```

Put the settings in a gitignored `.env.local` at the project root:

```sh
WORK_CLOUDFLARE_DOMAIN=example.com
WORK_CLOUDFLARE_TUNNEL_ID=<tunnel UUID>
# Recommended: owner + random 64-bit token + hostname
WORK_CLOUDFLARE_MACHINE=carl-7f3a91c8d2e4b6a8-cbook
```

Generate the random token once with `openssl rand -hex 8`, keep the resulting machine value stable, and use a different value per machine. This makes URLs impractical to guess while preserving stable origins. It is obscurity, not authentication: anyone who learns a URL can open it. Do not publish the value in a public repository.

`work` loads `.env.local` from the project root, then the selected workspace;
the invoking shell overrides both. It removes all `WORK_CLOUDFLARE_*` values
before starting setup scripts or dev servers.
Other Cloudflare variables, such as `CLOUDFLARE_API_TOKEN`, remain available to
commands that need them. Once a workspace is running through Cloudflare,
`work run`, `work restart`, and `work up` inherit that mode without another flag.
To switch modes, add `--switch` (`work up --local --switch`): it stops the
workspace and starts its live commands again in the new mode. Without it `work`
refuses, so a workspace that CI or another agent runs is never stopped by accident.
`work ps` shows each command's mode; `work ps --json` has it as `mode`.
`cloudflared tunnel create` stores credentials in its standard directory; `work`
discovers them automatically.

The domain must use Cloudflare DNS. Keeping the complete work name in one label, directly below the zone, allows standard Universal SSL to cover it. `work` creates each exact DNS CNAME and keeps one machine-wide connector synchronized with active commands. DNS records remain stable after commands stop.

In WorkOS, allow CORS origin `https://*.example.com` and the required non-default redirect wildcard, such as `https://*.example.com/callback`. Published Tunnel hostnames remain internet-reachable; the random label only makes discovery difficult.

## Private HTTPS on your tailnet with Tailscale

Open previews from your phone or tablet with a real certificate, without making
them public:

```sh
work setup --tailscale
work up --tailscale
```

Every routed command gets a stable hostname on a domain you control:

```text
https://{command}-{workspace}-{project}.dev.example.com
```

The name resolves to this machine's Tailscale address, so only devices in your
tailnet can reach it. Because each workspace has its own hostname, sessions and
cookies stay separate, and an OAuth provider needs a single wildcard redirect URI.

One-time machine setup, guided:

```sh
work tailscale setup
```

It asks for the domain, points `*.dev.example.com` at this machine's Tailscale
address, gets a Let's Encrypt certificate with [acme.sh](https://github.com/acmesh-official/acme.sh)
(offering to install it with Homebrew), and saves the domain in
`~/.config/work/config.json`. With Cloudflare DNS it does all of this itself
with an API token scoped to "Edit zone DNS" on that zone; with other providers
it prints the record and the certificate command. It also offers to let Portless
serve the domain on this machine (see below). Running it again only redoes
what is missing or about to expire, and `work doctor` reports both.

To configure it by hand instead, put these in a gitignored `.env.local`:

```sh
WORK_TAILSCALE_DOMAIN=dev.example.com
WORK_TAILSCALE_CERT=~/path/to/fullchain.pem
WORK_TAILSCALE_KEY=~/path/to/key.pem
# WORK_TAILSCALE_PORT=47443   local proxy port
# WORK_TAILSCALE_SERVE_PORT=443   tailnet port
# WORK_TAILSCALE_DEFAULT=1   use tailnet URLs without --tailscale
```

If `tailscale serve` already uses port 443 on the machine, for another app,
give previews another tailnet port. The URLs then carry it:

```sh
work tailscale setup --serve-port 9443
# https://web-feature-x-myapp.dev.example.com:9443
```

To make tailnet URLs the default on a machine, so plain `work up` and
`work urls` give them, run `work tailscale setup --default`. A workspace that
is still running locally keeps local mode until `work down`.

`work` starts a small HTTPS proxy on `127.0.0.1` and points `tailscale serve`'s
TCP port 443 at it, so no root is needed. Each request goes through the command's
local Portless URL with `X-Forwarded-Host` and `X-Forwarded-Proto` set to the
tailnet origin, so the app sees the same `*.localhost` host as locally. Renewed
certificate files are picked up automatically. When the last Tailscale command
stops, `work` stops the proxy and removes the port 443 forward.

`WORK_URL` and the other `WORK_*_URL` variables use the tailnet URLs, as with
Cloudflare. The domain resolves to the machine's own tailnet address, which
`tailscale serve` answers only for other devices. So that the same URLs open on the
machine itself, `work tailscale setup` offers to reinstall the Portless service
with the domain as a second TLD (Portless 0.15.1 or newer):

```sh
portless service install --tld localhost --tld dev.example.com
```

Portless then registers `{command}-{workspace}-{project}.dev.example.com` next to
the `.localhost` name and points it at `127.0.0.1` in `/etc/hosts`. Without it,
use the `*.localhost` URLs on the machine itself. Like Cloudflare mode,
the workspace keeps Tailscale mode for later `run`, `restart`, and `up` calls;
switch back with `--local --switch`. When another `tailscale serve` handler
holds port 443, `work` names it and prints the commands that move it to 8443;
a stale forward to a local port nothing listens on is taken over. In WorkOS or another OAuth provider, allow
`https://*.dev.example.com` and the callback path.

## Example: a real workflow

A real `work.config.js` from [tilly][tilly] — an Astro PWA with a [Jazz][jazz] sync server. Each workspace gets its own isolated sync server, and the web app is told which sync URL to talk to via env var:

```js
// tilly/work.config.js
export default {
  project: "tilly",
  worktrees: {
    dir: "../tilly.worktrees",
    setup: "bun scripts/work-setup.ts",
  },
  commands: {
    sync: {
      run: 'bunx jazz-run sync --port "$PORT" --host "$HOST"',
      autoStart: true,
      route: true,
    },
    web: {
      run: 'PUBLIC_JAZZ_SYNC_SERVER="$WORK_SYNC_WS_URL" astro dev --port "$PORT" --host "$HOST"',
      autoStart: true,
      route: true,
    },
  },
}
```

`scripts/work-setup.ts` does the per-worktree prep — copy `.env.local`, run codegen, whatever the workspace needs. It receives:

| Env var            | What it points to                                        |
| ------------------ | -------------------------------------------------------- |
| `WORK_ROOT`        | the workspace (worktree) being set up                    |
| `WORK_SOURCE_ROOT` | the **main repo** — useful for copying `.env.local` etc. |
| `WORK_WORKSPACE`   | slugified branch name                                    |
| `WORK_PROJECT`     | project slug from config                                 |
| `WORK_URL`         | primary routed URL (the `web` command, if routed)        |
| `WORK_WEB_URL`     | same as `WORK_URL`                                       |
| `WORK_SYNC_URL`    | full URL for the `sync` command, if routed               |
| `WORK_SYNC_WS_URL` | WebSocket URL for the `sync` command, if routed          |
| `WORK_URLS`        | JSON of all routed URLs, keyed by command id             |
| `WORK_WS_URLS`     | JSON of WebSocket URLs, keyed by command id              |

`WORK_SOURCE_ROOT` always resolves to the main worktree via `git worktree list`, so it works the same whether you ran `work` from the main repo or from another worktree.
Configured commands receive the same routed URL variables.

Set a global default in `~/.config/work/config.json`:

```json
{ "maxTtlSeconds": 3600 }
```

With `XDG_CONFIG_HOME` set, work reads `$XDG_CONFIG_HOME/work/config.json` instead.
Set `maxTtlSeconds` at the top level of the main worktree's `work.config.js` to
override the global default for that project's workspaces. Use
`export WORK_MAX_TTL_SECONDS=3600` to override both for commands started from that
shell. Precedence is env, project config, global config, then unlimited.
Values must be finite, non-negative seconds; `0` disables TTL at any level.

TTL counts idle time, not lifetime: commands stop once the worktree has gone
`maxTtlSeconds` without a change. Any edit, new or deleted file, commit, or checkout
restarts the window for every timed command in that workspace; gitignored files
don't count. The daemon looks for changes once a minute and again right before a
command would expire. Outside a git worktree, TTL counts from when the command started.

The daemon captures TTL when each command starts and checks expiry every second.
Automatic restarts and daemon restarts preserve the deadline. Explicit restarts
reset it and read the current env and global default. Restarts from tracked state
use the stored project setting. Changing a default leaves running commands on
their original deadline. Expired commands stay stopped, even with `restart: "on-exit"`.
TTL requires a running daemon.

<!-- written with gpt-6 in codex -->

On Linux with a systemd user session, the CLI starts workd in its own transient
scope (`work-workd-<hash>-<time>.scope`) via `systemd-run --user --scope`. Without
it, workd stays in the cgroup of the terminal, IDE or agent thread that started it,
and systemd kills workd and all its commands when that session ends. The scope
inherits the caller's environment like a plain child would. If `systemd-run` is
missing or fails, workd starts as a detached child as before; `WORK_DAEMON_SYSTEMD=0`
forces that. `work daemon status` and `work doctor` print the unit workd runs in
and warn when it is another session's scope.

`bun run build` stamps the Git commit into the CLI. `work --version` shows it;
`-dirty` means the build includes uncommitted changes. Builds without Git metadata
show an unknown commit and skip update checks.

workd checks GitHub's `main` at startup and hourly, without blocking process
supervision or daemon startup. A long-running workd checks the build currently
installed on disk, so a rebuild without a daemon restart is still covered.
`work updates` reads the result from `~/.work-cli/updates.json`, shows when it was
checked, and prints the update command (`git pull`, `bun install`, `bun run build`
in the checkout, then a daemon restart). When an update is available, commands
print `work <new> available (installed <old>). Update: …` on stderr, at
most once a day per new commit. They read only the file workd caches, so
they never wait on the network, and skip the notice for `--json`; an unknown flag or command error mentions
the available update instead, since the flag may come from a newer build. Normal
commands do no network I/O; they only read the cached status. Checks time out after five seconds per request;
failed checks retain the last successful result and retry after an hour. A recent
attempt also suppresses another check after a daemon restart. Cache entries belong
to the installed commit, so another build cannot reuse an old "up to date" result.

Start workd with `work daemon start` to enable checks. Stop/start it after rebuilding
to load the new build. `WORK_NO_UPDATE_CHECK=1` disables checks when workd starts,
and the notice in any command.
Checks report available updates; they do not install them.

<!-- written with gpt-6 in codex -->

Day in the life:

```sh
# Codex finishes a worktree on the `chat-streaming` branch.
# Spin it up — creates ../tilly.worktrees/chat-streaming, runs setup, starts both servers.
work up chat-streaming --create

# Wait until the web app answers, then open the URL it prints. Sync server is already wired up via the env var.
# work wait gives up after 60 seconds; --timeout 300 waits longer.
open "$(work wait chat-streaming web)"

# Meanwhile, the agent is grinding for 30 minutes. Start the next worktree in parallel.
work up image-uploads --create

# Or just create a clean worktree without setup or servers.
work create refactor-sidebar

# Need to debug? Tail the sync server logs. work logs shows the current run;
# -n 50 keeps the last lines, --all includes earlier runs.
work logs -f -w chat-streaming sync

# Changed shared code? Restart both servers in one go.
work restart chat-streaming web sync

# Done with this branch — stop everything.
work down chat-streaming
```

At any moment:

```sh
work ps           # what's running here
work ps feature-x # what's running in another workspace
work ps -a        # what's running everywhere
work watch        # live-refresh the ps table
work watch -a     # live-refresh everything
work urls         # routed URLs for the current workspace
work doctor       # diagnose anything broken
```

`work up`, `run` and `restart` watch fresh commands for 1.5 seconds. A command that
exits in that time is reported as `failed` with its exit status and the last lines
of this run, and `work` exits non-zero. An exit with code 0 prints `exited` instead:

```
failed web pid=41213 exited with code 1
  Error: listen EADDRINUSE: address already in use :::3000
web exited right after starting. Logs: work logs -p my-app -w main web
```

For scripts and agents, `work ps --json` (or `status --json`) and `work urls --json`
print arrays of `{ project, workspace, command, ... }` objects. They leave out stored
environments and credentials, and print `[]` when nothing matches. `work urls --json`
also gives each route's `localUrl`, its `*.localhost` URL on this machine, which
reaches the command without Tailscale or Cloudflare Access in between.

Every start writes a `── work: start <command> <time>` line into the command's log,
and `work logs` prints only the output since then. `-n 50` keeps the last lines,
`--all` includes earlier runs. Logs stay readable after a crash: workd keeps the
dead record with its exit code until the command starts again, `work stop`,
`work down`, or `work prune`, so `work ps` shows `dead (exit 1, 12:04:31)`.
It also says why a command without an exit code is gone: `stopped (idle 30m, …)`,
`stopped (ttl 1h, …)`, `dead (reboot, …)`, or `dead (exit unknown, …)` when it died
while no workd watched it (workd restarted or its session ended). `work up` and
`work wait` repeat that reason, and `work wait` on a command that is not tracked
says whether the workspace runs in another mode.

Commands without a URL can say when they are ready:

```js
convex: { run: "bunx convex dev", ready: { log: "Convex functions ready" } },
```

`work wait convex` then waits for a matching line in the current run.
`work wait <command> --log <regex>` does the same ad hoc.

### Adopting a worktree created by another tool

If a worktree already exists — created by `git worktree add` directly, Codex, Claude Code, or anything else — `cd` into it and let `work` derive everything from the current branch:

```sh
cd /path/to/the/worktree
work setup        # run the per-workspace setup script against this worktree
work up           # start the configured servers (no --create needed)
```

The workspace name is the slugified branch name. The worktree root is `$PWD`. No path flag needed.

### Checking out a remote branch

When the worktree doesn't exist yet, `work create` (and `work up --create`) resolves the branch like `git checkout` does:

1. a local branch with that name → used as-is
2. exactly one remote has the branch → fetched, then checked out as a local tracking branch
3. otherwise → a new branch off `HEAD`

To grab a branch you've never fetched, name the remote — `work` fetches it first and fails if the branch doesn't exist there:

```sh
work create feature-x --remote origin
work up feature-x --create --remote origin   # same, plus setup + servers
```

Branch names keep their real spelling; only the workspace slug is normalized (`feat/foo` → workspace `feat-foo`, branch stays `feat/foo`).

[tilly]: https://github.com/ccssmnn/tilly
[jazz]: https://jazz.tools

## Limit heavy jobs across agents

Many agents in parallel means many test runs, builds and browsers at once, and
the machine stalls. Prefix expensive commands with `work slot --`; they then
take turns across all worktrees on this machine. Nothing to register:

```sh
work slot -- bun run check           # waits for a free slot, runs, releases
work slot status                     # who holds which slot, who waits
```

Each pool allows 2 jobs at once. A machine can change that in
`~/.config/work/pools.json`, e.g. `{ "*": 3, "browser": 4 }`. Tell your agents
once, e.g. in `AGENTS.md`: "Run tests, builds and typechecks through
`work slot --`."

A browser outlives the command that opened it. `--handoff-pid-file` keeps the
slot for the daemon until it exits, and `--key` lets every command of one
session share that slot. A wrapper for `agent-browser`:

```sh
#!/bin/sh
session=${AGENT_BROWSER_SESSION:-default}
previous=
for arg; do [ "$previous" = --session ] && session=$arg; previous=$arg; done
exec work slot browser --key "$session" \
  --handoff-pid-file "$XDG_RUNTIME_DIR/agent-browser/$session.pid" \
  -- agent-browser "$@"
```

Set an idle timeout (`--idle-timeout` or agent-browser's `idleTimeout` config)
so forgotten sessions give their slot back. See `work slot --help`.

## Reference

```sh
work --help              # all subcommands
work <command> --help    # one subcommand
work help run            # same help, command form
work docs                # list built-in topics (config, urls, daemon, …)
work docs config         # full config field reference
work docs setup          # setup-hook env vars
```

## Development

Requires [Bun](https://bun.sh) for the dev loop. Build targets Node ≥ 20.12 with zero runtime dependencies.

```sh
bun run dev -- doctor   # run the CLI from source
bun test                # node:test runner
bun run check           # typecheck + lint + knip
bun run build           # emit dist/
```

## License

[MIT](LICENSE) © Carl Assmann
