# Changelog

All notable changes to kclaw are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[semantic versioning](https://semver.org/) — note that the 0.x series makes no
compatibility promises.

## [0.10.0] - 2026-12-07

### Added

- **Two reference tasks vendored verbatim from Terminal-Bench** — the eval
  library now holds real open-source benchmark problems as-is (Apache-2.0,
  provenance and license recorded in each `task.toml [metadata]`):
  `bank-trans-filter` ships the original 500-row transaction data, the
  original English instruction and the original test suite (the kclaw
  grader wrapper imports the vendored `test_outputs.py` with bytecode
  writing disabled so grading never dirties the repo), and `assign-seats`
  ships the original six preference files (pickle, base64, plain text),
  instruction and expected pair set, brute-forcing the circular-table
  constraint. Only the mount point is translated (`/app` → the kclaw
  workspace); solutions run the original logic and grade on real
  artifacts.
- **Task library rebuilt to the researched authoring standards** — the two
  in-house tasks follow the external task-authoring standards researched
  from Terminal-Bench, harbor, tau2-bench and Anthropic: the self-check
  task's fixture now has fully determined statistics (200 requests,
  7 unique IPs, 12 404s, top-3 paths 30/20/15 with no ties), the
  instruction pins the report down to the exact seven lines, and the
  grader hard-codes the expected report and fixture md5 with a negative
  check rejecting any file beyond the allowed two; the compaction ablation
  task drives a five-chunk verification in a single turn with escalating
  declared usage so both compaction variants cross their trigger lines on
  the record. `task.toml` gains `difficulty` (easy/medium/hard) and
  `expert`/`junior_time_estimate_min` (Terminal-Bench field names,
  validated when present), and `base_sessions` pins the shared context
  budget so ablation thresholds stay reachable.
- **Daemon log file** — a spawned daemon now redirects its stdout/stderr
  to `<home>/logs/daemon.log` instead of discarding them, so a daemon-side
  failure (compaction summarizer, hook errors, boot problems) is readable
  instead of indistinguishable from "nothing happened". The daily daemon
  benefits the same way.
- **Abnormal eval trials carry daemon log tails** — the eval runner
  records the daemon-log offset at each trial start and attaches the
  4 KB tail slice to trials that end in error or timeout; the markdown
  report prints it in the abnormal-task section next to the grader tail.

### Changed

- Source comments across all packages were reflowed to one complete
  sentence per line (176 files, no behaviour change).

### Fixed

- Compaction no longer fails silently under the scripted provider: the
  scripted summarizer recognized only one prompt shape, so every
  background compaction request (the standalone summarizer, the
  prefix-reuse shape riding the last user message, the merge prompt)
  died at the provider with an invisible error; all request shapes are
  now recognized.
- Test-spawned daemons no longer outlive the test process: a daemon
  started by the test suites binds to the vitest main process via
  `KCLAW_DAEMON_DIE_WITH_PID` and shuts itself down once the parent is
  gone (checked at startup and every second), so crashed or killed test
  runs leave no orphan daemons behind.


## [0.9.0] - 2026-11-30

### Added

- **Eval system** — `kclaw eval run` drives a whole evaluation session from
  one command: it creates an exclusive eval home outside the repo, launches
  one daemon per combination (variant × entry) with a config readback
  comparison against what was written, and for each trial assembles an
  exclusive workspace, runs sandboxed setup, submits through the run
  lifecycle state machine (timeout, cancel race check, grace window),
  grades sandboxed, extracts metrics from the session event file and rewrites
  the record atomically. Reports land in `evals/reports/` with a
  previous-run verdict column and a two-step lookback command. Ships with a
  task library (a self-check task and a compaction ablation example) and
  `eval.config.toml` for per-library settings (trials, entries, grader
  timeout, cancel grace, home retention).
- **Switchable compaction strategies** — `sessions.compactStrategy`
  selects the implementation: `waterline` (the current five-line behaviour,
  byte-identical), `single` (one threshold, one synchronous check per
  request — the naive ablation baseline) or `off` (no compaction — the
  mechanism-total-contribution baseline). A new builtin-only hook position
  `pre-request` carries the single check. Strategy keys are hard-validated
  at load.
- **Scripted provider format** — a third wire format for
  `providers.entries`: the entry points at a local JS script that
  default-exports `(req, state) => LlmStreamEvent[]`, producing model
  responses without a network. Cursor semantics live in the per-client
  state bag, so a fresh client per run replays from segment 0, and
  background chains (autonaming, compaction summaries) reach the same
  client. Daemon startup hard-validates scripted entries.
