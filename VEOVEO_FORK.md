# OpenCode fork

## 2.4.4 integration design

The base is the official `v2.4.4` release,
`5b84793faccfc258d866080ae3d9bdc3586c6ae9`. The maintained fork keeps modern
MCP Tasks, list-change reconnect, hosted reverse-proxy/base-path behavior and
the intentional removal of Git-init/undo controls by intent. Upstream code
owns its native lifecycle, permission evaluation and SDK semantics.

Native verified MCP skills replace the fork's separate skill registry, file
tool and verification cache. They keep upstream qualified names, on-demand
confirmation, exact file size/digest checks and digest-scoped caching. The
installation opts into `experimental.mcp_skills`; the upstream default is unchanged.
The existing `mcp.servers.<name>.skills.approved` URI policy marks installation
approval. Other sources still require an explicit version-bound load approval
and a fresh per-command approval while their content remains in model history.
Configured denies, managed policies and unattended denial remain authoritative.

The replay is local source only until its package checks, native server/CLI
flows and the Computer integration are qualified. No deployed identity follows
from this source preparation. The sections below document inherited behavior;
retired implementation details are reconciled as the replay is frozen.


This fork carries Veoveo changes on `main` over upstream OpenCode
(`upstream` = `https://github.com/anomalyco/opencode`, branch `dev`, release tags `vX.Y.Z`).

- Current upstream base: `5b84793` (release `v2.4.4`, 2026-11-18). Release commits are made
  on a release line and are not ancestors of `upstream/dev`. Previous base: `a697f53`
  (2026-10-26, `dev` after the 2.0 merge); see "Update Log".
- Update this file whenever a fork change is added, changed or retired.

## Updating To Latest Upstream

1. Fetch `upstream` with tags and replay the Veoveo changes below onto the upstream release
   tag being adopted (or `upstream/dev` when no release is chosen) in a new worktree branch.
2. For each item, first check whether upstream now provides equivalent behavior. If
   it does, drop our change and record that here.
3. Resolve conflicts by intent: keep what is listed under "Carried", keep removed what
   is listed under "Removed". Do not restore removed code just because a conflict
   touches it.
4. Run each item's check, then typecheck the touched packages (`bun run typecheck`, and
   `bun run typecheck:tsc`, which CI uses and which wins when the two disagree).
5. Update the upstream base SHA above.

Known test failures at `5b84793` (`v2.4.4`), unrelated to fork changes:

