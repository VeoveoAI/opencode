# OpenCode maintained fork

The base is official `v2.7.0`, commit `0bca64a044e2313bc4120aabb9b7eef995dcee1c`. The
prior maintained fork was `b82ed84826` on `v2.4.4`. Updates replay the carried behavior
on the released upstream source, reviewing each overlap against its current native
implementation. The replay branch is `replay-270`. The maintained branch is
`main`. Its 2.7.0 integration also carries the paging fix from `1c702d58e1`.

Verify the installed Computer image separately from the source revision and the built
package.

## Modern MCP Tasks

`packages/core/src/mcp/{client,task-client}.ts` uses the published
`@modelcontextprotocol/ext-tasks` client, with the connected client's negotiated
capabilities and the actual listed tool declaration. It preserves ordinary calls,
Mcp-Param headers and per-call elicitation. It subscribes to actual native Task updates
and settles the Task once. Only interruption or the bounded execution wall cancels
remote work. Closing an HTTP subscription closes its transport without sending a
cancellation notification. Output follows the native SDK's unchecked call-result
behavior rather than adding a second output validator.

The existing SDK 2.4 client patch retains upstream fixes and adds native Task
listen/acknowledgment and close behavior. MCP 2.4 is already upstream's dependency. Only
the published ext-tasks 0.2.2 package is added. Upstream owns reconnect and relisting. A
dropped list-change subscription reopens with the upstream bounded/jittered reconnect
schedule and refreshes the lists that may have changed during the gap.

## MCP discovery after a change

The serving MCP owns its inventory. A list change or a reopened subscription invalidates
the corresponding catalog. A tool change also invalidates the declarations used for Task
dispatch and parameter headers. A reply started before the change cannot repopulate
either copy. Refreshes use the existing connection, list requests, bounded retries and
catalog events.

A connection's first successful tool list governs dispatch immediately,
including when it is empty. A reconnect can replace a populated list
before any notification. Check that a pending call for an omitted tool
sends no request even if the endpoint would still accept it. A later
listing can make that tool callable again.

Each notification invalidates the listed declarations immediately. While a
refresh waits for its connection lock, further changes to that same list
share the queued read. Once it starts, another change requires one fresh
read and invalidates the outstanding reply. This applies to configured and
attached connections. Keep separate lists and connections independent and
preserve the existing subscription and reconnect schedule.

Hold a list request open across several changes. Check that the stale reply
cannot restore dispatch and a single follow-up reads the replacement. Repeat
with tool and resource changes together, including withdrawal and recovery.

If a changed list cannot be read, withdraw that list and announce the change. Other
connections remain usable. A later successful list can restore entries, including a tool
with the same name and a different schema. The same rule applies when an idle attached
client takes over. Ordinary transport resilience stays separate from an explicit
inventory change.

Treat a final HTTP 401 as a credential refusal even for a connection
using a configured header with OAuth disabled. Apply this to connection
setup, requests and background discovery. When a connection enters
`needs_auth`, withdraw its tools, instructions and skills from every
holder and remove the saved inventory for that credential.
A cached skill body has a verified digest but needs a current
listing or confirmation. An offline restart after refusal cannot restore
that inventory. A successful sign-in can publish it again. Preserve other
connections and the existing handling of individual tool scope refusals.

Exercise a changed list that fails, a subsequent recovery with new declarations and a
delayed response overtaken by withdrawal. Check the model's inventory and call dispatch
separately. No model generation is needed for these checks.

### Coverage across pages

The SDK walks opaque cursors, verifies skill entries and checks tool header
declarations. Its maintained patch lets one request observe result metadata
on each page before aggregation. A repeated cursor fails the list. An empty
page with another cursor continues the same request.

OpenCode uses Hub discovery metadata to keep a per-connection indication
of incomplete coverage for each list. Only the current refresh can change
that indication. Provide a fixed notice to the model independently of the
server's optional instructions and never copy provider text into the notice.
A partially available list keeps its usable entries. A complete refresh
clears the notice for that list. A failed refresh cannot prove completion.

When several Locations share an HTTP connection, each reads coverage
from that connection when assembling model instructions. A Location's
elicitation handler belongs to that Location. Binding it must preserve
the live coverage of the underlying connection. Check both Locations
after a partial list and after a complete list on the same connection.