- **Sandbox read masks** — `sandbox.maskReadPaths` hides paths from the
  sandboxed process: Seatbelt inserts deny rules before the broad read
  allow, and bwrap masks directories with an empty tmpfs and single files
  with `/dev/null`. The eval home uses it to hide the task library root and
  its own token file. One empirical constraint is recorded in code: a
  masked directory must never contain the workspace (deny wins over allow
  regardless of order).

### Fixed

- Eval runner hardening across two review rounds: a reused home stops the
  daemon left behind before the first combination; variant config validation
  is bound to the config type and checks table shape at any depth (a scalar
  where a table belongs used to survive until daemon startup); same-name
  variants must carry identical configs and become one shared arm;
  `--model` entries keep every behaviour field of the source entry;
  readback comparison loads the written config through the daemon's own
  loader (silently reset values now stop the run instead of passing);
  the orphan sweep identifies the daemon by the exact `--home` argument
  with a realpath comparison; reports average only over effective trials;
  and trial durations are real values from persisted event timestamps.
- A stray seatbelt comment now states the real masking constraint, and the
  Model page no longer offers a scripted format option that could never
  produce a valid entry (scripted entries belong to eval configs).


## [0.8.0] - 2026-11-23

### Added

- **Terminal chat surface** — `kclaw chat` now renders through ink when both
  stdin and stdout are terminals: pinned history, a live area for streaming
  text, thinking and running tools, a persistent input editor with slash and
  file-mention completion, history search, confirmation/question/choice
  cards, a transcript overlay fetched from the daemon, a status line and a
  run-aware terminal title. Pipes and partial TTYs keep the readline
  surface, so scripts see the same behaviour as before.
- **`kclaw run` and `kclaw session list`** — the scriptable one-shot surface:
  `kclaw run [prompt...]` reads a prompt from arguments, a bare pipe or `-`,
  rides a piped attachment alongside a prompt, picks the session with
  `--session` / `--continue` / `--fork` / a new workdir session, writes
  `--cwd` / `--attach` / `--model` / `--mode` before sending and emits text,
  `json` or `stream-json`. Exit codes are 0/1/2 plus 128+signal, and
  SIGINT/SIGTERM/SIGHUP/EPIPE stop only its own message. `session list
  --json` prints sessions aligned by display width with control characters
  neutralized.
- **Daily reports** — a scheduled per-project digest: core gains a daily
  module (card types, lenient parse, report files), the memory scheduler
  runs it on the project lock with `config.daily.{hour,intervalDays}`, and
  the web app gets a Daily tab with project list, date paging, card feed,
  option-click to create a seeded session, settings and regenerate controls.
- **Richer UI cards** — generative UI round two: a deferred `ui_read` tool
  hands the model back the cards a session already produced (compaction
  cannot strand a "what was on row three" question any more), decision
  answers carry a `decision` flag and a `[UI Card]` text prefix, unresolved
  cards project through `meta.uiPending` into a session badge and a
  pending bar pinned above the composer, and the card DSL grows line charts
  and stat tiles.
- **Provider setup through a live daemon** — the daemon starts without a
  provider, so the Model tab and the first-run wizard configure it against a
  running instance. `GET /providers` reports `configured`, and
  `POST /providers/probe` runs the probe from the daemon.
- **Team provenance notes** — every team dispatch (mailbox, task, resume
  nudge, lead inbox) carries a `kind:"team"` note, matching the cron,
  process, subagent and goal runs, so clients can tell machine-sent from
  user-typed messages.
- **Memory page hierarchy** — projects expand their topic threads indented
  under their own row, rows separate name from metadata, the editor headline
  shows the human title over the topic slug, and the page scrolls in-pane
  like the audit page.
- **Soft-light visual redesign** — paper becomes the default light theme;
  phantom and amber follow the same language. Shared tokens cover layered
  soft shadows, glass backgrounds, button gradients and larger radii;
  assistant and tool output render flush on the canvas, sidebar sessions
  become a plain list, and agent activity owns the accent red.
- **Smaller interface work** — audit rows take one low-saturation hue per
  event kind, buttons rest bare and wash in on hover, sidebar titles scroll
  as an LED marquee when the row overflows, daily cards may carry read-only
  visual components borrowed from the UI Card DSL (stat, quote, list, chart,
  timeline, table) and get a kind-colored edge, and the skills page calls
  proposals staged writes with real adopt/reject buttons.

