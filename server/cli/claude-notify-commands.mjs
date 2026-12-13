// CLI family: `agent-room claude-notify <install|uninstall|enqueue|drain|send|status|guard>`
//
// Machine-readable JSON-lines grammar matching remote/invite CLI families:
//   0 = ok, 1 = coded refusal, 2 = usage error.
// Never prints tokens, secrets, or raw message bodies.

import { spawn } from 'node:child_process'
import { existsSync, readdirSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CLAUDE_NOTIFY_COOLDOWN_MS,
  CLAUDE_NOTIFY_DEFAULT_EFFORT,
  CLAUDE_NOTIFY_DEFAULT_MODEL,
  CLAUDE_NOTIFY_HOURLY_CAP,
  CLAUDE_NOTIFY_OWNERSHIP_MARKER,
  CLIENT_CONFIG_MAX_BYTES,
  NOTIFY_CONFIG_FILENAME,
} from '../constants.mjs'
import { atomicWriteJson, ensurePrivateDirectory, readJsonFile } from '../runtime.mjs'
import { listLiveClaudeMessagingStates } from '../client/session-state.mjs'
import { resolveNotifyConfig, verifyExecutable } from '../notification/tier3-notify.mjs'
import {
  acquireDrainLock,
  acquireSpoolLock,
  captureNonSecretEnvSnapshot,
  claudeNotifyConfigPath,
  claudeNotifyLockPath,
  claudeNotifySpoolDir,
  claudeNotifyStatusPath,
  claudeNotifyUninstalledPath,
  claudeNotifyUninstallingPath,
  drainSpool,
  enqueueWake,
  ensureIsolatedClaudeCwd,
  evaluateSendMessageGuard,
  formatWakeMessage,
  isUninstallActive,
  matchLiveSocketTarget,
  probeClaudeVersion,
  readClaudeNotifyConfig,
  readClaudeNotifyStatus,
  releaseDrainLock,
  releaseSpoolLock,
  resolveClaudeBinary,
  sendViaClaudeCli,
  sendViaClaudeSocket,
  writeClaudeNotifyConfig,
} from '../notification/claude-notify.mjs'

const line = object => JSON.stringify(object)
const SAFE_MODEL_NAME = /^[A-Za-z0-9._-]{1,64}$/
const SAFE_EFFORT_NAME = /^[A-Za-z0-9_-]{1,16}$/

function usage(subcommand, message) {
  return { status: 'usage', command: `claude-notify ${subcommand}`, code: 'usage', message }
}

function refusal(subcommand, code, message, extra) {
  return {
    status: 'refusal',
    command: `claude-notify ${subcommand}`,
    code,
    message,
    ...(extra === undefined ? {} : { extra }),
  }
}

function parseArgs(tokens, { booleanFlags = [], valueFlags = [] } = {}) {
  const options = {}
  const positional = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (booleanFlags.includes(token)) {
      options[token] = true
      continue
    }
    if (valueFlags.includes(token)) {
      const val = tokens[i + 1]
      if (val === undefined || val.startsWith('--')) return { error: `${token} needs a value` }
      options[token] = val
      i += 1
      continue
    }
    if (token.startsWith('--')) return { error: `unknown option "${token}"` }
    positional.push(token)
  }
  return { options, positional }
}

function cliEntrypointPath() {
  return realpathSync(fileURLToPath(new URL('./agent-room.mjs', import.meta.url)))
}

function nodeExecutablePath() {
  return realpathSync(process.execPath)
}

function readRawNotifyConfig(pluginDataDir) {
  const path = join(pluginDataDir, NOTIFY_CONFIG_FILENAME)
  if (!existsSync(path)) return { exists: false, path, doc: null }
  try {
    return { exists: true, path, doc: readJsonFile(path) }
  } catch {
    return { exists: true, path, doc: null, unreadable: true }
  }
}

function requirePluginDataDir(subcommand, explicitDir, fallbackDir) {
  const dir = explicitDir || fallbackDir
  if (typeof dir !== 'string' || dir.trim().length === 0) {
    return { ok: false, outcome: refusal(subcommand, 'missing_plugin_data', 'PLUGIN_DATA or --plugin-data is required') }
  }
  return { ok: true, dir: resolve(dir) }
}

