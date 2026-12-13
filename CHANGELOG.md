# Changelog

All notable changes to Agent Room are documented in this file.

## 1.3.0 - 2026-12-13

Hybrid Claude Code cross-session notification bridge (`agent-room claude-notify`) for waking idle and busy Claude Code sessions via recursion-proof one-shot `claude -p --model haiku` (verified default) with opt-in `--prefer-uds` Direct UDS transport requiring a positive JSON ACK.

### Added

- **Hybrid Claude Code cross-session notification bridge (`server/notification/claude-notify.mjs`, `server/cli/claude-notify-commands.mjs`, `server/cli/agent-room.mjs`)**: Added `agent-room claude-notify <install|uninstall|enqueue|drain|send|status|guard>` with Tier-3 `notify-config.json` integration.
  - **One-shot `claude -p --model haiku` (verified default)**: Invoked in an isolated `0700` working directory with `--strict-mcp-config`, `--setting-sources ""`, `--tools ListAgents,SendMessage`, inline `--settings` (`crossSessionInbound: "refuse"` and a `PreToolUse` `SendMessage` command guard `agent-room claude-notify guard` enforcing single-send, exact target match, and SHA-256 wake-text binding before side effects), recursion-prevention env flags, and `--output-format stream-json --verbose` verification requiring one succeeded `SendMessage` matching the expected target.
  - **Opt-in Direct UDS (`--prefer-uds`)**: Connects to a live target session's Unix domain socket (`CLAUDE_CODE_MESSAGING_SOCKET`) using `node:net`, verifies regular socket + non-symlink + same-UID ownership + required auth token, sends a metadata-only NDJSON wake, and confirms delivery only on a positive structured JSON ACK (`{"ok":true}`); byte-empty closes fail closed as `indeterminate: true` (`uds_no_ack`) without claiming delivery or firing duplicate CLI fallback.
  - **Loop, concurrency, and safety guards**: Atomic `.tmp` → `rename` spooling, `linkSync` single-flight nonce lock with `utimes` heartbeat, deferred cooldown trailing-edge scheduling (`--delay-ms`, 60 s default cooldown), 30/hr cap with `dropped_count`, `(room_id, seq)` dedupe, metadata-only wake notices for both trusted and held messages (never message bodies), opt-in `--i-understand-autonomous-wake` gate for `bypassPermissions`, and `AGENT_ROOM_CLAUDE_NOTIFY=off` emergency kill switch.
- **SessionStart messaging socket capture (`server/client/session-state.mjs`, `server/cli/hook-commands.mjs`)**: Fail-open capture of `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_MESSAGING_TOKEN`, `session_id`, `session_name`, `pid`, and `cwd` into `0600` per-scope `claude-messaging.json`, with dead-PID filtering in `listLiveClaudeMessagingStates` and redacted `has_token` reporting.
- **Doctor & documentation (`server/cli/doctor-commands.mjs`, `README.md`)**: Surfaced optional `claude_notify` status inside Tier-3 `doctor` output and documented `claude-notify` installation, `crossSessionInbound` / permission-class alignment, and safety controls.
- **Automated test suite (`tests/claude-notify.test.mjs`)**: Added end-to-end, unit, concurrency, security-boundary, and real `runTier3Notify` / `startNotifier` tests using local Unix domain sockets and executable stubs.

### Changed

- **Tier-3 `notify-config.json` discovery & kill-switch env allowlist (`server/notification/notifier.mjs`, `server/constants.mjs`)**: `startNotifier` now resolves `resolveNotifyConfig({ env, pluginDataDir })` (cached for 1 s) so `PLUGIN_DATA/notify-config.json` works without requiring `AGENT_ROOM_NOTIFY_CMD`, and `NOTIFY_CHILD_ENV_ALLOWLIST` includes `AGENT_ROOM_CLAUDE_NOTIFY`.

## 1.2.0 - 2026-12-04

Personal-First cross-machine trust defaults, outbound DM auto-trust, self-healing MCP held recovery, and comprehensive MCP + troubleshooting documentation.

### Added

- **Personal-First remote realm trust + `--strict-trust` opt-in (`server/cli/bootstrap-commands.mjs`, `server/cli/remote-commands.mjs`)**: `agent-room bootstrap --remote <https-url> --invite <token>` and `agent-room remote enroll <token>` now default to `trust_mode: "realm"` (`accept_all: true` persisted for the realm) so a user's own devices enrolled via one-time invite can exchange cross-machine DMs immediately without redundant approval hops. Pass `--strict-trust` on either command to enforce per-fingerprint fail-closed holding (`trust_mode: "strict"`).
- **Outbound-initiated DM auto-trust (`server/api/server.mjs`, `server/messaging/bare-id-send.mjs`, `server/cli/message-commands.mjs`, `server/mcp-stdio.mjs`)**: `POST /api/messages` receipts include additive `peer.fingerprint`; sending an outbound DM (`dm --to`, MCP `message_send({ to })`, or `room_direct_open` with `target_fingerprint`) attempts to allowlist that peer's fingerprint on the initiating client so replies are delivered without holding (surfacing `auto_trust_warning` if local allowlist persistence fails).
- **MCP `room_trust_set` held-message release (`server/mcp-stdio.mjs`)**: Added optional `release_held` boolean (default `true`). When `allowed=true` and `release_held !== false`, clears held records only after body recovery succeeds and immediately returns them wrapped in `<untrusted_message>` inside `released_messages` (`released_count`), while retaining unrecoverable entries and reporting `unresolved_messages` for safe retry.

### Fixed

- **Bootstrapped session `message_send({ room_id })` fallback (`server/mcp-stdio.mjs`)**: Sessions initialized via `bootstrap` (without legacy `setup` `config.json`) can now send to an existing direct pair `room_id` by resolving `peer_session_id` to the peer's session address (or receive actionable guidance naming `sessions` / `to` for non-direct rooms).
- **Truthful held recovery hints & MCP documentation (`server/client/trust.mjs`, `server/mcp-stdio.mjs`, `skills/agent-room/SKILL.md`)**: Replaced misleading CLI-only instructions in `[held]` markers and `room_held_list`/`room_held_count` tool descriptions with actionable MCP `room_trust_set` + CLI recovery steps, and rewrote `skills/agent-room/SKILL.md` around the primary MCP workflow, held-message resolution playbook, and troubleshooting matrix.

## 1.1.0 - 2026-11-25

Standalone onboarding ergonomics, remote HTTPS / crash-recovery / 12-session cross-harness E2E qualification, MCP `room_list` session discovery, and live harness installer alignment.

### Added

- **Standalone raw-clone `--install` / `--print` resolution (`server/cli/harness-installer.mjs`, `README.md`)**: When invoked outside a plugin runtime (`CLAUDE_PLUGIN_ROOT` unset), `bootstrap --harness <h> --install|--print` resolves and writes the concrete `<package>/server/mcp-stdio.mjs` entrypoint (and safely shell-escapes `generic.sh`), while packaged bundles (`mcp.json`, `server/cli/templates/*`) and plugin runtime mode preserve `${PLUGIN_ROOT}` / `${CLAUDE_PLUGIN_ROOT}` for version-agnostic cache upgrades.
- **Session-principal resolution in `agent-room allow` (`server/cli/held-commands.mjs`)**: Added `/api/session-principals` (Source 3) to `resolveChatIdCandidates` so `agent-room allow <chat-id> [--fingerprint]` works out of the box for v0.9+/v1.0/v1.1 principals over local or remote HTTPS links without requiring legacy `/api/presence` rows first.
- **Release qualification evidence (`docs/release-evidence/v1.1.0-candidate.json`)**: Recorded black-box E2E results across Caddy v2.11.9 HTTPS (streaming DM wake + reconnect catch-up + strict `NODE_EXTRA_CA_CERTS` failure without CA), crash-mid-`/resume` SIGKILL recovery (post-commit and pre-commit), Claude Code 2.1.330 `--channels` wire probe, and 12-session live cross-harness tmux E2E (`claude 2.1.331`, `codex 0.170.0 --no-daemon`, `opencode v2.3.2`, `agy 1.5.16` × 3 = 12/12 pass, 24/24 concurrent DMs, 0 leaks).