### Changed

- **Prompts live in `src/prompts/`** — every built-in LLM prompt text moved
  out of implementation files into one file per domain, byte-identical and
  verified at runtime.
- **One source per JSONL rule** — line text and torn-tail semantics now come
  from one module instead of three implementations kept in agreement by
  comments.
- **Confirmation cards share one semantics source** across CLI surfaces, the
  attachment size cap moved into the wire protocol so every client checks
  it, and the aggregate CLI bundle is split so colour libraries load lazily.
- **Wording pass** — colloquial and AI-flavored vocabulary purged from
  docs, comments, copy, prompts and tests.

### Fixed

- **Runtime robustness** — a cancelled `bash` run now SIGKILLs the child
  process group, background output files are capped with a marker line, MCP
  tool calls get a 120s default timeout and a 512 KiB output cap, and
  crash-recovery repairs follow from prototype verification of each risk.
- **Session teardown** — delete and purge stop the session's own live run
  and queued entries first, then wait (bounded 5s) before touching disk, so
  an aborted run can no longer leave a ghost directory or appends into a
  hidden session.
- **Uncaught exceptions exit** — the server logs the stack and exits 1
  instead of continuing in an undefined state.
- **Cancel targets one message** — `run.cancel` accepts a `messageId` and
  stops the active run only when it executes that message, and a sender can
  claim failures of its own queued entry.
- **CLI reconnects within a budget** — reconnects retry every 500ms for 15s
  instead of one attempt, which a slow daemon restart used to defeat.
- **TUI review fixes** — one card at a time by priority, `/exit` no longer
  accepts input while draining, queued-message rows track their lifecycle.
- **Daily correctness** — memory-injection notes are stripped from the
  digest material (real-machine verification caught yesterday's episodes
  arriving as today's work), config domains are shared between the route and
  core, and error, empty and retry states are distinguished.
- **Truncated attachments name their file** — the cut marker points at the
  path and `fs_read`, so the model can reach the rest of a long text.
- The Shift+Tab help row lists all five permission modes.

## [0.7.0] - 2026-11-02

### Added

- **Generative UI cards** — a new `ui_render` tool lets the model render a
  validated, bounded UI card (25 component kinds, typed DSL, container
  nesting closed at the type level and re-checked at runtime) into the tool
  result's data channel; the chat stream renders it as a real card, and
  buttons on the card answer back through the submit path as `uiAction`
  events with provenance. Receipt text is all the model sees — the card
  payload never re-enters context.
- **Purpose-built tool cards** — a per-tool card registry renders each tool
  call plus its paired result as one purpose-built card: `bash` gets a
  spinner, duration and the structured exit code, `fs_edit` a red/green diff
  built from its call args, `fs_write` a byte count with a collapsed
  preview, and todo/cron/goal/subagent results get snapshot cards.
  Unregistered tools keep the plain collapse rows.
- **Change drawer** — `fs_edit` tool cards now render a word-level diff with
  syntax highlighting, and a floating chip on the chat panel slides out a
  drawer listing every file the session's agent actually wrote (successful
  writes and edits only, aggregated from the event stream, so compaction
  never hides a change). Each file offers the current disk content through a
  route locked to the session's change set, plus a per-write change history.

### Changed

- **Global cognition gate** — the memory pipeline's global-cognition prompt
  now states what the global layer is for and sets a bar per target:
  persona records tendencies without asserting facts, rules need a pattern
  that recurs across experiences, and wiki entries exclude single-project
  content (that belongs to project memory and project docs). A
  single-project storyline can no longer settle into files that steer every
  other project.
- **Live skill commands** — skill changes (reuse links, proposal
  apply/revert, disk edits) reach a running session without a restart: the
  skills page broadcasts a change event the chat panel refetches its slash
  menu on, and CLI completion lazily refetches on Tab and before judging an
  unregistered command, dropping removed skills from the registry.
- **Audit row registry** — the audit page's per-row display knowledge
  (labels, badges, renderers) converges into one registry, mirroring the
  tool-card pattern.

### Fixed

- Review fixes across the generative-UI batch: `uiAction` now survives the
  submit queue instead of being dropped, and a tool message fully absorbed
  into its card no longer renders an empty bubble shell.
- Change drawer fixes: jump-to-file links land on the right file, the drawer
  keeps its full width, and protocol types, line numbers and guard rails
  align with the server routes.
