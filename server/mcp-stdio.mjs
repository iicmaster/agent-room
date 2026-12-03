#!/usr/bin/env node

// The MCP stdio adapter (Story 1.7): the conversation tools over the HTTP
// api-client — room_presence, room_direct_open, message_send, message_read,
// room_status, and the v0.8.0 room_list (room discovery, including DMs opened
// while offline) — plus Story 3.2's two trust tools (room_trust_list,
// room_trust_set) over the per-realm allowlist and Story 3.3's two held tools
// (room_held_list, room_held_count) over the per-realm held pipeline. The
// v0.1 unix-socket daemon surface (with its create/join verbs, retired per
// AD-14) is gone; nothing here spawns or speaks to it.
//
// Identity discipline (NFR-3): the session is bound from this installation's
// own state — the local token file, the installation keypair, and the Chat ID
// stored by the one-time `agent-room setup` command. No tool argument carries
// sender identity or authority; every schema closes with
// additionalProperties: false, and unknown (including identity-shaped)
// arguments are rejected before any call.
//
// Cursor discipline: cursors are client-owned. message_read defaults
// after_seq to this installation's persisted cursor for (realm, room) and
// advances it to the response's next_after_seq on every successful read,
// durably stored at PLUGIN_DATA/realms/<realm_id>/cursors.json (0600, atomic
// writes). The server holds no per-client delivery state.
//
// Trust discipline (Story 3.2, FR-10, AD-12): every message row of a
// message_read result is evaluated by the client-side trust matrix before the
// tool result is built — own-Actor and local-transport (Local Mode's OS-user
// boundary) senders deliver, allowlisted remote senders deliver, every other
// remote sender is HELD: its row keeps the metadata, its text becomes the
// held marker (no body), and the matrix reason is recorded. Allowlist state
// lives beside the cursors at PLUGIN_DATA/realms/<realm_id>/allowlist.json
// (0600, atomic writes) and binds key fingerprints, never Chat IDs. The
// accept-all flag exists in that file but is settable only by a human through
// the CLI (Story 3.4) — no tool below can set it.
//
// Held discipline (Story 3.3, FR-10/FR-20): every held row a read produces
// registers into the per-realm held pipeline at
// PLUGIN_DATA/realms/<realm_id>/held.json (0600, atomic) — metadata (realm,
// sender Chat ID, fingerprint, room, seq, time, size, reason) plus a bounded
// body cache (HELD_CACHE_MAX, drop-oldest) whose copies serve only the HUMAN
// approval surface; recovery after eviction is a point read through the
// api-client (after_seq = seq − 1, limit = 1). Registration happens AFTER the
// cursor persists: the held seqs were consumed by the cursor like any other
// (FR-20 — held state is separate, keyed (realm, room, seq)), so a held
// message never stalls the cursor and a cursor failure never loses the held
// record. Two additive tools join the surface — room_held_list (metadata
// only, never a body) and room_held_count — and the held pipeline's
// body-recovery and release functions are human-surface code the tool layer
// never imports or calls: the agent can never retrieve or release a held
// body; that is the human CLI's surface (Story 3.4).
//
// Outcome discipline: message_send relies on the api-client's
// outcome_unknown retry (one immediate resend with the identical
// client_message_id), so a lost reply can never duplicate a message.
//
// stdin purity: stdin carries only the MCP JSON-RPC channel. Lines are read
// directly from the stream; the adapter never asks the human anything here,
// and no byte is ever written to stdin. The one-time human interaction (Chat
// ID choice) belongs to the separate `agent-room setup` command.

import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  CHAT_ID_INVALID_MESSAGE,
  CHAT_ID_MAX,
  CHAT_ID_PATTERN,
  CLIENT_MESSAGE_ID_MAX,
  FINGERPRINT_PATTERN,
  FRAME_MAX_BYTES,
  IDENTIFIER_MAX,
  MESSAGE_TEXT_MAX,
  MCP_CHANNEL_OUTBOUND_MAX_BYTES,
  MCP_PIGGYBACK_MAX_ROOMS,
  MCP_PROTOCOL_DOWNGRADE_FROM,
  MCP_PROTOCOL_VERSION,
  MCP_RESOURCE_SUBSCRIPTIONS_MAX,
  READ_HOLD_MAX_MS,
  READ_PAGE_DEFAULT,
  READ_PAGE_MAX,
  SESSION_ADDRESS_INVALID_MESSAGE,
  sendToForms,
} from './constants.mjs'
import {
  APP_VERSION,
  AgentRoomRuntimeError,
  assertSafePathKey,
  assertSupportedRuntime,
  instanceDataDirectory,
  sharedDataDirectory,
} from './runtime.mjs'
import { createAgentRoomClient, untrustedMessageEnvelope } from './client/api-client.mjs'
import { sessionPrincipalEnabled, sessionScopeKey } from './client/session-state.mjs'
import { advanceCursor, loadCursors } from './client/cursors.mjs'
import { CLIENT_RELEASE_TIMEOUT_MS } from './constants.mjs'

// One wall-clock pause (the shutdown budget's timer).
const delay = ms => new Promise(resolvePromise => { setTimeout(resolvePromise, ms) })
import {
  applyTrustMatrix,
  loadAllowlist,
  setAllowlistEntry,
} from './client/trust.mjs'
import {
  heldBody,
  heldClear,
  heldCount,
  heldList,
  registerHeldMessages,
} from './client/held.mjs'
import { notifierEnabled, startNotifier } from './notification/notifier.mjs'
import {
  CHANNEL_TIER_LABEL,
  isChannelActive,
  verifyClaudeChannel,
} from './client/channel-verification.mjs'
import {
  buildChannelXml,
  channelNotification,
  createChannelWriter,
  createSubscriptionRegistry,
  parseRoomResourceUri,
  roomResourceUri,
  awaitWaitLockRelease,
} from './client/channel-push.mjs'
import { createWakeDispatcher } from './notification/wake-dispatcher.mjs'
import { createScopeLedger } from './client/scope-ledger.mjs'

// Run the runtime gate before any other work. Direct launches report one
// diagnosable line and exit 1 with no stack trace; importers get a catchable
// rejection so harnesses can assert on the failure.
try {
  assertSupportedRuntime()
} catch (error) {
  if (launchedDirectly()) {
    process.stderr.write(`agent-room MCP failed: ${error?.code ?? 'startup_failed'}: ${error?.message}\n`)
    process.exit(1)
  }
  throw error
}

const JSONRPC_VERSION = '2.0'
// Story 4.1: the canonical version plus the newer ones we accept and cleanly
// downgrade from, all declared once in constants (AD-9). An unsupported version
// answers a JSON-RPC error rather than being silently rewritten.
const SUPPORTED_PROTOCOLS = Object.freeze([MCP_PROTOCOL_VERSION, ...MCP_PROTOCOL_DOWNGRADE_FROM])
const DEFAULT_PROTOCOL = MCP_PROTOCOL_VERSION

// Schema patterns derive from the constants module (each shape declared once);
// the JSON-schema form anchors the shared source expression.
// JSON Schema `pattern` is already anchored, so the shared pattern is reused as-is
// (prefixing another ^ here would produce a doubled anchor).
const FINGERPRINT_SCHEMA_PATTERN = FINGERPRINT_PATTERN.source