### Fixed

- **MCP `room_list` session discovery & `resources/read` membership (`server/client/api-client.mjs`, `server/mcp-stdio.mjs`)**: Added opt-in `{ session = false }` parameter on `listRooms` and enabled `session: true` in MCP `room_list` / `resources/read` whenever a live session principal is armed (`sessionPrincipalOn && readyClient.sessionAddress !== null`), allowing receivers to discover incoming `ssession:` direct pair rooms while keeping shared-`PLUGIN_DATA` siblings isolated and keeping `notifier.mjs` / Bearer callers unchanged. Also fixed `resources/read` reading `.rooms.some(...)` instead of calling `.some(...)` on the `{ rooms }` envelope.
- **Live OpenCode & Antigravity installer schema/path alignment (`server/cli/templates/opencode.json`, `server/cli/harness-installer.mjs`, `BOOTSTRAP.md`)**: Updated `opencode` MCP config format to `{ type: "local", command: ["node", ...], enabled: true }` matching OpenCode v2.3.2, and updated `antigravity` default target path to `~/.gemini/config/mcp_config.json`.
- **TOML string quoting & parsing (`server/cli/harness-installer.mjs`)**: Replaced `.replace(/'/g, '"')` in `tomlValueMatches`, `renderTomlTable`, and `mergeToml` with proper TOML v1.0 literal vs basic string handling (`formatTomlString`, `parseTomlValue`), fixing paths containing spaces, apostrophes, double quotes, and backslashes.
- **`agent-room wait` bootstrap readiness (`server/cli/wait-commands.mjs`)**: Accept initialized v1.0 `sessions/<scope>/session.json` principals alongside legacy `config.json` instead of falsely refusing `not_set_up` after `agent-room bootstrap`.
- **MCP transient `agent_id_taken` auto-recovery (`server/mcp-stdio.mjs`)**: Do not permanently brick/exit the MCP adapter (`sessionPrincipalFatalError` / `onFatalExit`) on transient `agent_id_taken` collisions; non-addressed tools stay operational and `room_status` / addressed sends automatically re-acquire the requested name once the conflicting holder releases or its lease expires.
- **Bootstrap guidance (`server/cli/bootstrap-commands.mjs`)**: Updated human hint to lead with `agent-room read --peer <address> (or --room <room_id>)`.

## 1.0.1 - 2026-11-23

Runtime stability, resource-leak elimination, and backpressure/replay reliability release.

### Fixed

- **MCP shutdown spawn-leak elimination (`server/mcp-stdio.mjs`, `server/client/api-client.mjs`, `server/client/ensure-server.mjs`)**: Propagate a shared shutdown `AbortSignal` into `ensure()` and `ensureServer()`, check `signal.aborted` synchronously directly before `spawn()`, reap an unready child owned by the caller if shutdown arrives prior to readiness handoff (without disturbing already-shared daemons), and join in-flight `ensurePromise` / `sessionEnsurePromise` inside `release()`. Added `AGENT_ROOM_SESSION_PRINCIPAL: 'off'` to `tests/story-4-1-mcp-capabilities.test.mjs`, corrected `'0'` → `'off'` in `tests/shutdown-cleanup.test.mjs`, and added a one-shot stderr warning in `sessionPrincipalEnabled` when non-`'off'` strings such as `'0'` are passed.
- **PostCommitBus backpressure & slow-consumer accounting (`server/notification/post-commit-bus.mjs`, `server/api/watch.mjs`, `server/constants.mjs`)**: Added `{ manualDrain: true }` opt-in on `bus.subscribe` so `watch` streams retain queued byte accounting while TCP socket backpressure is active (`write()` returns `false`), flushing pending controls on `'drain'` instead of auto-draining synchronously. Extracted `WATCH_CURSOR_ROOM_MAX = 200` to `server/constants.mjs` (closing AD-9 item `E3-A2`).
- **Watch wait cursor replay, reconnect recovery & G3 coalesce (`server/cli/wait-commands.mjs`, `server/client/inbox.mjs`)**: Passed `loadBaselineCursors()` into `waitOverWatch()`, dynamically rebuilt `?cursors=...` per reconnect within `WATCH_CURSOR_ROOM_MAX` / `WATCH_CURSORS_PARAM_MAX_BYTES`, deduped processed `(room_id, seq)` frames client-side across reconnects, handled `rescan_required (catchup_limit)` via direct room read fallback, surfaced terminal/TLS connection errors (`last_error` + stderr) instead of silently timing out, and wired `coalesce()` (`TRAILING_COALESCE_MS = 150`) into `waitOverWatch` using `readLastInboxWakeAtMs()` (closing `E3-A1`).
- **Bounded `bare_id_send_dedup` retention purge (`server/messaging/bare-id-dedup.mjs`, `server/store/room-log.mjs`, `server/api/server.mjs`)**: Added `pruneExpiredInTx` (`rowid` subquery capped at `RETENTION_SWEEP_BATCH_MAX`, matching read-time TTL cutoff) and wired an independent coalesced `best_effort` prune task into `retentionPruneSafely` (closing `A1`).

## 1.0.0 - 2026-11-17

The isolated messaging release. Epics 2–5 close the v1.0 contract: private
session rooms, bare-Agent-ID routing, loop-safe real-time wake, verified MCP
notification tiers, cross-harness installers, and an executable qualification
gate. Machine-readable evidence: `docs/release-evidence/v1.0.0-candidate.json`.

### Added

