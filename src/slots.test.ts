import fs from "node:fs/promises"
import path from "node:path"
import { spawn } from "node:child_process"
import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { runCli, tempDir, writeFile } from "./test-helpers.js"

async function machine(limits: Record<string, number>) {
  const cwd = await tempDir()
  const configHome = await tempDir("work-cli-config-")
  await writeFile(path.join(configHome, "work", "pools.json"), JSON.stringify(limits))
  const options = { cwd, stateRoot: await tempDir("work-cli-state-"), env: { XDG_CONFIG_HOME: configHome } }
  return {
    cwd,
    work: (args: Array<string>) => runCli(args, options),
    spawnSlot: (args: Array<string>, wrapper: Array<string> = []) => spawn([...wrapper, "bun"][0]!, [...wrapper.slice(1), ...wrapper.length > 0 ? ["bun"] : [], path.resolve("src/main.ts"), "slot", ...args], {
      cwd,
      stdio: "ignore",
      env: { ...process.env, WORK_STATE_ROOT: options.stateRoot, WORK_DAEMON_SYSTEMD: "0", ...options.env },
    }),
    slot: (args: Array<string>) => runCli(["slot", ...args], options),
    status: async () => JSON.parse((await runCli(["slot", "status", "--json"], options)).stdout) as Array<{ pool: string; leases: Array<{ holders: Array<{ pid: number }>; key?: string }>; waiting: Array<unknown> }>,
  }
}

// Like a browser daemon: its own session, so the command's process group does not cover it.
function startDaemonScript(pidFile: string) {
  return `node -e 'const c = require("child_process").spawn("sleep", ["30"], { detached: true, stdio: "ignore" }); require("fs").writeFileSync(process.argv[1], String(c.pid)); c.unref()' ${pidFile}`
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 50; attempt++) {
    // A workd still starting under load can make one poll fail; the next one decides.
    if (await check().catch(() => false)) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.fail("condition not reached within 5s")
}