- cli: `test/stats.test.ts` ("uses the OpenCode palette in color mode") fails when the
  calling terminal sets `COLORFGBG` (the Mac's terminal sets `15;0`); it passes under
  `env -u COLORFGBG`.
- core: 3 shell tests on the Mac, in `test/tool-shell.test.ts` (ShellTool "conditional
  process substitution": "conditional substitutions respect once" and "… respect always")
  and `test/shell-scan/compound-parity.test.ts` ("real-shell compound syntax", the bash
  `case` inside `$(…)` case); the Mac's `/bin/bash` is 3.2.57.
- core: `test/sqlite-node.test.ts` ("node sqlite client > boots migrations, …") under the
  Mac's Node 23.11.0, whose `node:sqlite` has no `statement.setReturnArrays`.

Each fails the same way on an unmodified `5b84793` checkout.

The `a697f53` tui failure `test/component/go-upsell-art.test.tsx` no longer reproduces at
`5b84793`, and four of the seven Mac shell failures are gone.

## Toolchain

- `package.json` pins Bun through `packageManager` (`bun@1.4.4` at this base; it was
  `1.4.2` at `63c1a27`). Re-read it after every upstream update.
- The husky pre-push hook rejects a Bun older than the pin, then runs `bun run check`.
  Do not bypass it with `--no-verify`.
- On the Mac, the default `~/.bun/bin/bun` is 1.3.13 (2026-10-20). Pushing from this
  checkout fails until the pinned Bun comes first on `PATH`. Either:
  - **Machine-wide:** `curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.4"`. This
    changes Bun for every project on the Mac, so ask the user first.
  - **Per session:**
    1. Download `bun-darwin-aarch64.zip` and `SHASUMS256.txt` from
       `https://github.com/oven-sh/bun/releases/tag/bun-v1.4.4` into an empty temporary
       directory.
    2. Verify the zip with `grep " bun-darwin-aarch64.zip$" SHASUMS256.txt | shasum -a 256 -c -`.
    3. Unzip it, then push with `PATH="<dir>/bun-darwin-aarch64:$PATH" git push origin main`.
- After switching Bun, run `bun install --frozen-lockfile` if workspace links are stale.
  It changes no source or lock files.
- The Linux build host builds with the pinned Bun, kept per version in
  `~/.local/share/bun-<version>-linux-x64/bin/bun` (`bun-linux-x64.zip`, verified against
  the release's `SHASUMS256.txt` the same way).

## Carried

### MCP Tasks (`13a0c27`, `50d6165`)

- Native modern MCP Tasks execution in `packages/core/src/mcp/client.ts` and
  `task-client.ts`, tested in `packages/core/test/mcp-tasks.test.ts`.
- Upstream is at `@modelcontextprotocol/client`, `core` and `server` 2.4.0 itself
  (`5b6f8d1`); the fork adds `@modelcontextprotocol/ext-tasks` 0.2.2 to `packages/core`.
- `patches/@modelcontextprotocol%2Fclient@2.4.0.patch` is shared with upstream. Upstream's
  hunks stay: OAuth metadata discovery and authorization URL, the input-required flow's
  `mcpReq.origin`, unchecked `tools/list` entries (`z.unknown()`), `Mcp-Name` sources for
  `events/*`, an `Infinity` request timeout and `onRequestId`. The fork adds: Streamable HTTP
  subscriptions close without `notifications/cancelled`, a malformed `subscriptions/listen`
  acknowledgement fails the listen, and the subscription filter accepts extension keys such
  as `taskIds`. On a conflict, merge the hunks; do not take either side whole. At 2.4.0 the
  fork's hunks sit in `dist/public-*.{mjs,cjs}` (`listen`), `dist/src-*.{mjs,cjs}` (the
  subscription filter schema) and `dist/client-*.d.{mts,cts}` (the `listen` comment); the
  file names carry content hashes, so rebuild the patch with
  `bun patch @modelcontextprotocol/client@<version>`, apply the fork's hunks to the folder it
  names, and `bun patch --commit <folder>`.
- The connection's SDK client is a `TaskClient`. Upstream checks listed tools itself
  (`4228763`) and keeps the checked definitions; a Tasks call takes its declaration from that
  list (relisting once for a name it does not hold; a tool that is still unlisted, or one that
  mirrors arguments into `Mcp-Param-*` headers, takes upstream's ordinary call).
- Like an ordinary call since upstream `10bc5cb`, a Task result is not checked against the
  tool's output schema: a completed call that breaks its own schema is still its result.
- Task input requests (elicitation) run with the connection's Effect context, and a call
  brings its own elicitation handler as the ext-tasks application context, as upstream's
  ordinary requests do through `PerRequest.elicitation` on pooled connections (`33d52e6`).
- On update: if upstream adopts Tasks or a newer SDK, re-check whether the client patch
  is still needed, then rerun `mcp-tasks.test.ts`.

### MCP Skills (`e282b7a`, `9d3a308`, `d2dda17`)

The MCP Skills extension (`io.modelcontextprotocol/skills`, SEP-2640) on modern connections:
a server's skills are OpenCode skills, loaded on demand and verified, with an origin, and a
skill the installation has not pre-approved asks before it loads and gates code while it is
active. Upstream has no MCP Skills support.

- SDK: `@modelcontextprotocol/client`, `core` and `server` 2.4.0, as upstream pins them.
  `packages/core/src/mcp/client.ts`
  creates the SDK's `SkillsClient` on a 2026-07-28 connection whose server declares the
  extension and exposes it as `Connection.skills` (list, get, verified read). Legacy
  connections get none. `"dynamic"` skills are refused; the SDK refuses entries with files
  outside the skill's directory and verifies each read's size, digest and `SKILL.md`
  frontmatter.
- `packages/core/src/mcp/connection.ts` (upstream's split connection, `4423f42`) lists the
  server's skills after connect and again on `resources/list_changed`, the extension's change
  signal, and clears them on stop; `"skills"` is one of its catalog kinds, so
  `packages/core/src/mcp/pool.ts` serves a shared connection's skills too and
  `packages/core/src/mcp/index.ts` publishes `mcp.skills.changed` for it.
  `index.ts` serves `skills()`, `skill({server, uri})` (listed entry, else `skills/get`) and
  `readSkill`. A skill is pre-approved when the server's config `skills.approved` names its
  URI or a prefix of it ending in `/`.
- `packages/core/src/plugin/mcp-skill.ts` (`opencode.mcp.skill`): the registry entries,
  keyed `{server label}:{path}` (`hub:console/watch` for `skill://console/watch/SKILL.md`),
  never by URI alone; an existing skill with the same ID always wins. `Skill.Info` carries
  `origin` (`{type: "mcp", server, uri, files, approved}`) and no content; nothing is fetched
  before a load. The same plugin is the code-execution gate: a `tool` `execute.before`
  hook asks before `shell`, Code Mode `execute` and `subagent`, each call on its own, while
  the session's model history since its last compaction holds a skill nobody pre-approved
  (a `skill` or `skill_file` result whose metadata says `mcp.approved: false`, or such a
  skill attached to a user prompt). It reads the history, so it holds across a restart.
- `packages/core/src/mcp/skill.ts`: IDs, the file-set fingerprint (SHA-256 over every
  file's URI, digest and size), approval, and the model output (the verified body, the
  origin and the manifest's files).
- Approval: `Permission.assert` takes `approval`, a resource the request is bound to. The
  configured rules can still deny it but not allow it, so only an approval saved for that
  exact resource, or the person's reply, lets it through, even under the default allow-all
  agent. A skill nobody pre-approved asks with `approval: "{id}@sha256:{fingerprint}"` and
  saves that, so a changed file set asks again; the gate's requests carry a per-call
  `approval` and save nothing. A pending request keeps its `approval` when an "always"
  reply re-evaluates the others. A person attaching an MCP skill to a prompt approves its
  load. The app's own auto-approve setting, when a person turns it on, answers these too.
- Tools: `skill` also takes `{server, uri}` for a skill an instruction names by URI, and
  returns upstream's `{directory, content}` (`9070bff`);
  `skill_file` (`packages/core/src/tool/plugin/skill-file.ts`) reads one file the manifest
  lists, from the skill's own server, verified, and only for a skill loaded in the session
  with the same file set (or attached by the person).
- Origin: `<available_skills>` gives each MCP skill an `<origin>` line; the app's skill lists
  (`settings/providers/extensions.tsx`, `settings/workspaces/project-extensions.tsx`) say
  which server a skill comes from and whether it asks before loading. MCP instructions show
  for a server that serves only skills, without the Code Mode tools hint.
- Upstream's in-memory skills (`69269e4`) are a different thing: plugin-registered skills
  whose path is a `skill://` URI, which the `read` tool serves. An MCP skill's registry path
  is `/mcp/{server}/{path}/SKILL.md`, so `read` answers "File not found" for it and
  `skill_file` stays the way to its files. The registry keeps upstream's `add(skill, files)`.
- Schema and client: `Skill.McpOrigin` and `Mcp.SkillsConfig` in `packages/schema`; the
  client and `packages/protocol/openapi.json` are regenerated (CI's `check:generated`).
- Tests: `packages/core/test/mcp-skills.test.ts` against a 2.4.0 `SkillsExtension` fixture
  (`test/fixture/mcp-skills.ts`) over `createMcpHandler`; "lists MCP skills with the
  server's pre-approval…" in `test/mcp.test.ts`; the `approval` cases in
  `test/permission.test.ts`; the skills-only server in `test/mcp-instructions.test.ts`.
- The Computer's `opencode.json` sets the pre-approval on its Hub server; at installation
  `e57e73a` it is `"skills": {"approved": ["skill://"]}` under `mcp.servers.hub`.
- On update: if upstream adds MCP Skills, compare and drop ours; rerun the tests above.

### Reopened MCP List-Changed Subscription (`f076e99`)

- `packages/core/src/mcp/client.ts` reopens the SDK's auto-opened `subscriptions/listen`
  subscription after any close but its own (a server restart or a proxy that drops the
  stream), backing off to every 30 s, then reloads the lists it covers.
- On a Computer, the sandbox proxy closes every L7 tunnel when a provider credential
  refresh publishes a new policy generation, so without this the Hub's list-changed
  notifications stopped after the first refresh.
- Upstream reopens only its own MCP Events streams (`EVENT_REOPEN` in `index.ts`); the
  SDK's list-changed subscription is still opened once.
- On update: if upstream or a newer SDK reopens the subscription itself, drop this and
  keep the test `reopens a list-changed subscription whose stream the transport dropped`
  in `packages/core/test/mcp.test.ts`.

### Hosted Browser Mount Behind A Trusted Proxy (`dfc5334`, `845de0e`, `0fca5e0`)

- `opencode serve --trusted-local-proxy --base-path <path>`: the authenticated proxy
  owns admission, and the browser app is served under a private mount path.
- Touches `packages/server/src/options.ts`, `auth.ts`, `process.ts`, `routes.ts` and
  `handlers/server.ts`, plus base-path handling in util (`base-path.ts`,
  `browser-storage.ts`), cli and app.
- Upstream fixed the server's Basic auth username to `opencode` and removed
  `OPENCODE_SERVER_USERNAME`; the auth config carries the password and the mount's
  `basePath`. With `--trusted-local-proxy` there is no password and the server requires no
  authentication.
- In the app, the mount reaches: the router base (`845de0e`), the titlebar's Back and
  Forward (`shell/titlebar/history.ts`, `0fca5e0`), the timeline's message anchors
  (`session/timeline/cursor.ts`, unresolved navigation), the request queue's route
  classification, mount-scoped browser storage (`runtime/persistence/storage.ts`, the theme,
  the language, notification claims and locks), plugin host paths
  (`runtime/plugin/host-apis.tsx`), uploads and pairing links.
- The Computer image command depends on these flags.
- On update: run `packages/server/test/process.test.ts`, `packages/util/test/base-path.test.ts`,
  `packages/app/test-browser/pwa-route.test.ts` and `schema-persistence.test.ts`,
  `packages/app/src/runtime/server/request-queue.test.ts`, and in `packages/cli`
  `test/trusted-local-proxy.test.ts` and `test/web-ui.test.ts`. Also confirm the `serve`
  flags in `packages/cli/src/commands/commands.ts` against the Computer image's `CMD`.

## Removed

Decision (2026-10-20): OpenCode does no version control. The agent uses the native
Lore CLI, and Lore owns history and undo.

### Undo, Redo And Message Revert UI

Removed:

- Web app:
  - the `/undo` and `/redo` commands (`app/src/session/commands/use-session-commands.tsx`);
  - the per-message revert actions in the message menu, "Undo" on the newest prompt and
    "Revert to here" on an older one (labels since upstream's message menu; they were
    "Rewind to here" at `a697f53`): `app/src/session/composer/timeline-actions.ts` offers
    no `revert` and `region.tsx` passes none;
  - in `app/src/session/revert.ts`, rewinding, its Undo toast, `undo`, `redo` and the
    withdraw-on-rewind of an undelivered prompt. The file keeps only upstream's `recall`,
    which puts a sent prompt back in the composer without rewinding the Session after a
    free-tier limit stops it. Upstream's revert state machine
    (`app/src/session/revert-machine.ts` and its test, `b6f3294`) had no other caller and
    is deleted.
- TUI:
  - the `session.undo` and `session.redo` commands, and the "N messages reverted …
    /redo to restore" banner (`tui/src/routes/session/index.tsx`);
  - the "Revert" option in `dialog-message.tsx`;
  - the `session.undo`/`session.redo` keybinds (`tui/src/config/keybind.ts`) and their
    v1 aliases `messages_undo`/`messages_redo` (`tui/src/config/v1/keybind.ts`).

Kept on purpose:

- The server revert API, including the composer committing an already-staged revert on
  submit.
- `session-ui`'s message component, which only shows revert actions when an action is
  supplied.
- `/fork`, the per-message "Fork from here" action, and desktop Edit → Undo (text
  editing).
- Withdrawing a prompt that has not been delivered yet: the pending prompt's own remove
  action in the app and the TUI's `queued_prompt.undo` (an inbox cancel), not history.
- i18n strings and upstream website docs.

Guard: the "revert" block in `app/e2e/regression/session-header.spec.ts` asserts that the
newest and an older user message's menus offer "Fork from here" but neither "Undo" nor
"Revert to here", and that there is no `/undo` or `/redo` suggestion; upstream's "hides
revert actions in a child session" case stays.

On update: `rg "revert\.(stage|clear)" packages/app packages/tui packages/session-ui`
must find no client callers. Any new caller is a new entry point to remove. At `5b84793`
it matches only the event names `session.revert.staged` and `session.revert.cleared`: the
event list in `app/src/shell/titlebar/sidebar-sessions.ts`, the handoff listener in
`app/src/session/handoff.ts` and a TUI test fixture.

### "Create Git Repository" In The Review Panel

Removed:

- `session-ui/src/v2/components/session-review-empty-no-git-v2.tsx` shows only "No
  tracked changes": no button, no git/undo pitch.
- `gui-plugins/src/review/model.ts` (it was `gui-extensions` at `a697f53`) no longer has
  `initializeGit`; upstream's `init-git-machine.ts` and its test had no other caller and
  are deleted.
- `parts.tsx` renders the empty state without props.

On update: `rg "vcs\.init|provider: \"git\"" packages/app packages/gui-plugins packages/tui`
must find no client callers. At `5b84793`, as before, it matches only
`app/e2e/regression/review.spec.ts`, an upstream e2e that still expects the removed
initialization request. Its Git initialization cases fail against the fork because
the button is gone; replacing them with a guard like the revert one is not done yet.

## Configuration Instead Of Code

These live in `computer/opencode.json` of `veoveo-template-installation` and
`veoveo-installation` (identical at installation `e57e73a`), not in this fork:

- `"plugins": ["-opencode.vcs.git", "-opencode.vcs.hg", ...]` removes the built-in VCS
  providers, using the native plugin remove directive.
- The same list removes `opencode.provider.ollama`, `opencode.provider.lmstudio` and
  `opencode.provider.vllm`, which otherwise probe loopback model servers every 30 s, and
  `opencode.provider.opencode`, which would offer OpenCode's free models.
- `"snapshots": false` turns off turn snapshots.
- `mcp.servers.hub.skills.approved` pre-approves the MCP skills of the Hub and the native
  servers; see "MCP Skills".
- `mcp.servers.hub` sets `"oauth": false` and a static `Authorization: Bearer
  {env:COMPUTER_HUB_REFERENCE}` header: OpenShell's proxy substitutes and refreshes the real
  Hub token, so OpenCode's MCP OAuth (including upstream's refresh-ahead and temporary-failure
  handling, `66071f9`, `2a9a3ed`, `94ee60d`, `4d49c73`, `6b8c796`) never runs for it: a
  server with `oauth: false` registers no integration and connects with no auth provider.

On update: confirm the IDs `opencode.vcs.git`/`opencode.vcs.hg` (`packages/core/src/plugin/vcs/`),
the four provider IDs (`packages/core/src/plugin/provider/`) and the `snapshots` key
(`packages/schema/src/config.ts`) still exist. A renamed ID silently stops matching.
Then decode the Computer's `opencode.json` with `Config.Info` and
`onExcessProperty: "error"` from `packages/schema`, so a renamed key fails instead of
being dropped.

## Git Paths Intentionally Left In Core

These stay dormant while no `.git` exists at or above the workspace:

- project discovery (`core/src/project.ts`);
- the `.git/HEAD` watcher (`core/src/filesystem/location-watcher.ts`);
- the git worktree strategy and the agent `worktree_*` tools;
- git-backed snapshots and the git reference cache;
- the "Is directory a git repo" environment line;
- the `/review` command template;
- git mentions in system prompts.

Revisit them if a Computer workspace can contain `.git`.

## Not Done (Decided)

- No Lore VCS provider, no `.lore` detection, no Lore-backed snapshots.
- If wanted later, follow the Mercurial pattern: marker detection in
  `core/src/project.ts` plus a provider plugin under `core/src/plugin/vcs/`.

## Update Log

### 2026-11-18: `a697f53` → `5b84793` (`v2.4.4`, branch `veoveo/sync-v2.4.4`)

The base is the release tag `v2.4.4` (1453 commits after `a697f53`), not `upstream/dev`. Replayed
16 of the 17 commits `21fec4a`…`e3dd1a1` as `13a0c27`…`d2dda17`, and added `561e7cf`, which adapts
upstream tests to the removed actions. Dropped: `ce26ae7` (SDK 2.4.0), since upstream updated the
MCP SDK to 2.4.0 itself (`5b6f8d1`). No other item was dropped: upstream has no Tasks, no MCP
Skills, no list-changed reopen and no trusted proxy or base path.

- MCP Tasks: adapted to upstream's own tool checking (`4228763`, no `ToolCheckingClient`), its
  per-request elicitation for pooled connections (`33d52e6`) and its unchecked output schemas
  (`10bc5cb`); the client patch is upstream's 2.4.0 patch plus the fork's hunks, rebuilt with
  `bun patch`. `mcp-tasks.test.ts`: 21 pass; the "bad-output" case now asserts the result is
  returned instead of failing the call.
- MCP Skills: moved onto upstream's split connection and pool (`4423f42`, `33d52e6`): skills are a
  connection catalog kind; the `listed` helper became `hasManifest` (upstream's `listed` is now the
  connection's tool map); the skill tool returns `{directory, content}`; tests use upstream's
  `McpClient.connect({...})` and tool test replacements.
- List-changed reopen: kept unchanged.
- Hosted mount: adapted to upstream's fixed `opencode` username (no `OPENCODE_SERVER_USERNAME`),
  `dispatch(password)`, the request-queue state machine's `classifyRequest`, the unified
  `localStorageView`, the titlebar history module, the timeline cursor (replacing
  `use-session-hash-scroll.ts`), the relocated plugin host APIs and the notification delivery
  lock. The service-worker persistence fixture was fixed to upstream's `ServerState` (it called a
  `serverState()` that does not exist, a `typecheck:e2e` error); a quota-eviction test now runs past
  upstream's eviction cooldown.
- Undo, redo and revert UI: kept removed, adapted to upstream's revert state machine and message
  menu ("Undo"/"Revert to here"); the app's revert machine and the TUI's `/undo` and Revert
  test cases (`test/session-media-refs.test.tsx`) are dropped with the entry points, and the
  app's timeline cache test tells a root view by its fork action.
- Create Git repository: kept removed in `gui-plugins`; upstream's `init-git-machine.ts` dropped.
- MCP OAuth refresh (`66071f9`, `2a9a3ed`, `94ee60d`, `4d49c73`, `6b8c796`): no effect on a Computer;
  its Hub server sets `oauth: false` with an OpenShell-substituted bearer reference, so no OAuth
  integration or auth provider exists for it.
- Configuration: plugin IDs (including `opencode.provider.opencode`) and `snapshots` present; the
  Computer's `opencode.json` (installation `e57e73a`) decodes strictly. `serve` flags match the
  Computer `CMD`.
- Platform API on the Computer's loopback: request shapes of `POST /api/session`,
  `POST /api/session/{id}/prompt`, `POST /api/experimental/session/{id}/wait`,
  `GET /api/session/{id}/message`, `GET /api/model`, `GET /api/model/default` and `GET /api/info`
  are unchanged. Responses gain fields: `Session.Info.time.busy`, assistant `time.firstToken`,
  model `capabilities.freeform` and `compatibility.mediaInput`; the four `Session.Message.Native_*`
  schemas become one `Session.Message.Native`.
- Checks on the Mac, Bun 1.4.4, at `561e7cf` against unmodified `5b84793`: `bun run check` and
  `bun run typecheck:tsc` pass on both; lint reports 560 warnings to the base's 495, the extra
  65 `anti-slop` spacing and assertion warnings all in carried hosted-mount files. Suites, fork/base
  pass: server 133/131, cli 412/407 (1 known each), util 156/155, ui 634/634, session-ui 617/617,
  gui-plugins 1132/1140, app unit 2730/2745, app browser 365/361, tui 1669/1677, core 7585/7552
  (4 known each), schema 95, protocol 14, client 262. The lower counts are the deleted
  revert-machine, init-git-machine and TUI undo/revert cases. One earlier full core run
  also failed `cross-spawn spawner > reports a duplex write failure to a later reader…`, which
  passed 3 of 3 runs alone on both trees and in the next full run.
- Item checks at `561e7cf`: `mcp-tasks.test.ts` 21, `mcp-skills.test.ts` 6, `mcp.test.ts` 116,
  `permission.test.ts` 126, `mcp-instructions.test.ts` 6, `session-skill.test.ts` 5,
  `tool-skill.test.ts` 2; server `process.test.ts` 5, util `base-path.test.ts` 1, app
  `pwa-route.test.ts` 8, `schema-persistence.test.ts` 12, `request-queue.test.ts` 15, cli
  `trusted-local-proxy.test.ts` and `web-ui.test.ts` 8: all pass. Guard e2e
  (`session-header.spec.ts` "revert"): 2 pass. `review.spec.ts`: 7 fail, 29 pass; 5 are the
  Git initialization cases, and the other 2 ("open file tab browses, searches, and tracks
  missing files", "restores review state and the side-panel tab per session") also fail on
  `5b84793` in the same setup (a cached Chromium headless shell 1228, since Playwright
  1.60.0 expects 1223).
- Packaging: the Computer image's OpenCode build (`bun install --frozen-lockfile`, then
  `bun run script/build.ts --single` in `packages/cli`) builds `cli-darwin-arm64` on the Mac in
  108 s with `--skip-install` (the cross-platform native install stalled on the Mac's network);
  the binary prints its version, and `serve --help` lists `--trusted-local-proxy`,
  `--hostname`, `--port` and `--base-path`. The Linux build is not run here.

### 2026-10-26: `63c1a27` → `a697f53` (branch `update-2026-10-26`)

Upstream `dev` had merged its 2.0 line and beta (436 first-parent commits). Replayed the 11
commits `46b2429`…`ea6f7c1`. `e7821a7` and `59ea8a0` and their reverts `ad5d2da` and
`35659fe` cancel out, so they were not replayed. No item was dropped: upstream has no
Tasks support, no list-changed reopen and no trusted proxy or base path.

- MCP Tasks: adapted. The SDK bump collapses to adding `ext-tasks`; the client patch is
  merged hunk by hunk with upstream's; `ToolCheckingClient` extends `TaskClient`; Task
  elicitation uses the connection's context. `mcp-tasks.test.ts`: 21 pass.
- List-changed reopen: kept, on upstream's per-server `timeout`. `mcp.test.ts` with
  `mcp-tasks.test.ts`: 96 pass.
- Hosted mount: adapted to upstream's username in the auth config, its relocated auth
  construction (`Option.fromNullishOr(password)`), `createServerTransport` and i18n
  imports. Server `process.test.ts` 5, util `base-path.test.ts` 1, app `pwa-route.test.ts`
  8, cli `trusted-local-proxy.test.ts` and `web-ui.test.ts` 8: all pass. `serve` flags
  are unchanged upstream (`--hostname`, `--port`, `--cors`, `--service`, `--stdio`).
- Undo, redo and revert UI: kept removed, adapted to upstream's rewind (`6a49548`):
  `revert.ts` keeps only `recall`, upstream's rewind e2e cases were dropped with it, the
  guard targets "Rewind to here". Guard e2e (`session-header.spec.ts` "revert"): 2 pass.
- Create Git repository: kept removed. Its guard grep matches only the e2e above.
- Configuration: plugin IDs and `snapshots` present; the Computer's `opencode.json`
  decodes strictly.
- Platform API on the Computer's loopback: request shapes of `POST /api/session`,
  `POST /api/session/{id}/prompt`, `POST /api/experimental/session/{id}/wait` and the
  `limit`, `order` and `cursor` of `GET /api/session/{id}/message` are unchanged.
  `GET /api/model` takes an optional `types` filter and lists only `chat` models without
  it; models gain `type`. In message bodies the opaque provider state becomes `native`
  (assistant and compaction `providerState`, text and reasoning part `state`, tool part
  `providerState` and `providerResultState`; a tool part's own `state` stays), compaction
  drops `recent` and `providerContext`, and errors gain `retryAfterMs`. The wait route's
  404 is only `SessionNotFoundError`.
- Checks: `bun run check` and `bun run typecheck:tsc` pass. Suites: server 107, cli 350
  (1 known), util 136, ui 315, session-ui 313, gui-extensions 244, app unit 898, app
  browser 235, tui 1553 (1 known), core 6903 (7 known).
