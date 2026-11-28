const docs = {
  overview: `work is a tiny control plane for local development.

It reads work.config.js from the project root, treats git worktrees as named
workspaces, keeps command logs/state outside the terminal, and gives routed
commands stable local URLs.

work intentionally sits on top of existing tools:
  git       owns repositories, branches, and worktrees
  portless  owns HTTPS local routing and port allocation
  cloudflared owns remote routing and public TLS when --cloudflare is used
  tailscale owns private remote access when --tailscale is used

Core workflow:
  work init my-project
  work up feature-x --create
  work run -w feature-x web
  work status
  work urls feature-x
  work logs -f -w feature-x web
  work restart -w feature-x web
  work doctor
  work daemon status
  work prune
  work down feature-x

Expensive jobs (tests, builds, typechecks, browsers):
  work slot -- npm test     waits for a free slot on this machine, then runs`,

  config: `work.config.js is executable JavaScript.

Example:
  export default {
    project: "tilly",
    worktrees: {
      dir: "../tilly.worktrees",
      setup: "bun scripts/work-setup.ts",
    },
    commands: {
      web: {
        run: "bun run dev",
        autoStart: true,
        route: true,
      },
      sync: {
        run: "bun run dev:sync",
        autoStart: true,
        route: true,
      },
    },
  }

Workspace fields:
  env                 environment inherited by setup and every command
  maxTtlSeconds       seconds without worktree changes before commands stop, 0 disables
  idleTimeoutSeconds  stop the workspace after routed servers are idle, 0 disables

Global defaults: ~/.config/work/config.json, or $XDG_CONFIG_HOME/work/config.json.
Example: { "maxTtlSeconds": 3600 }
TTL precedence: WORK_MAX_TTL_SECONDS from the invoking shell, project maxTtlSeconds,
global maxTtlSeconds, then unlimited. 0 disables TTL at any level.
Set the project value in the main worktree's work.config.js for all its workspaces.
Values must be finite and non-negative.
TTL is idle time: any change in the worktree (an edit, a new or deleted file, a commit,
a checkout) restarts the window for every timed command in that workspace. Gitignored
files do not count. workd looks for changes once a minute and right before a command
would expire. Outside a git worktree, TTL counts from the start instead.
TTL is captured when a command starts. Automatic restarts preserve its window;
explicit restarts reset it and re-read env and global defaults. Tracked restarts
use the stored project setting. Changing defaults leaves running commands unchanged.
workd checks every second and stops expired commands
without restarting them, including commands with restart: "on-exit".
Deadlines survive daemon restarts. TTL requires a running daemon.

Idle timeout precedence: WORK_IDLE_TIMEOUT_SECONDS, project idleTimeoutSeconds,
global idleTimeoutSeconds, then disabled. Example global config for two hours:
  { "idleTimeoutSeconds": 7200, "maxTtlSeconds": 28800 }
Same validation and capture/restart rules as TTL. Explicit starts count as activity;
automatic restarts preserve the idle clock.
On Linux, workd samples backend TCP receive counters and new connections every 15s,
including closing/TIME-WAIT sockets to catch short requests between samples.
An open socket alone does not count. Received heartbeats and internal polling do.
Fixed PORTLESS_APP_PORT and Portless appPort settings are honored.
All routed commands must exceed their captured timeouts before workd stops every
command in the workspace. No routed commands means no idle stop. Disabled or unobservable routed commands prevent idle stops.
Activity timestamps and socket samples survive daemon restarts.
Requires Linux and ss from iproute2; macOS and other platforms do not idle-stop.
Sampling failures skip idle enforcement; TTL still applies. Traffic that opens and
vanishes entirely between samples can be missed. Stops can lag by one sample.
work ps shows stopped (idle 2h, 14:03:00); work up starts commands again.

Environment precedence:
  work.config.js env
  project .env.local
  workspace .env.local
  invoking shell
  command env

Command fields:
  run                 shell command to start
  label               optional display name
  cwd                 optional working dir relative to workspace
  env                 extra environment variables
  autoStart           included in work up
  restart             "manual" or "on-exit"
  ready               { log: "<regex>" } makes work wait match the current run's log
  restartWhenChanged  reserved for file-watch restarts
  route               true to publish a {command}-{workspace}-{project} URL
  routeName           override the first URL segment (default: command id)
  portless            false disables portless wrapping

Worktree fields:
  dir                 parent directory for created worktrees
  setup               shell command run after worktree creation and by work setup

Setup hook environment:
  WORK_PROJECT        project slug
  WORK_WORKSPACE      workspace slug
  WORK_ROOT           workspace root
  WORK_SOURCE_ROOT    root where work.config.js was read
  WORK_BRANCH         workspace branch, if known
  WORK_URL            web URL when a web route exists
  WORK_WEB_URL        same as WORK_URL
  WORK_<ID>_URL       full URL for each routed command id
  WORK_<ID>_WS_URL    WebSocket URL for each routed command id
  WORK_URLS           JSON object of routed command URLs
  WORK_WS_URLS        JSON object of routed command WebSocket URLs`,

  setup: `Setup hooks prepare a workspace before commands start.

Config:
  export default {
    worktrees: {
      setup: "bun scripts/work-setup.ts",
    },
  }

When setup runs:
  work up feature-x --create     after the worktree is created
  work setup feature-x           manually for an existing workspace
  work setup                     manually for the current workspace

Setup runs in the workspace root.

Environment:
  WORK_PROJECT        project slug
  WORK_WORKSPACE      workspace slug
  WORK_ROOT           workspace root
  WORK_SOURCE_ROOT    root where work.config.js was read
  WORK_BRANCH         workspace branch, if known
  WORK_URL            web URL when a web route exists
  WORK_WEB_URL        same as WORK_URL
  WORK_<ID>_URL       full URL for each routed command id
  WORK_<ID>_WS_URL    WebSocket URL for each routed command id
  WORK_URLS           JSON object of routed command URLs
  WORK_WS_URLS        JSON object of routed command WebSocket URLs

Configured commands receive the same routed URL variables.

Typical setup work:
  copy or generate .env.local
  select/create per-workspace cloud services
  sync remote env variables
  install dependencies when needed
  run one-shot codegen or schema pushes`,

  git: `work assumes git because workspaces are git worktrees.

git owns:
  repository discovery
  current branch detection
  branch creation
  worktree creation
  worktree checkout state

work owns:
  project/workspace naming
  when to ask before creating a worktree
  command state and logs for each workspace
  consistent URLs for routed commands

Commands using git:
  work init                 finds the git root when possible
  work up                   derives workspace from current branch
  work up feature-x         creates ../project.worktrees/feature-x when needed
  work create x --remote origin   fetches and tracks a remote branch
  work setup feature-x      resolves an existing worktree
  work run/restart/logs/ps  use current branch when workspace is omitted

State-only commands:
  ps/status/prune/daemon/docs/completions/shell-init/doctor do not need config
  logs/urls/stop/down/restart can use tracked state outside a project
  up/setup/run/cd need work.config.js

Why:
  git already knows branches and worktrees
  existing git tools keep working
  work can stay a small orchestration layer`,

  slot: `Many agents in parallel run many tests, builds and browsers at once and
overload the machine. work slot makes them take turns, per machine, across all
worktrees and projects. Nothing to register; prefix the command:

  work slot -- npm test
  work slot -- bun run typecheck
  work slot status

Every pool allows 2 jobs at once; a machine can change that in
~/.config/work/pools.json. Browsers that outlive their command use a named pool,
--key and --handoff-pid-file. Full reference: work slot --help`,

  daemon: `workd is the background supervisor.

The CLI auto-starts workd for:
  work up
  work run
  work restart
  work prune

Manual lifecycle:
  work daemon start
  work daemon status
  work daemon stop

Stopping workd leaves tracked commands running. Use work stop or work down to stop them.
After an upgrade, work daemon status reports a workd from the older build as outdated; the next command replaces it.

On Linux with a systemd user session, workd starts in its own transient scope
(work-workd-<state hash>-<time>.scope) through systemd-run. Otherwise it would stay in
the cgroup of whatever started it, and systemd kills that cgroup, with workd and every
command it supervises, when the terminal, IDE or agent session ends. The scope keeps the
caller's environment. When systemd-run is missing or fails, workd starts as a plain
detached child. WORK_DAEMON_SYSTEMD=0 skips systemd.
work daemon status and work doctor show the unit and warn when workd runs inside
another session's scope.

What workd owns:
  starting commands
  stopping commands
  restart command execution
  ps data when running
  recording exit status of dead commands
  restart: "on-exit"

Restart policy:
  restart: "manual"    do not restart after exit
  restart: "on-exit"   daemon restarts after process exits

maxTtlSeconds in project/global config or WORK_MAX_TTL_SECONDS stops commands after that long without
worktree changes. Expired commands stay stopped. Automatic restarts and daemon restarts preserve the TTL deadline.
Prune preserves records for supervised commands so their deadlines remain intact.

idleTimeoutSeconds in project/global config or WORK_IDLE_TIMEOUT_SECONDS stops
entire workspaces after all routed servers are idle. Set 7200 for two hours.
workd samples received bytes and new backend connections every 15s on Linux with ss.
Idle websockets do not keep commands alive. macOS is a no-op; TTL remains available.
Idle stops retain records for ps/logs and suppress on-exit restarts across daemon
restarts. work up or an explicit restart brings commands back. See work docs config.

Dead records:
  workd marks a dead command with its exit code or signal and exit time instead
  of dropping it, so work ps shows dead (exit 1, 12:04:31) and work logs still
  finds the run. The record stays until the command starts again, work stop,
  work down, or work prune. workd drops it on its own when the worktree is gone.

Update checks:
  work --version   version and commit stamped at build time; -dirty means local changes
  work updates     read cached status without network access or daemon startup
workd checks GitHub main in the background at startup and hourly. Checks never
block command supervision. Normal commands do no update-related I/O.
Cache: ~/.work-cli/updates.json, or $WORK_STATE_ROOT/updates.json.
Status includes the last successful check time; failures retain that result.
Checks time out after five seconds per request and retry after an hour.
Restart workd after rebuilding to load new build metadata.
WORK_NO_UPDATE_CHECK=1 disables checks. Builds with unknown commits skip checks.
work reports updates but does not install them.

The daemon communicates over a Unix socket in ~/.work-cli.
Logs and state remain file-based so they are inspectable.`,

  workspaces: `Workspace identity is project + workspace.

Project:
  required in work.config.js
  DNS-safe slug

Workspace:
  explicit CLI name, or current git branch slug
  DNS-safe slug

Worktree behavior:
  work up                 uses current worktree
  work up feature-x       starts ../project.worktrees/feature-x
  work up feature-x       asks before creating when missing
  work up feature-x --create     creates without asking
  work up feature-x --no-create  fails if missing

Branch resolution when creating:
  local branch feature-x         used as-is
  one remote has feature-x       fetched and tracked (like git checkout)
  --remote origin                fetches origin/feature-x first, fails if missing
  otherwise                      new branch from HEAD

Setup behavior:
  work up feature-x --create     runs worktrees.setup after creating
  work setup feature-x           reruns worktrees.setup for an existing workspace
  work setup                     runs setup for the current workspace`,

  urls: `Canonical URL shape:
  https://{command}-{workspace}-{project}.localhost[:port]

Examples:
  https://web-feature-x-tilly.localhost
  https://sync-feature-x-tilly.localhost
  https://api-fix-auth-my-app.localhost:1355

The port is the one the portless child would use, left out when it is 443.
work finds it the way Portless does: the port recorded in PORTLESS_STATE_DIR,
then a running proxy recorded in ~/.portless or /tmp/portless, then a running
proxy on 443, 80 or 1355, and only then PORTLESS_PORT. A command's own env
counts too. work reads it when it starts or restarts a command, so WORK_URL and
friends match the running proxy, and a restart moves older records to it.

A name longer than one DNS label (63 characters) is shortened the way Portless
shortens it: the first 56 characters, trailing dashes removed, then a dash and
the first 6 hex characters of its SHA-256:
  preview-ruler-fix-tabs-size-strip-instead-of-touch-t-syn-154ac3.localhost

With route: true:
  command id becomes first URL segment.

With route: true, routeName: "app":
  app-feature-x-tilly.localhost

Routed commands are started through portless:
  portless web-feature-x-tilly sh -lc "bun run dev"

Use WORK_<ID>_URL or work urls instead of building URLs by hand.`,

  portless: `work coexists with portless like it coexists with git.

portless owns:
  proxy startup
  HTTPS/TLS
  port allocation
  PORT/HOST/PORTLESS_URL injection
  route internals

work owns:
  project/workspace naming
  command orchestration
  logs/state
  consistent route names

For routed commands, work checks that portless exists and its proxy answers, then starts:
  portless {command}-{workspace}-{project} sh -lc "{run}"

Proxy down:
  On an unprivileged port, work up/run/restart start the proxy themselves:
    portless proxy start -p 1355 --https
  on the port work last saw it answer on (portless forgets its port when the
  proxy stops). On Linux with a systemd user manager it runs in its own
  work-portless-* scope, so it does not die with the terminal or agent thread
  that ran work. If that start fails, or the proxy needs sudo (:443) or runs as
  a startup service, they start nothing and print the command to run instead.

Example:
  portless web-feature-x-tilly sh -lc "bun run dev"

Install:
  install portless and make sure it is on PATH

Config:
  route: true              publish via portless under command id
  routeName: "app"         override first URL segment
  portless: false          do not wrap this command`,

  cloudflare: `Cloudflare Tunnel publishes routed commands with public HTTPS.

One-time machine setup:
  cloudflared tunnel login
  cloudflared tunnel create work-{machine}

Environment variables in a gitignored .env.local:
  WORK_CLOUDFLARE_DOMAIN     Cloudflare DNS zone, such as example.com
  WORK_CLOUDFLARE_TUNNEL_ID  UUID printed by tunnel create
  WORK_CLOUDFLARE_MACHINE    stable machine label

Recommended machine label:
  {owner}-{random 64-bit token}-{hostname}

Generate the token once:
  openssl rand -hex 8

Example:
  WORK_CLOUDFLARE_MACHINE=alice-7f3a91c8d2e4b6a8-laptop

Result:
  https://alice-7f3a91c8d2e4b6a8-laptop-web-feature-app.example.com

Keep the machine label stable and use a different value per machine. Do not
publish it in a public repository. The random element makes discovery difficult;
it does not authenticate users who already know the URL.

work loads project .env.local, then workspace .env.local, then the invoking
shell. Later sources override earlier ones. work strips WORK_CLOUDFLARE_*
before starting setup or dev commands. Other Cloudflare variables remain
available to commands that need them.

Run:
  work setup --cloudflare
  work up --cloudflare

An active Cloudflare workspace keeps that mode for later work run, restart, and
up calls. Switch modes with --switch (work up --local --switch), which stops the
workspace and starts its live commands again in the new mode; without --switch
work refuses, so a workspace that CI or another agent runs is not stopped by accident.

Use a single hostname label directly below the Cloudflare zone so Universal SSL
covers it. In WorkOS, allow https://*.example.com and the required callback path.`,

  tailscale: `--tailscale serves routed commands to your other tailnet devices.

Each routed command gets a stable HTTPS hostname on a domain you control:
  https://{command}-{workspace}-{project}.dev.example.com

One-time machine setup, guided:
  work tailscale setup

It points a wildcard DNS record *.dev.example.com at this machine's Tailscale
IPv4 address (automatic on Cloudflare DNS), gets a Let's Encrypt certificate
with acme.sh, offers to let Portless serve the domain on this machine too, and
saves the domain in ~/.config/work/config.json.

Manual alternative or overrides, in a gitignored .env.local:
  WORK_TAILSCALE_DOMAIN  wildcard domain, such as dev.example.com
  WORK_TAILSCALE_CERT    certificate (full chain) for *.dev.example.com
  WORK_TAILSCALE_KEY     private key for that certificate
  WORK_TAILSCALE_PORT    local proxy port (default 47443)
  WORK_TAILSCALE_SERVE_PORT  tailnet port (default 443; setup --serve-port saves it)
  WORK_TAILSCALE_DEFAULT     1 or 0, overrides setup --default

Run:
  work setup --tailscale
  work up --tailscale

After work tailscale setup --default, plain work up uses tailnet URLs on this
machine, except in a workspace that is still running locally.

work starts a small HTTPS proxy on 127.0.0.1 and points tailscale serve's TCP
port 443 at it, so no root is needed. When tailscale serve already uses 443 on
the machine (for example for another app), choose another tailnet port with
work tailscale setup --serve-port 9443; the URLs then end in :9443. The proxy
sends each request through the command's local Portless URL with
X-Forwarded-Host and X-Forwarded-Proto set to the public origin. When the last
Tailscale command stops, work stops the proxy and removes the forward. A
forward to a local port nothing listens on is taken over. When another tailscale
serve handler holds the serve port, work names it and prints the commands that
move it to another port.

WORK_URL and the other WORK_*_URL variables use the tailnet URLs, like
--cloudflare. The domain resolves to this machine's tailnet address, which
tailscale serve answers only for other devices. work tailscale setup offers to
let Portless (0.15.1 or newer) serve the domain here too:
  portless service install --tld localhost --tld dev.example.com
Portless then maps each name to 127.0.0.1 in /etc/hosts, so the same URLs open
on this machine. Portless must listen on 443; when its service has other custom
settings, setup prints the command instead of running it. Without it, use the
*.localhost URLs here.

An active Tailscale workspace keeps that mode for later work run, restart, and
up calls. Switch modes with --switch (work up --local --switch), which stops the
workspace and starts its live commands again in the new mode; without --switch
work refuses, so a workspace that CI or another agent runs is not stopped by accident.

In WorkOS or other OAuth providers, allow https://*.dev.example.com and the
callback path.`,

  commands: `CLI commands:
  work init [project]
    create work.config.js

  work create <workspace> [--remote <name>]
    create a git worktree without setup or commands

  work up [workspace] [--create|--no-create] [--remote <name>] [--cloudflare|--tailscale]
    start autoStart commands for a workspace

  work setup [workspace] [--cloudflare|--tailscale]
    run worktrees.setup for a workspace

  work down [workspace]
  work down --all
    stop tracked commands for a workspace, current project, or all projects

  work stop [workspace] <id>...
  work stop [-p project] [-w workspace] <id>...
    stop tracked commands

  work restart [workspace] <command>...
  work restart [-p project] [-w workspace] <command>...
    stop and start configured commands

  work restart [-p project] [-w workspace] --all
    stop and start autoStart commands, or tracked commands outside a project

  work wait [workspace] <id> [--timeout seconds]
  work wait [-p project] [-w workspace] <id> [--timeout seconds]
    wait until a routed command's URL answers; gives up after 60 seconds by default

  work run [workspace] <command>
  work run [-w workspace] <command>
    start one configured command, idempotently

  work ps [workspace] [-w workspace] [-a|--all]
    list tracked commands for a workspace (default: current), or all tracked state outside a project

  work status
    alias for work ps

  work watch [-a|--all] [-n seconds]
    live-refresh the work ps table until interrupted

  work logs [-f|--follow] [workspace] <command>
  work logs [-f|--follow] [-p project] [-w workspace] <command>
    print or stream captured stdout/stderr for one command

  work urls [-p project] [workspace]
    print known URLs for routed commands

  work doctor
    check git, config, portless, and command setup

  work prune
    remove dead process records

  work daemon <start|stop|status>
    manage background supervisor

  work completions <shell>
    print bash or zsh completion script

  work shell-init <shell>
    print shell init: completion plus cd wrapper

  work cd [workspace]
    print workspace root for shell cd

  work help [command|topic]
    show command help or topic help

  work docs [topic]
    show this reference`,
}

type DocsTopic = keyof typeof docs

export const docsTopics = Object.keys(docs) as Array<DocsTopic>

import { errResult, ok } from "./result.js"
import type { Result } from "./result.js"

export function docsText(topic: string | undefined): Result<string> {
  if (!topic) {
    return ok(docs.overview + `\n\nTopics:\n  ${docsTopics.join("\n  ")}\n\nRun: work docs <topic>`)
  }

  if (Object.hasOwn(docs, topic)) {
    return ok(docs[topic as DocsTopic])
  }

  return errResult("CLIError", `unknown docs topic: ${topic}. Try: ${docsTopics.join(", ")}`)
}