- The question card stays reachable when it outgrows the viewport.


## [0.6.0] - 2026-10-26

### Added

- **Expanded tool face** — the model's toolbox grows a full set of general
  tools: read-only `grep`/`glob` search with a read-before-edit guard,
  background `bash` (`run_in_background` with a process trio and a
  model-chosen timeout), a `cron` tool family (create/list/update/delete with
  one-shot delays), session-persistent todo tools, and model-facing goal
  tools. A tiered disclosure system keeps the surface manageable — deferred
  tools expose only their names until `tool_search` (BM25 over descriptions)
  promotes them into the live set.
- **Session integrity** — the event stream is now a hash chain (every line
  carries `$prev`, anchored in session metadata) with verify endpoints, a CLI
  command, and a chain badge on the audit page. Runs also snapshot their
  metadata, hook executions emit audit events, and spill files carry digests
  with an optional retention sweep (`sessions.spillRetentionDays`, off by
  default).
- **UI polish pass** — a taste-review polish across the web app: action slots,
  sliding highlight, entrance motion, page heads, empty-state actions, picker
  close keys, and a masked-token form that flags invalid re-entry.

### Changed

- **Tool renames** — `exec` is now `bash`, and the `job` domain is now `cron`,
  end to end (model-visible names, slash commands, docs). The 0.x series makes
  no compatibility promises: old names are gone, not aliased.
- **Higher production defaults** — default run and tool limits are raised for
  production use.

### Fixed

- Frontend review fixes: ChatView split into focused components, reliable
  follow-tail on the chat stream, send rollback on failure, gated uploads,
  sidebar refresh, and the CSS module split.
- Per-session usage buckets fold main runs only, so background subagent runs
  no longer double-count into the parent session's numbers.
- Code-review findings across the tool-face series.


## [0.5.1] - 2026-10-12

### Changed

- **Provider wire-format registry** — the provider API formats
  (OpenAI-compatible vs Anthropic Messages) resolve through a single registry:
  a provider entry can pin its wire format explicitly, the connectivity probe
  honors that override, and embedding clients are gated on an explicit
  capability declaration.

### Fixed

- Usage metering can no longer break the operation it measures, and goal-loop
  judge retries are decided at assembly time.
- Architecture-review correctness batch: the bash sandbox spawn contract is in
  one place, provider HTTP helpers no longer cross adapter boundaries, the
  credential-location declaration and sensitive-file defaults live in a single
  leaf, the history-search data face and its limit cap are single-sourced, the
  daily gate is shared across daemon services, and usage display folds through
  one merge with protocol-owned REST shapes.


## [0.5.0] - 2026-10-05

### Added

- **`/goal` goal loop** — a verifiable goal loop: `/goal <target>` snapshots the
  objective, every run is judged against it by an independent judge call, and
  acceptance gates decide when the loop is done. The WebUI gets a floating goal
  panel and audit rows, the CLI gets the `/goal` slash command, and the loop is
  driven by a `/sessions/:id/goal` route family.
- **`history_search` tool** — full-text search across every historical session's
  raw messages (user and assistant text; tool output excluded), backed by a
  SQLite FTS5 index with Chinese bigram tokenization. Complements
  `session_search`, which only finds compacted summary segments. The same index
  serves a `GET /search` endpoint for the WebUI.
- **Prompt caching** — provider requests now carry cache markers: Anthropic
  cache-control breakpoints, an OpenAI-compatible cache key, and a per-entry
  opt-out whose 400s are retried once with markers stripped. The request prefix
  is kept stable (tools sorted by name, rolling omission off by default), and
  the usage view gains cache read/write and hit-rate columns.
- **Skill curator** — a default-on aging pass for installed skills: unused for
  14 days a skill is marked stale, unused for 30 days its directory is moved to
  `.archive/` (archived skills never reactivate on their own). Configurable via
  `skills.curator`.
- **Session usage strip** — a compact strip under the composer shows cumulative
  input/output tokens for the session and the cache hit rate.
- **Bash sandbox hardening** — sandboxed commands get env injection, a grace
  window after SIGKILL before cleanup, and a closest-tool hint when a named
  tool does not exist.
- **Dismissible chat notice bar** — the chat page's notice bar can be dismissed.

### Changed

- **Credentials live in `credentials.json`** — API keys (provider `apiKey` and
  `web.tavilyApiKey`) are no longer written into `config.json`; they go to a
  same-directory credentials file (0600) and are merged back on load. An inline
  key in config.json works only until the next save moves it over.