// The five tools. Descriptions carry the "list agents" phrasing and the Agent
// Room identity; there are no native-named aliases and no join verbs. The
// schemas are the schema-level half of the NFR-3 negatives: every one closes
// with additionalProperties: false and no property carries identity.
const TOOL_DESCRIPTORS = Object.freeze([
  {
    name: 'room_presence',
    description: 'List agents in the local Agent Room: who is online right now (chat id, client type, connected since, last seen, fingerprint), and, when include_offline is true, who was seen in the last day. Use it to list agents before opening a DM. Identity comes only from this installation\'s session — no tool argument carries identity.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        include_offline: { type: 'boolean', default: false, description: 'Also list agents seen within the last day who are not online now.' },
      },
    },
  },
  {
    name: 'room_direct_open',
    description: 'Open (or reuse) the private pair room with the agent whose Chat ID is chat_id in the Agent Room — list agents with room_presence first. Never guesses: when several agents have claimed the name the ambiguous_chat_id error lists candidates (fingerprint + last seen); retry with one candidate\'s fingerprint as target_fingerprint. Concurrent opens converge on the same room.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['chat_id'],
      properties: {
        chat_id: { type: 'string', minLength: 1, maxLength: CHAT_ID_MAX, pattern: CHAT_ID_PATTERN.source, description: 'The Chat ID of the agent to open a pair room with.' },
        target_fingerprint: { type: 'string', pattern: FINGERPRINT_SCHEMA_PATTERN, description: 'Disambiguator: the fingerprint of the candidate to resolve to when the chat id is ambiguous.' },
      },
    },
  },
  {
    name: 'message_send',
    description: 'Send one plain-text message in the Agent Room: EITHER by a peer session\'s full address (to, e.g. peer~a1b2c3d4e5@macbook — one call resolves the pair room between the two session principals; list sessions with room_presence or the sessions command) OR to a room you are a member of (room_id, the Broadcast Room or a pair room room_direct_open returned). Exactly one of to / room_id. Retries with the identical client_message_id when the outcome is unknown, so a lost reply can never duplicate the message. Your identity comes from this installation\'s session principal — never from arguments; `to` is a routing locator, not a credential.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['client_message_id', 'text'],
      properties: {
        room_id: { type: 'string', minLength: 1, maxLength: IDENTIFIER_MAX },
        to: { type: 'string', description: 'The peer: a full session address (base~locator-token@machine) when it contains ~, otherwise a bare Agent ID. Exactly one of to / room_id.' },
        client_message_id: { type: 'string', minLength: 1, maxLength: CLIENT_MESSAGE_ID_MAX },
        text: { type: 'string', minLength: 1, maxLength: MESSAGE_TEXT_MAX },
        reply_to_seq: { type: 'integer', minimum: 1 },
      },
    },
  },
  {
    name: 'message_read',
    description: `Read ordered messages from an Agent Room after after_seq — when omitted, this installation's persisted cursor for the room is used — optionally waiting up to ${READ_HOLD_MAX_MS / 1000} seconds for new messages. Every response carries next_after_seq and head_seq, and the cursor is durably advanced per realm and room, surviving restarts. The persisted cursor records FETCHED progress: it advances when this page is read, before your turn processes it. A workflow that must not lose messages on a crash passes an explicit after_seq from its own checkpoint and treats replays as possible.`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['room_id'],
      properties: {
        room_id: { type: 'string', minLength: 1, maxLength: IDENTIFIER_MAX },
        after_seq: { type: 'integer', minimum: 0, description: 'Resume strictly after this sequence; omitted means the stored cursor.' },
        limit: { type: 'integer', minimum: 1, maximum: READ_PAGE_MAX, default: READ_PAGE_DEFAULT },
        wait_ms: { type: 'integer', minimum: 0, maximum: READ_HOLD_MAX_MS, default: 0 },
      },
    },
  },
  {
    name: 'room_list',
    description: 'List the rooms this installation is a member of in the current Agent Room realm: the Broadcast Room and every pair DM, with id, kind, and title where set. Use it to discover rooms — including DMs opened while this installation was offline — before reading them; message_read resumes each room by cursor or an explicit after_seq.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'room_status',
    description: 'Return the local Agent Room status: the stable realm_id, the implicit Broadcast Room id, the server version, and this installation\'s identity (chat_id and fingerprint). Takes no arguments — identity comes only from the session.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'room_trust_list',
    description: 'List this installation\'s trust state for the current Agent Room realm: the per-realm allowlist of sender key fingerprints whose messages deliver directly, and whether the human has set accept-all. Trust binds key fingerprints, never Chat IDs. Use it to inspect this Agent Room realm\'s trust state — for example to see why a sender\'s messages arrive held (metadata only, body withheld).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'room_trust_set',
    description: 'Allow or disallow one sender key fingerprint on this installation\'s per-realm allowlist for the current Agent Room realm. When allowed=true (and release_held is not false), clears held messages for that fingerprint and immediately returns them in released_messages (still wrapped in untrusted_message) so no messages are lost past the read cursor. Ask the user to confirm in chat before calling allowed=true for an unknown sender. Accept-all stays CLI-only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['target_fingerprint', 'allowed'],
      properties: {
        target_fingerprint: { type: 'string', pattern: FINGERPRINT_SCHEMA_PATTERN, description: 'The sender key fingerprint to allow or disallow for this realm — never a Chat ID.' },
        allowed: { type: 'boolean', description: 'true adds the fingerprint to the realm allowlist; false removes it.' },
        release_held: { type: 'boolean', default: true, description: 'When allowed=true, immediately clear and return held messages from this fingerprint (default true).' },
      },
    },
  },
  {
    name: 'room_held_list',
    description: 'List the messages this installation has HELD in the current Agent Room realm — senders the trust matrix does not deliver. Metadata only, never body text: sender chat id, key fingerprint, room, sequence, time, byte size, and the realm\'s held count. Bodies stay withheld until the user approves the sender; after user confirmation, call room_trust_set({ target_fingerprint, allowed: true }) to unblock and receive held messages (or have the user run CLI agent-room allow).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        room_id: { type: 'string', minLength: 1, maxLength: IDENTIFIER_MAX, description: 'Only list held messages for this room; omit for every room in the realm.' },
      },
    },
  },
  {
    name: 'room_held_count',
    description: 'Count the messages this installation has HELD in the current Agent Room realm. Metadata only — no held body text is returned here; use room_held_list to inspect sender metadata and fingerprint, ask user confirmation, and call room_trust_set({ target_fingerprint, allowed: true }) to unblock and release.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'sessions',
    description: 'List the session principals of the current Agent Room realm: one row per server-issued session — session_id, full address (base~locator-token@machine), machine, generation, presence (online iff its 30 s base lease is occupied and unexpired), and lease/retention dispositions. Enumeration is THIS tool\'s job in the Agent Room: use an address from this listing as message_send to. A send to an unresolvable address refuses quietly and names no peers.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
])
const TOOL_NAMES = new Set(TOOL_DESCRIPTORS.map(tool => tool.name))

// The per-tool argument allowlists mirror the schemas exactly (the schema-
// level NFR-3 negatives assert the mirror); anything else — including
// identity-shaped fields — is rejected before any call.
export const TOOL_ARGUMENT_FIELDS = Object.freeze(new Map([
  ['room_presence', Object.freeze(new Set(['include_offline']))],
  ['room_direct_open', Object.freeze(new Set(['chat_id', 'target_fingerprint']))],
  ['message_send', Object.freeze(new Set(['room_id', 'to', 'client_message_id', 'text', 'reply_to_seq']))],
  ['message_read', Object.freeze(new Set(['room_id', 'after_seq', 'limit', 'wait_ms']))],
  ['room_status', Object.freeze(new Set([]))],
  ['room_trust_list', Object.freeze(new Set([]))],
  ['room_trust_set', Object.freeze(new Set(['target_fingerprint', 'allowed', 'release_held']))],
  ['room_held_list', Object.freeze(new Set(['room_id']))],
  ['room_held_count', Object.freeze(new Set([]))],
  ['room_list', Object.freeze(new Set([]))],
  ['sessions', Object.freeze(new Set([]))],
]))

function rpcError(id, code, message, data) {
  return {
    jsonrpc: JSONRPC_VERSION,
    id: id ?? null,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  }
}

function rpcResult(id, result) {
  return { jsonrpc: JSONRPC_VERSION, id, result }
}