describe("work slot", () => {
  test("runs one command at a time in a pool of one", async () => {
    const { cwd, slot } = await machine({ ci: 1 })
    const log = path.join(cwd, "log")
    const job = (name: string) => slot(["ci", "--", "sh", "-c", `echo start ${name} >> ${log}; sleep 0.4; echo end ${name} >> ${log}`])

    const results = await Promise.all([job("a"), job("b")])

    assert.deepEqual(results.map((result) => result.exitCode), [0, 0])
    const lines = (await fs.readFile(log, "utf8")).trim().split("\n")
    assert.deepEqual(lines.map((line) => line.split(" ")[0]), ["start", "end", "start", "end"])
    assert.equal(lines[0]!.split(" ")[1], lines[1]!.split(" ")[1])
  })

  test("runs two at a time without any configuration", async () => {
    const { cwd, slot } = await machine({})
    const log = path.join(cwd, "log")
    const job = () => slot(["--", "sh", "-c", `echo start >> ${log}; sleep 0.4; echo end >> ${log}`])

    await Promise.all([job(), job(), job()])

    let running = 0
    let mostRunning = 0
    for (const line of (await fs.readFile(log, "utf8")).trim().split("\n")) {
      running += line === "start" ? 1 : -1
      mostRunning = Math.max(mostRunning, running)
    }
    assert.equal(mostRunning, 2)
  })

  test("passes the exit code, lease and limit to the command", async () => {
    const { slot } = await machine({ "*": 3 })
    const result = await slot(["--", "sh", "-c", `echo "$WORK_POOL_LIMIT $WORK_SLOT_DEFAULT"; exit 7`])

    assert.equal(result.exitCode, 7)
    assert.match(result.stdout, /^3 [0-9a-f-]{36}\n$/)
  })

  test("nested calls reuse the parent's slot instead of waiting for it", async () => {
    const { cwd, slot } = await machine({ ci: 1 })
    const result = await slot(["ci", "--", "bun", path.resolve("src/main.ts"), "-C", cwd, "slot", "ci", "--", "echo", "inner"])

    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout, "inner\n")
  })

  test("calls with the same key share a slot, other keys wait", async () => {
    const { slot, status } = await machine({ browser: 1 })
    const holder = slot(["browser", "--key", "one", "--", "sleep", "3"])
    await waitFor(async () => (await status())[0]?.leases.length === 1)

    let holderDone = false
    void holder.then(() => { holderDone = true })
    assert.equal((await slot(["browser", "--key", "one", "--", "true"])).exitCode, 0)
    assert.equal(holderDone, false, "same key should not wait for the holder")

    const other = slot(["browser", "--key", "two", "--", "true"])
    await waitFor(async () => (await status())[0]?.waiting.length === 1)
    await holder
    assert.equal((await other).exitCode, 0)
  })

  test("hands the slot to a detached daemon until it exits", async () => {
    const { cwd, slot, status } = await machine({ browser: 1 })
    const pidFile = path.join(cwd, "daemon.pid")

    const start = await slot(["browser", "--handoff-pid-file", pidFile, "--", "sh", "-c", startDaemonScript(pidFile)])

    assert.equal(start.exitCode, 0)
    const daemonPid = Number((await fs.readFile(pidFile, "utf8")).trim())
    await sleep(700)
    assert.deepEqual((await status())[0]?.leases.map((lease) => lease.holders.map((holder) => holder.pid)), [[daemonPid]])

    process.kill(daemonPid)
    await waitFor(async () => (await status())[0]?.leases.length === 0)
  })

  test("holds the slot for what the command leaves running in the background", async () => {
    const { slot, status } = await machine({ ci: 1 })

    assert.equal((await slot(["ci", "--", "sh", "-c", "sleep 1.5 > /dev/null 2>&1 &"])).exitCode, 0)

    await sleep(700)
    assert.equal((await status())[0]?.leases.length, 1)
    await waitFor(async () => (await status())[0]?.leases.length === 0)
  })

  test("ignores a stale pid file that names an older process", async () => {
    const { cwd, slot, status } = await machine({ browser: 1 })
    const pidFile = path.join(cwd, "daemon.pid")
    await writeFile(pidFile, `${process.pid}\n`)
    await sleep(1100)

    assert.equal((await slot(["browser", "--handoff-pid-file", pidFile, "--", "true"])).exitCode, 0)

    await waitFor(async () => (await status())[0]?.leases.length === 0)
  })

  test("limits pools named like object properties", async () => {
    const { slot } = await machine({})
    const result = await slot(["constructor", "--", "sh", "-c", "echo $WORK_POOL_LIMIT"])

    assert.equal(result.stdout, "2\n")
  })

  test("keeps a slot for the hand-off when workd restarts while the command runs", async () => {
    const { cwd, work, slot, status } = await machine({ browser: 1 })
    const pidFile = path.join(cwd, "daemon.pid")
    const gate = path.join(cwd, "gate")
    const launch = slot(["browser", "--handoff-pid-file", pidFile, "--", "sh", "-c", `while [ ! -f ${gate} ]; do sleep 0.05; done; ${startDaemonScript(pidFile)}`])
    await waitFor(async () => (await status())[0]?.leases.length === 1)

    await work(["daemon", "stop"])
    await sleep(800)
    await writeFile(gate, "")

    assert.equal((await launch).exitCode, 0)
    const daemonPid = Number((await fs.readFile(pidFile, "utf8")).trim())
    await sleep(700)
    assert.ok((await status())[0]?.leases[0]?.holders.some((holder) => holder.pid === daemonPid))
    process.kill(daemonPid)
  })

  test("nested calls work in a pool whose name looks like a variable", async () => {
    const { cwd, slot } = await machine({ limit: 1 })
    const result = await slot(["limit", "--", "bun", path.resolve("src/main.ts"), "-C", cwd, "slot", "limit", "--", "echo", "inner"])

    assert.equal(result.stdout, "inner\n")
  })

  test("rejects a command after status", async () => {
    const { slot } = await machine({})
    assert.notEqual((await slot(["status", "--", "echo", "hi"])).exitCode, 0)
  })

  test("ends the command when its client is killed, like a process group kill would, even if it ignores SIGTERM", async () => {
    const { cwd, spawnSlot, status } = await machine({ ci: 1 })
    const pidFile = path.join(cwd, "command.pid")
    const client = spawnSlot(["ci", "--", "sh", "-c", `trap '' TERM; echo $$ > ${pidFile}; sleep 30`])
    await waitFor(async () => (await status())[0]?.leases[0]?.holders.length === 1)

    client.kill("SIGKILL")

    const commandPid = Number((await fs.readFile(pidFile, "utf8")).trim())
    await waitFor(async () => !isRunning(commandPid) && (await status())[0]?.leases.length === 0)
  })

  test("still ends a command ignoring SIGTERM when workd stops during the grace period", async () => {
    const { cwd, work, spawnSlot, status } = await machine({ ci: 1 })
    const pidFile = path.join(cwd, "command.pid")
    const client = spawnSlot(["ci", "--", "sh", "-c", `trap '' TERM; echo $$ > ${pidFile}; sleep 30`])
    await waitFor(async () => (await status())[0]?.leases[0]?.holders.length === 1)
    const commandPid = Number((await fs.readFile(pidFile, "utf8")).trim())

    client.kill("SIGKILL")
    await sleep(300)
    await work(["daemon", "stop"])

    assert.equal(isRunning(commandPid), false)
  })

  test("records a sandboxed command by the PID workd sees, so the slot frees when it exits", { skip: process.platform !== "linux" }, async () => {
    const { cwd, work, spawnSlot, status } = await machine({ ci: 1 })
    const pidFile = path.join(cwd, "command.pid")
    await work(["daemon", "start"])
    const client = spawnSlot(["ci", "--", "sh", "-c", `echo $$ > ${pidFile}; sleep 1`], ["unshare", "--user", "--map-root-user", "--pid", "--fork", "--mount-proc"])
    await waitFor(async () => (await status())[0]?.leases[0]?.holders.length === 1)

    const sandboxPid = Number((await fs.readFile(pidFile, "utf8")).trim())
    const holderPid = (await status())[0]!.leases[0]!.holders[0]!.pid
    const holderIds = (await fs.readFile(`/proc/${holderPid}/status`, "utf8")).match(/^NSpid:\s+(.*)$/m)![1]!.split(/\s+/).map(Number)
    assert.deepEqual([holderIds[0], holderIds.at(-1)], [holderPid, sandboxPid])
    assert.notEqual(holderPid, sandboxPid)

    await new Promise((resolve) => client.on("exit", resolve))
    await waitFor(async () => (await status())[0]?.leases.length === 0)
  })
})

function isRunning(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
