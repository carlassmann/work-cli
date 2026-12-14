import crypto from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type net from "node:net"
import { debugLog, describe } from "./result.js"
import { isTrackedPidRunning, pidNamespace, processElapsedMs } from "./shell.js"
import { stateRoot } from "./state.js"
import type { PoolStatus, SlotEvent, SlotClientMessage, SlotHolder, SlotLease, SlotRequest, SlotWaiter } from "./types.js"

type Waiter = SlotWaiter & { socket: net.Socket }
type Pool = { leases: Array<SlotLease>; waiting: Array<Waiter> }

// Pools need no registration: any name works and gets the "*" limit, or this one.
const DEFAULT_POOL_LIMIT = 2
const ANY_POOL = "*"
const KILL_GRACE_MS = 3_000

const pools = new Map<string, Pool>()
const connections = new Map<string, Set<net.Socket>>()
const leaseOfSocket = new WeakMap<net.Socket, string>()
const groupsOfSocket = new WeakMap<net.Socket, Array<number>>()
const finishedSockets = new WeakSet<net.Socket>()

function poolsConfigFile() {
  const configHome = process.env["XDG_CONFIG_HOME"] || path.join(os.homedir(), ".config")
  return path.join(configHome, "work", "pools.json")
}

function leasesFile() {
  return path.join(stateRoot(), "slots.json")
}

async function readPoolLimits(): Promise<Map<string, number>> {
  try {
    const parsed = JSON.parse(await fs.readFile(poolsConfigFile(), "utf8")) as Record<string, unknown>
    return new Map(Object.entries(parsed).filter((entry): entry is [string, number] => Number.isInteger(entry[1]) && (entry[1] as number) > 0))
  } catch (cause) {
    if (!(cause && typeof cause === "object" && "code" in cause && cause.code === "ENOENT")) {
      debugLog("slots", `read ${poolsConfigFile()}: ${describe(cause)}`)
    }
    return new Map()
  }
}

function limitFor(limits: Map<string, number>, name: string) {
  return limits.get(name) ?? limits.get(ANY_POOL) ?? DEFAULT_POOL_LIMIT
}

function pool(name: string): Pool {
  let existing = pools.get(name)
  if (!existing) {
    existing = { leases: [], waiting: [] }
    pools.set(name, existing)
  }
  return existing
}

function send(socket: net.Socket, event: SlotEvent) {
  if (!socket.destroyed) socket.write(`${JSON.stringify(event)}\n`)
}

// Fields after the command name: state, ppid, pgrp, ...
function procStat(pid: string | number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    return { zombie: state === "Z", group: Number(group) }
  } catch {
    return null
  }
}

function isZombie(pid: number) {
  return process.platform === "linux" && procStat(pid)?.zombie === true
}

// Zombies still receive signals, so on Linux a group without a living leader is checked member by member.
function groupAlive(leader: number) {
  if (signalReaches(leader) && !isZombie(leader)) return true
  if (process.platform !== "linux") return signalReaches(-leader)
  return readdirSync("/proc").some((entry) => {
    if (!/^\d+$/.test(entry)) return false
    const stat = procStat(entry)
    return stat !== null && stat.group === leader && !stat.zombie
  })
}

function signalReaches(target: number) {
  try {
    process.kill(target, 0)
    return true
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "EPERM"
  }
}

// PIDs are only reused after death, and the 500ms reaper notices the death first.
function holderAlive(holder: SlotHolder) {
  if (holder.group) return groupAlive(holder.pid)
  return signalReaches(holder.pid) && !isZombie(holder.pid)
}

function leaseAlive(lease: SlotLease) {
  return (connections.get(lease.id)?.size ?? 0) > 0 || lease.holders.some(holderAlive)
}

export async function loadPersistedLeases() {
  let leases: Array<SlotLease>
  try {
    leases = JSON.parse(await fs.readFile(leasesFile(), "utf8")) as Array<SlotLease>
  } catch {
    return
  }
  for (const lease of leases) {
    const holders: Array<SlotHolder> = []
    for (const holder of lease.holders ?? []) {
      // A group may outlive its leader, so only a lone PID can be checked against its start time.
      if (holder.group ? holderAlive(holder) : await isTrackedPidRunning(holder.pid, holder.startedAt)) holders.push(holder)
    }
    if (holders.length > 0) pool(lease.pool).leases.push({ ...lease, holders })
  }
  await persistLeases()
}