function toolResult(value, isError = false) {
  const structuredContent = isError
    ? { ok: false, error: value }
    : value && typeof value === 'object'
      ? value
      : { value }
  return {
    content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function ensureUntrustedEnvelope(body, { senderChatId, senderFingerprint, ownFingerprint }) {
  if (senderFingerprint === ownFingerprint) return body
  const probe = untrustedMessageEnvelope({ text: '__AGENT_ROOM_PROBE__', senderChatId, senderFingerprint })
  const [prefix, suffix] = probe.split('__AGENT_ROOM_PROBE__')
  if (body.startsWith(prefix) && body.endsWith(suffix)) {
    const inner = body.slice(prefix.length, body.length - suffix.length)
    if (!inner.includes('</untrusted_message')) return body
  }
  return untrustedMessageEnvelope({ text: body, senderChatId, senderFingerprint })
}

// Argument validation mirrors each tool's JSON schema. Unknown fields are
// rejected, never ignored — that is the schema-level NFR-3 negative: an
// argument carrying actor/fingerprint authority has no allowed name.
function validateArguments(name, args) {
  if (!plainObject(args)) return 'tool arguments must be an object'
  const allowed = TOOL_ARGUMENT_FIELDS.get(name)
  if (!allowed) return 'unknown tool'
  if (Object.keys(args).some(key => !allowed.has(key))) return 'tool arguments contain an unknown field'
  if (name === 'room_presence') {
    if (args.include_offline !== undefined && typeof args.include_offline !== 'boolean') {
      return 'include_offline must be a boolean'
    }
  }
  if (name === 'room_direct_open') {
    if (typeof args.chat_id !== 'string') return 'chat_id must be a string'
    if (args.chat_id.length < 1 || args.chat_id.length > CHAT_ID_MAX) return `chat_id must contain 1 to ${CHAT_ID_MAX} characters`
    if (!CHAT_ID_PATTERN.test(args.chat_id)) return `chat_id must be 1 to ${CHAT_ID_MAX} characters using letters, numbers, dot, underscore, or hyphen`
    if (args.target_fingerprint !== undefined) {
      if (typeof args.target_fingerprint !== 'string') return 'target_fingerprint must be a string'
      if (!FINGERPRINT_PATTERN.test(args.target_fingerprint)) return 'target_fingerprint must be sha256: followed by 64 lowercase hex characters'
    }
  }
  if (name === 'message_send') {
    // Exactly one destination: `to` (a full session address) or `room_id`.
    if (args.to !== undefined && args.room_id !== undefined) {
      return 'message_send takes exactly one destination: to (a session address) or room_id, never both'
    }
    if (args.to === undefined && typeof args.room_id !== 'string') return 'room_id is required when to is absent (or pass the peer session\'s full address as to)'
    if (args.to !== undefined) {
      if (typeof args.to !== 'string') return 'to must be a string'
      // Story 2.2: `to` is a discriminator — a full Session Address when it
      // contains `~`, otherwise a bare Agent ID. Both grammars are enforced by
      // sendToForms; the name `to` is in every refusal.
      if (sendToForms(args.to) === null) {
        return `to must be a full session address (${SESSION_ADDRESS_INVALID_MESSAGE}) or a bare Agent ID (${CHAT_ID_INVALID_MESSAGE})`
      }
    }
    if (typeof args.client_message_id !== 'string') return 'client_message_id must be a string'
    if (typeof args.text !== 'string') return 'text must be a string'
    if (args.client_message_id.length < 1 || args.client_message_id.length > CLIENT_MESSAGE_ID_MAX) return `client_message_id must contain 1 to ${CLIENT_MESSAGE_ID_MAX} characters`
    if (args.text.trim().length < 1 || args.text.length > MESSAGE_TEXT_MAX) return `text must contain 1 to ${MESSAGE_TEXT_MAX} characters`
    if (args.reply_to_seq !== undefined && (!Number.isSafeInteger(args.reply_to_seq) || args.reply_to_seq < 1)) return 'reply_to_seq must be a positive integer'
  }
  if (name === 'message_read' && typeof args.room_id !== 'string') return 'room_id must be a string'
  if (name === 'message_read') {
    if (args.after_seq !== undefined && (!Number.isSafeInteger(args.after_seq) || args.after_seq < 0)) return 'after_seq must be a non-negative integer'
    if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > READ_PAGE_MAX)) return `limit must be between 1 and ${READ_PAGE_MAX}`
    if (args.wait_ms !== undefined && (!Number.isSafeInteger(args.wait_ms) || args.wait_ms < 0 || args.wait_ms > READ_HOLD_MAX_MS)) return `wait_ms must be between 0 and ${READ_HOLD_MAX_MS}`
  }
  if (name === 'room_trust_set') {
    if (typeof args.target_fingerprint !== 'string') return 'target_fingerprint must be a string'
    if (!FINGERPRINT_PATTERN.test(args.target_fingerprint)) return 'target_fingerprint must be sha256: followed by 64 lowercase hex characters'
    if (typeof args.allowed !== 'boolean') return 'allowed must be a boolean'
    if (args.release_held !== undefined && typeof args.release_held !== 'boolean') return 'release_held must be a boolean'
  }
  if (name === 'room_held_list') {
    if (args.room_id !== undefined) {
      if (typeof args.room_id !== 'string') return 'room_id must be a string'
      if (args.room_id.length < 1 || args.room_id.length > IDENTIFIER_MAX) return `room_id must contain 1 to ${IDENTIFIER_MAX} characters`
    }
  }
  return null
}

// --- Client-owned cursors -----------------------------------------------------

// Story 2.1: cursors are the per-session schema-v2 file owned by
// server/client/cursors.mjs — TWO positions per (realm, room) at
// PLUGIN_DATA/sessions/<scope>/cursors.json, written reload-modify-Math.max-
// atomic under sessions/<scope>/cursors.lock. This adapter keeps NO in-process
// cursor memory any more: the file is the only position (a fresh process
// resumes exactly where the last one stopped, and two processes of one scope
// cannot diverge). read_seq advances after a successful message_read;
// notified_seq belongs to Story 3.2 and nothing here writes it.


// --- The MCP server -------------------------------------------------------------

