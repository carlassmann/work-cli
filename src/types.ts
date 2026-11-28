type RestartPolicy = "manual" | "on-exit"

type ReadyCheck = {
  log: string
}

export type CommandConfig = {
  run: string
  label?: string
  cwd?: string
  env?: Record<string, string>
  autoStart?: boolean
  restart?: RestartPolicy
  ready?: ReadyCheck
  restartWhenChanged?: Array<string>
  route?: boolean
  routeName?: string
  portless?: boolean
}

export type DevConfig = {
  project: string
  idleTimeoutSeconds?: number
  maxTtlSeconds?: number
  env?: Record<string, string>
  worktrees?: {
    dir?: string
    setup?: string
  }
  commands: Record<string, CommandConfig>
}

export type WorkspaceRecord = {
  project: string
  workspace: string
  branch: string | null
  root: string
  sourceRoot?: string
}

export type Exposure =
  | { mode: "local" }
  | {
      mode: "cloudflare"
      machine: string
      domain: string
      tunnelId: string
      credentialsFile: string
    }
  | {
      mode: "tailscale"
      domain: string
      certFile: string
      keyFile: string
      port: number
      // Tailnet port that tailscale serve forwards to the proxy; URLs carry it unless it is 443.
      // Records written before it existed lack it and mean 443.
      servePort?: number
    }

export type CommandRecord = {
  id: string
  label: string
  command: string
  run: string
  route: string | null
  cwd: string
  log: string
  url: string | null
  localUrl?: string | null
  exposure?: Exposure
  backendPort?: number
  env?: Record<string, string>
  restart?: RestartPolicy
  ready?: ReadyCheck
  startedAt: string
  logOffset?: number
  idleTimeoutSeconds?: number
  maxTtlSeconds?: number
  ttlStartedAt?: string
  activityStartedAt?: string
  lastActivityAt?: string
  idleSockets?: Record<string, number>
  idleStoppedAt?: string
  idleStoppedSeconds?: number
  // Why a dead record without a usable exit status died: TTL expiry, a reboot, or while no workd watched it.
  stopReason?: "ttl" | "reboot" | "lost"
  pid: number
  exitedAt?: string
  exitCode?: number
  exitSignal?: string
}

export type WorkspaceState = WorkspaceRecord & {
  commands: Record<string, CommandRecord>
  idleTimeoutSeconds?: number
  maxTtlSeconds?: number
  env?: Record<string, string>
  exposure?: Exposure
  urls?: Record<string, string>
  worktreeFingerprint?: string
}

export const DAEMON_PROTOCOL_VERSION = 14

export type DaemonCommand =
  | {
      type: "run"
      config: DevConfig
      workspace: WorkspaceRecord
      command: string
      exposure: Exposure
      environment: Record<string, string>
    }
  | {
      type: "down"
      project: string
      workspace: string
      environment: Record<string, string>
    }
  | {
      type: "stop"
      project: string
      workspace: string
      command: string
      environment: Record<string, string>
    }
  | {
      type: "restart"
      config: DevConfig
      workspace: WorkspaceRecord
      command: string
      exposure: Exposure
      environment: Record<string, string>
    }
  | {
      type: "restartTracked"
      project: string
      workspace: string
      command: string
      environment: Record<string, string>
    }
  | {
      type: "prune"
      environment: Record<string, string>
    }
  | {
      type: "ping"
    }
  | {
      type: "shutdown"
    }
  | {
      type: "slotStatus"
    }

export type StartResult = {
  record: CommandRecord
  started: boolean
}

type DaemonResults = {
  ping: { pid: number }
  run: StartResult
  restart: StartResult
  restartTracked: StartResult
  down: Array<string>
  stop: boolean
  prune: number
  shutdown: { stopping: true }
  slotStatus: Array<PoolStatus>
}

// group: the PID leads its own process group, and every process left in that group holds the slot.
export type SlotHolder = { pid: number; startedAt: string; group: boolean }

export type SlotLease = {
  id: string
  pool: string
  holders: Array<SlotHolder>
  cwd: string
  label: string
  key?: string
  grantedAt: string
}

export type SlotWaiter = {
  id: string
  pool: string
  clientPid: number
  cwd: string
  label: string
  key?: string
  inheritedLease?: string
  queuedAt: string
}

export type PoolStatus = {
  pool: string
  limit: number
  leases: Array<SlotLease>
  waiting: Array<SlotWaiter>
}

// A slot stays held while any client connection on it is open or any of its holders lives.
export type SlotRequest = {
  type: "slotAcquire"
  pool: string
  clientPid: number
  cwd: string
  label: string
  // Kept across reconnects, so a waiter keeps its place when workd restarts.
  queuedAt: string
  key?: string
  inheritedLease?: string
}

// "done" tells workd the client finished normally; a client that vanishes without it was killed.
export type SlotClientMessage = { type: "hold"; pid: number; group: boolean } | { type: "done" }

export type SlotEvent =
  | { event: "queued"; position: number; holders: Array<SlotLease> }
  | { event: "granted"; lease: string; shared: boolean; limit: number }
  | { event: "held"; pid: number }
  | { event: "error"; error: string }

export type DaemonResultType<K extends DaemonCommand["type"]> = K extends keyof DaemonResults ? DaemonResults[K] : never

import type { ErrorTag } from "./result.js"

export type DaemonResponse<K extends DaemonCommand["type"] = DaemonCommand["type"]> =
  | {
      ok: true
      message?: string
      data: DaemonResultType<K>
    }
  | {
      ok: false
      error: string
      tag?: ErrorTag
    }