- **Sensitive files ask by default** — the permission gate now asks for
  confirmation on a default list of sensitive file globs (`.env*`, `*.pem`,
  `id_rsa`, `credentials.json`, …); setting `permissions.sensitiveFiles`
  replaces the list wholesale.
- **Lightweight auxiliary LLM channel** — compaction summaries and automatic
  session naming can run on a separate, cheaper model entry instead of the
  main one.
- **Subagent role prompts and tool allowlists** — spawned subagents can be
  given a role prompt and restricted to an explicit tool list.

### Fixed

- Correctness and single-sourcing fixes from the architecture review: one
  disposition precedence chain, one MCP project-group identity, named REST
  envelopes, and a shared host skeleton for daemon services.
- The strip-retry verdict is only remembered when the retry succeeds, and stdio
  MCP server stderr no longer mixes into the daemon's own log stream.


## [0.4.0] - 2026-09-28

### Added

- **Project-scoped MCP servers** — MCP server configs now have two layers: a global
  layer in `~/.kclaw/mcp.json` and a per-project layer in the workspace's
  `.kclaw/mcp.json` (a same-name project entry overrides the global one wholesale).
  Projects are discovered from session records, and a server connects lazily — only
  when a session in its project actually runs. The WebUI MCP tab groups servers by
  project with per-project sections and a movable add/edit form, the CLI prints the
  same grouping, and env/header secret values are masked in every API response.
- **Compaction token awareness** — compaction events record the context token counts
  before and after each compaction, and the audit page shows them, so you can see
  what each compaction actually saved.
- **Daemon version reporting** — `kclaw daemon status` shows the running daemon's
  version inline and prints a hint when it differs from the CLI's own version (the
  daemon is running an older build and needs a rebuild plus a restart).
- **Downloadable release archives** — pushing a `v*` tag now runs consistency checks
  and the full test suite, then publishes a GitHub Release with an installable
  tarball of the aggregate package and release notes taken from this changelog. CI
  gained a node 24 leg alongside 22 and skips docs-only pushes.

### Changed

- **Skill evolution is on by default** — proposal-based skill evolution no longer
  needs an explicit opt-in, and the proposals tab gains row metadata plus status and
  kind filters.
- **config.json is the only config file** — a legacy `config.yaml` is no longer read,
  and writes no longer keep a `.bak` copy. Session, memory, and queue storage dropped
  their pre-event-sourcing fallbacks together with the obsolete event fields
  (`readonly`, `text`, `compactedSummary`); event streams written by older builds are
  not migrated — the 0.x series makes no compatibility promises.

### Fixed

- Correctness fixes from an architecture review: hook definitions now have a single
  source of truth, provider resolution and the memory facade own their edge cases,
  and a few small behavior slips were corrected.
- An MCP project layer whose config file resolves to the global `mcp.json` is no
  longer mounted as a project (it would shadow itself).
- Follow-up memory checks pointing at deleted sessions are cleared unconditionally
  instead of piling up.
- `skill_create` runs in parallel again, per the skill-evolution spec.


## [0.3.0] - 2026-09-19

### Added

- **Agent teams** — a lead session can create a persistent team and recruit
  teammates (each an independent session) through seven team tools
  (`create_team`, `spawn_teammate`, `send_message`, `list_agents`,
  `task_create`, `task_update`, `task_list`). Coordination runs through a
  point-to-point mailbox and a shared task board; team state lives under the
  workspace's `.kclaw/teams/` and `.kclaw/tasks/` directories and survives
  across runs. The WebUI shows an in-chat team panel (lead view) with
  per-member stop and targeted sends, plus a return-to-parent button on the
  read-only child pages.
- **Feishu (Lark) IM channel** — opt-in channel via `~/.kclaw/feishu.json`:
  allowlisted users each bind one persistent session in DM; consecutive
  messages are consumed strictly in send order; every run mirrors to a Feishu
  interactive card (thinking → streaming → final markdown); tool confirmations
  render as approve/reject cards settled as actor `feishu`; `/new`, `/stop`
  and `/help` work inside the chat; cron results and background-subagent
  completions are pushed to the primary user. A failed channel start never
  blocks the daemon.
- **Model provider management** — a WebUI "Model" tab to manage LLM providers:
  create and edit entries in both the OpenAI-compatible and Anthropic Messages
  formats (with presets and a connectivity probe), rename entries with every
  reference following, and hot-reload the provider used by runs, memory
  extraction, and embeddings. Config storage moved to `~/.kclaw/config.json`
  (a legacy `config.yaml` is still read; the first write keeps a `.bak`).