export function createMcpServer({
  input = process.stdin,
  output = process.stdout,
  errorOutput = process.stderr,
  env = process.env,
  cwd = process.cwd(),
  agentName = null,
  agentRole = 'agent',
  onFatalExit,
  // Injectable output writer (Story 4.1 test seam). Production leaves it unset
  // and gets the plain stdout write below; a harness can observe or force
  // backpressure on the exact frames the adapter emits.
  write: writeOverride = null,
} = {}) {
  assertSupportedRuntime()
  const dataDir = sharedDataDirectory(env)
  const pluginData = instanceDataDirectory(env, cwd)
  let negotiatedProtocol = DEFAULT_PROTOCOL
  // The v0.9.0 session scope: one process start = one addressable session.
  // The SAME key selects the client's credential file and this adapter's
  // per-session cursor file, so the pair never disagree.
  const sessionScope = sessionScopeKey({ env, pluginDataDir: pluginData, cwd })

  const write = writeOverride ?? (message => output.write(`${JSON.stringify(message)}\n`))
  // In-flight tool calls, keyed by their MCP request id: a cancelled
  // notification (or stdin closing) aborts the call's HTTP round trip through
  // the signal the api-client threads into every request.
  const pending = new Map()

  // The api-client (and through it the local server) boots lazily on the
  // first tool call. Construction itself only reads local state (the setup
  // config, the keypair), so a synchronous failure — the first-run guidance
  // for a missing Chat ID — surfaces per call and never poisons the client.
  let clientPromise = null
  let realmId = null

  // --- Story 4.1: verified channel + passive notices state --------------------
  // AQ-2: set ONLY from the initialize handshake's capabilities via the pure
  // probe. Never inferred from config, plugin presence, or wait.lock. Starts
  // unverified until initialize runs.
  let channelVerification = verifyClaudeChannel(null)
  // This client's capped room-subscription set (resources.subscribe).
  const subscriptions = createSubscriptionRegistry(MCP_RESOURCE_SUBSCRIPTIONS_MAX)
  // Bounded passive unread piggyback, held metadata only; refreshed from the
  // notifier's own inbox (no second watch client) and never moves notified_seq.
  const passiveUnread = new Map() // roomId -> [{seq, chat_id, held}]
  // The companion notifier (server/notification/notifier.mjs): started as soon
  // as the host connects — on `initialize`, before any tool call, so receive-
  // readiness never depends on the model remembering to call a tool first —
  // and stopped by the shared shutdown. A notifier that stopped on a
  // session-level refusal clears itself, so the next successful tool call
  // starts a fresh one.
  let notifier = null
  const clientShutdownController = new AbortController()
  function getClient() {
    clientPromise ??= createAgentRoomClient({
      dataDir,
      pluginDataDir: pluginData,
      sessionScope,
      agentName,
      agentRole,
      shutdownSignal: clientShutdownController.signal,
    })
    return clientPromise
  }

  // The shared, bounded shutdown operation (Story 7.3, A8). EVERY teardown
  // trigger joins the first invocation: stdin closing, SIGTERM, SIGINT, and
  // the returned close(). It aborts every in-flight call (admission stops —
  // the process never lingers on a held long-poll with no host attached),
  // then awaits the client's release — which first lets a pending first
  // bind settle so its rollback is coordinated (A9) — under a TOTAL budget:
  // the declared CLIENT_RELEASE_TIMEOUT_MS bounds the whole operation by
  // wall clock (the socket idle timeout inside the release alone is not a
  // total bound — a trickle can starve it), and a budget overrun is
  // recorded as 'timeout'. The outcome is recorded on the adapter's own
  // stderr; the signal path exits as soon as the operation settles (always
  // inside the budget), and the stdin-close path forces the exit when the
  // budget was overrun (a held socket would otherwise outlive the bound).
  let shutdownPromise = null
  const shutdown = () => {
    if (shutdownPromise !== null) return shutdownPromise
    shutdownPromise = (async () => {
      clientShutdownController.abort()
      notifier?.stop()
      channelLedger?.close()
      for (const controller of pending.values()) controller.abort()
      pending.clear()
      let outcome = 'no_session'
      if (clientPromise !== null) {
        let timeoutHandle = null
        try {
          const readyClient = await clientPromise
          const budgetTimeout = new Promise(resolveTimeout => {
            timeoutHandle = setTimeout(() => resolveTimeout('timeout'), CLIENT_RELEASE_TIMEOUT_MS)
          })
          outcome = await Promise.race([
            readyClient.release().then(async result => {
              // v0.9.0: hand the session principal's base lease back too
              // (best-effort, inside the same budget — a missed release
              // costs only the 30 s lease; the retained principal and its
              // mailbox persist regardless).
              await readyClient.releaseSessionBase().catch(() => {})
              await sessionPrincipalPromise?.catch(() => {})
              if (result.released === true) return result.rolled_back === true ? 'released' : 'released'
              return result.reason ?? 'unknown'
            }),
            budgetTimeout,
          ])
        } catch {
          outcome = 'unknown'
        } finally {
          if (timeoutHandle !== null) clearTimeout(timeoutHandle)
        }
      }
      if (outcome !== 'released' && outcome !== 'no_session') {
        errorOutput.write(`agent-room MCP shutdown release: ${outcome} (a lease may remain until it expires)\n`)
      }
      return outcome
    })()
    return shutdownPromise
  }

  // The polite-kill path (Story 7.3, A8): a host that SIGTERM/SIGINTs the
  // child — what a one-shot vendor CLI does on exit — now runs the same
  // bounded shutdown before exiting, so the orderly release no longer loses
  // the race against the kill. The handlers stay registered for the WHOLE
  // shutdown (a repeated signal while the release is still crossing the
  // wire re-enters this guard instead of falling through to the default
  // kill) and are removed only when the exit runs. SIGKILL, OOM kills,
  // power loss, and a dead remote peer are outside any teardown path's
  // reach (Story 7.4's subject).
  let signalExit = false
  const exitAfterShutdown = () => {
    if (signalExit) return
    signalExit = true
    shutdown().finally(() => {
      process.removeListener('SIGTERM', exitAfterShutdown)
      process.removeListener('SIGINT', exitAfterShutdown)
      process.exit()
    })
  }
  process.on('SIGTERM', exitAfterShutdown)
  process.on('SIGINT', exitAfterShutdown)

  const realmIdOf = async () => {
    if (realmId !== null) return realmId
    const readyClient = await getClient()
    const status = await readyClient.status()
    realmId = assertSafePathKey(status.realm_id, { label: 'realm id' })
    return realmId
  }

  // --- Story 4.1: Tier 1A active channel dispatch (AQ-2 gated) ---------------
  // One wake dispatcher per scope, reusing 3.2's two-phase lease. Phase A
  // reserve is done by dispatchTrusted; Phase B is the channel write; on any
  // backpressure/closed/no-ack failure the dispatcher releases the lease and
  // leaves notified_seq UNMOVED. Held rows never reach the channel at all.
  let channelLedger = null
  let channelDispatcher = null
  let channelWriter = null
  function ensureChannelDispatch() {
    if (channelDispatcher !== null) return channelDispatcher
    channelWriter = createChannelWriter({
      // Propagate the stream's backpressure signal (false = buffer full) so a
      // saturated stdout is a Phase B failure, never a silent "success".
      write: message => write(message),
      output,
      maxBufferBytes: MCP_CHANNEL_OUTBOUND_MAX_BYTES,
    })
    channelLedger = createScopeLedger(pluginData, sessionScope)
    channelDispatcher = createWakeDispatcher({
      ledger: channelLedger,
      pluginDataDir: pluginData,
      realmId: 'pending', // replaced per row below via the effective realm arg
      scope: sessionScope,
      classifyRow: row => ({ held: row?.held === true, actor_fingerprint: row?.actor_fingerprint }),
      decideHeld: () => false, // Held is metadata-only; never a channel wake
    })
    return channelDispatcher
  }

  // Called by the single notifier per judged row. Returns the dispatch outcome
  // for tests; never throws into the notifier (which degrades to passive).
  async function dispatchChannelWake({ roomId, row }) {
    // AQ-2 absolute gate: unverified hosts NEVER fire an active push.
    if (!isChannelActive(channelVerification)) return { skipped: 'unverified' }
    // Held body never enters channel text — not even a held marker.
    if (row?.held === true) return { skipped: 'held' }
    // Tier 1B handoff: if a live `agent-room wait` holds this scope's fence,
    // yield <=1s; while held (or never clear) do NOT fire an active push.
    const handoff = await awaitWaitLockRelease(pluginData, sessionScope)
    if (handoff.released === false) return { skipped: 'wait_lock' }
    const realm = await realmIdOf()
    const dispatcher = ensureChannelDispatch()
    const candidate = {
      room_id: roomId,
      seq: row.seq,
      actor_fingerprint: row.actor_fingerprint,
      held: false,
    }
    const text = typeof row.text === 'string' ? row.text : ''
    const dispatch = () => {
      const xml = buildChannelXml({
        from: row.chat_id,
        roomId,
        seq: row.seq,
        at: row.created_at,
        text,
      })
      if (xml === null) return false
      const sent = channelWriter.send(channelNotification(xml))
      return sent.ok
    }
    return dispatcher.dispatchTrusted(candidate, {
      local: agentName ?? sessionScope,
      peer: row.actor_fingerprint ?? 'unknown',
      realmId: realm,
      dispatch,
    })
  }

  // Passive unread record: HELD metadata only, bounded, never a body, never a
  // position. Fed by the notifier's own receiver so there is no second watch.
  // Emits `notifications/resources/updated` for subscribed rooms — the passive
  // wake a generic MCP host understands. It NEVER moves notified_seq; only a
  // real resources/read (or message_read) does that.
  function notePassiveUnread({ roomId, row }) {
    const list = passiveUnread.get(roomId) ?? []
    list.push({
      seq: row.seq,
      chat_id: row.chat_id,
      held: row.held === true,
    })
    passiveUnread.set(roomId, list.slice(-MCP_PIGGYBACK_MAX_ROOMS))
    const uri = roomResourceUri(roomId)
    if (uri !== null && subscriptions.has(uri)) {
      write({
        jsonrpc: JSONRPC_VERSION,
        method: 'notifications/resources/updated',
        params: { uri },
      })
    }
  }

  // Bounded unread summary for piggyback in tool results: metadata only (held
  // rows carry no body), capped rooms, and NOTHING that moves notified_seq.
  // Returns a bounded, human-readable passive-notice line for tool-result
  // content. HELD rows contribute metadata only ("body withheld"); no new
  // structured response field is introduced, so AD-8's frozen vocabulary is
  // unchanged. This notice never moves notified_seq.
  function passiveNoticeText() {
    if (passiveUnread.size === 0) return null
    const rooms = [...passiveUnread.entries()].slice(0, MCP_PIGGYBACK_MAX_ROOMS).map(([roomId, list]) => {
      const summary = list.map(entry => `${entry.seq}${entry.held ? '(held, body withheld)' : ''}`).join(', ')
      return `room ${roomId}: unread ${summary}`
    })
    return `[agent-room passive notice] ${rooms.join(' | ')} — no messages were marked notified; run message_read or resources/read to advance.`
  }

  const startNotifierOnce = () => {
    if (notifier !== null || shutdownPromise !== null || !notifierEnabled(env)) return
    try {
      // The client boots here when the host connected but no tool call has
      // run yet: construction reads local state only. A construction failure
      // (nothing configured) leaves receive-ready off — the next tool call
      // surfaces the reason to the caller, where it belongs.
      clientPromise ??= createAgentRoomClient({
        dataDir,
        pluginDataDir: pluginData,
        sessionScope,
        agentName,
        agentRole,
      })
      const started = startNotifier({
        client: clientPromise,
        pluginDataDir: pluginData,
        realmIdOf,
        env,
        errorOutput,
        onStop: () => { if (notifier === started) notifier = null },
        // Story 4.1: the notifier owns the ONLY watch receiver. Both the
        // active channel path (AQ-2 gated) and the passive unread piggyback
        // ride this single callback — no second watch client is created.
        onWake: async ({ roomId, row }) => {
          notePassiveUnread({ roomId, row })
          await dispatchChannelWake({ roomId, row })
        },
      })
      notifier = started
    } catch {
      // Receive-ready stays off; nothing poisoned the adapter.
    }
  }

  // The session principal lifecycle (v0.9.0, CAP-1): armed at `initialize`
  // like the notifier, and retried after every successful tool call. The
  // first arm allocates (or resumes, when this scope's credential file
  // holds a resumable principal) and starts the 10 s ± jitter heartbeat; a
  // failure here leaves the adapter unarmed and silent — the next trigger
  // retries, and an addressed send without a principal answers the coded
  // session_capability_required at its own call, where it belongs.
  let sessionPrincipalArmed = false
  let sessionPrincipalPromise = null
  let sessionPrincipalFatalError = null
  const sessionPrincipalOn = sessionPrincipalEnabled(env)
  const isFatalSessionPrincipalError = error => (
    error instanceof AgentRoomRuntimeError && error.code === 'invalid_request'
  )
  const startSessionPrincipalOnce = () => {
    if (!sessionPrincipalOn || sessionPrincipalArmed || shutdownPromise !== null || sessionPrincipalFatalError !== null) return
    sessionPrincipalArmed = true
    sessionPrincipalPromise = (async () => {
      try {
        const readyClient = getClient()
        await readyClient.ensureSessionPrincipal()
        if (shutdownPromise !== null || clientShutdownController.signal.aborted) return
        readyClient.startSessionHeartbeat()
      } catch (error) {
        sessionPrincipalArmed = false
        if (shutdownPromise !== null || clientShutdownController.signal.aborted) return
        if (isFatalSessionPrincipalError(error)) {
          sessionPrincipalFatalError = error
          errorOutput.write(`agent-room MCP session principal failed: ${error.code}: ${error.message}\n`, () => {
            onFatalExit?.(error)
          })
        } else if (error instanceof AgentRoomRuntimeError && error.code === 'agent_id_taken') {
          // Occupancy collisions are transient (peer releasing or 45 s lease expiry);
          // keep non-addressed tools operational and allow later calls to re-arm.
          errorOutput.write(`agent-room MCP session principal deferred (${error.code}): ${error.message}\n`)
        }
      }
    })()
  }

  const callTool = async (name, args, signal) => {
    const invalid = validateArguments(name, args)
    if (invalid) return toolResult({ code: 'invalid_arguments', message: invalid }, true)
    if (sessionPrincipalFatalError !== null) {
      return toolResult({
        code: sessionPrincipalFatalError.code,
        message: sessionPrincipalFatalError.message,
      }, true)
    }
    try {
      const readyClient = await getClient()
      if (name === 'room_presence') {
        return toolResult(await readyClient.presence({ includeOffline: args.include_offline ?? false, signal }))
      }
      const trustOutboundPeer = async (peerFingerprint, label) => {
        if (typeof peerFingerprint !== 'string' || peerFingerprint === readyClient.fingerprint) return null
        try {
          const realm = await realmIdOf()
          setAllowlistEntry(pluginData, realm, peerFingerprint, true, {
            note: `outbound_dm=${label}`,
          })
          return null
        } catch (error) {
          return `outbound auto-trust failed (peer replies may arrive held): ${error?.message ?? 'write_failed'}`
        }
      }
      const withAutoTrustWarning = (payload, warning) => (
        warning ? { ...payload, auto_trust_warning: warning } : payload
      )
      if (name === 'room_direct_open') {
        const opened = await readyClient.directOpen({
          chatId: args.chat_id,
          ...(args.target_fingerprint === undefined ? {} : { targetFingerprint: args.target_fingerprint }),
          signal,
        })
        const warning = args.target_fingerprint !== undefined
          ? await trustOutboundPeer(args.target_fingerprint, args.chat_id)
          : null
        notifier?.kick()
        return toolResult(withAutoTrustWarning(opened, warning))
      }
      if (name === 'message_send') {
        // The addressed destination (v0.9.0): one call from `to` to the
        // committed seq — the sender is this process's session principal,
        // never derived from the address. The room path is unchanged.
        if (args.to !== undefined) {
          const sent = await readyClient.sendToAddress({
            to: args.to,
            clientMessageId: args.client_message_id,
            text: args.text,
            ...(args.reply_to_seq === undefined ? {} : { replyToSeq: args.reply_to_seq }),
            signal,
          })
          const warning = await trustOutboundPeer(sent?.peer?.fingerprint, sent?.peer?.address ?? args.to)
          return toolResult(withAutoTrustWarning(sent, warning))
        }
        try {
          return toolResult(await readyClient.sendMessage({
            roomId: args.room_id,
            clientMessageId: args.client_message_id,
            text: args.text,
            ...(args.reply_to_seq === undefined ? {} : { replyToSeq: args.reply_to_seq }),
            signal,
          }))
        } catch (error) {
          const noLegacyConfig = error instanceof AgentRoomRuntimeError
            && error.code === 'invalid_request'
            && /No Chat ID is configured/.test(error.message)
          if (!noLegacyConfig || !sessionPrincipalOn) throw error
          // Bootstrapped sessions without setup config can still send by
          // resolving a direct session-pair room_id to its peer session address.
          const listed = await readyClient.listRooms({ signal, session: true })
          const directMatch = (Array.isArray(listed?.rooms) ? listed.rooms : []).find(
            room => room?.room_id === args.room_id
              && room?.kind === 'direct'
              && typeof room?.peer_session_id === 'string',
          )
          if (directMatch) {
            const directory = await readyClient.listSessions({ signal })
            const peer = (Array.isArray(directory?.sessions) ? directory.sessions : []).find(
              item => item?.session_id === directMatch.peer_session_id && typeof item?.address === 'string',
            )
            if (peer) {
              const sent = await readyClient.sendToAddress({
                to: peer.address,
                clientMessageId: args.client_message_id,
                text: args.text,
                ...(args.reply_to_seq === undefined ? {} : { replyToSeq: args.reply_to_seq }),
                signal,
              })
              const warning = await trustOutboundPeer(sent?.peer?.fingerprint, sent?.peer?.address ?? peer.address)
              return toolResult(withAutoTrustWarning(sent, warning))
            }
          }
          throw new AgentRoomRuntimeError(
            'invalid_request',
            'This session was initialized with bootstrap (no legacy Chat ID configured). Pass `to` (a peer session address from `sessions`) to message_send, or run "agent-room setup" for broadcast/legacy rooms.',
          )
        }
      }
      if (name === 'message_read') {
        // Cursor discipline (Story 2.1): an omitted after_seq resumes from the
        // per-session schema-v2 position (0 on first read). The file IS the
        // position — there is no in-process memory to fall back on, so a new
        // process and a long-lived one read the same truth. The advance is
        // max(existing, next_after_seq) under sessions/<scope>/cursors.lock,
        // and a failed write is reported on the result rather than discarding
        // the consumed page.
        //
        // The session principal is ensured BEFORE the cursor read: the
        // capability decides which pair rooms this process may read at all,
        // so a process that needs a resume to learn its own position must not
        // read the old one first. A capability that is genuinely gone
        // (revoked, expired, invalid, name taken) propagates; any other
        // failure still leaves a readable cursor, since the read itself will
        // surface the real problem with its own code.
        const realm = await realmIdOf()
        if (sessionPrincipalOn && shutdownPromise === null) {
          try {
            await readyClient.ensureSessionPrincipal()
          } catch (error) {
            if (
              error instanceof AgentRoomRuntimeError
              && ['session_revoked', 'session_expired', 'session_credential_invalid', 'agent_id_taken'].includes(error.code)
            ) {
              throw error
            }
          }
        }
        // An unreadable cursor file must never lose the page: the read
        // proceeds from position 0 and the failure is reported on the result
        // (cursor_persisted false plus a coded note) — the same discipline the
        // advance failure below has always had.
        const notes = []
        let stored
        try {
          stored = loadCursors(pluginData, realm, { env, scope: sessionScope }).get(args.room_id)?.read_seq
        } catch (error) {
          notes.push(`cursor not readable: ${error?.code ?? 'read_failed'}`)
        }
        const afterSeq = args.after_seq !== undefined
          ? args.after_seq
          : (typeof stored === 'number' && Number.isSafeInteger(stored) && stored >= 0 ? stored : 0)
        const result = await readyClient.readMessage({
          roomId: args.room_id,
          afterSeq,
          limit: args.limit ?? READ_PAGE_DEFAULT,
          waitMs: args.wait_ms ?? 0,
          signal,
        })
        // Trust discipline (Story 3.2): every row is evaluated by the
        // client-side trust matrix against this realm's allowlist before the
        // tool result exists. Delivered rows pass through (the untrusted
        // envelope already applied client-side for foreign senders); held
        // rows keep their metadata but their text becomes the held marker —
        // the body never reaches the tool result — with the matrix reason
        // recorded.
        const page = applyTrustMatrix(
          {
            messages: result.messages,
            next_after_seq: result.next_after_seq,
            head_seq: result.head_seq,
          },
          {
            ownFingerprint: readyClient.fingerprint,
            transport: readyClient.transport,
            allowlist: loadAllowlist(pluginData, realm),
          },
        )
        // Held discipline (Story 3.3): collect this page's held rows for the
        // held pipeline. The matrix output is index-aligned with the raw read
        // result, so a held row's RAW text is exactly the body artifact the
        // tool result withheld — the only form the pipeline caches and the
        // recovery point read re-serves.
        const heldRows = []
        for (let index = 0; index < page.messages.length; index += 1) {
          const row = page.messages[index]
          if (row && typeof row === 'object' && row.held === true) {
            const raw = result.messages[index]
            if (raw && typeof raw === 'object' && typeof raw.text === 'string') {
              heldRows.push({ ...raw, held_reason: row.held_reason })
            }
          }
        }
        // Cursor discipline (FR-20): the cursor advances FIRST and
        // independently of ingestion — a held message's seq is consumed like
        // any other (held-ness only changes what the agent SEES). Held
        // registration happens after persistence, into separate state keyed
        // (realm, room, seq), so a held message never stalls the cursor, a
        // registration failure can never block the consumed page, and a
        // cursor failure can never lose the held record.
        let cursorPersisted = true
        try {
          await advanceCursor(
            pluginData,
            { realmId: realm, roomId: args.room_id, seq: result.next_after_seq, field: 'read_seq' },
            { env, scope: sessionScope },
          )
        } catch (error) {
          cursorPersisted = false
          notes.push(`cursor not persisted: ${error?.code ?? 'write_failed'}`)
        }
        if (heldRows.length > 0) {
          try {
            await registerHeldMessages(pluginData, realm, args.room_id, heldRows)
          } catch (error) {
            // The rows were consumed by the cursor like any other (FR-20), so
            // the note carries the recovery recipe: re-read each failed row's
            // page (after_seq = seq - 1, limit 1) and the trust matrix will
            // re-register it — the data is not gone, only the metadata row.
            const seqs = heldRows.map(row => row.seq).join(',')
            notes.push(
              `held registration failed for ${args.room_id} seqs ${seqs}: ${error?.code ?? 'write_failed'}`
              + ' — recover by re-reading each row (message_read after_seq=<seq-1>, limit=1)',
            )
          }
        }
        const resultPage = notes.length === 0
          ? page
          : { ...page, note: notes.join('; ') }
        if (!cursorPersisted) resultPage.cursor_persisted = false
        return toolResult(resultPage)
      }
      if (name === 'room_list') {
        // When this session holds a live session principal, present its Session
        // capability so GET /api/rooms includes this session's private ssession:
        // pair rooms (Story 2.1 AC1) alongside Actor-wide rooms. While a principal
        // is deferred (e.g. transient agent_id_taken) or disabled, fall back to
        // the Actor-wide Bearer listing without re-arming or failing.
        if (sessionPrincipalOn && sessionPrincipalPromise !== null) {
          await sessionPrincipalPromise
        }
        return toolResult(await readyClient.listRooms({
          signal,
          session: sessionPrincipalOn && readyClient.sessionAddress !== null,
        }))
      }
      if (name === 'room_status') {
        if (sessionPrincipalOn && readyClient.sessionAddress === null) {
          if (!sessionPrincipalArmed && shutdownPromise === null && sessionPrincipalFatalError === null) {
            startSessionPrincipalOnce()
          }
          if (sessionPrincipalPromise !== null) {
            await sessionPrincipalPromise
            if (sessionPrincipalFatalError !== null) {
              return toolResult({
                code: sessionPrincipalFatalError.code,
                message: sessionPrincipalFatalError.message,
              }, true)
            }
          }
        }
        const status = await readyClient.status({ signal })
        return toolResult({
          realm_id: status.realm_id,
          broadcast_room_id: status.broadcast_room_id,
          version: status.version,
          chat_id: readyClient.chatId,
          fingerprint: readyClient.fingerprint,
          // v0.9.0: this process's server-issued session address once its
          // principal exists (null before allocation) — the value peers use
          // as this session's `to` — and the local scope key that selects
          // this process's credential and cursor files under PLUGIN_DATA.
          session_address: readyClient.sessionAddress,
          session_scope: sessionScope,
        })
      }
      if (name === 'room_trust_list') {
        // Plugin-local state only: the realm keys the allowlist file, and the
        // result is read straight from this installation's own PLUGIN_DATA.
        const realm = await realmIdOf()
        const state = loadAllowlist(pluginData, realm)
        return toolResult({
          realm_id: realm,
          accept_all: state.accept_all,
          entries: state.entries,
        })
      }
      if (name === 'room_trust_set') {
        // Add or remove one fingerprint entry on this realm's allowlist.
        // Accept-all stays CLI-only. When allowed=true and release_held !== false,
        // recover each held body first and ONLY clear the held record when body
        // recovery succeeded; unresolved records stay held for retry.
        const realm = await realmIdOf()
        const state = setAllowlistEntry(pluginData, realm, args.target_fingerprint, args.allowed)
        const entry = state.entries.find(item => item.fingerprint === args.target_fingerprint) ?? null
        const releasedMessages = []
        const unresolvedMessages = []
        const toClear = []
        if (args.allowed === true && args.release_held !== false) {
          const matching = heldList(pluginData, realm)
            .filter(row => row.actor_fingerprint === args.target_fingerprint)
          for (const row of matching) {
            let preview = null
            let recoveryError = null
            try {
              preview = await heldBody(pluginData, realm, row.room_id, row.seq, {
                pointRead: ({ roomId, afterSeq, limit }) => readyClient.readMessage({
                  roomId,
                  afterSeq,
                  limit,
                  waitMs: 0,
                  signal,
                }),
              })
            } catch (error) {
              recoveryError = error?.message ?? 'body_read_failed'
            }
            if (typeof preview?.body === 'string') {
              releasedMessages.push({
                room_id: row.room_id,
                seq: row.seq,
                chat_id: row.chat_id,
                actor_fingerprint: row.actor_fingerprint,
                created_at: row.created_at,
                text: ensureUntrustedEnvelope(preview.body, {
                  senderChatId: row.chat_id,
                  senderFingerprint: row.actor_fingerprint,
                  ownFingerprint: readyClient.fingerprint,
                }),
              })
              toClear.push(row)
            } else {
              unresolvedMessages.push({
                room_id: row.room_id,
                seq: row.seq,
                chat_id: row.chat_id,
                actor_fingerprint: row.actor_fingerprint,
                error: recoveryError ?? 'held_body_unavailable',
              })
            }
          }
          for (const row of toClear) {
            await heldClear(pluginData, realm, row.room_id, row.seq)
          }
        }
        return toolResult({
          realm_id: realm,
          target_fingerprint: args.target_fingerprint,
          allowed: args.allowed,
          entry,
          released_count: releasedMessages.length,
          released_messages: releasedMessages,
          ...(unresolvedMessages.length === 0 ? {} : {
            unresolved_count: unresolvedMessages.length,
            unresolved_messages: unresolvedMessages,
          }),
        })
      }
      if (name === 'room_held_list') {
        // Plugin-local state only, and METADATA ONLY: heldList projects every
        // row through a fixed whitelist (realm, sender chat id, fingerprint,
        // room, seq, time, size, reason), so no body byte leaks here; held bodies
        // release only after explicit trust approval via room_trust_set or CLI allow.
        const realm = await realmIdOf()
        const messages = heldList(pluginData, realm, args.room_id === undefined ? {} : { roomId: args.room_id })
        return toolResult({
          realm_id: realm,
          held_count: heldCount(pluginData, realm),
          messages,
        })
      }
      if (name === 'room_held_count') {
        const realm = await realmIdOf()
        return toolResult({
          realm_id: realm,
          held_count: heldCount(pluginData, realm),
        })
      }
      if (name === 'sessions') {
        // The explicit realm listing (CAP-3): full addresses, machine,
        // generation and computed presence per session principal — the
        // enumeration a `to` address is chosen from. A send to an
        // unresolvable address refuses quietly and never names any of these.
        const realm = await realmIdOf()
        const listing = await readyClient.listSessions({ signal })
        return toolResult({
          realm_id: realm,
          sessions: listing.sessions,
        })
      }
      return toolResult({ code: 'tool_not_found', message: 'tool was not found' }, true)
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'tool_failed'
      return toolResult({
        code,
        message: error?.message || 'agent-room tool failed',
        ...(error?.candidates === undefined ? {} : { candidates: error.candidates }),
      }, true)
    }
  }

  const handle = async message => {
    if (!plainObject(message) || message.jsonrpc !== JSONRPC_VERSION || typeof message.method !== 'string') {
      if (message?.id !== undefined) write(rpcError(message.id, -32600, 'invalid request'))
      return
    }
    const hasId = Object.hasOwn(message, 'id')
    const id = message.id
    if (!hasId) {
      if (message.method === 'notifications/cancelled') {
        // An MCP host may cancel any in-flight call: the tool's HTTP round
        // trip is aborted through its signal and the tool result answers
        // right away with a cancelled-call failure.
        const requestId = message.params?.requestId
        pending.get(String(requestId))?.abort()
      }
      return
    }
    if (message.method === 'initialize') {
      const requested = message.params?.protocolVersion
      // Story 4.1: 2025-11-25 / 2026-07-28 downgrade cleanly to 2025-06-18;
      // a genuinely unsupported version is a JSON-RPC error, never a silent
      // rewrite. An omitted version is answered with the default.
      if (requested !== undefined && !SUPPORTED_PROTOCOLS.includes(requested)) {
        write(rpcError(id, -32602, `unsupported MCP protocol version: ${String(requested)}`))
        return
      }
      // We speak exactly 2025-06-18. A newer requested version is accepted and
      // cleanly DOWNGRADED to the one we implement (never echoed back).
      negotiatedProtocol = DEFAULT_PROTOCOL
      // AQ-2: the ONLY authority on tier. Pure probe of the real initialize
      // capabilities; no config/plugin/wait.lock guessing anywhere.
      channelVerification = verifyClaudeChannel(message.params)
      write(rpcResult(id, {
        protocolVersion: negotiatedProtocol,
        capabilities: {
          tools: { listChanged: false },
          // Declare resources.subscribe so a generic host can list/read/subscribe
          // to agent-room:// rooms. Hosts that ignore `experimental` still call
          // tools and resources without error.
          resources: { subscribe: true, listChanged: false },
          experimental: { 'claude/channel': {} },
        },
        serverInfo: { name: 'agent-room', version: APP_VERSION },
        // Honest tier disclosure: Active only for a verified --channels host.
        instructions: `agent-room notification tier: ${CHANNEL_TIER_LABEL[channelVerification.tier]}`,
      }))
      // Receive-ready at connect: the notifier arms here (catching up the
      // unread backlog, opening the inbox a host tails) instead of waiting
      // for the model's first tool call — and the session principal arms
      // beside it (allocate-or-resume plus the 10 s heartbeat), so this
      // process is addressable and lease-alive without waiting for a tool
      // call either.
      startNotifierOnce()
      startSessionPrincipalOnce()
      return
    }
    if (message.method === 'ping') {
      write(rpcResult(id, {}))
      return
    }
    if (message.method === 'tools/list') {
      write(rpcResult(id, { tools: TOOL_DESCRIPTORS }))
      return
    }
    if (message.method === 'tools/call') {
      if (!plainObject(message.params) || typeof message.params.name !== 'string') {
        write(rpcError(id, -32602, 'tools/call params are invalid'))
        return
      }
      if (!TOOL_NAMES.has(message.params.name)) {
        write(rpcError(id, -32602, 'unknown tool'))
        return
      }
      const controller = new AbortController()
      pending.set(String(id), controller)
      try {
        const result = await callTool(message.params.name, message.params.arguments ?? {}, controller.signal)
        if (result.isError !== true) startNotifierOnce()
        if (result.isError !== true) startSessionPrincipalOnce()
        // Bounded passive unread piggyback in tool results (metadata only, in
        // the text content). Additive; never touches notified_seq. The frozen
        // structured response shape is left untouched.
        const notice = passiveNoticeText()
        if (notice !== null && Array.isArray(result.content)) {
          write(rpcResult(id, { ...result, content: [...result.content, { type: 'text', text: notice }] }))
        } else {
          write(rpcResult(id, result))
        }
      } finally {
        pending.delete(String(id))
      }
      return
    }
    // --- Story 4.1: MCP resources surface -----------------------------------
    // agent-room://rooms/<room_id>, capped subscriptions, foreign/invalid URIs
    // refused. A host that ignores `experimental` still calls these without
    // error because they are ordinary MCP methods.
    if (message.method === 'resources/list') {
      write(rpcResult(id, { resources: subscriptions.list().map(uri => ({
        uri,
        name: `agent-room room ${uri.slice('agent-room://rooms/'.length)}`,
        mimeType: 'text/plain',
      })) }))
      return
    }
    if (message.method === 'resources/read') {
      const uri = message.params?.uri
      const parsed = parseRoomResourceUri(uri)
      if (parsed === null) {
        write(rpcError(id, -32602, 'invalid or foreign resource uri'))
        return
      }
      // Only rooms this installation is a member of may be read. A well-formed
      // URI for a room we are not in is refused the same as a foreign one.
      let member = false
      try {
        const readyClient = await getClient()
        if (sessionPrincipalOn && sessionPrincipalPromise !== null) {
          await sessionPrincipalPromise
        }
        const listed = await readyClient.listRooms({
          session: sessionPrincipalOn && readyClient.sessionAddress !== null,
        })
        member = Array.isArray(listed?.rooms) && listed.rooms.some(room => room.room_id === parsed.roomId)
      } catch { member = false }
      if (!member) {
        write(rpcError(id, -32602, 'invalid or foreign resource uri'))
        return
      }
      // A real resources/read is an ACTUAL read: only NOW may notified_seq move
      // for the bounded unread this URI summarizes. Advance per-contact with
      // the max seq recorded, then clear the passive piggyback entry.
      const entries = passiveUnread.get(parsed.roomId) ?? []
      const maxSeq = entries.reduce((max, entry) => Math.max(max, entry.seq), 0)
      if (maxSeq > 0) {
        try {
          const readRealm = await realmIdOf()
          await advanceCursor(pluginData, { realmId: readRealm, roomId: parsed.roomId, seq: maxSeq, field: 'notified_seq' }, { scope: sessionScope })
        } catch { /* cursor write failure never blocks the read */ }
      }
      passiveUnread.delete(parsed.roomId)
      const text = entries.map(entry => `[seq ${entry.seq}] ${entry.chat_id ?? '(unknown)'}${entry.held ? ' (held, body withheld)' : ''}`).join('\n')
      write(rpcResult(id, { contents: [{ uri, mimeType: 'text/plain', text }] }))
      return
    }
    if (message.method === 'resources/subscribe') {
      const uri = message.params?.uri
      const result = subscriptions.subscribe(uri)
      if (result.ok === false) {
        write(rpcError(id, -32602, result.reason === 'subscription_limit'
          ? `subscription limit of ${MCP_RESOURCE_SUBSCRIPTIONS_MAX} reached`
          : 'invalid or foreign resource uri'))
        return
      }
      write(rpcResult(id, {}))
      return
    }
    if (message.method === 'resources/unsubscribe') {
      subscriptions.unsubscribe(message.params?.uri)
      write(rpcResult(id, {}))
      return
    }
    write(rpcError(id, -32601, 'method not found'))
  }

  // stdin carries JSON-RPC only: one line-delimited frame per message, read
  // straight off the stream. The adapter never asks the human anything (the
  // setup command owns that) and never writes a single byte to stdin.
  let buffer = ''
  input.setEncoding('utf8')
  const onStdinData = chunk => {
    buffer += chunk
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline === -1) break
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.length === 0) continue
      if (Buffer.byteLength(line) > FRAME_MAX_BYTES) {
        write(rpcError(null, -32600, 'request is too large'))
        continue
      }
      let message
      try {
        message = JSON.parse(line)
      } catch {
        write(rpcError(null, -32700, 'parse error'))
        continue
      }
      Promise.resolve(handle(message)).catch(() => write(rpcError(message?.id, -32603, 'internal error')))
    }
  }
  input.on('data', onStdinData)
  const onStdinError = error => errorOutput.write(`agent-room MCP input failed: ${error.message}\n`)
  input.on('error', onStdinError)
  input.once('close', () => {
    // The JSON-RPC channel is gone: the shared shutdown aborts every
    // in-flight call, hands the Chat ID back so a clean exit does not squat
    // the name (Story 6.4), and records the release outcome (Story 7.3).
    // A budget overrun forces the exit — a held socket must not outlive
    // the declared deadline.
    void shutdown().then(outcome => {
      if (outcome === 'timeout') process.exit()
    })
  })

  return {
    close() {
      input.removeListener('data', onStdinData)
      input.removeListener('error', onStdinError)
      // Awaitable since Story 7.3: joins the shared shutdown operation, so a
      // programmatic host can wait for the release to settle.
      return shutdown()
    },
    get protocolVersion() { return negotiatedProtocol },
    get channelVerification() { return channelVerification },
    get subscriptionCount() { return subscriptions.size },
    // Test seam: feed a judged row through the SAME channel/passive path the
    // notifier uses, so AQ-2/backpressure/held behavior is observable without
    // a live server. Production never calls this.
    handleWake: dispatchChannelWake,
    notePassiveUnread,
    tools: TOOL_DESCRIPTORS,
  }
}

