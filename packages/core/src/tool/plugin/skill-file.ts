export * as SkillFileTool from "./skill-file.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Option, Schema, Stream } from "effect"
import { Bus } from "../../bus.js"
import { Mcp } from "../../mcp/index.js"
import { McpSkill } from "../../mcp/skill.js"
import { Session } from "../../session.js"
import type { SessionSchema } from "../../session/schema.js"
import { Skill } from "../../skill.js"

export const name = "skill_file"

export const Input = Schema.Struct({
  skill: Skill.ID.annotate({ description: "The ID of a loaded MCP skill, as its <skill_content> names it" }),
  path: Schema.String.annotate({
    description: "The file's path relative to the skill's root, as <skill_files> lists it, such as references/forms.md",
  }),
})

export const Output = Schema.Struct({
  uri: Schema.String,
  output: Schema.String,
})

export const description = [
  "Read one file of a loaded skill that an MCP server serves, from that server, verified against the skill's manifest.",
  "",
  "Only skills loaded with the skill tool in this conversation, and only the files their <skill_files> list. Files of skills on this machine are read with the read tool instead.",
].join("\n")

const failure = (message: string, error?: unknown) => new ToolFailure({ message, error })

/** A loaded skill as its tool result records it: the file set it was approved and loaded with. */
const decodeLoaded = Schema.decodeUnknownOption(
  Schema.Struct({ server: Schema.String, uri: Schema.String, fingerprint: Schema.String }),
)

export const Plugin = {
  id: "opencode.tool.skill-file",
  effect: Effect.fn("SkillFileTool.Plugin")(function* (ctx: Context) {
    const skills = yield* Skill.Service
    const mcp = yield* Mcp.Service
    const sessions = yield* Session.Service
    const bus = yield* Bus.Service
    // Offered only while a connected server serves skills, so sessions without any carry no extra tool.
    const offered = { value: (yield* mcp.skills()).length > 0 }
    yield* bus.subscribe(Mcp.SkillsChanged).pipe(
      Stream.runForEach(() =>
        mcp.skills().pipe(
          Effect.map((listed) => listed.length > 0),
          Effect.flatMap((value) =>
            value === offered.value
              ? Effect.void
              : Effect.sync(() => (offered.value = value)).pipe(Effect.andThen(ctx.tool.reload())),
          ),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    // The MCP skills in this session's model history: those the skill tool loaded, with the file set they were
    // approved and loaded with, and those the person attached to a prompt or invoked.
    const loaded = (sessionID: SessionSchema.ID) =>
      sessions.context(sessionID).pipe(
        Effect.orElseSucceed(() => []),
        Effect.map((messages) =>
          messages.flatMap((message): Array<{ id: Skill.ID; server?: string; uri?: string; fingerprint?: string }> => {
            if (message.type === "user") return (message.skills ?? []).map((attached) => ({ id: attached.id }))
            if (message.type === "skill") return [{ id: message.skill }]
            if (message.type !== "assistant") return []
            return message.content.flatMap((part) => {
              if (part.type !== "tool" || part.name !== "skill" || part.state.status !== "completed") return []
              const value = decodeLoaded(part.state.metadata?.mcp)
              return Option.isSome(value)
                ? [{ id: McpSkill.id(value.value.server, value.value.uri), ...value.value }]
                : []
            })
          }),
        ),
      )

    yield* ctx.tool
      .transform((editor) => {
        if (!offered.value) return
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const history = yield* loaded(context.sessionID)
              // A skill loaded by its server and URI may be one its server does not list.
              const origin =
                (yield* skills.get(input.skill))?.origin ??
                history.flatMap((item) =>
                  item.id === input.skill && item.server !== undefined && item.uri !== undefined
                    ? [{ server: item.server, uri: item.uri }]
                    : [],
                )[0]
              if (!origin)
                return yield* failure(
                  `${input.skill} is not a skill an MCP server serves; read the files of a skill on this machine with the read tool`,
                )
              if (input.path.includes("://"))
                return yield* failure("Give the file's path relative to the skill's root, as <skill_files> lists it")
              const skill = yield* McpSkill.resolve(mcp, origin).pipe(
                Effect.mapError((error) => failure(`Unable to read skill ${input.skill}`, error)),
              )
              // Reading a file needs the approval its skill loaded with: the same skill, with the same files, or
              // the person's own attachment of it.
              const fingerprint = McpSkill.fingerprint(skill)
              if (
                !history.some((item) =>
                  item.fingerprint === undefined
                    ? item.id === input.skill
                    : item.server === skill.server && item.uri === skill.uri && item.fingerprint === fingerprint,
                )
              )
                return yield* failure(
                  `Load the skill ${input.skill} with the skill tool before reading its files; a skill whose files changed since it loaded loads again`,
                )
              const file = yield* mcp
                .readSkill({ skill, path: input.path })
                .pipe(
                  Effect.mapError((error) => failure(`Unable to read ${input.path} of skill ${input.skill}`, error)),
                )
              const text =
                file.text ??
                `${input.path} is a ${file.mimeType ?? "binary"} file of ${file.bytes.byteLength} bytes, which is not shown as text.`
              return {
                output: { uri: file.uri, output: text },
                content: text,
                metadata: { uri: file.uri, ...McpSkill.metadata(skill) },
              }
            }),
        })
      })
      .pipe(Effect.orDie)
  }),
}