let persisting: Promise<void> = Promise.resolve()

// Client connections end with workd; holders survive its restart.
export function persistLeases() {
  persisting = persisting.then(async () => {
    const leases = [...pools.values()].flatMap((entry) => entry.leases.filter((lease) => lease.holders.length > 0))
    const file = leasesFile()
    const tmp = `${file}.tmp.${process.pid}`
    try {
      await fs.writeFile(tmp, `${JSON.stringify(leases, null, 2)}\n`)
      await fs.rename(tmp, file)
    } catch (cause) {
      debugLog("slots", `persist leases: ${describe(cause)}`)
    }
  })
  return persisting
}

// A request may join an existing lease instead of taking a new slot: a nested call
// inherits its parent's lease, and calls with the same key (e.g. one browser session) share one.
function joinableLease(entry: Pool, request: { inheritedLease?: string; key?: string }) {
  return entry.leases.find((lease) =>
    lease.id === request.inheritedLease || (request.key !== undefined && lease.key === request.key))
}

function connect(socket: net.Socket, leaseId: string) {
  leaseOfSocket.set(socket, leaseId)
  const open = connections.get(leaseId) ?? new Set()
  open.add(socket)
  connections.set(leaseId, open)
}

async function admit(name: string) {
  const entry = pool(name)
  if (entry.waiting.length === 0) return
  const limit = limitFor(await readPoolLimits(), name)
  const stillWaiting: Array<Waiter> = []

  for (const waiter of entry.waiting) {
    if (waiter.socket.destroyed) continue
    const joinable = joinableLease(entry, waiter)
    if (joinable) {
      connect(waiter.socket, joinable.id)
      send(waiter.socket, { event: "granted", lease: joinable.id, shared: true, limit })
      continue
    }
    if (entry.leases.length >= limit) {
      stillWaiting.push(waiter)
      continue
    }
    const { socket, queuedAt: _queuedAt, clientPid: _clientPid, inheritedLease: _inheritedLease, ...request } = waiter
    entry.leases.push({ ...request, holders: [], grantedAt: new Date().toISOString() })
    connect(socket, request.id)
    send(socket, { event: "granted", lease: request.id, shared: false, limit })
  }

  entry.waiting = stillWaiting
  stillWaiting.forEach((waiter, index) => send(waiter.socket, { event: "queued", position: index + 1, holders: entry.leases }))
}

export function handleSlotConnection(socket: net.Socket, request: SlotRequest) {
  const entry = pool(request.pool)
  const waiter: Waiter = {
    id: crypto.randomUUID(),
    pool: request.pool,
    clientPid: request.clientPid,
    cwd: request.cwd,
    label: request.label,
    queuedAt: request.queuedAt,
    ...(request.key !== undefined ? { key: request.key } : {}),
    ...(request.inheritedLease !== undefined ? { inheritedLease: request.inheritedLease } : {}),
    socket,
  }
  const position = entry.waiting.findIndex((other) => other.queuedAt > waiter.queuedAt)
  entry.waiting.splice(position === -1 ? entry.waiting.length : position, 0, waiter)

  let buffer = ""
  socket.on("data", (chunk) => {
    buffer += chunk
    let newline: number
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      void Promise.resolve()
        .then(() => handleClientMessage(socket, request.pool, JSON.parse(line) as SlotClientMessage))
        .catch((cause) => send(socket, { event: "error", error: describe(cause) }))
    }
  })
  socket.on("close", () => {
    if (!finishedSockets.has(socket)) terminateCommands(socket)
    entry.waiting = entry.waiting.filter((other) => other.socket !== socket)
    const leaseId = leaseOfSocket.get(socket)
    if (leaseId) connections.get(leaseId)?.delete(socket)
    void reap(request.pool)
  })

  void admit(request.pool)
}

async function handleClientMessage(socket: net.Socket, name: string, message: SlotClientMessage) {
  if (message.type === "done") return finishedSockets.add(socket)
  return hold(socket, name, message)
}

const terminating = new Set<number>()