function parseMcpCliArgs(argv) {
  let agentName = null
  let agentRole = 'agent'
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--name' || token === '--role') {
      const value = argv[index + 1]
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
        throw new AgentRoomRuntimeError('invalid_request', `${token} requires a value`)
      }
      if (token === '--name') agentName = value
      else agentRole = value
      index += 1
      continue
    }
    if (token.startsWith('--name=')) {
      agentName = token.slice('--name='.length)
      if (agentName.length === 0) throw new AgentRoomRuntimeError('invalid_request', '--name requires a value')
      continue
    }
    if (token.startsWith('--role=')) {
      agentRole = token.slice('--role='.length)
      if (agentRole.length === 0) throw new AgentRoomRuntimeError('invalid_request', '--role requires a value')
      continue
    }
    throw new AgentRoomRuntimeError('invalid_request', `unknown option "${token}"`)
  }
  if (agentName !== null && !CHAT_ID_PATTERN.test(agentName)) {
    throw new AgentRoomRuntimeError('invalid_request', `--name must match ${CHAT_ID_PATTERN.source}`)
  }
  return { agentName, agentRole }
}

function launchedDirectly() {
  if (!process.argv[1]) return false
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}

if (launchedDirectly()) {
  try {
    const cliOptions = parseMcpCliArgs(process.argv.slice(2))
    let mcpServer = null
    mcpServer = createMcpServer({
      ...cliOptions,
      onFatalExit: () => {
        process.exitCode = 1
        void (mcpServer ? mcpServer.close().catch(() => {}) : Promise.resolve()).finally(() => {
          process.exit(1)
        })
      },
    })
  } catch (error) {
    process.stderr.write(`agent-room MCP failed: ${error?.code ?? 'startup_failed'}: ${error.message}\n`)
    process.exitCode = 1
    process.exit(1)
  }
}

export { TOOL_DESCRIPTORS }
