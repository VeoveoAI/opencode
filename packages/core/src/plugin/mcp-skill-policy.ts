export * as McpSkillPolicyPlugin from "./mcp-skill-policy.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Predicate, Schema } from "effect"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import type { SessionMessage } from "../session/message.js"
import { Skill } from "../skill.js"

const gated = new Set(["shell", "execute", "subagent"])
const loaders = new Set(["skill", "read", "skill_file"])
const decodeLoaded = Schema.decodeUnknownOption(
  Schema.Struct({ server: Schema.String, uri: Schema.String, approved: Schema.Boolean }),
)

/** Native verified skills own loading; unapproved content in model history requires a fresh execution decision. */
export const Plugin = define({
  id: "opencode.mcp.skill.policy",
  effect: Effect.fn(function* (ctx) {
    const skills = yield* Skill.Service
    const sessions = yield* Session.Service
    const permission = yield* Permission.Service
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        if (!gated.has(event.tool)) return
        const messages = yield* sessions
          .context(event.sessionID)
          .pipe(
            Effect.mapError((error) => new ToolFailure({ message: "Unable to inspect active skill context", error })),
          )
        const origins = new Map(
          yield* Effect.forEach(yield* skills.list(), (skill) =>
            skills.origin(skill.id).pipe(Effect.map((origin) => [skill.id, origin] as const)),
          ),
        )
        const skill = messages.flatMap((message) => unapproved(message, origins)).at(-1)
        if (!skill) return
        const input = Predicate.isObject(event.input) ? event.input : undefined
        const value = input?.[event.tool === "shell" ? "command" : event.tool === "execute" ? "code" : "prompt"]
        yield* permission
          .assert({
            action: event.tool,
            resources: [typeof value === "string" ? value : event.tool],
            approval: `mcp-skill:${skill.server}:${skill.uri}:${event.id}`,
            metadata: { skill: { server: skill.server, uri: skill.uri } },
            sessionID: event.sessionID,
            agent: event.agent,
            source: { type: "tool", messageID: event.messageID, id: event.id },
          })
          .pipe(
            Effect.catchTags({
              "Permission.BlockedError": (error) => Effect.fail(new ToolFailure({ message: error.message, error })),
              "Permission.CorrectedError": (error) => Effect.fail(new ToolFailure({ message: error.message, error })),
              "Session.NotFoundError": (error) => Effect.fail(new ToolFailure({ message: "Session not found", error })),
            }),
          )
      }),
    )
  }),
})

/** Tool metadata preserves the source decision across restart, relisting and removal; compacted history is inactive. */
export function unapproved(message: SessionMessage.Info, origins: ReadonlyMap<string, Skill.Origin | undefined>) {
  const registered = (id: string) => {
    const origin = origins.get(id)
    return origin && !origin.approved ? [{ server: origin.server, uri: origin.uri ?? id }] : []
  }
  // Direct selections are also materialized into history. Preserve their original
  // decision after an attachment goes away or the same ID names a different source.
  if ((message.type === "user" || message.type === "skill") && Array.isArray(message.metadata?.mcpSkills)) {
    const recorded = message.metadata.mcpSkills.flatMap((item) => {
      const source = decodeLoaded(item)
      return Option.isSome(source) && !source.value.approved
        ? [{ server: source.value.server, uri: source.value.uri }]
        : []
    })
    if (recorded.length) return recorded
  }
  if (message.type === "user") return (message.skills ?? []).flatMap((attached) => registered(attached.id))
  if (message.type === "skill") return registered(message.skill)
  if (message.type !== "assistant") return []
  return message.content.flatMap((part) => {
    if (part.type !== "tool" || !loaders.has(part.name) || part.state.status !== "completed") return []
    const loaded = decodeLoaded(part.state.metadata?.mcp)
    return Option.isSome(loaded) && !loaded.value.approved
      ? [{ server: loaded.value.server, uri: loaded.value.uri }]
      : []
  })
}
