import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { validateSlug } from "./names.js"
import { errResult, ok, tryAsync } from "./result.js"
import { existsAt } from "./shell.js"
import type { Result } from "./result.js"
import type { DevConfig } from "./types.js"

const configFileName = "work.config.js"

export async function resolveMaxTtlSeconds(
  config: Pick<DevConfig, "maxTtlSeconds">,
  environment: NodeJS.ProcessEnv,
): Promise<Result<number>> {
  const raw = environment["WORK_MAX_TTL_SECONDS"]
  if (raw !== undefined) {
    return validateTimeoutSeconds(raw.trim() === "" ? NaN : Number(raw), "WORK_MAX_TTL_SECONDS")
  }
  if (config.maxTtlSeconds !== undefined) return validateTimeoutSeconds(config.maxTtlSeconds, "maxTtlSeconds")

  const globalConfig = await readGlobalConfig(environment)
  if (!globalConfig.ok) return globalConfig
  const value = globalConfig.value["maxTtlSeconds"]
  return validateTimeoutSeconds(value === undefined ? 0 : value, `${globalConfigFile(environment)} maxTtlSeconds`)
}

export async function resolveIdleTimeoutSeconds(
  config: Pick<DevConfig, "idleTimeoutSeconds">,
  environment: NodeJS.ProcessEnv,
): Promise<Result<number>> {
  const raw = environment["WORK_IDLE_TIMEOUT_SECONDS"]
  if (raw !== undefined) {
    return validateTimeoutSeconds(raw.trim() === "" ? NaN : Number(raw), "WORK_IDLE_TIMEOUT_SECONDS")
  }
  if (config.idleTimeoutSeconds !== undefined) return validateTimeoutSeconds(config.idleTimeoutSeconds, "idleTimeoutSeconds")

  const globalConfig = await readGlobalConfig(environment)
  if (!globalConfig.ok) return globalConfig
  const value = globalConfig.value["idleTimeoutSeconds"]
  return validateTimeoutSeconds(value === undefined ? 0 : value, `${globalConfigFile(environment)} idleTimeoutSeconds`)
}

export function globalConfigDir(environment: NodeJS.ProcessEnv = process.env) {
  return path.join(environment["XDG_CONFIG_HOME"] || path.join(os.homedir(), ".config"), "work")
}

function globalConfigFile(environment: NodeJS.ProcessEnv = process.env) {
  return path.join(globalConfigDir(environment), "config.json")
}

export async function readGlobalConfig(environment: NodeJS.ProcessEnv = process.env): Promise<Result<Record<string, unknown>>> {
  const file = globalConfigFile(environment)
  let contents: string
  try {
    contents = await fs.readFile(file, "utf8")
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return ok({})
    return errResult("ConfigError", `failed to read global config ${file}`, cause)
  }
  let globalConfig: unknown
  try {
    globalConfig = JSON.parse(contents)
  } catch (cause) {
    return errResult("ConfigError", `invalid JSON in global config ${file}`, cause)
  }
  if (!globalConfig || typeof globalConfig !== "object" || Array.isArray(globalConfig)) {
    return errResult("ConfigError", `global config ${file} must contain an object`)
  }
  return ok(globalConfig as Record<string, unknown>)
}

export async function updateGlobalConfig(
  patch: Record<string, unknown>,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Result<void>> {
  const current = await readGlobalConfig(environment)
  if (!current.ok) return current
  const file = globalConfigFile(environment)
  try {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, `${JSON.stringify({ ...current.value, ...patch }, null, 2)}\n`)
    return ok(undefined)
  } catch (cause) {
    return errResult("IOError", `failed to write global config ${file}`, cause)
  }
}

function validateTimeoutSeconds(value: unknown, field: string): Result<number> {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return errResult("ConfigError", `${field} must be a finite, non-negative number of seconds`)
  }

  return ok(value)
}

export async function loadConfig(root: string): Promise<Result<DevConfig>> {
  const file = path.join(root, configFileName)
  const exists = await existsAt(file)

  if (!exists) {
    return errResult("ConfigError", `missing ${configFileName} in ${root}`)
  }

  const imported = await tryAsync("ConfigError", `failed to load ${configFileName}`, async () =>
    await import(`${pathToFileURL(file).href}?t=${Date.now()}`),
  )

  if (!imported.ok) return imported

  const config = imported.value.default as DevConfig
  const validated = validateConfig(config)

  if (!validated.ok) return validated

  return ok(config)
}

export async function createConfig(root: string, project: string): Promise<Result<void>> {
  const slug = validateSlug(project, "project")
  if (!slug.ok) return slug

  const file = path.join(root, configFileName)

  if (await existsAt(file)) {
    return errResult("ConfigError", `${configFileName} already exists`)
  }

  return tryAsync("IOError", `failed to write ${configFileName}`, async () => {
    await fs.writeFile(
      file,
      `// Agents: run tests, builds and typechecks as \`work slot -- <command>\`, so parallel
// agents on this machine take turns instead of overloading it. See: work slot --help
export default {
  project: "${slug.value}",
  worktrees: {
    dir: "../${slug.value}.worktrees",
  },
  commands: {
    web: {
      run: "npm run dev",
      autoStart: true,
      route: true,
    },
  },
}
`,
    )
  })
}