- **MCP management** — a WebUI MCP tab: connection status, per-server
  enable/disable (hot), reconnect, and add/edit/delete; MCP server config
  moved to `~/.kclaw/mcp.json` with a text-precise migration of the legacy
  config section; a `/mcp` slash command in both the CLI REPL and the WebUI.
- **Background subagents** — `subagent_run` with `run_in_background: true`
  returns immediately with the child session id; the finished report is
  delivered back into the parent session as a new run. An anti-self-loop wake
  budget caps consecutive agent-triggered auto-wakes at 3 per session and is
  reset only by real user input.
- **Stop, edit & retry, regenerate** — a stop button cancels the in-flight
  reply (and drops queued messages); an edited message resubmits with its
  original attachments; regenerate re-asks the same input. Truncated replies
  are marked and filtered from retry input; audit rows show truncations.
- **@ file mentions** — typing `@` in the composer opens a drawer of
  workspace files (git-tracked, NUL-safe listing); mentioned files travel as
  fs_read hints attached to the message.
- **Skill reuse** — skills already installed by other coding agents (Claude
  Code, …) are discovered and reused via symlinks under four visibility
  tiers; plugin-bundled skills are discovered as well; a `skill_list` tool
  gives the model self-service discovery.
- **ask_user_questions tool** — the model can ask the user structured
  multiple-choice questions mid-run; CLI prompt and WebUI card, with a
  10-minute default timeout. An aborted wait is never misreported as a
  timeout-deny.
- **Five-waterline compaction** — context management by five ratios of the
  effective budget: 0.70 pack omission budget, 0.75 background
  pre-compaction, 0.80 post-run compaction, 0.90 mid-run forced compaction,
  0.33 post-compaction target; `/compact` defers to the next run boundary.
  The newest 2 tool results are always kept verbatim under the omission
  budget.
- **Two-segment system prompt** — a frozen stable segment plus a live
  segment; the assembled prompt is persisted per run in the session archive,
  alongside run boundaries and permission decisions.
- **WebUI overhaul** — assistant messages render as markdown with code
  highlight and copy; pluggable theme registry (phantom dark default, amber
  classic, paper light); sidebar workdir folding; toast notifications;
  readable usage tables; a Chinese cron page.
- **Pinned daemon port** — `kclaw --port` or `server.port` pins the listen
  port for a stable URL (default still random; an occupied pin is a hard
  error).

### Fixed

- Memory section headings no longer echo the full note body: extraction must
  produce a short title (≤30 chars, sentence-cut), with deduped headings on
  collision.
- In readonly mode, sensitive tools are now absent from the model's surface
  entirely — calling one reports an unknown tool instead of a denied note.
- Oversized tool arguments no longer stretch confirmation cards
  (height-clamped).
- Queue semantics on cancel: dropped queued messages now settle their
  outcomes (rejected) instead of leaving submitters hanging.

## [0.2.0] - 2026-09-10

### Added

- **Permission modes** — each session now carries an independent permission mode
  (`readonly` / `default` / `acceptEdits` / `trusted` / `auto`), stored in
  session meta and switched from the CLI (Shift+Tab cycle or `/mode`) or the
  WebUI (always-on selector).
  `readonly` denies all write-class tools (fs_write / fs_edit / bash); in
  `acceptEdits` in-workspace file writes skip confirmation. The daemon-level
  readonly flag is gone — the mode is per-session, defaulting to `default`.
- **Four-way confirmation verdicts** — confirmation prompts now offer
  once / always-in-project / always-globally / reject (CLI: a four-item
  selector; WebUI: four buttons on the card). The "always" choices persist a
  narrowed allow rule — project rules in `<workspace>/.kclaw/permissions.yaml`
  (auto-gitignored, ignored when git-tracked), global rules in
  `~/.kclaw/permissions.yaml`, both 0600 with provenance — and apply from the
  next run. A new WebUI "permissions" tab lists and deletes these rules.
- **Learned / accept_edits grants** — the permission chain gained two allow
  steps (`learned` for persisted rules, `accept_edits` for the mode), each
  recorded in `grantedBy` for the audit trail.
