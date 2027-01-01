# OpenCode maintained fork

The base is official `v2.4.4`, commit
`5b84793faccfc258d866080ae3d9bdc3586c6ae9`. The prior maintained fork was
`7d839dc296` on `v2.3.2`. Updates replay the carried behavior on the released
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
only the published ext-tasks 0.2.2 package is added. A dropped list-change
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

Exercise a later page with missing providers, an empty intermediate page,
withdrawal on a cursor loop and recovery on a complete refresh. Check the
model's instructions alongside the tools it can invoke.

## Native verified skills and explicit source policy

Upstream owns MCP Skills confirmation, source-qualified names, exact file
size/digest verification, on-demand reads, safe paths and digest-scoped cache.
The fork does not provide another registry, verifier, `skill_file` tool or
executable loader. Native `skill` and virtual `read` tools retain their source
in normal tool-result metadata. Native source framing remains in instructions.

The Computer installation opts into upstream `experimental.mcp_skills`; the
upstream release default is unchanged. The existing configuration shape remains:

```json
{
  "experimental": { "mcp_skills": true },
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

The host injects a validated external base and online-only cache policy into the
original built HTML. App assets are relocatable, and upstream's base-aware router
keeps domain routes mount-independent. Pairing redirects, cookie paths, assets,
titlebar navigation, upload/API paths and per-mount UI storage retain the external
mount. Native file-upload and request-budget implementations are reused where
2.4.4 already supports them. Online-only hosted pages do not register a service
worker that could bypass their gateway on later navigation.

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

The 2.4.4 replay retires the old fork skill registry/cache/file tool and the
old router trailing-slash workaround, since upstream owns those mechanisms.
No tool schemas, recorded Task handles or source identities are fabricated.