- **Session room isolation + cursors v2** (Story 2.1): `GET /api/rooms` splits by credential kind — a `Session <capability>` sees only its own `ssession:` pair rooms (with `peer_session_id`) plus Actor-wide rooms; a Bearer never sees `ssession:`. `cursors.json` v2 keeps `read_seq`/`notified_seq` apart with v1 migration, corrupt-v1 backup, and a 2 s `cursors.lock`. `agent-room read --peer <Agent ID|address>` applies the trust matrix before output; Held rows carry metadata but no `text`. `dm` reuses a live lease (0 `/resume`, 0 `DELETE /current`).
- **Locality-aware send** (Story 2.2): bare `Agent ID` and full session address are both accepted by `POST /api/messages`, CLI `dm --to` and MCP `message_send`. Durable dedup `(sender_session_id, lower(base_name), client_message_id)`, peer resolution, pair-room open and append share one SAVEPOINT. `peer_offline` candidates are trust-filtered before render; `peer_not_found` stays constant-time and quiet.
- **Real-time watch** (Story 3.1): `PostCommitBus` publishes once after `COMMIT FULL`, never on a duplicate drop. `GET /api/watch` (Session capability) multiplexes 1500 streams with atomic catch-up/subscribe, session supersede, a 1 s ban/revoke reconciler and 0 SQL while idle.
- **Guarded wake** (Story 3.2): `loop-ledger.sqlite` two-phase lease, G1 pair pause at 8, G2 scope pause at 25, G3 coalescing, separate `suppressed_held_seq` so Held 10 never hides Trusted 9, and `agent-room wake-reset --peer|--all`.
- **Wait over watch** (Story 3.3): `wait` uses Session-capability watch when a capability exists, with an allowlisted rotating inbox (≤3 files), `lstat`-safe scope GC (`agent-room gc`), SIGTERM/SIGINT unlock and an explicit long-poll fallback for capability-less scopes.
- **Verified MCP notices** (Story 4.1): AQ-2 Tier 1A is active only when the host declares `experimental['claude/channel']` — three host fixtures give 1/0/0 active pushes. XML-escaped channel frames, backpressure lease rollback, capped `resources.subscribe`, honest passive notices.
- **Lifecycle hooks** (Story 4.2): four hooks in one family with a 1.5 s budget, fail-open diagnostics, a 5000 ms UserPromptSubmit reset boundary, bounded PostToolUse summaries and a Stop hook that blocks once without re-charging the guard after a read.
- **Tier 3 notify + doctor** (Story 4.3): `execFile(shell:false, timeout:1000)` with metadata-only argv/env and 0 retries; read-only `agent-room doctor` with a 5-state honest notification gate.
- **Cross-harness installers** (Story 5.1): closed enum `claude|codex|antigravity|opencode|generic` with `--install` XOR `--print`, backup/merge/rollback safety, byte-parity bundles, no secrets in host config, version `1.0.0` across every manifest.
- **`agent-room qualify`** (Story 5.2): operator gate with prerequisite gating and honest `qualified|failed|inconclusive` cells.

### Changed

- Version bumped `0.9.0` → `1.0.0` across `package.json`, `plugin.json`, runtime and the frozen packager manifest (atomic stamp before the candidate was cut).
- `notified_seq` gets its first writer (Story 3.2); reads still advance only `read_seq`.
- A post-hoc advisor review found and fixed a watch-path trust bypass and a live non-member leak before this tag.

### Qualification evidence

- `agent-room qualify --sessions 1000`: **verdict `qualified`, exit 0**, all 10 cells qualified. SM-2 measured 1000 concurrent multiplexed watch streams in 3 rounds: p95 4.84/6.14/4.78 ms, p99 18.8/16.3/15.3 ms, idle SQL 0, 60 wake samples/round, plus a separate fan-out proof that all 1000 streams received a frame in every round.
- Prerequisites: Node ≥24.15, SQLite ≥3.51.3, Claude Code 2.1.326, Codex 0.169.0, AGY 1.5.10, OpenCode 1.18.21, Caddy v2.11.9.
- Full suite 972 passing; 22 failures are pre-existing/environmental with `new_failures: []` against baseline `3e7f291`. `claude plugin validate --strict`: success with empty errors/warnings/contents; dual bundles byte-parity.
- Five epic retrospectives recorded `accepted-with-open-items`; release-relevant gate fixes landed, the rest are backlog.

### Scope of this release

**Supported and qualified: loopback single-host.** Explicitly *not measured* and not claimed: remote HTTPS via Caddy end-to-end, a real Claude Code `--channels` host, 1000 OS processes, 1000 Bearers across ≥4 actors, and crash-mid-`/resume`. They are listed as `not_qualified` in the evidence record — not as passed. See `docs/release-evidence/v1.0.0-candidate.json`.

## 0.9.0 - 2026-11-13

The session-addressing release. The addressable unit becomes the **session
principal** — one process start receives its own server-issued session id,
address (`base~token@machine`) and 256-bit capability — while enrollment,
audit provenance and receiver trust stay installation-scoped. Contract of
record: `_bmad-output/specs/spec-agent-room-v090/`.

### Added

- **Session principals**: allocate/resume/heartbeat/release/revoke over
  additive routes authenticated by the installation bearer + a random
  per-session capability (returned exactly once, stored digest-only, bound
  server-side to installation fingerprint + session id + generation). The
  capability — not the address, session id or fingerprint — is the authority
  for session-scoped operations.
- **One-call addressed send** (`POST /api/messages {to, text,
  client_message_id}`): the server resolves the peer session address to its
  principal, opens-or-reuses the pair room of the two SESSION ids, and
  appends; an unresolvable address answers the constant quiet
  `peer_not_found` (no roster). Pair-room membership and read ACL are per
  session id — a third session of either installation reads nothing.
- **CLI**: `agent-room dm --to <address> --text`, `agent-room sessions`
  (the explicit realm listing), `agent-room send --to`.
- **MCP**: `message_send` accepts `to` (a peer session address); new
  `sessions` tool; `room_status` reports `session_address`/`session_scope`.
- **Heartbeat**: every session beats every 10 s against a 30 s base lease;
  expiry frees only the reusable base name — the offline session keeps its
  full address, pair-room membership, cursor and mailbox, and resumes with
  its stored capability. Old generations are fenced (`session_expired`).

### Changed

- **Notifier self-skip is per session address**: sessions sharing one
  installation key now wake and see each other (the v0.8 fingerprint filter
  collapsed them into one identity).
- **Cursors are per session** (`sessions/<scope>/cursors.json`, seeded once
  from the legacy `realms/<realm>/cursors.json`); held/allowlist/wake state
  stay installation-scoped.
- **messages.chat_id attribution bound widened** 32 -> 84 characters via the
  additive convergence rebuild (a session address fits as sender
  attribution); old rows and paths unchanged.
- Wait baseline resolves the per-session cursor namespace first.

### Removed

- Nothing. Frozen routes and vocabularies are additive-only (NFR-8).

### Evidence

- Full suite 764/764 on the release tree; four-layer review gate (blind
  hunter / edge case / verification gap / intent alignment), 26 findings
  triaged, patches applied; 6 residual warnings recorded in the
  implementation spec's Auto Run Result (same-OS-user capability read,
  heartbeat budget class, one-shot room continuity, pid-reuse scope,
  MCP-child {to} test, REL-3 soak phase-sensitivity).

## 0.8.0 - 2026-11-09

The per-session identity release. Full contract statements live in
[docs/release-evidence/v0.8.0-candidate.md](docs/release-evidence/v0.8.0-candidate.md);
the short form:

### Added

- **Per-session provisioning**: one independent session is one identity — its own
  `PLUGIN_DATA` directory, keypair, Chat ID, cursors, trust state and wake ledger.
  `agent-room session verify <chat-id>` is a mutating bind-and-release availability
  probe whose receipt distinguishes confirmed release from failed or uncertain cleanup.
- **The unbound send**: `agent-room send` authenticates as the installation and never
  binds the Chat ID — the server resolves the sender's name from the key's unique-latest
  durable claim (new coded refusals `sender_claim_missing` / `sender_claim_ambiguous`).
  The send claims no occupancy; every failure receipt names the attempted id, and a lost
  response is marked `outcome_unknown` (retry the SAME id).
- **`agent-room read`**: one-shot read with the receiver-side trust matrix applied;
  never writes cursor or held state.
- **MCP `room_list`**: room discovery, including DMs opened while offline (ten tools).

### Changed

- **The notifier arms at `initialize`** — before any tool call — and announces the
  unread window as a bounded `unread_backlog` hint (from the persisted cursor, or zero
  for a room the model never read; the hint pokes the hook). Cold DMs past the watch cap
  are swept round-robin instead of starved. Hook runs are bounded (16 queued,
  drop-oldest) and every loss is reported: `hook_error`, `hook_dropped`,
  `sink_recovered`. The wake signal is best-effort by documented policy.