- **Bash OS sandbox** — the `bash` child process runs inside an OS sandbox
  (macOS Seatbelt via `sandbox-exec`; Linux bubblewrap), as defense in depth
  under the permission gate: the workspace and temp dirs stay writable, the
  home directory is read-only with `~/.kclaw` masked (credentials unreachable),
  and extra write roots are configurable. Network stays open (a settled v1
  decision). In `default`/`acceptEdits` modes a command with no rule coverage
  auto-passes as `grantedBy: "sandboxed"` when the sandbox is available;
  otherwise it still goes to a human — fail-closed, never a bare run. New
  `sandbox: {enabled, writeRoots}` config section (on by default). Linux
  fallback chain: bwrap → manual confirmation; Landlock is a documented
  follow-up (pure Node cannot issue the syscall).
- **Trusted session mode** — a fifth permission mode (`trusted`) that
  auto-approves everything inside the sandbox/workspace boundary with no
  prompts and denies everything outside it (fail-closed: no human fallback).
  Deny blacklist rules still short-circuit first; bash requires the OS sandbox
  (denied with a `mode` reason when unavailable); sensitive tools without
  sandbox coverage (MCP adapters, unregistered tools) are denied outright.
- **Auto-learned rules** — a sixth permission mode (`auto`) that keeps the
  `default` decision chain and adds rule induction: when the same operation is
  approved with `once` N consecutive times (`permissions.autoLearnThreshold`,
  default 3, 0 disables), it is persisted as a `source: "auto"` project-scope
  decided rule that applies from the next run. Any `reject` or TIMEOUT resets
  the streak (per-session scoped keys — approvals in one session never help
  another cross the threshold);
  `project`/`global` verdicts and sandboxed auto-passes never count. Decided
  rule entries gained an optional `source` marker (`"auto" | "manual"`, absent
  reads as manual) for audit, with no engine-side behavior change.
- **Session grants wired (run-scoped)** — the pre-existing `SessionGrants`
  decision path is now actually wired: each run builds a fresh grant store
  (when `permissions.sessionGrants` is on), a `once` approval grants the same
  narrowed rule until the run ends, and repeated identical calls within that
  run stop re-prompting (`grantedBy: "session_grant"`). Cross-run persistence
  stays with decided rules — no long-lived exemption is ever created. `auto`
  sessions skip grants so induction still observes every human confirmation.
- **Config default permission mode** — `permissions.defaultMode` sets the
  initial mode for newly created sessions, frozen into `session.created` and
  `meta.mode` at creation (changing the config only affects sessions created
  afterwards; invalid values fall back to `default` with a warning).
- **Sandbox audit event** — each run appends one `sandbox.checked` session
  event (`enabled` / `attempted` / `available` / `unavailableReason`) right
  after the sandbox probe; the trail page renders it as a 沙箱 row (可用 /
  不可用（原因）/ 已关闭). Same contract as the system audit event: not
  broadcast, not projected, and a write failure fails the run.
- **Subagents** — the model can delegate focused work to a child session via
  a `subagent_run` tool (task text + label): each delegation spawns an
  independent session linked to its caller by `parentSessionId`, runs to
  completion, and returns the final answer to the parent run. Up to four
  subagents run concurrently; stopping the parent stops its children.
  Subagent sessions are isolated — no memory extraction, token usage billed
  to the parent — and strictly read-only to the user: messages cannot be
  sent to them directly, but they are fully visible in the audit trail, with
  a live one-line progress indicator (current tool + truncated text) on the
  chat page.
- **Audit view overhaul** — the audit page was rebuilt for scale and
  liveness: virtualized rendering over the full event stream, a dedicated
  websocket for live tailing under a single cursor, all six event-row types
  rendered (note rows badge their specific kind; per-run system-prompt and
  sandbox rows included), AND-combined keyword filtering, time-range
  presets, tab keep-alive and deep links. Two core/server additions back it:
  `session.appended` bus frames (emitted after each append lands, so live
  viewers never race the store) and a `?since=` cursor on
  `GET /sessions/:id/events` with tail reads that skip unneeded lines
  without parsing them. Assistant messages now record `latencyMs`.
- **System-reminder injection** — note blocks are wrapped in
  `<system-reminder kind="...">` tags, and the compaction summary moved to a
  `<compacted-summary>` tag at the head of the next user message; the system
  prompt states the convention up front so tagged content reads as context,
  not instructions. Closing-tag escapes keep a note from forging its own
  reminder tags.
