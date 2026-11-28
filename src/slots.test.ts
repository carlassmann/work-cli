import fs from "node:fs/promises"
import path from "node:path"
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
    slot: (args: Array<string>) => runCli(["slot", ...args], options),
    status: async () => JSON.parse((await runCli(["slot", "status", "--json"], options)).stdout) as Array<{ pool: string; leases: Array<{ holders: Array<{ pid: number }>; key?: string }> }>,
  }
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
    const result = await slot(["--", "sh", "-c", `echo "$WORK_SLOT_LIMIT $WORK_SLOT_DEFAULT"; exit 7`])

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
    const holder = slot(["browser", "--key", "one", "--", "sleep", "1.5"])
    await waitFor(async () => (await status())[0]?.leases.length === 1)

    const startedAt = Date.now()
    assert.equal((await slot(["browser", "--key", "one", "--", "true"])).exitCode, 0)
    assert.ok(Date.now() - startedAt < 1000, "same key should not wait")

    assert.equal((await slot(["browser", "--key", "two", "--", "true"])).exitCode, 0)
    assert.ok(Date.now() - startedAt >= 1000, "other key should wait for the slot")
    await holder
  })

  test("hands the slot to a detached daemon until it exits", async () => {
    const { cwd, slot, status } = await machine({ browser: 1 })
    const pidFile = path.join(cwd, "daemon.pid")

    const start = await slot(["browser", "--handoff-pid-file", pidFile, "--", "sh", "-c", `sleep 30 > /dev/null 2>&1 & echo $! > ${pidFile}`])

    assert.equal(start.exitCode, 0)
    const daemonPid = Number((await fs.readFile(pidFile, "utf8")).trim())
    await sleep(700)
    const leases = (await status())[0]?.leases ?? []
    assert.equal(leases.length, 1)
    assert.ok(leases[0]!.holders.some((holder) => holder.pid === daemonPid))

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
    const result = await slot(["constructor", "--", "sh", "-c", "echo $WORK_SLOT_LIMIT"])

    assert.equal(result.stdout, "2\n")
  })
})