The resource catalog and the model's listing tool include `incomplete: true`
when a requested resource or template list is partial, unavailable or
superseded. Omit it for complete results, including empty catalogs. Keep
usable entries and the server key needed for each read. A missing optional
template method contributes an empty list. Excluded and disabled connections
contribute nothing. Keep coverage specific to the request and omit diagnostic
details. Never substitute a previous catalog or infer coverage from counts.

Exercise a later page with missing providers, an empty intermediate page,
withdrawal on a cursor loop and recovery on a complete refresh. Check the
model's instructions alongside the tools it can invoke.

## Native verified skills and explicit source policy

Upstream owns MCP Skills confirmation, source-qualified names, exact file size/digest
verification, on-demand reads, safe paths and digest-scoped cache. The fork does not
provide another registry, verifier, `skill_file` tool or executable loader. Native
`skill` and virtual `read` tools retain their source in normal tool-result metadata.
Native source framing remains in instructions.

Native MCP skills are enabled by default. The Computer configuration keeps its earlier
opt-in during the release transition. Server approval uses the original configured
source. An attached client with the same name needs its own approval.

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
for that configured server. The installed `skill://` prefix approves that server only.
Another server serving the same URI remains unapproved. Tools need a person's approval
to read content from unapproved sources, including virtual files. A saved approval is
exact-version-bound. Configured denies and managed policy remain authoritative, and
unattended work cannot approve an unknown source through an allow-all rule.

While an unapproved skill remains in model-visible session history, each shell, Code
Mode execute or subagent call asks for its own approval. An installation's preapproval
suppresses this additional gate. Ordinary tool permissions still apply. Completion
metadata retains the source decision across restart and relisting, including
already-delivered `skill_file` results from previous sessions. That history evidence
does not register an old tool or bypass native file verification. Compacted-away content
is inactive.

A person's explicit selection of a skill in a prompt or slash command authorizes that
load. Record the source at selection so later withdrawal, replacement or reconnection
cannot silently remove the per-command gate. Check a newly attached copy and a return to
the configured source with identical bytes. For tool calls, a changed source or version
while approval is open requires a fresh request.

## Authenticated hosted mounts

The native foreground server has an explicit loopback-only trusted-proxy mode. Its outer
authenticated gateway owns admission. Password/service registration cannot be combined
with that mode, and non-loopback listeners refuse it. Ordinary password/service mode
remains unchanged. No OAuth provider is added for the installation's existing opaque
provider reference.

The host supplies the validated public base to Rune Web before any assets load. Pairing
redirects and requests retain the external mount. The hosted app keeps its browser state
separate per mount and does not register an offline service worker. Only an online
request through the gateway can start the hosted app. The ordinary Web app keeps its
native pairing and caching. Check two separate mounts and a refused navigation with an
already warm browser.

## History and local provider surface

Rune Web and the shipped TypeScript TUI omit session rewind, undo, redo and Git-init
controls. Key names remain readable for existing settings, without a session command to
invoke. The separate experimental `opencode-native` Rust terminal is outside the
Computer package and retains its upstream commands. Lore owns repository history.
Session forking, editor undo, message recall, queued input withdrawal and the native
unanswered-prompt withdrawal remain available. Server history APIs are not removed or
redefined. Upstream internal revert helpers may remain for the latter native operation.
They do not expose an Undo command.

The installation disables unprovided local providers and VCS plugins through the native
plugin-removal configuration. On a trusted proxy the model and provider endpoints wait
for native plugin activation before answering. The default upstream snapshot can include
providers before installation policy has loaded. Check that the initial catalog contains
the configured model and excludes disabled providers, and that ordinary clients still
see upstream's incremental startup snapshots.

## Qualification and update procedure

Keep the official tag, source patch, full tree/modes, lock identity and generated client
outputs in the release handoff. Use the repository-pinned Bun 1.4.4 and a frozen
install. Regenerate the client through `packages/client` after public schema changes.
Run native package checks and the targeted Task, source policy, permissions, reconnect,
hosted routing and removed-control fixtures before the Computer's authenticated
application checks. Keep failed inputs and their logs. Do not infer successful
media/model behavior from fixtures.

The 2.7.0 replay uses the upstream Rune Web bundle and its current Web authentication
flow. Build the browser bundle from packages/desktop before packaging the CLI. Check a
failed tools/list after a notification on the 2026-07-28 HTTP transport, with a second
server still usable. Verify that dispatch sends nothing to the changed server, then
restore its tool under a different schema and check both inventory and dispatch again.