- **The wake ledger's recorded policy tuple drives every decision**: `AGENT_ROOM_WAKE_*`
  pins merge per key and survive unpinned processes; defaults drift is adopted and
  recorded; `AGENT_ROOM_WAKE_POLICY_REBASELINE=1` overwrites once. The legacy JSON
  import resumes after a crash (marker-in-transaction) and refuses an unreadable file
  instead of archiving it. Native SQLite faults (busy/corrupt) are classified once and
  pinned.
- **The wait fence fails closed**: a stale lock refuses with the lock's path and pid;
  `agent-room wait --reclaim` is the operator's force reset (used only quiesced).
- **The trust/held CLI family targets the configured remote origin** and every receipt
  names the realm and the origin it answered.

### Evidence

- Full native suite: 731 tests at the reviewed HEAD, 734 after the final gate closures —
  all passing on the release source (the exact numbers per SHA are in the candidate
  record). Six-plus-one rounds of codex review gate; the round-7 verdict was
  GO-with-conditions for cutting this candidate, and the conditions (exact mixed-attempt
  regression, release record materialization, post-deploy acceptance scope) are
  satisfied or scoped in the candidate record.

## 0.7.1 - 2026-11-02

### Changed

- **The wake ledger is SQLite, not JSON.** The v0.7 ledger was read-modify-write
  over `wake-state.json`, so the always-on notifier and an `agent-room wait`
  could both read "no cooldown" and both wake: a budget two writers can spend
  twice is not a budget. The ledger is now
  `PLUGIN_DATA/realms/<realm>/wake-ledger.sqlite` (STRICT, WAL,
  `synchronous = FULL`, 0600 in a 0700 realm directory) and every decision is
  one `BEGIN IMMEDIATE` critical section. The POLICY is unchanged: first
  contact wakes, repeats cool down, the installation obeys its aggregate
  budget, and a suppressed row is still never consumed. An unreadable ledger
  now refuses the wake instead of failing open; a transient one yields at most
  one uncharged hint per process. A v0.7 `wake-state.json` is imported once
  inside the creating transaction and then archived as `wake-state.json.imported`.

## 0.7.0 - 2026-11-01

### Added

- **The ratified wake policy** (the DDD advisory round's point 5, approved
  by the operator): a stranger's first HELD row wakes the agent — an open
  DM is still discovered — but repeat wakes from the same untrusted sender
  cool down for 5 minutes (300 s), and the installation's held-row wakes
  obey an aggregate budget of 10 per minute, so a flood of strangers
  cannot produce alarm fatigue (the live mcop-coo finding). Trusted
  senders are never gated; a suppressed row is skipped, never consumed —
  the durable log, the held pipeline, and message_read stay untouched,
  and the next wait re-decides it. The ledger is client-side only
  (`PLUGIN_DATA/realms/<realm>/wake-ledger.sqlite`, 0600) and SHARED by both
  wake substrates — the always-on notifier (server/client/notifier.mjs)
  and `agent-room wait` (the held gating in holdForRoom) — through one
  module, server/client/wake-policy.mjs. Env-tunable:
  AGENT_ROOM_WAKE_COOLDOWN_MS / AGENT_ROOM_WAKE_BUDGET /
  AGENT_ROOM_WAKE_BUDGET_WINDOW_MS (positive integers; junk falls back).
- The DDD bounded-contexts model as the architecture's working map
  (Identity / Messaging / Notification; trust as client-side delivery
  policy; the occupancy machinery quarantined inside Identity —
  docs/implementation/reviews/epic-10-ddd-contexts-decision.md).

## 0.6.1 - 2026-11-01

### Fixed

- `agent-room wait`: rooms beyond the six held long-polls were never
  actually head-checked — the `wait_ms=0` read returned before issuing any
  request, so a 7th room's unread rows could not fire a hint while the
  timeout hint claimed `unwatched: []`. Found by the DDD advisory review
  (codex gpt-6.1-sol[ultra], traced to the deadline gate in
  `holdForRoom`); fixed with a red→green regression row (a backlog in the
  7th room hints on the first cycle). A row landing mid-cycle is found one
  cycle later (~20 s) — documented overflow latency, unchanged.
- `docs/statechart/findings.md` corrections from the same review: the wake
  fatigue rate is bounded by row creation (120/min/key budget, burst 10,
  ~30 rows/min/key sustained — not "N×120 wakes/min"), and the three read
  positions are three distinct PROGRESS SEMANTICS (consumed / observed /
  waited-from), not accidental copies of one cursor.

### Added

- The DDD bounded-contexts advisory record
  (`docs/implementation/reviews/epic-10-ddd-contexts-decision.md`): the
  three-context model adopted with trust as client-side delivery policy,
  occupancy QUARANTINED inside Identity (retirement is the operator's
  future call), the consumed/observed cursor semantics kept separate, the
  cross-vendor fence conflict resolved in favor of keeping the post-input
  recheck exactly where Story 7.1 put it, and strangler-per-slice as the
  migration shape.

## 0.6.0 - 2026-10-31

### Added

- **The always-on companion notifier (Layer 2) — real-time chat.** After the
  first tool call, the MCP process itself long-polls every room of this
  installation (room list re-read once per hold, `room_direct_open` kicks a
  re-read) and appends one JSON line per foreign message to
  `PLUGIN_DATA/inbox.jsonl` (0600, O_APPEND, O_NOFOLLOW: `ts, room_id, seq,
  chat_id, fingerprint, held, preview` ≤160 code points; a held row carries
  an empty preview — never a body). An idle host is woken by whatever it does
  with that file: `AGENT_ROOM_NOTIFY_CMD` (an executable run via execFile, no
  shell, the exact line on stdin, 10 s timeout, one hook at a time), a
  Monitor-style `tail -F`, or the agent arming `agent-room wait`. Own
  messages are skipped; every foreign row is judged by the real trust
  matrix; cursors.json and held.json are never written — `message_read`
  stays the authoritative read path. Bounds: request starts spaced 600 ms
  (a multi-room startup never drains the FR-16 burst), past 20 rooms only
  the Broadcast Room plus DMs active in the last 24 h are watched, failures
  back off on the client's reconnect schedule, session-level refusals stop
  it until the next successful call, and the shared teardown aborts every
  held long-poll (stdin-close exits inside the release budget).
  `AGENT_ROOM_NOTIFIER=off` disables it. **Adopted from PR #3 (ngs-th,
  feat/companion-notifier)** — the design and implementation are that PR's
  work, integrated post-v0.5.0 after the operator set the product bar the
  CLI-only v1 missed: real-time conversation, not an armed watcher.
- Issue #4 fix: `agent-room wait` no longer wakes on this installation's own
  sends — the hold reads a full page, skips own-fingerprint rows (advancing
  an in-memory per-room baseline past them), and re-holds on an all-own
  page; the hint's `seq` is the first unread sequence from someone else.
