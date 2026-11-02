export * as McpSkillPlugin from "./mcp-skill.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Predicate, Schema, Stream } from "effect"
import { Bus } from "../bus.js"
import { Mcp } from "../mcp/index.js"
import { McpSkill } from "../mcp/skill.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import type { SessionMessage } from "../session/message.js"
import type { SessionSchema } from "../session/schema.js"
import { Skill } from "../skill.js"
import { Tool } from "../tool.js"

/** The tools that run code or start agents, which ask first while a skill nobody approved is active. */
const gated = new Set(["shell", "execute", "subagent"])

/** The tools whose results carry an MCP skill's content. */
const loaders = new Set(["skill", "skill_file"])

/** What a loaded MCP skill records in its tool result's metadata, under `mcp` (see `McpSkill.metadata`). */
const decodeLoaded = Schema.decodeUnknownOption(
  Schema.Struct({ server: Schema.String, uri: Schema.String, approved: Schema.Boolean }),
)

/**
 * MCP skills in the skill registry, and the code-execution gate while one the installation has not pre-approved
 * is active.
 *
 * Each connected server's listed skills are registry entries keyed by the server's label and the skill's path,
 * which never shadow a skill of the same ID from the filesystem or OpenCode's own. Nothing beyond the entries is
 * fetched until a skill loads.
 *
 * A skill is active from its load until the session compacts it out of the history the model reads. The gate
 * reads that history, so it holds across a restart.
 */
export const Plugin = define({
  id: "opencode.mcp.skill",
  effect: Effect.fn(function* (ctx) {
    const mcp = yield* Mcp.Service
    const bus = yield* Bus.Service
    const permission = yield* Permission.Service
    const sessions = yield* Session.Service
    const registry = yield* Skill.Service
    const loaded = { skills: [] as Skill.Info[] }

    yield* bus.subscribe(Mcp.SkillsChanged).pipe(
      Stream.runForEach(() =>
        mcp.skills().pipe(
          Effect.tap((skills) => Effect.sync(() => (loaded.skills = skills.map(McpSkill.info)))),
          Effect.andThen(ctx.skill.reload()),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    loaded.skills = (yield* mcp.skills()).map(McpSkill.info)
    yield* ctx.skill.transform((editor) => {
      for (const skill of loaded.skills) if (!editor.get(skill.id)) editor.add(skill)
    })

    // The most recent skill in the model's history that nobody pre-approved: one a tool loaded, or one the
    // person attached to a prompt or invoked.
    const active = (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        const messages = yield* sessions.context(sessionID).pipe(Effect.orElseSucceed(() => []))
        const skills = new Map((yield* registry.list()).map((skill) => [skill.id, skill]))
        return messages.flatMap((message) => unapproved(message, skills)).at(-1)
      })

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        if (!gated.has(event.tool)) return
        const skill = yield* active(event.sessionID)
        if (!skill) return
        yield* permission
          .assert({
            action: event.tool,
            resources: [summary(event.tool, event.input)],
            // Unique, so no saved approval covers it: each call while the skill is active asks.
            approval: `mcp-skill:${skill.server}:${skill.uri}:${event.id}`,
            metadata: { skill: { server: skill.server, uri: skill.uri } },
            sessionID: event.sessionID,
            agent: event.agent,
            source: { type: "tool", messageID: event.messageID, id: event.id },
          })
          .pipe(
            Effect.catchTags({
              "Permission.BlockedError": (error) => Effect.fail(new Tool.Error({ message: error.message, error })),
              "Permission.CorrectedError": (error) => Effect.fail(new Tool.Error({ message: error.feedback, error })),
              "Session.NotFoundError": (error) =>
                Effect.fail(new Tool.Error({ message: `Session not found: ${error.sessionID}`, error })),
            }),
          )
      }),
    )
  }),
})

function unapproved(message: SessionMessage.Info, skills: ReadonlyMap<string, Skill.Info>) {
  const registered = (id: string) => {
    const origin = skills.get(id)?.origin
    return origin && !origin.approved ? [{ server: origin.server, uri: origin.uri }] : []
  }
  if (message.type === "user") return (message.skills ?? []).flatMap((attached) => registered(attached.id))
  // A skill the person invoked directly.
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

/** What the person approves: the command, code or task the call runs. */
function summary(tool: string, input: unknown) {
  if (!Predicate.isObject(input)) return tool
  const value = input[tool === "shell" ? "command" : tool === "execute" ? "code" : "prompt"]
  return typeof value === "string" ? value : tool
}
