# OpenCode maintained fork

The base is official `v2.7.0`, commit
`0bca64a044e2313bc4120aabb9b7eef995dcee1c`. The prior maintained fork was
`b82ed84826` on `v2.4.4`. Updates replay the carried behavior on the released
upstream source, reviewing each overlap against its current native implementation.
The maintained branch is `main`; upstream `dev` is not the release input.

This source preparation does not establish a deployed Computer version. Build,
package and authenticated application qualification are separate release evidence.

## Modern MCP Tasks

`packages/core/src/mcp/{client,task-client}.ts` uses the published
`@modelcontextprotocol/ext-tasks` client, with the connected client's negotiated
capabilities and the actual listed tool declaration. It preserves ordinary calls,
Mcp-Param headers and per-call elicitation. It subscribes to actual native Task
updates and settles the Task once. Only interruption or the bounded execution
wall cancels remote work; closing an HTTP subscription closes its transport
without sending a cancellation notification. Output follows the native SDK's
unchecked call-result behavior rather than adding a second output validator.

The existing SDK 2.4 client patch retains upstream fixes and adds native Task
listen/acknowledgment and close behavior. MCP 2.4 is already upstream's dependency;
only the published ext-tasks 0.2.2 package is added. Upstream owns reconnect and relisting. A dropped list-change
subscription reopens with the upstream bounded/jittered reconnect schedule and
refreshes the lists that may have changed during the gap.

## MCP discovery after a change

The serving MCP owns its inventory. A list change or a reopened subscription
invalidates the corresponding catalog. A tool change also invalidates the
declarations used for Task dispatch and parameter headers. A reply started
before the change cannot repopulate either copy. Refreshes use the existing
connection, list requests, bounded retries and catalog events.

If a changed list cannot be read, withdraw that list and announce the
change. Other connections remain usable. A later successful list can restore
entries, including a tool with the same name and a different schema. The
same rule applies when an idle attached client takes over. Ordinary transport
resilience stays separate from an explicit inventory change.

Exercise a changed list that fails, a subsequent recovery with new declarations
and a delayed response overtaken by withdrawal. Check the model's inventory
and call dispatch separately. No model generation is needed for these checks.

## Native verified skills and explicit source policy

Upstream owns MCP Skills confirmation, source-qualified names, exact file
size/digest verification, on-demand reads, safe paths and digest-scoped cache.
The fork does not provide another registry, verifier, `skill_file` tool or
executable loader. Native `skill` and virtual `read` tools retain their source
in normal tool-result metadata. Native source framing remains in instructions.

Native MCP skills are enabled by default. The Computer configuration keeps
its earlier opt-in during the release transition. Server approval uses the
original configured source, never an attached client of the same name:

```json
{
  "mcp": {
    "servers": {
      "team": {
        "type": "remote",
        "url": "https://example.com/mcp",
        "skills": { "approved": ["skill://team/review/SKILL.md"] }
      }
    }
  }
}
```

Approval is an explicit list of original SKILL.md URIs or trailing-slash URI prefixes
for that configured server. The installed `skill://` prefix approves that server
only; another server serving the same URI remains unapproved.
Unapproved sources require a person's approval before content is read, including
through the native virtual file tool. A saved approval is exact-version-bound.
Configured denies and managed policy remain authoritative, and unattended work
cannot approve an unknown source through an allow-all rule.

While an unapproved skill remains in model-visible session history, each shell,
Code Mode execute or subagent call asks for its own approval. An installation's
preapproval suppresses this additional gate; ordinary tool permissions still
apply. Completion metadata retains the source decision across restart and
relisting, including already-delivered `skill_file` results from previous sessions.
That history evidence does not register an old tool or bypass native file verification. Compacted-away content is inactive. User-invoked/attached skills use
the native source registration and preserve the per-command gate.

## Authenticated hosted mounts

The native foreground server has an explicit loopback-only trusted-proxy mode.
Its outer authenticated gateway owns admission. Password/service registration
cannot be combined with that mode, and non-loopback listeners refuse it. Ordinary
password/service mode remains unchanged; no OAuth provider is added for the
installation's existing opaque provider reference.

The host supplies the validated public base to Rune Web before any assets
load. Pairing redirects and requests retain the external mount. The hosted
app keeps its browser state separate per mount and does not register an
offline service worker. Only an online request through the gateway can start
the hosted app. The ordinary Web app keeps its native pairing and caching.
Check two separate mounts and a refused navigation with an already warm browser.

## History and local provider surface

The hosted client omits history rewind/undo/redo and Git-init controls. Lore owns
repository history. Session forking, editor undo, message recall, queued input
withdrawal and the native unanswered-prompt withdrawal remain available. Server
history APIs are not removed or redefined. Upstream internal revert helpers may
remain for the latter native operation; they do not expose an Undo command.

The installation disables unprovided local providers and VCS plugins through the
native plugin-removal configuration. This fork adds no alternate provider store
or global removal policy. Existing console/hosted providers remain native.

## Qualification and update procedure

Keep the official tag, source patch, full tree/modes, lock identity and generated
client outputs in the release handoff. Use the repository-pinned Bun 1.4.4 and a
frozen install. Regenerate the client through `packages/client` after public
schema changes. Run native package checks and the targeted Task, source policy,
permissions, reconnect, hosted routing and removed-control fixtures before the
Computer's authenticated application checks. Keep failed inputs and their logs;
do not infer successful media/model behavior from fixtures.

The 2.7.0 replay uses the upstream Rune Web bundle and its current Web
authentication flow. Build the browser bundle from packages/desktop before
packaging the CLI. Check a failed tools/list after a notification on the
2026-07-28 HTTP transport, with a second server still usable. Verify that
dispatch sends nothing to the changed server, then restore its tool under
a different schema and check both inventory and dispatch again.