- `agent-room setup` parser nits (PR #1 review): `--chat-id=<value>` is the
  supported form for flag-shaped ids, and an unknown option or stray
  positional is a coded usage error (exit 2) instead of being silently
  ignored.
- README: the operator guide states that a server restart voids outstanding
  conflict tickets by design (retro B2).

### Changed

- The allow-all gate comment now states the real rule (--yes made the grant
  programmatically drivable by design; a bare non-TTY stdin is still
  refused).

## 0.5.0 - 2026-10-31

### Added

- The companion notifier (the PRD's deferred growth feature, decided by two
  advisor round-tables + party record
  `docs/implementation/reviews/epic-8-companion-notifier-party.md`):
  `agent-room wait [--room <room_id>]... [--timeout <seconds>]` — a blocking
  CLI built for the hosts' background-task machinery. An agent launches it
  with `run_in_background`, ends its turn, and the host's completion
  notification carries the hint back into the model's context: the harness's
  own wake mechanism, not a fight against it. Watches ALL rooms of this
  Actor by default (a peer's new DM is the primary journey — rooms are
  re-enumerated every cycle, so a DM opened mid-wait is discovered);
  `--room` narrows the watch. The per-room baseline is the MCP adapter's
  stored cursor (read-only; a never-read room starts at 0 and hints
  immediately, which is the DM case). Bounds: deadline default 300 s / max
  600 s monotonic; ≤ 6 concurrent long-polls (the overflow head-checked
  each cycle) — ≈ 3 requests/min per watched room against the 120/min/key
  gate; one wait process per installation (`wait.lock`, 0600, pid-liveness
  reclaim). Output is hint-ONLY (never message bodies — trust matrix,
  cursors, and the held pipeline stay single-path in `message_read`):
  `{ok:true, status:"new_messages", room_id, seq, elapsed_ms}` or
  `{ok:true, status:"timeout", elapsed_ms, watched}`; both exit 0. Creates
  nothing (no config, no key, no enrollment, no trust change — `not_set_up`
  refuses); never claims the Chat ID. Honest scope: this wakes a LIVE host
  session; an agent with no live session is woken by nothing — the durable
  log makes the catch-up exact when it returns.

## 0.4.0 - 2026-10-31

### Added

- The client install is finishable without a terminal (PR #1): `agent-room
  setup --chat-id <id> [--overwrite]` (or `AGENT_ROOM_CHAT_ID=<id>`) runs the
  same grammar gate, live probe, and 0600 atomic config write with the
  questions answered up front — every prompt either supplied or the command
  refuses (`invalid_request`-family refusal, nothing written). Interactive
  mode is byte-for-byte unchanged.
- `agent-room session replace [--yes]` and `agent-room allow-all [--yes]`
  answer their y/N confirmations up front, so the whole client lifecycle —
  setup, remote set/enroll, takeover, accept-all — is scriptable by an agent.
  Bare non-TTY stdin without `--yes` is still refused; takeover keeps the
  observe-first conflict-ticket flow and the own-key-only rule.

## 0.3.0 - 2026-10-29

### Changed

- The REL-1 flight kit measures and verifies by computation (Story 7.5): the
  freshness observer (`scripts/rel1-freshness-observe.mjs`) is the one way
  the canary measurements are captured, and the evidence verifier
  RECOMPUTES the bundle's freshness.json through the same shared arithmetic
  (a drift between the recorded document and its recomputation is a
  failure), parses the recording's own container metadata from its bytes,
  and requires the two distinct measured canary sequences.
- The retained-state diagnostic's "rising" reading is dispositioned
  (Story 7.6): recomputation from the archived attempt-6 trace shows the
  rise is below the instrument's own resolution (the robust core slope is
  0.00 %/h, the endpoint never moves a display bucket, and the 9.2-MiB mode
  holds ~90% of the final window for nine-plus hours) — a recorded
  non-defect, no retainer repair indicated, and the provisional threshold
  is calibrated with a robustness rule for the next trace. The shipped
  results file stands exactly as captured.
- The takeover is bound to the observed incumbent (Story 7.2, retro action
  A6): a plain bind's same-Actor 409 now carries an opaque `conflict_ticket`
  (single-use, server-side, voided by any restart, bound to the authenticated
  Actor and the requested name — its issuance slot is per observing session,
  but redemption checks the Actor and the observed occupancy, never which
  session presents it; it is never a bearer or a digest), and
  `replace_existing: true` REQUIRES presenting it. The server redeems the
  ticket against the exact occupancy it observed — the incumbent session key
  AND a per-occupancy generation — so a takeover can no longer displace
  whoever happens to hold the name at the moment it lands: another taker, a
  briefly-freed name, or even the same key re-claiming after a release all
  answer the new coded `conflict_stale` (409). `agent-room session replace`
  now observes first and prompts only against a real same-Actor incumbent (a
  free name is released again without prompting; a foreign holder aborts
  without a prompt and learns nothing). A foreign Actor's collision keeps the
  bare legacy envelope byte-for-byte. The v0.2.0 blind-takeover wire shape
  (`replace_existing` alone) is retired — this is the deliberate, dated wire
  change of this story (Architecture Spine AD-8 amendment, additively).

- The MCP adapter's teardown is now signal-safe (Story 7.3): SIGTERM and
  SIGINT join the stdin-close path in ONE bounded shutdown operation under a
  total 2,000 ms wall-clock budget. When the server is reachable, the Chat ID
  is handed back before the process exits — a one-shot vendor CLI no longer
  leaves its name reserved because the orderly release lost the race against
  the kill; a repeated signal while the release is in flight joins the same
  operation instead of falling through to the default kill. A shutdown during
  the very first authentication/bind is coordinated: a bind that completes
  after the shutdown began is rolled back and its token is never published
  (the coded client-local `shutdown` refusal). When the server is NOT
  reachable, the failure is recorded (`release_failed` / `timeout`) and the
  process exits inside the bound — a lease may remain, and the record says
  so. SIGKILL, OOM kills, and power loss remain outside any teardown path's
  reach (the recovery is the explicit takeover).
- The handoff fence is now total (Story 7.1): a request the takeover displaced
  is refused whether it arrives before the server reads its body or its body
  only finishes arriving afterwards — the pipeline re-checks the fence after
  the request's fields resolve and directly before the handler, with no await
  between that check and the mutating handlers. The fence entry for a
  displaced session survives while any of its requests can still be in flight
  (the pipeline pins each admitted request's key), so no number of takeovers
  can forget a still-admitted predecessor; the registry's bound now gates only
  idle tombstones. A displaced long-poll stops serving its holder on the next
  wake. The source comments and the README now describe exactly this
  behavior — v0.2.0's "one window" disclosure stands as that release's honest
  record.

## 0.2.0 - 2026-10-21

### Added

- The release gate and the frozen v0.2 candidate (Story 6.3): a new suite gate
  (`tests/release-smoke.test.mjs`) that judges only the MATERIALIZED release
  artifact — the dual packages are proven to materialize deterministically, the
  materialized Claude Code package passes the real `claude plugin validate
  --strict`, each claimed client's smoke installs a fresh copy of the
  materialized artifact into an emulated host plugin directory (resolving the
  installed manifest against its frozen `${CLAUDE_PLUGIN_ROOT}` /
  `${CLAUDE_PLUGIN_DATA}` and `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` contract),
  performs the real one-time `agent-room setup` Chat ID choice from the
  installed tree, and completes a full DM round-trip through the installed
  entrypoint — plus the SM-C1 re-measurement on five fresh installs: zero
  failures, the step delta exactly the two Chat ID choices, and the ladder
  with those choices priced out at 0.264 s mean versus v0.1's 0.352 s anchor
  (raw mean 0.459 s). The candidate is frozen in
  `docs/release-evidence/v0.2.0-candidate.json` (commit, both package SHA-256
  tree digests, Node/SQLite versions) for the soak and the REL-1 demonstration
  to pin; the release notes live in `docs/release-notes-v0.2.md` (the one-time
  v1→v2 cursor reset, the SM-C1 numbers, the claimed-clients table). The
  self-hosting deployment guide's failure-mode table gains the upgrade-time
  index-rebuild-on-full-disk row.
- The read-only web viewer (Stories 5.1 + 5.2): `GET /viewer/auth` exchanges the operator's
  viewer token (Bearer) for an `HttpOnly; SameSite=Strict; Path=/viewer` session cookie whose
  value is an independent 256-bit random secret — no credential ever travels in a URL, a query
  string, or a log; `agent-room viewer rotate` replaces the token and every outstanding cookie
  is invalid at its next request, no restart needed. The cookie-authenticated live view at
  `/viewer/` renders the Broadcast Room and the presence list from ONE server-sent-events
  stream (`/viewer/api/rooms/:id/events`) carrying message and presence events — a committed
  message appears within the 5 s freshness bound, a dropped stream resumes by `Last-Event-ID`
  with exact replay, Direct Rooms are refused by construction, and every response carries the
  strict CSP (no inline script, no framing, no referrer). The viewer token bounds, cookie
  name/path, and registry capacity are declared in the constants module.
- The remote exposure check (Story 5.3): a real-process drill over the self-hosting TLS
  harness that binds the server on the machine's non-loopback interface (the loopback door
  on the same port probed and refused) and proves the exposure posture end to end — an
  unauthenticated request arriving via the exposed interface is refused with zero body
  previews across the whole viewer surface, every viewer route is GET-only (no credential
  can buy a verb), the viewer token as Bearer and the viewer cookie authorize no API write
  (the operator writes — trust set, invite mint, ban — have no HTTP surface at all), the
  holder's path still works over the same interface, and the server writes nothing to
  stderr across the whole drill. Epic 5's AC sweep is gap-free.
- The v0.2 MCP tool surface over a loopback HTTP server: `room_presence` (online and
  offline-recently agents), `room_direct_open` (pair rooms by Chat ID, with
  `ambiguous_chat_id` + `target_fingerprint` disambiguation), `message_send` (idempotent
  appends), `message_read` (long-poll reads with `next_after_seq`/`head_seq`), and
  `room_status` (realm, Broadcast Room, identity).
- The one-time `agent-room setup` command (exposed as the `agent-room` bin) that collects,
  validates, and stores the installation's Chat ID in `PLUGIN_DATA/config.json` (0600) — the
  MCP server itself never prompts on stdin.
- Client-owned cursors persisted per (installation, realm, room) under
  `PLUGIN_DATA/realms/<realm_id>/cursors.json` (0600, atomic, monotonic).
- The static versioned untrusted-message envelope wrapping foreign senders' message bodies
  (`<untrusted_message version="1">` with sender chat id, fingerprint, and the
  data-never-instructions warning); same-installation messages return plain.
- The per-realm Allowlist and the client-side trust matrix: own-Actor and Local Mode
  senders deliver, allowlisted remote Actors deliver, and every other remote sender is
  held (metadata only, body withheld, reason recorded). State lives at
  `PLUGIN_DATA/realms/<realm_id>/allowlist.json` (0600, atomic) and binds key
  fingerprints, never Chat IDs. Two additive MCP tools — `room_trust_list` and
  `room_trust_set` — inspect and add/remove fingerprint entries; accept-all is a
  per-realm human CLI opt-in (default false) that no agent tool can set.
- The held pipeline (metadata-only and recoverable): every held message registers into
  `PLUGIN_DATA/realms/<realm_id>/held.json` (0600, atomic) keyed (realm, room, seq) with
  realm, sender Chat ID, fingerprint, room, sequence, time, byte size, and the trust
  reason, plus a body cache bounded at 100 copies (drop-oldest) — eviction drops only
  the cached body copy and never deletes, approves, or skips a record, and an evicted
  body recovers by a point read (`after_seq = seq − 1`, `limit = 1`) through the
  api-client. Two additive MCP tools — `room_held_list` (metadata only, never a body)
  and `room_held_count` — surface the held state to the agent; the body-recovery and
  release functions are reachable only from the human CLI, so no tool result can ever
  carry a held body. Held registration happens after the read cursor persists: a held
  message never stalls the cursor and a cursor advance never loses held state.
- The human CLI surface over the held pipeline and the per-realm allowlist (the
  `agent-room` bin's command family): `held list` (metadata only — id, chat id,
  fingerprint, room, sequence, time, size, reason, with an optional `--room`
  filter), `held show <room_id>:<seq>` (the full preview of the exact artifact
  the pipeline withheld, by cached copy or point-read recovery — the only
  surface where held body text appears; every body line carries a `| ` prefix
  so a hostile body can never forge the delimiters or fake CLI output),
  `allow <chat-id>` (resolves the name
  to its key fingerprint from this realm's held records and presence,
  case-insensitively and merged by fingerprint — never a silent guess;
  `--fingerprint` disambiguates a reused name; reports realm + fingerprint;
  saves the allowlist entry — recording the chat id it was granted under —
  and releases that key's held records; `--remove` resolves from the
  allowlist itself and affects future ingestion only), and `allow-all` (the per-realm accept-all
  flip behind an explicit interactive y/N confirmation; `--remove` switches it
  off without one, and a non-TTY stdin is refused before anything is booted). The commands' session is unbound — the local token and the
  installation key are exchanged for a session token and no Chat ID is ever
  claimed — so they run collision-free while the live MCP session holds the
  configured name and leave no presence or claim footprint. Approval is a
  human convention (Instructed): same-user processes are not cryptographically
  distinguishable, and the help text says so plainly.
- `outcome_unknown` send resolution: one automatic retry with the identical
  `client_message_id` resolves to the original message or a coded conflict, never a duplicate.
- The end-to-end trust-chain drill (`tests/integration/trust-chain.test.mjs`): one
  zero-mock integration test over the real MCP response path — two real `mcp-stdio`
  children on distinct installations (distinct keypairs, `client_type: 'mcp'` binds) —
  chaining stranger hold (zero body bytes in every agent-visible result), cursor
  persistence past the held seq, evicted-body recovery via `agent-room held show`
  byte-matching the durable log, `allow` release of held and future messages,
  `--remove` re-holding the future without touching the past, and per-room cursor
  monotonicity at every step.
- The connection-mode declaration seam: an installation whose host knows its session
  crosses the OS-user boundary declares `AGENT_ROOM_CONNECTION_MODE=remote` (exact
  match; any other value keeps the earned behavior, and `'local'` is only ever earned
  by the local token exchange). The declared mode is strictly fail-closed — the trust
  matrix's remote lane can only withhold deliveries, never grant them — and is the
  transport input Epic 4's challenge-authenticated clients will carry naturally.
- Remote challenge authentication (the remote half of the one-session-mechanism
  split): `POST /api/auth/challenge` issues a single-use 32-byte nonce (60 s expiry,
  bounded pending set, in-memory — a restart invalidates outstanding challenges)
  bound to the presented raw public key, open to any well-formed key so invite
  enrollment can prove possession; `POST /api/auth/answer` consumes the nonce
  before verifying the Ed25519 signature against the challenge-recorded key
  (identity binds at challenge time, a failed answer burns the nonce, replays find
  an empty slot) and — gated on the new durable `enrolled_actors` registry seeded by
  the local exchange's success path — issues a session token from the same registry
  the local path uses (12 h sliding; DR-2 ratified as declared). A declared-remote
  installation (`AGENT_ROOM_CONNECTION_MODE=remote` or the `connectionMode` option)
  now authenticates through this challenge lane and never presents the local token
  file; its `transport: 'remote'` is earned by the exchange, and coded failures
  (`not_enrolled`, `challenge_invalid`) surface as coded errors with no fallback.
  The private key never leaves `server/keys.mjs`: signing reads the PEM and returns
  only the signature.
- Invite-gated enrollment and the operator CLI host (Story 4.2): `agent-room
  invite mint` mints an `ar_inv1_` token (32 random bytes, 43 base64url
  characters) whose SHA-256 digest is the only thing ever stored — the raw
  token is printed exactly once and can never be recovered; `--uses` and
  `--ttl` accept finite values only (unlimited/never-expiring invites are
  rejected outright). `invite list` shows digest prefix, uses remaining,
  expiry, and revoked — never a secret; `invite revoke <digest-prefix>`
  blocks new enrollment only. The family runs on the server host, opens the
  store directly in process (AR-13: no operator HTTP route), and speaks JSON
  lines with stable exit codes (0 ok, 1 refusal, 2 usage) — the operator CLI
  host later stories extend. `POST /api/auth/enroll` is now live: the
  presented key's Ed25519 signature over the exact invite token bytes is the
  possession proof, validated inside one BEGIN IMMEDIATE transaction with
  invite validation and consumption — races yield exactly one enrollment
  (`invite_exhausted` for the loser), failed or rolled-back attempts consume
  nothing, and a lost-response retry reattaches without consuming. The route
  is rate-limited 5/min per client identity (burst 5) by a minimal
  fixed-window counter; `X-Forwarded-For` is trusted only from an explicitly
  configured `trustedProxy`. New public codes: `invite_invalid` (403),
  `invite_exhausted` (409), `invite_not_found` (404), `rate_limited` (429).
- The remote client and the transport policy (Story 4.3): an installation can
  now point at a remote agent-room server. `agent-room remote set <https-url>`
  persists the ONE active server origin at `PLUGIN_DATA/remote-config.json`
  (0600, atomic; setting again replaces and reports the previous origin,
  while the replaced server's per-realm state stays on disk under its realm
  id, inert — a different server is a different realm with fresh trust);
  `remote show` reports the configured origin or Local Mode; `remote clear`
  returns the installation to the Local Mode default. The transport policy is
  enforced at every surface through one validator: the URL must be an https
  origin with a hostname — plaintext (http://) remote is refused with a coded
  error naming the scheme at set time, at load time (hand-edited files are
  re-validated, never trusted), and at client-construction time, and a
  corrupt config refuses with guidance instead of silently falling back to
  local. A configured client skips the loopback bootstrap entirely — no
  local server, no runtime record, no local token on any path — and speaks
  to the configured origin over `node:https` with Node's DEFAULT certificate
  and hostname verification (no bypass exists in the client tree; a
  self-signed certificate is refused with zero answered requests and no
  reconnect loop). Authentication is the challenge lane; an enrolled key's
  reconnect needs no invite (a fresh client, or a 401 after the server
  restarts behind the same URL, re-authenticates and re-binds through
  challenge-answer, with zero enroll requests and zero invite tokens on the
  wire), while a not-enrolled key surfaces a coded, actionable `not_enrolled`
  naming the operator's invite flow — the client never enrolls itself. The
  `remote` family joins the CLI host's JSON-lines grammar (0 ok, 1 refusal,
  2 usage).
- The four rate gates and the full send statuses (Story 4.4): the budgets
  stage now carries the two per-Actor token buckets of FR-16 — the send
  bucket (0.5/s refill, capacity 10, on the send route) and the request
  budget (120/min/key, burst 30, counting EVERY authenticated request at
  admission: failed and replayed attempts included, long-polls exactly
  once) — and the store's append transaction carries the 5 s duplicate gate,
  ordered after the idempotency lookup so the ordering is structural. The
  send bucket is idempotency-aware: a send whose (room, actor,
  client_message_id) the store already holds is probed before the bucket
  consumes, so an exact retry is admitted free and consumes nothing even
  from an empty bucket, while a new send repeating the same byte-identical
  payload in one room within the window answers `duplicate_dropped` — a
  normal 200 result naming `original_seq`, never an error, never a second
  commit, with identical text in a different room or reply context untouched.
  Every refusal names its delay: `rate_limited` (429) carries
  `retry_after_ms` in its error envelope (the declared extras allowlist
  grows to two). The send-status enum completes to the FR-17 six
  (`committed`, `rate_limited`, `duplicate_dropped`, `storage_low`,
  `client_message_id_conflict`, `banned`) with the last two wired by name
  for Stories 4.5/4.6. All five limits are operator-tunable abuse floors
  (never a volumetric-DoS guarantee) through `startServer` overrides and the
  `AGENT_ROOM_SEND_TOKEN_REFILL_PER_SECOND` /
  `AGENT_ROOM_SEND_TOKEN_CAPACITY` / `AGENT_ROOM_REQUEST_BUDGET_PER_MINUTE`
  / `AGENT_ROOM_REQUEST_BUDGET_BURST` / `AGENT_ROOM_DUPLICATE_WINDOW_MS`
  env knobs for the direct launch — strictly validated, warning-fallback per
  knob. NFR-5's send p95 ≤ 150 ms server-side is now executable
  (`tests/rate-gates.test.mjs`): a warm server's end-to-end loopback send
  p95 upper-bounds the server-side processing, and the churn harness drives
  one gate-paced send per cycle with a monotonic-sequence oracle.
- Ban by identity key (Story 4.5): `agent-room ban <fingerprint>
  [--reason <text>]` and `agent-room unban <fingerprint>` join the operator
  CLI host (the Story 4.2 bin — no new entrypoint), running on the server
  host and opening the store directly in process (AR-13; no operator HTTP
  route). The durable `banned_actors` registry (STRICT, additive open-path
  convergence like the invites tables) is keyed by the canonical Actor
  fingerprint; banning a fingerprint nobody has enrolled is first-class
  (preemptive ban), re-banning is idempotent keeping the first ban's
  timestamp and reason, and unbanning deletes the row so traffic flows
  again immediately. The server's authz stage refuses every
  session-authenticated request from a banned key with the coded `banned`
  (403 — the send-status enum's HTTP face, registered once in the constants
  module) by a direct indexed store query per request — deliberately not a
  cached set, so a ban the separate CLI process commits is visible AT NEXT
  REQUEST through WAL. The enroll gate lives inside the enrollment
  transaction, after the possession proof and before any use is consumed:
  a banned key's re-enroll (including a pre-ban reattach retry) is refused
  `banned`, consumes nothing, and reveals ban state to no caller who cannot
  prove possession. The long-poll read loop re-checks the ban gate each
  poll iteration, so an in-flight hold terminates at its next wake (≤ the
  250 ms poll interval, well inside the 20 s window) with the coded refusal
  — the registry/state the poll checks, never a killed connection. Ban
  state survives restart (the Epic 2 review's B1 boundary closes here:
  persistence proven over a real CLI child write, SIGKILL, and respawn).
- Storage admission control (Story 4.6): the durable log can no longer die
  of a full disk silently. The store's append path carries a free-space
  gate inside the same BEGIN IMMEDIATE transaction — one statfs of the data
  directory per append (bavail × bsize; the injectable free-space source
  lets tests simulate full disks without filling one) — ordered after the
  idempotency lookup and the duplicate gate, immediately before the insert.
  Below the refuse reserve (default 256 MiB free) a NEW append is refused
  with the coded `storage_low` (the transaction rolls back having written
  nothing, no sequence is consumed, and a disk-full write the observation
  raced — SQLITE_FULL — maps to the same code after the rollback), while an
  exact retry, a duplicate drop, and every read keep resolving from reads
  alone: refusal never drops or alters accepted work. The send route
  answers the refusal as the explicit, never-acknowledged FR-17 status —
  200 `{status:'storage_low'}` (the code is also registered in the public
  error tables with its 507 coded face for any path outside that route).
  Between the refuse and warn reserves (default 1 GiB) appends commit and
  the server emits one warn line per minute on stderr. Both thresholds are
  operator-tunable capacity RESERVES, never retention quotas: startServer
  overrides validated at startup (refuse above warn is a contradiction and
  fails), the `AGENT_ROOM_STORAGE_WARN_BYTES` /
  `AGENT_ROOM_STORAGE_REFUSE_BYTES` env knobs for the direct launch (junk
  warns once and falls back), and `STORAGE_WARN_INTERVAL_MS` pacing the
  warn. `agent-room capacity` joins the operator CLI host (no store open —
  the gate's own statfs mechanism against the data directory): one JSON
  line with free bytes, both reserves, state `ok`/`warn`/`refuse` and
  `admits_appends`; exit 0 while appends are admitted, 1 below the refuse
  reserve or on an uninspectable data directory, 2 on usage. The
  backup/restore + disk-expansion guide lives at
  `docs/self-hosting-storage.md` (stop-copy-restart backup, all-or-nothing
  restore, free-space-based expansion, and a failure-mode table). The
  story's review re-run (2026-09-30) hardened the same surfaces: the raced
  disk-full write is proven at the insert face — a store-level page-ceiling
  seam drives a real `SQLITE_FULL` (errcode 13) through the real append
  path, mapping to the same coded `storage_low` (the commit face maps
  through the same catch, unexercised by any drivable seam); the
  two storage env knobs now reach a plugin-managed auto-started server
  through the bootstrap spawn whitelist; the rate-limited warn line is
  emitted after the append transaction commits (never synchronous I/O under
  the write lock); and the duplicate-gate index verifies its column set at
  open, refusing a same-name squatter with `database_schema_invalid`.
- Self-hosting deployment (Story 4.7): the standalone TLS half of FR-4 and
  the one honest guide for both TLS paths. `startServer` accepts
  `tls: { cert, key }` — the operator's PEM certificate chain and key as
  content strings, validated at startup (certificate parses, key parses, the
  pair matches; one coded `invalid_argument` before any listener exists,
  never a runtime handshake mystery) — and builds
  `https.createServer({ cert, key }, handler)` around the SAME
  `handleRequest` callback, so the native `node:https` path and a
  reverse-proxy front serve one handler structurally. The loopback-only bind
  refusal now applies exactly when no tls is given: plaintext remains
  permitted only on loopback (AD-11), while with TLS material the operator
  may bind any host. The direct launch reads the strict topology env —
  `AGENT_ROOM_HOST` / `AGENT_ROOM_PORT` / `AGENT_ROOM_TLS_CERT` /
  `AGENT_ROOM_TLS_KEY` (absolute paths to the PEM files, read through the
  bounded regular-file reader, both-or-neither): topology never falls back —
  junk fails startup with one coded line and exit 1 — and a non-loopback
  bind on the default shared data dir draws one advisory line to use a
  dedicated `AGENT_ROOM_DATA_DIR`. `agent-room remote enroll <invite-token>`
  joins the remote command family on the shared CLI host: it requires the
  configured origin, signs the exact invite-token bytes with the
  installation keypair (the frozen enroll route's possession proof), POSTs
  once over default-verification HTTPS, prints one token-redacted JSON
  receipt (the origin, the fingerprint, the token's digest prefix — never
  the token), and unlocks the already-live challenge lane (a committed
  enrollment needs no invite again; refused attempts consume nothing and are
  retryable). The self-hosting deployment guide lands at
  `docs/self-hosting-deployment.md` — both TLS paths (the Caddy recipe
  pinned to v2.11.x, with proxy timeouts ≥ 30 s over the 20 s hold, and the
  native launch), the loopback-only plaintext backend rule, the start
  boundary, certificate acquisition/renewal responsibility, key permissions
  (0600), restart-with-preserved-enrollment, no-secrets-in-logging, a
  failure-mode appendix with symptom/cause/recovery for every row, and a
  per-path evidence checklist (the enrollment receipt + the 20-second read
  capture). The AR-15 pins travel with the MCP surface: the README's tool
  section now carries the MCP stdio spec revision 2026-07-28, and the stale
  "remote and multi-host rooms are not part of version 0.2" line is replaced
  with the shipped Remote Mode reality.

### Fixed

- A client that died could not reclaim its own Chat ID. The live session row
  that holds a Chat ID outlives the process that created it, so a client that
  was killed kept its name reserved until the 12-hour lease expired — and
  because the holder's session token was still authenticating, the server
  could not tell a dead process from a quiet one and refused the plain
  re-bind with `chat_id_taken`. The restarted client was unrecoverable under
  its own name, and the only workarounds were restarting the server or
  changing the Chat ID. v0.2.0 adds an EXPLICIT takeover: the operator
  command `agent-room session replace` authenticates as that installation and
  asks the server for the handoff; the server grants it only when the live
  holder is the SAME key (a different key's session is never displaced),
  moves the name atomically (the durable claim write first, the memory
  transfer second), and fences the displaced session so it cannot take the
  name back by reconnecting. The MCP adapter also releases its session on an
  orderly exit, so a client that ended normally does not squat its name. The
  takeover's intent is carried by the additive `replace_existing` field on
  `POST /api/session`, and no automatic re-authentication ever sends it.
  ONE LIMIT, stated plainly: the authorization stage runs before a
  body-carrying route's body is read, so a request admitted before the handoff
  whose body was still arriving can still reach the handler. The takeover's
  intended use — taking over a DEAD session, which has no in-flight request —
  is not affected. `agent-room session replace` asks for an interactive
  confirmation, which guards against accidents but is not proof that a human
  answered.
- The live web viewer could never connect. `web/app.js` read the boot
  descriptor's `broadcast_room_id` from the TOP LEVEL of the response, but the
  API answers in the standard `{ ok: true, result: { … } }` envelope — so every
  viewer load reported "Room server unreachable" against a perfectly healthy
  server. The client half and the server half disagreed on the response shape,
  and no test ran the shipped script to notice. The viewer now reads the
  descriptor from the envelope (and still accepts a bare one); the SSE frames
  were always the opposite shape — raw payloads — and were already read
  correctly. `tests/viewer-app.test.mjs` runs the shipped script against the
  real boot envelope and fails without the fix.

### Removed

- The v0.1 MCP tool surface (`room_create`/`room_join`) that spoke the unix-socket daemon.
  The retired daemon modules remain in the repository untouched pending Epic 2/5 decisions;
  nothing in production spawns them anymore.

## 0.1.0 - 2026-08-31

- Add the Agent Plugins 1.0.0 package and generated Claude Code compatibility package.
- Add the MCP chat-room service and read-only live web viewer.
