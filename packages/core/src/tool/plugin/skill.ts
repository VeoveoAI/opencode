export * as SkillTool from "./skill.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { Skill } from "../../skill.js"
import { Permission } from "../../permission.js"
import { Mcp } from "../../mcp/index.js"
import { McpSkill } from "../../mcp/skill.js"

export const name = "skill"

export const Input = Schema.Struct({
  id: Skill.ID.annotate({
    description: "The ID of an available skill or a skill explicitly referenced by the user",
  }).pipe(Schema.optionalKey),
  server: Schema.String.annotate({
    description:
      "With `uri`, instead of `id`: the MCP server whose instructions name a skill by its URI, as the server is named in <mcp_instructions>",
  }).pipe(Schema.optionalKey),
  uri: Schema.String.annotate({
    description:
      "With `server`: the skill's SKILL.md URI as the instructions name it, such as skill://console/watch/SKILL.md",
  }).pipe(Schema.optionalKey),
})

export const Output = Schema.Struct({
  name: Skill.Name,
  directory: Schema.String,
  output: Schema.String,
})
export const description = [
  "Load a specialized skill's instructions and resources into the current conversation when the task at hand matches its description.",
  "",
  "The skill ID must match an available skill or a skill explicitly referenced by the user. A skill an MCP server's instructions name by its URI loads by that server and URI instead.",
].join("\n")

export const toModelOutput = Skill.toModelOutput

const unableToLoad = (name: string, error?: unknown) =>
  new ToolFailure({ message: `Unable to load skill ${name}`, error })

export const Plugin = {
  id: "opencode.tool.skill",
  effect: Effect.fn("SkillTool.Plugin")(function* (ctx: Context) {
    const fs = yield* FSUtil.Service
    const skills = yield* Skill.Service
    const permission = yield* Permission.Service
    const mcp = yield* Mcp.Service
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const label = input.id ?? input.uri ?? "without an ID"
              const source = { type: "tool" as const, messageID: context.messageID, id: context.id }
              // A skill an MCP server serves, named by the server and its URI or by its registry entry's origin.
              const origin =
                input.server !== undefined && input.uri !== undefined
                  ? { server: input.server, uri: input.uri }
                  : input.id === undefined
                    ? undefined
                    : (yield* skills.get(input.id))?.origin
              if (origin) {
                return yield* Effect.gen(function* () {
                  const skill = yield* McpSkill.resolve(mcp, origin)
                  yield* McpSkill.approve(permission, {
                    skill,
                    sessionID: context.sessionID,
                    agent: context.agent,
                    source,
                  })
                  const prepared = yield* McpSkill.prepare(mcp, skill)
                  return {
                    output: { name: Skill.Name.make(skill.frontmatter.name), ...prepared },
                    metadata: McpSkill.metadata(skill),
                  }
                }).pipe(Effect.mapError((error) => unableToLoad(label, error)))
              }
              const skill = input.id === undefined ? undefined : yield* skills.get(input.id)
              if (!skill) return yield* unableToLoad(label)
              return yield* Effect.gen(function* () {
                yield* permission.assert({
                  action: name,
                  resources: [skill.id],
                  save: [skill.id],
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source,
                })
                return { output: { name: skill.name, ...(yield* Skill.prepare(fs, skill)) }, metadata: {} }
              }).pipe(Effect.mapError((error) => unableToLoad(label, error)))
            }).pipe(
              Effect.map((result) => ({
                output: result.output,
                content: result.output.output,
                metadata: { name: result.output.name, directory: result.output.directory, ...result.metadata },
              })),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