function spawnDetachedDrain({ effectiveDir, env = process.env, delayMs = 0, spawnFn = spawn }) {
  const nodePath = nodeExecutablePath()
  const cliPath = cliEntrypointPath()
  const args = [cliPath, 'claude-notify', 'drain', '--plugin-data', effectiveDir]
  if (Number.isSafeInteger(delayMs) && delayMs > 0) {
    args.push('--delay-ms', String(delayMs))
  }
  const child = spawnFn(nodePath, args, {
    cwd: effectiveDir,
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.on?.('error', () => {})
  child.unref?.()
}

export function runClaudeNotifyInstall(tokens, { pluginDataDir, env = process.env, spoolWaitMs = 400, alive } = {}) {
  const parsed = parseArgs(tokens, {
    booleanFlags: ['--force', '--i-understand-autonomous-wake', '--prefer-uds'],
    valueFlags: ['--plugin-data', '--target', '--model', '--effort', '--permission-mode', '--cooldown-ms', '--hourly-cap', '--claude-path'],
  })
  if (parsed.error) return usage('install', parsed.error)
  if (parsed.positional.length > 0) return usage('install', `unexpected argument "${parsed.positional[0]}"`)

  const dirCheck = requirePluginDataDir('install', parsed.options['--plugin-data'], pluginDataDir)
  if (!dirCheck.ok) return dirCheck.outcome
  const resolvedPluginData = dirCheck.dir

  const model = parsed.options['--model'] ?? CLAUDE_NOTIFY_DEFAULT_MODEL
  if (!SAFE_MODEL_NAME.test(model) || model.startsWith('-')) {
    return usage('install', '--model must be an alphanumeric model identifier')
  }
  const effort = parsed.options['--effort'] ?? CLAUDE_NOTIFY_DEFAULT_EFFORT
  if (!SAFE_EFFORT_NAME.test(effort) || effort.startsWith('-')) {
    return usage('install', '--effort must be an alphanumeric effort level')
  }

  const permissionMode = parsed.options['--permission-mode'] ?? null
  const allowAutonomousWake = parsed.options['--i-understand-autonomous-wake'] === true
  if (permissionMode === 'bypassPermissions' && !allowAutonomousWake) {
    return refusal(
      'install',
      'autonomous_wake_opt_in_required',
      '--permission-mode bypassPermissions lets remote/held wakes trigger autonomous turns without prompts; pass --i-understand-autonomous-wake to opt in explicitly',
    )
  }

  let cooldownMs = CLAUDE_NOTIFY_COOLDOWN_MS
  if (parsed.options['--cooldown-ms'] !== undefined) {
    const n = Number(parsed.options['--cooldown-ms'])
    if (!Number.isSafeInteger(n) || n < 0) return usage('install', '--cooldown-ms must be a non-negative integer')
    cooldownMs = n
  }

  let hourlyCap = CLAUDE_NOTIFY_HOURLY_CAP
  if (parsed.options['--hourly-cap'] !== undefined) {
    const n = Number(parsed.options['--hourly-cap'])
    if (!Number.isSafeInteger(n) || n < 1) return usage('install', '--hourly-cap must be a positive integer')
    hourlyCap = n
  }

  const nodePath = nodeExecutablePath()
  const verifiedNode = verifyExecutable(nodePath, { mode: 'argv' })
  if (!verifiedNode.ok) {
    return refusal('install', 'node_executable_invalid', `node executable failed Tier-3 verification: ${verifiedNode.reason}`)
  }
  const cliPath = cliEntrypointPath()

  let claudePath = parsed.options['--claude-path'] ?? resolveClaudeBinary(env)
  if (parsed.options['--claude-path'] !== undefined) {
    if (!isAbsolute(claudePath)) {
      return refusal('install', 'invalid_claude_path', '--claude-path must be an absolute executable path')
    }
    const verifiedClaude = verifyExecutable(claudePath, { mode: 'argv' })
    if (!verifiedClaude.ok) {
      return refusal('install', 'invalid_claude_path', `--claude-path failed verification: ${verifiedClaude.reason}`)
    }
  }

  const existingNotify = readRawNotifyConfig(resolvedPluginData)
  if (
    existingNotify.exists
    && parsed.options['--force'] !== true
    && existingNotify.doc?.ownership !== CLAUDE_NOTIFY_OWNERSHIP_MARKER
  ) {
    return refusal(
      'install',
      'foreign_notify_config',
      `${existingNotify.path} already exists and is not owned by claude-notify; pass --force to replace it`,
    )
  }

  ensurePrivateDirectory(resolvedPluginData)

  const installSpoolLock = acquireSpoolLock(resolvedPluginData, {
    waitMs: spoolWaitMs,
    ...(alive ? { alive } : {}),
  })
  if (!installSpoolLock.acquired) {
    return refusal('install', 'spool_lock_busy', 'claude-notify spool lock is busy; retry install')
  }
  try {
    if (isUninstallActive(resolvedPluginData, ...(alive ? [{ alive }] : []))) {
      return refusal('install', 'uninstall_in_progress', 'claude-notify uninstall is in progress; retry install once uninstall completes')
    }
    try {
      const uninstalledPath = claudeNotifyUninstalledPath(resolvedPluginData)
      if (existsSync(uninstalledPath)) unlinkSync(uninstalledPath)
    } catch { /* ignore */ }

    const config = {
      version: 1,
      enabled: true,
      ownership: CLAUDE_NOTIFY_OWNERSHIP_MARKER,
      target: parsed.options['--target'] ?? null,
      model,
      effort,
      permission_mode: permissionMode,
      allow_autonomous_wake: allowAutonomousWake,
      prefer_uds: parsed.options['--prefer-uds'] === true,
      cooldown_ms: cooldownMs,
      hourly_cap: hourlyCap,
      claude_path: claudePath,
      env_snapshot: captureNonSecretEnvSnapshot(env),
      installed_at: new Date().toISOString(),
    }
    writeClaudeNotifyConfig(resolvedPluginData, config)

    const argv = [nodePath, cliPath, 'claude-notify', 'enqueue', '--plugin-data', resolvedPluginData]
    atomicWriteJson(existingNotify.path, {
      ownership: CLAUDE_NOTIFY_OWNERSHIP_MARKER,
      argv,
    })

    return {
      status: 'ok',
      command: 'claude-notify install',
      lines: [line({
        ok: true,
        command: 'claude-notify install',
        target: config.target,
        model: config.model,
        effort: config.effort,
        permission_mode: config.permission_mode,
        allow_autonomous_wake: config.allow_autonomous_wake,
        prefer_uds: config.prefer_uds,
        claude_path: config.claude_path,
        notify_config_path: existingNotify.path,
        claude_notify_config_path: claudeNotifyConfigPath(resolvedPluginData),
        shadowed_by_env: typeof env?.AGENT_ROOM_NOTIFY_CMD === 'string' && env.AGENT_ROOM_NOTIFY_CMD.length > 0,
      })],
    }
  } finally {
    if (installSpoolLock.acquired) {
      releaseSpoolLock(installSpoolLock.lockPath, installSpoolLock.nonce, installSpoolLock.dev, installSpoolLock.ino)
    }
  }
}

export async function runClaudeNotifyUninstall(tokens, {
  pluginDataDir,
  waitMs = 2500,
  pollMs = 40,
  spoolWaitMs = 400,
  alive,
} = {}) {
  const parsed = parseArgs(tokens, { valueFlags: ['--plugin-data'] })
  if (parsed.error) return usage('uninstall', parsed.error)
  if (parsed.positional.length > 0) return usage('uninstall', `unexpected argument "${parsed.positional[0]}"`)

  const dirCheck = requirePluginDataDir('uninstall', parsed.options['--plugin-data'], pluginDataDir)
  if (!dirCheck.ok) return dirCheck.outcome
  const resolvedPluginData = dirCheck.dir

  // 1. Serialize under spoolLock first (when dir exists), then remove hooks/config and persist tombstones.
  const uninstallMarkerPath = claudeNotifyUninstallingPath(resolvedPluginData)
  const uninstalledTombstonePath = claudeNotifyUninstalledPath(resolvedPluginData)
  let removedNotify = false
  let preservedForeignNotify = false
  let removedConfig = false

  if (existsSync(resolvedPluginData)) {
    const tombstoneLock = acquireSpoolLock(resolvedPluginData, {
      waitMs: spoolWaitMs,
      ...(alive ? { alive } : {}),
    })
    if (!tombstoneLock.acquired) {
      return refusal('uninstall', 'spool_lock_busy', 'claude-notify spool lock is busy; retry uninstall')
    }
    try {
      const notify = readRawNotifyConfig(resolvedPluginData)
      if (notify.exists) {
        if (notify.doc?.ownership === CLAUDE_NOTIFY_OWNERSHIP_MARKER) {
          unlinkSync(notify.path)
          removedNotify = true
        } else {
          preservedForeignNotify = true
        }
      }
      const cfgPath = claudeNotifyConfigPath(resolvedPluginData)
      if (existsSync(cfgPath)) {
        unlinkSync(cfgPath)
        removedConfig = true
      }
      atomicWriteJson(uninstalledTombstonePath, { uninstalled: true, pid: process.pid, at: Date.now() })
      atomicWriteJson(uninstallMarkerPath, { uninstalling: true, pid: process.pid, at: Date.now() })
    } finally {
      releaseSpoolLock(tombstoneLock.lockPath, tombstoneLock.nonce, tombstoneLock.dev, tombstoneLock.ino)
    }
  }

  const deadline = Date.now() + waitMs
  let lock = acquireDrainLock(resolvedPluginData, ...(alive ? [{ alive }] : []))
  while (!lock.acquired && Date.now() < deadline) {
    await new Promise(resolveSleep => { setTimeout(resolveSleep, pollMs) })
    lock = acquireDrainLock(resolvedPluginData, ...(alive ? [{ alive }] : []))
  }

  if (!lock.acquired) {
    try { if (existsSync(uninstallMarkerPath)) unlinkSync(uninstallMarkerPath) } catch { /* ignore */ }
    return refusal(
      'uninstall',
      'drain_in_progress',
      'active claude-notify drain still holds lock; retry uninstall once it finishes',
      {
        removed_config: removedConfig,
        removed_notify_config: removedNotify,
        preserved_foreign_notify_config: preservedForeignNotify,
      },
    )
  }

  // 3. Remove status, spool, and isolated cwd only after acquiring BOTH drainLock and spoolLock.
  try {
    const cleanupSpoolLock = acquireSpoolLock(resolvedPluginData, {
      waitMs: spoolWaitMs,
      ...(alive ? { alive } : {}),
    })
    if (!cleanupSpoolLock.acquired) {
      return refusal(
        'uninstall',
        'spool_lock_busy',
        'claude-notify spool lock is busy during cleanup; retry uninstall',
        {
          removed_config: removedConfig,
          removed_notify_config: removedNotify,
          preserved_foreign_notify_config: preservedForeignNotify,
        },
      )
    }
    try {
      for (const stalePath of [
        claudeNotifyStatusPath(resolvedPluginData),
      ]) {
        try { if (existsSync(stalePath)) unlinkSync(stalePath) } catch { /* ignore */ }
      }
      for (const staleDir of [
        claudeNotifySpoolDir(resolvedPluginData),
        join(resolvedPluginData, 'claude-notify-cwd'),
      ]) {
        try { if (existsSync(staleDir)) rmSync(staleDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    } finally {
      releaseSpoolLock(cleanupSpoolLock.lockPath, cleanupSpoolLock.nonce, cleanupSpoolLock.dev, cleanupSpoolLock.ino)
    }
  } finally {
    releaseDrainLock(lock.lockPath, lock.nonce, lock.dev, lock.ino)
    try { if (existsSync(uninstallMarkerPath)) unlinkSync(uninstallMarkerPath) } catch { /* ignore */ }
  }

  return {
    status: 'ok',
    command: 'claude-notify uninstall',
    lines: [line({
      ok: true,
      command: 'claude-notify uninstall',
      removed_config: removedConfig,
      removed_notify_config: removedNotify,
      preserved_foreign_notify_config: preservedForeignNotify,
    })],
  }
}

export function runClaudeNotifyEnqueue(tokens, {
  pluginDataDir,
  env = process.env,
  spawnFn = spawn,
} = {}) {
  const parsed = parseArgs(tokens, {
    booleanFlags: ['--no-spawn'],
    valueFlags: ['--plugin-data'],
  })
  if (parsed.error) return usage('enqueue', parsed.error)
  const dirCheck = requirePluginDataDir('enqueue', parsed.options['--plugin-data'], pluginDataDir)
  if (!dirCheck.ok) return dirCheck.outcome
  const effectiveDir = dirCheck.dir

  const enqueued = enqueueWake({
    pluginDataDir: effectiveDir,
    roomId: env?.AGENT_ROOM_ROOM_ID,
    seq: env?.AGENT_ROOM_SEQ,
    fromAddress: env?.AGENT_ROOM_FROM_ADDRESS,
    trusted: env?.AGENT_ROOM_TRUSTED === 'true',
    env,
  })
  if (!enqueued.ok) {
    return refusal('enqueue', enqueued.reason ?? 'enqueue_failed', 'failed to enqueue wake event')
  }
  if (!enqueued.skipped && parsed.options['--no-spawn'] !== true) {
    spawnDetachedDrain({ effectiveDir, env, spawnFn })
  }
  return {
    status: 'ok',
    command: 'claude-notify enqueue',
    lines: [line({
      ok: true,
      command: 'claude-notify enqueue',
      skipped: enqueued.skipped === true,
      reason: enqueued.reason ?? null,
    })],
  }
}

export async function runClaudeNotifyDrain(tokens, {
  pluginDataDir,
  env = process.env,
  listLiveSessions,
  sendSocketFn,
  sendCliFn,
  spawnFn = spawn,
  sleepFn = ms => new Promise(r => { setTimeout(r, ms) }),
} = {}) {
  const parsed = parseArgs(tokens, { valueFlags: ['--plugin-data', '--delay-ms'] })
  if (parsed.error) return usage('drain', parsed.error)
  const dirCheck = requirePluginDataDir('drain', parsed.options['--plugin-data'], pluginDataDir)
  if (!dirCheck.ok) return dirCheck.outcome
  const effectiveDir = dirCheck.dir

  if (parsed.options['--delay-ms'] !== undefined) {
    const delayMs = Number(parsed.options['--delay-ms'])
    if (Number.isFinite(delayMs) && delayMs > 0) {
      await sleepFn(Math.min(delayMs, CLAUDE_NOTIFY_COOLDOWN_MS + 5000))
    }
  }

  const result = await drainSpool({
    pluginDataDir: effectiveDir,
    env,
    listLiveSessions: listLiveSessions ?? (() => listLiveClaudeMessagingStates(effectiveDir)),
    scheduleDelayedDrainFn: delayMs => {
      spawnDetachedDrain({ effectiveDir, env, delayMs, spawnFn })
    },
    ...(sendSocketFn ? { sendSocketFn } : {}),
    ...(sendCliFn ? { sendCliFn } : {}),
  })
  if (!result.ok) {
    return refusal('drain', result.reason ?? 'drain_failed', 'claude-notify drain failed to deliver wake', result)
  }
  return {
    status: 'ok',
    command: 'claude-notify drain',
    lines: [line({ ok: result.ok, command: 'claude-notify drain', ...result })],
  }
}

export async function runClaudeNotifySend(tokens, {
  pluginDataDir,
  env = process.env,
  listLiveSessions,
  sendSocketFn = sendViaClaudeSocket,
  sendCliFn = sendViaClaudeCli,
} = {}) {
  const parsed = parseArgs(tokens, {
    booleanFlags: ['--held', '--prefer-uds'],
    valueFlags: ['--plugin-data', '--target', '--room', '--seq', '--from', '--model'],
  })
  if (parsed.error) return usage('send', parsed.error)

  const dirCheck = requirePluginDataDir('send', parsed.options['--plugin-data'], pluginDataDir)
  if (!dirCheck.ok) return dirCheck.outcome
  const effectiveDir = dirCheck.dir

  const config = readClaudeNotifyConfig(effectiveDir) ?? {}
  const target = parsed.options['--target'] ?? config.target ?? null
  const roomId = parsed.options['--room'] ?? 'manual-test'
  const seq = parsed.options['--seq'] ? Number(parsed.options['--seq']) : 1
  if (!Number.isSafeInteger(seq) || seq < 0) return usage('send', '--seq must be a non-negative integer')
  const fromAddress = parsed.options['--from'] ?? 'operator'
  const trusted = parsed.options['--held'] !== true

  const wakeText = formatWakeMessage([{ room_id: roomId, seq, event_kind: seq === 0 ? 'backlog' : 'message', from_address: fromAddress, trusted }], { target })
  const liveSessions = await (listLiveSessions ? listLiveSessions() : listLiveClaudeMessagingStates(effectiveDir))
  const socketMatch = matchLiveSocketTarget(liveSessions, target)

  const preferUds = parsed.options['--prefer-uds'] === true || config.prefer_uds === true
  let result = null
  if (preferUds && socketMatch.matched) {
    result = await sendSocketFn({
      socketPath: socketMatch.matched.socket_path,
      token: socketMatch.matched.token,
      wakeText,
    })
  }
  if (result?.indeterminate === true) {
    return refusal(
      'send',
      result.reason ?? 'uds_indeterminate_error',
      'UDS wake outcome is indeterminate after frame write; skipping CLI fallback to avoid duplicate wake',
      result,
    )
  }
  if (!result || !result.ok) {
    const udsReason = result ? result.reason : (preferUds ? socketMatch.reason : null)
    const boundTarget = target ?? (socketMatch.matched?.session_name || socketMatch.matched?.session_id || null)
    const expectedCandidates = target
      ? [target]
      : (socketMatch.matched
        ? [socketMatch.matched.session_name, socketMatch.matched.session_id].filter(Boolean)
        : [])
    if (expectedCandidates.length === 0) {
      return refusal(
        'send',
        udsReason || socketMatch.reason || 'target_unverified',
        'no deterministic target is configured or matched; pass --target <name> or run inside a Claude session with SessionStart socket capture',
        { uds_fallback_reason: udsReason },
      )
    }
    const claudePath = env?.CLAUDE_BIN || config.claude_path || resolveClaudeBinary(env)
    if (!claudePath) {
      return refusal('send', udsReason || 'claude_binary_missing', 'no live UDS socket matched and claude binary was not found')
    }
    const cliResult = await sendCliFn({
      claudePath,
      pluginDataDir: effectiveDir,
      model: parsed.options['--model'] ?? config.model ?? CLAUDE_NOTIFY_DEFAULT_MODEL,
      effort: config.effort ?? CLAUDE_NOTIFY_DEFAULT_EFFORT,
      target: boundTarget,
      expectedTarget: expectedCandidates,
      wakeText,
      permissionMode: config.permission_mode ?? null,
      allowAutonomousWake: config.allow_autonomous_wake === true,
      envSnapshot: config.env_snapshot ?? captureNonSecretEnvSnapshot(env),
      baseEnv: env,
    })
    result = { ...cliResult, uds_fallback_reason: udsReason }
  }

  if (!result.ok) {
    return refusal('send', result.reason ?? 'send_failed', 'failed to deliver Claude cross-session wake', result)
  }
  return {
    status: 'ok',
    command: 'claude-notify send',
    lines: [line({ ok: true, command: 'claude-notify send', ...result })],
  }
}

export async function runClaudeNotifyStatus(tokens, {
  pluginDataDir,
  env = process.env,
  probeVersionFn = probeClaudeVersion,
  listLiveSessions,
} = {}) {
  const parsed = parseArgs(tokens, { valueFlags: ['--plugin-data'] })
  if (parsed.error) return usage('status', parsed.error)
  const dirCheck = requirePluginDataDir('status', parsed.options['--plugin-data'], pluginDataDir)
  if (!dirCheck.ok) return dirCheck.outcome
  const effectiveDir = dirCheck.dir

  const config = readClaudeNotifyConfig(effectiveDir)
  const status = readClaudeNotifyStatus(effectiveDir)
  const tier3 = resolveNotifyConfig({ env, pluginDataDir: effectiveDir })
  const claudePath = env?.CLAUDE_BIN || config?.claude_path || resolveClaudeBinary(env)
  const version = claudePath
    ? await probeVersionFn({ claudePath, env })
    : { ok: false, version: null, reason: 'claude_binary_missing' }

  const liveSessionsRaw = await (listLiveSessions ? listLiveSessions() : listLiveClaudeMessagingStates(effectiveDir))
  const liveSessions = liveSessionsRaw.map(s => ({
    scope: s.scope,
    session_id: s.session_id,
    session_name: s.session_name ?? null,
    cwd: s.cwd,
    pid: s.pid,
    has_token: typeof s.token === 'string' && s.token.length > 0,
    updated_at: s.updated_at,
  }))

  let spoolCount = 0
  const spoolDir = claudeNotifySpoolDir(effectiveDir)
  if (existsSync(spoolDir)) {
    try { spoolCount = readdirSync(spoolDir).filter(name => name.endsWith('.json')).length } catch { /* ignore */ }
  }

  return {
    status: 'ok',
    command: 'claude-notify status',
    lines: [line({
      ok: true,
      command: 'claude-notify status',
      configured: config !== null,
      enabled: config === null ? false : config.enabled !== false,
      target: config?.target ?? null,
      model: config?.model ?? CLAUDE_NOTIFY_DEFAULT_MODEL,
      permission_mode: config?.permission_mode ?? null,
      allow_autonomous_wake: config?.allow_autonomous_wake === true,
      prefer_uds: config?.prefer_uds === true,
      tier3_status: tier3.status,
      tier3_provenance: tier3.provenance ?? null,
      shadowed_by_env: typeof env?.AGENT_ROOM_NOTIFY_CMD === 'string' && env.AGENT_ROOM_NOTIFY_CMD.length > 0,
      claude_path: claudePath,
      claude_version: version,
      live_uds_sessions: liveSessions,
      spool_pending: spoolCount,
      lock_present: existsSync(claudeNotifyLockPath(effectiveDir)),
      dropped_count: status?.dropped_count ?? 0,
      last_result: status?.last_result ?? null,
    })],
  }
}

async function readBoundedInput(input, maxBytes = CLIENT_CONFIG_MAX_BYTES) {
  if (!input || typeof input[Symbol.asyncIterator] !== 'function') {
    return { ok: true, text: '' }
  }
  const chunks = []
  let total = 0
  for await (const chunk of input) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) return { ok: false, reason: 'input_too_large' }
    chunks.push(buf)
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') }
}

/**
 * Claude Code PreToolUse command hook handler for `SendMessage`. Exits 2 (via
 * coded `usage` outcome) to block unauthorized recipients or >1 send BEFORE
 * any cross-session side effect executes.
 */
export async function runClaudeNotifyGuard({ input = process.stdin, env = process.env } = {}) {
  const rawTargets = env?.AGENT_ROOM_CLAUDE_NOTIFY_ALLOWED_TARGETS
  let allowedTargets = []
  if (typeof rawTargets !== 'string' || rawTargets.trim().length === 0) {
    return usage('guard', 'claude-notify guard blocked: target_unverified')
  }
  try {
    const parsedTargets = JSON.parse(rawTargets)
    if (!Array.isArray(parsedTargets) || parsedTargets.length === 0) {
      return usage('guard', 'claude-notify guard blocked: target_unverified')
    }
    allowedTargets = parsedTargets
  } catch {
    return usage('guard', 'claude-notify guard blocked: invalid_allowed_targets')
  }
  const expectedMessageSha256 = typeof env?.AGENT_ROOM_CLAUDE_NOTIFY_WAKE_SHA256 === 'string' && env.AGENT_ROOM_CLAUDE_NOTIFY_WAKE_SHA256.length > 0
    ? env.AGENT_ROOM_CLAUDE_NOTIFY_WAKE_SHA256
    : null
  const rawInput = await readBoundedInput(input)
  if (!rawInput.ok) {
    return usage('guard', `claude-notify guard blocked: ${rawInput.reason}`)
  }
  let payload = {}
  if (rawInput.text.trim().length > 0) {
    try {
      payload = JSON.parse(rawInput.text)
    } catch {
      return usage('guard', 'claude-notify guard blocked: invalid_hook_json')
    }
  }
  const toolInput = payload?.tool_input ?? payload?.toolInput ?? {}
  const sendMarkerPath = typeof env?.AGENT_ROOM_CLAUDE_NOTIFY_GUARD_MARKER === 'string' && env.AGENT_ROOM_CLAUDE_NOTIFY_GUARD_MARKER.length > 0
    ? env.AGENT_ROOM_CLAUDE_NOTIFY_GUARD_MARKER
    : null
  const decision = evaluateSendMessageGuard({
    toolInput,
    allowedTargets,
    expectedMessageSha256,
    sendMarkerPath,
  })
  if (!decision.allow) {
    return usage('guard', `claude-notify guard blocked: ${decision.reason}`)
  }
  return { status: 'ok', command: 'claude-notify guard', lines: [] }
}

export async function runClaudeNotifyFamilyCommand(subcommand, tokens, deps) {
  if (subcommand === 'install') return runClaudeNotifyInstall(tokens, deps)
  if (subcommand === 'uninstall') return runClaudeNotifyUninstall(tokens, deps)
  if (subcommand === 'enqueue') return runClaudeNotifyEnqueue(tokens, deps)
  if (subcommand === 'drain') return runClaudeNotifyDrain(tokens, deps)
  if (subcommand === 'send') return runClaudeNotifySend(tokens, deps)
  if (subcommand === 'status') return runClaudeNotifyStatus(tokens, deps)
  if (subcommand === 'guard') return runClaudeNotifyGuard(deps)
  return usage(
    String(subcommand ?? ''),
    'expected one of: install, uninstall, enqueue, drain, send, status, guard',
  )
}