- **Frozen system prompt (prefix-cache friendly)** — a session freezes its
  assembled system prompt after the first run (`meta.systemBaseline`);
  later runs reuse it byte-for-byte, so provider prefix caches hit. A
  compaction is the re-freeze boundary (the cache is cold there anyway);
  skill-list, AGENTS.md and hook-section changes take effect at the next
  epoch instead of mid-conversation. Every run still audits the full prompt
  it ran with.
- **Tool-output spill** — when a tool result is truncated to fit the
  context, the full output is written to `<home>/spill` (mode 0600) and the
  truncation marker names the file and byte range, so `fs_read` can pull
  exact slices afterwards. bash without a spill directory no longer buffers
  output it would never use.
- **Tool-loop guard** — five structurally identical tool calls in a row
  append a reminder to change strategy; the loop itself does not abort.
- **Sandbox network switch** — `sandbox.network: "deny"` cuts the bash child
  process off the network (Seatbelt denies `network-outbound` and
  `network-inbound`; bubblewrap adds `--unshare-net`); the default stays
  `"allow"` and web tools are unaffected either way.
- **Compaction trigger accuracy** — the trigger now counts the fixed
  per-request overhead (system prompt + tool schemas) against the context
  budget, and optional per-model `contextWindow` / `maxOutput` entries in
  the model config tighten the per-model budget instead of a global
  estimate.
- **Compaction summary quality** — summary prompts now require verbatim
  preservation of exact identifiers (file paths, commands, error strings,
  code identifiers, versions), and the post-compaction context tells
  `session_search` that full text lives in earlier segments it can query.

### Changed

- **Session endpoints** — `POST /sessions/:id/readonly` was replaced by
  `POST /sessions/:id/mode`; legacy `readonly` projections still read back as
  `mode: "readonly"`.
- **Confirmation wire protocol** — `confirmation.resolve` now takes a
  `decision` (`"once" | "project" | "global" | "reject"`) instead of a boolean
  `approved`, and `confirmation.resolved` reports that decision.
- **Per-entry hook timeouts** — a hook may override the chain budget with its
  own `timeoutMs`; the three compaction builtins run untimed, since a real
  compaction needs two LLM calls and can never fit a short chain budget.
- **Compact note kind removed** — compaction summaries no longer exist as
  `kind: "compact"` note blocks (the `<compacted-summary>` user-channel tag
  replaced them); existing `compact` notes in old event streams render as
  plain notes.

## [0.1.0] - 2026-09-06

First tagged version. kclaw is a local personal agent: one daemon owns all
state, and the CLI and the WebUI are its clients.

### Added

- **Daemon core** — a single daemon per home directory owns sessions, memory
  and cron; HTTP + WebSocket API on 127.0.0.1 with token auth; state survives
  restarts.
- **Agent engine** — tool loop with 11 builtin tools (filesystem, bash, web
  fetch, session introspection, memory, skills); a permission gate that derives
  each tool's treatment from its risk and parameters (allow / deny / confirm);
  a hook system covering the engine's behavior seams (builtin chain plus user
  hook files).
- **Skills** — Agent Skills-format skill directories with frontmatter metadata,
  exposed as an extra tool and invocable implicitly from user messages.
- **Memory system** — three-layer memory: global cognitions (L2), per-project
  episode threads (L1) and the live conversation. Markdown files are the source
  of truth; SQLite FTS5 (and optional vector) indexes are derived and can be
  rebuilt from them. Extraction runs on six triggers (manual, immediate,
  interval, end-turn follow, clear, nightly consolidation) with per-session
  watermarks so nothing gets extracted twice.
- **Context compaction** — automatic layered compaction as the context
  approaches its budget, plus manual `/compact` with an optional focus; every
  compaction is audited as an event.
- **Event-sourced persistence** — each session is an append-only `events.jsonl`
  (the single source of truth) with a `meta.json` projection and a `queue.jsonl`
  runtime queue; the WebUI timeline and `session_search` read the event stream.
- **Message queueing** — busy sessions queue incoming messages under three
  dispositions (steer / wait / interrupt); persisted queues are re-enqueued
  after a crash.
- **CLI** — streaming interactive chat with slash commands, three-stage Ctrl+C
  escalation, session resume, and daemon lifecycle commands (start / stop /
  status).
- **WebUI** — offline-capable single-page shell: chat with queue and disposition
  controls, a session timeline rendered from the event stream, a memory
  manager, the cron list and hook management.
- **Tests** — a four-package suite (core, server, web, cli) covering the engine,
  the daemon routes, the WebUI, and end-to-end CLI scenarios against a real
  daemon.