// Without work slot, killing the agent's process group would end the command too. The command
// runs in its own group, so when its client is killed, end the command the same way. A harness
// that gets no reaction to SIGTERM kills the group, so a command ignoring it is killed too.
function terminateCommands(socket: net.Socket) {
  const groups = groupsOfSocket.get(socket) ?? []
  for (const group of groups) {
    signalGroup(group, "SIGTERM")
    terminating.add(group)
  }
  if (groups.length > 0) setTimeout(() => killTerminating(groups), KILL_GRACE_MS).unref()
}

// A restarting workd forgets the grace period, so it ends what it already started ending.
export function killTerminatingCommands() {
  killTerminating([...terminating])
}

function killTerminating(groups: Array<number>) {
  for (const group of groups) {
    if (terminating.delete(group) && groupAlive(group)) signalGroup(group, "SIGKILL")
  }
}

function signalGroup(group: number, signal: NodeJS.Signals) {
  try {
    process.kill(-group, signal)
  } catch {}
}

// Adds a process to the caller's lease: its command, and later any long-lived process it started.
async function hold(socket: net.Socket, name: string, request: Extract<SlotClientMessage, { type: "hold" }>) {
  const lease = pool(name).leases.find((candidate) => candidate.id === leaseOfSocket.get(socket))
  if (!lease) return send(socket, { event: "error", error: "no slot is held on this connection" })
  // pid 0 and negative pids address workd's own process group; pid 1 is init.
  if (!Number.isInteger(request.pid) || request.pid <= 1) return send(socket, { event: "error", error: `invalid pid ${request.pid}` })
  const pid = pidSeenByWorkd(request)

  // A group outlives a leader that exits right after starting background work.
  const elapsed = pid === null ? null : await processElapsedMs(pid) ?? (request.group && groupAlive(pid) ? 0 : null)
  if (pid === null || elapsed === null) return send(socket, { event: "error", error: `pid ${request.pid} is not running` })

  if (request.group) groupsOfSocket.set(socket, [...groupsOfSocket.get(socket) ?? [], pid])
  if (!lease.holders.some((holder) => holder.pid === pid)) {
    lease.holders.push({ pid, group: request.group, startedAt: new Date(Date.now() - elapsed).toISOString() })
    await persistLeases()
  }
  send(socket, { event: "held", pid: request.pid })
}

// In a sandbox with its own PID namespace, the client's PIDs name other processes here (often kernel
// threads that never exit). /proc/<pid>/status lists each process's IDs from workd's namespace inward.
function pidSeenByWorkd(request: Extract<SlotClientMessage, { type: "hold" }>) {
  if (!request.pidNamespace || request.pidNamespace === pidNamespace("self")) return request.pid
  const field = request.group ? "NSpgid" : "NSpid"
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || pidNamespace(Number(entry)) !== request.pidNamespace) continue
    const ids = namespacedIds(entry, field)
    if (ids?.at(-1) === request.pid) return ids[0]!
  }
  return null
}

function namespacedIds(pid: string, field: "NSpid" | "NSpgid") {
  try {
    const line = readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find((candidate) => candidate.startsWith(`${field}:`))
    return line?.slice(field.length + 1).trim().split(/\s+/).map(Number)
  } catch {
    return undefined
  }
}

async function reap(name: string) {
  const entry = pool(name)
  let changed = false
  for (const lease of entry.leases) {
    const living = lease.holders.filter(holderAlive)
    if (living.length !== lease.holders.length) {
      lease.holders = living
      changed = true
    }
  }
  const released = entry.leases.filter((lease) => !leaseAlive(lease))
  for (const lease of released) connections.delete(lease.id)
  entry.leases = entry.leases.filter(leaseAlive)
  if (changed || released.length > 0) await persistLeases()
  await admit(name)
}

export async function reapSlotLeases() {
  for (const name of pools.keys()) await reap(name)
}

export async function slotStatus(): Promise<Array<PoolStatus>> {
  const limits = await readPoolLimits()
  const names = new Set([...pools.keys(), ...[...limits.keys()].filter((name) => name !== ANY_POOL)])
  return [...names].sort().map((name) => {
    const entry = pools.get(name) ?? { leases: [], waiting: [] }
    return {
      pool: name,
      limit: limitFor(limits, name),
      leases: entry.leases,
      waiting: entry.waiting.map(({ socket: _socket, ...waiter }) => waiter),
    }
  })
}