function validateConfig(config: DevConfig): Result<void> {
  if (!config || typeof config !== "object") {
    return errResult("ConfigError", "config must export an object")
  }

  const project = validateSlug(config.project, "project")
  if (!project.ok) return project

  const ttl = validateTimeoutSeconds(config.maxTtlSeconds === undefined ? 0 : config.maxTtlSeconds, "maxTtlSeconds")
  if (!ttl.ok) return ttl

  const idle = validateTimeoutSeconds(config.idleTimeoutSeconds === undefined ? 0 : config.idleTimeoutSeconds, "idleTimeoutSeconds")
  if (!idle.ok) return idle

  const worktrees = validateWorktrees(config)
  if (!worktrees.ok) return worktrees

  const environment = validateEnvironment(config.env, "env")
  if (!environment.ok) return environment

  if (!config.commands || typeof config.commands !== "object" || Array.isArray(config.commands)) {
    return errResult("ConfigError", "commands must be an object")
  }

  for (const [id, command] of Object.entries(config.commands)) {
    const result = validateCommand(id, command)
    if (!result.ok) return result
  }

  return ok(undefined)
}

function validateWorktrees(config: DevConfig): Result<void> {
  if (!config.worktrees) {
    return ok(undefined)
  }

  if (typeof config.worktrees !== "object" || Array.isArray(config.worktrees)) {
    return errResult("ConfigError", "worktrees must be an object")
  }

  if (config.worktrees.dir && typeof config.worktrees.dir !== "string") {
    return errResult("ConfigError", "worktrees.dir must be a string")
  }

  if (config.worktrees.setup && typeof config.worktrees.setup !== "string") {
    return errResult("ConfigError", "worktrees.setup must be a string")
  }

  return ok(undefined)
}

function validateCommand(id: string, command: DevConfig["commands"][string]): Result<void> {
  const idResult = validateSlug(id, `command ${id}`)
  if (!idResult.ok) return idResult

  if (!command || typeof command !== "object" || Array.isArray(command)) {
    return errResult("ConfigError", `command ${id} must be an object`)
  }

  if (typeof command.run !== "string" || command.run.length === 0) {
    return errResult("ConfigError", `command ${id}.run must be a non-empty string`)
  }

  if (command.cwd && typeof command.cwd !== "string") {
    return errResult("ConfigError", `command ${id}.cwd must be a string`)
  }

  const environment = validateEnvironment(command.env, `command ${id}.env`)
  if (!environment.ok) return environment

  if (command.autoStart !== undefined && typeof command.autoStart !== "boolean") {
    return errResult("ConfigError", `command ${id}.autoStart must be a boolean`)
  }

  if (command.restart !== undefined && command.restart !== "manual" && command.restart !== "on-exit") {
    return errResult("ConfigError", `command ${id}.restart must be "manual" or "on-exit"`)
  }

  const ready = validateReady(id, command.ready)
  if (!ready.ok) return ready

  if (command.restartWhenChanged && !Array.isArray(command.restartWhenChanged)) {
    return errResult("ConfigError", `command ${id}.restartWhenChanged must be an array`)
  }

  if (command.restartWhenChanged?.some((pattern) => typeof pattern !== "string")) {
    return errResult("ConfigError", `command ${id}.restartWhenChanged entries must be strings`)
  }

  if (command.route !== undefined && typeof command.route !== "boolean") {
    return errResult("ConfigError", `command ${id}.route must be a boolean`)
  }

  if (command.routeName !== undefined) {
    if (typeof command.routeName !== "string") {
      return errResult("ConfigError", `command ${id}.routeName must be a string`)
    }

    const slug = validateSlug(command.routeName, `command ${id}.routeName`)
    if (!slug.ok) return slug
  }

  if (command.portless !== undefined && typeof command.portless !== "boolean") {
    return errResult("ConfigError", `command ${id}.portless must be a boolean`)
  }

  return ok(undefined)
}

function validateReady(id: string, ready: DevConfig["commands"][string]["ready"]): Result<void> {
  if (ready === undefined) return ok(undefined)

  if (!ready || typeof ready !== "object" || Array.isArray(ready)) {
    return errResult("ConfigError", `command ${id}.ready must be an object`)
  }

  if (typeof ready.log !== "string" || ready.log.length === 0) {
    return errResult("ConfigError", `command ${id}.ready.log must be a non-empty regular expression string`)
  }

  try {
    new RegExp(ready.log)
  } catch (cause) {
    return errResult("ConfigError", `command ${id}.ready.log is not a valid regular expression`, cause)
  }

  return ok(undefined)
}

function validateEnvironment(environment: Record<string, string> | undefined, field: string): Result<void> {
  if (environment && (typeof environment !== "object" || Array.isArray(environment))) {
    return errResult("ConfigError", `${field} must be an object`)
  }

  for (const [key, value] of Object.entries(environment ?? {})) {
    if (typeof value !== "string") {
      return errResult("ConfigError", `${field}.${key} must be a string`)
    }
  }

  return ok(undefined)
}
