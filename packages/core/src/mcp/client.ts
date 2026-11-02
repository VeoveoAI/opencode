export * as McpClient from "./client.js"

import path from "node:path"
import { pathToFileURL } from "node:url"
import {
  specTypeSchemas,
  MissingRequiredClientCapabilityError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  UnsupportedProtocolVersionError,
  isJSONRPCResultResponse,
  type CallToolResult as SdkCallToolResult,
  type ElicitRequestFormParams,
  type ElicitRequestParams,
  type ElicitRequestURLParams,
  type ElicitResult,
  type GetPromptResult,
  type Implementation,
  type McpSubscription,
  type OAuthClientProvider,
  type Prompt,
  type ReadResourceResult,
  type Resource,
  type ResourceTemplateType,
  type Tool,
  type Transport,
  type VersionNegotiationOptions,
  type StandardSchemaV1Sync,
} from "@modelcontextprotocol/client"
import { Cause, Clock, Duration, Effect, Exit, Schedule, Schema } from "effect"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import type { Session } from "@opencode/schema/session"
import { McpStdio } from "./stdio.js"
import { TaskClient } from "./task-client.js"
import { DefaultJsonSchemaValidator } from "@modelcontextprotocol/client/_shims"
import {
  DispatchError,
  createApplicationInputHandler,
  createTaskSessionFromClient,
  resultFromTaskOutcome,
  toolDeclarationFromMcpTool,
  type ToolExecution,
} from "@modelcontextprotocol/ext-tasks/client"
import { hasTaskServerCapabilityV2 } from "@modelcontextprotocol/ext-tasks/core/v2"
import { SkillsClient, type Skill, type SkillFile } from "@modelcontextprotocol/client/ext/skills"
import { toJsonValue } from "@modelcontextprotocol/ext-tasks/core"

const DEFAULT_STARTUP_TIMEOUT = 30_000
const DEFAULT_CATALOG_TIMEOUT = 30_000
const DEFAULT_EXECUTION_TIMEOUT = 12 * 60 * 60 * 1_000 // 12 hours
const ATTACHED_EXECUTION_TIMEOUT = 10 * 60 * 1_000 // 10 minutes
const TERMINATE_TIMEOUT = 1_000
const toError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))

// HTTP statuses and network error codes live on error properties and are lost once flattened to a message.
const describe = (error: unknown) => {
  if (!(error instanceof Error)) return String(error)
  const detail =
    error instanceof SdkHttpError
      ? `HTTP ${error.status}`
      : !(error instanceof SdkError) && "code" in error && typeof error.code === "string"
        ? error.code
        : undefined
  return detail && !error.message.includes(detail) ? `${error.message} (${detail})` : error.message
}

// Overloaded or restarting servers and dropped connections usually recover within a second.
// Fetch reports network failures as a TypeError carrying a system error code.
// 501 means the server will never support the request.
const isTransient = (error: unknown) =>
  error instanceof SdkHttpError
    ? error.status === 408 || error.status === 429 || (error.status >= 500 && error.status !== 501)
    : error instanceof TypeError && "code" in error

export type { GetPromptResult, Prompt, ReadResourceResult, Resource, SkillFile, Tool }
/**
 * A skill entry with its full manifest. Hosts refuse `"dynamic"` skills, whose files are not listed. The SDK
 * already refuses an entry that names a file outside the skill's directory.
 */
export type ListedSkill = Skill & { readonly resources: Exclude<Skill["resources"], "dynamic"> }
export type ResourceTemplate = ResourceTemplateType

// The era codec is protected; it checks a tools/list result against the exact schema the SDK applies
// for the negotiated protocol era, so a tool is skipped only when the SDK itself would reject it.
class ToolCheckingClient extends TaskClient {
  checkToolsList(result: unknown) {
    return this._wireCodec().validateResult("tools/list", result)
  }
}

export class NeedsAuthError extends Schema.TaggedError<NeedsAuthError>()("MCP.NeedsAuthError", {
  server: Schema.String,
  message: Schema.String,
}) {}

export class ConnectError extends Schema.TaggedError<ConnectError>()("MCP.ConnectError", {
  server: Schema.String,
  message: Schema.String,
}) {}

/** A legacy Streamable HTTP server no longer recognizes this connection's session; the lifecycle reconnects. */
export class SessionExpiredError extends Schema.TaggedError<SessionExpiredError>()("MCP.SessionExpiredError", {
  server: Schema.String,
}) {
  override get message() {
    return `MCP server session expired: ${this.server}`
  }
}

export type CallToolContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "media"; readonly data: string; readonly mimeType: string; readonly uri?: string }

export interface CallToolResult {
  readonly isError: boolean
  readonly structured?: unknown
  readonly content: ReadonlyArray<CallToolContent>
}

export type ElicitationFormParams = ElicitRequestFormParams
export type ElicitationParams = ElicitRequestParams
export type ElicitationResult = ElicitResult

export interface ElicitationHandler {
  readonly create: (input: {
    readonly server: string
    readonly params: ElicitationParams
    readonly signal: AbortSignal
  }) => Effect.Effect<ElicitationResult, Error>
  /**
   * Legacy era only: the server announces that a URL-mode elicitation finished out of band. Removed in
   * 2026-07-28, where the client learns the outcome by retrying, but legacy servers still send it and
   * it lets the form settle without the user re-running the tool.
   */
  readonly complete: (input: {
    readonly server: string
    readonly elicitationID: ElicitRequestURLParams["elicitationId"]
  }) => Effect.Effect<void>
}

/**
 * A server's MCP Skills (SEP-2640), through the SDK's `SkillsClient`, which verifies every file it reads
 * against the skill's entry: listed, its size and digest, and for `SKILL.md` the frontmatter.
 */
export interface Skills {
  /** Every skill the server lists, without `"dynamic"` ones, which hosts refuse. */
  readonly list: () => Effect.Effect<ListedSkill[], Error>
  /** The skill whose `SKILL.md` is at `uri`, listed or not. */
  readonly get: (uri: string) => Effect.Effect<ListedSkill, Error>
  /** One verified file of `skill`: `ref` is a path relative to its root; the default is its `SKILL.md`. */
  readonly read: (skill: Skill, ref?: string) => Effect.Effect<SkillFile, Error>
}

/** Handle over a connected MCP server that keeps the SDK `Client` out of the rest of core. */
export interface Connection {
  /** True when the connection negotiated revision 2026-07-28 or later; false is the initialize handshake. */
  readonly modern: boolean
  /** Display title from `serverInfo.title`, when the server provides one. */
  readonly title: string | undefined
  readonly instructions: string | undefined
  /** Only on a modern connection whose server declares the Skills extension. */
  readonly skills: Skills | undefined
  readonly tools: () => Effect.Effect<Tool[], Error>
  readonly prompts: () => Effect.Effect<Prompt[], Error>
  readonly resources: () => Effect.Effect<Resource[], Error>
  readonly resourceTemplates: () => Effect.Effect<ResourceTemplateType[], Error>
  /** Resolves to undefined when the server does not advertise resources. */
  readonly readResource: (input: { readonly uri: string }) => Effect.Effect<ReadResourceResult | undefined, Error>
  readonly prompt: (input: {
    readonly name: string
    readonly args?: Record<string, string>
  }) => Effect.Effect<GetPromptResult, Error>
  readonly callTool: (input: {
    readonly name: string
    readonly args?: Record<string, unknown>
    readonly sessionID?: Session.ID
  }) => Effect.Effect<CallToolResult, Error>
  readonly onClose: (callback: (reason: string) => void) => void
  readonly onSessionExpired: (callback: () => void) => void
  readonly onToolsChanged: (callback: () => void) => void
  readonly onPromptsChanged: (callback: () => void) => void
  readonly onResourcesChanged: (callback: () => void) => void
}

/** An MCP server reached over a transport someone else already opened, such as a client socket. */
export interface Attached {
  readonly type: "attached"
  readonly transport: Transport
}

/**
 * Connects an MCP server; closing the calling scope tears down the transport and any spawned process.
 * A stdio server is spawned through the location's `Environment`, so it runs wherever the location's
 * shell commands run rather than always on the host.
 */
export const connect = Effect.fnUntraced(function* (
  server: string,
  config: typeof ConfigMCP.Server.Type | Attached,
  directory: string,
  // Remote only. A provider with no stored token and a no-op redirect ends in UnauthorizedError → needs_auth.
  authProvider?: OAuthClientProvider,
  elicitation?: ElicitationHandler,
  clientInfo: Implementation = { name: "opencode", version: "unknown" },
) {
  // The SDK takes list-changed handlers at construction, but consumers register after connect. On a
  // modern connection the SDK opens the subscriptions/listen stream behind these itself.
  const timeout: (typeof ConfigMCP.Server.Type)["timeout"] =
    config.type === "attached" ? { execution: ATTACHED_EXECUTION_TIMEOUT } : config.timeout
  // Attached clients run ordinary SDK servers over the initialize handshake.
  const protocol = config.type === "attached" ? "legacy" : config.protocol
  const closed = { callback: (_reason: string) => {} }
  const changed = { tools: () => {}, prompts: () => {}, resources: () => {} }
  const listChanged = (key: keyof typeof changed) => ({
    autoRefresh: false,
    debounceMs: 0,
    onChanged: () => changed[key](),
  })

  // The SDK fails pending requests with a bare "Connection closed"; the transport error before it says why.
  let lastError: string | undefined
  const explain = (error: unknown) =>
    error instanceof DispatchError && error.cause instanceof Error
      ? `${describe(error)}: ${describe(error.cause)}`
      : error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed && lastError
        ? `${describe(error)}: ${lastError}`
        : describe(error)

  // Two more attempts, 250 ms and 1 s later, while the failure is transient and the deadline has not passed.
  const retrying = <A, E>(what: string, effect: Effect.Effect<A, E>, deadline = Infinity) =>
    Effect.retry(
      effect,
      Schedule.max([Schedule.exponential("250 millis", 4), Schedule.recurs(2)]).pipe(
        Schedule.setInputType<E>(),
        Schedule.while(({ input, now, duration }) =>
          !isTransient(input) || now + Duration.toMillis(duration) >= deadline
            ? Effect.succeed(false)
            : Effect.logWarning(`retrying ${what}`, { server, error: describe(input) }).pipe(Effect.as(true)),
        ),
      ),
    )

  const capabilities = {
    ...(elicitation ? { elicitation: { form: {}, url: {} } } : {}),
    // Legacy roots remain supported on the ordinary client, but no sampling is advertised.
    roots: {},
  }
  const initialize = Effect.fnUntraced(function* (transport: Transport) {
    // SDK callbacks run outside any fiber. They must run with this context so events they publish keep
    // the server's Location; clients drop unlocated `form.created` events and elicitations then hang.
    const context = yield* Effect.context()
    const runFork = Effect.runForkWith(context)
    const runPromise = Effect.runPromiseWith(context)
    const client = new ToolCheckingClient(clientInfo, {
      capabilities,
      versionNegotiation: negotiation(protocol),
      listChanged: {
        tools: listChanged("tools"),
        prompts: listChanged("prompts"),
        resources: listChanged("resources"),
      },
    })
    client.onclose = () => closed.callback(lastError ? `Connection closed: ${lastError}` : "Connection closed")
    // Background work such as the standalone SSE stream reports failures only here; aborts come from close.
    client.onerror = (error) => {
      if (error.name === "AbortError") return
      lastError = describe(error)
      runFork(Effect.logWarning("mcp transport error", { server, error: lastError }))
    }
    client.setRequestHandler("roots/list", () => ({ roots: [{ uri: pathToFileURL(directory).href }] }))
    if (elicitation) {
      client.setRequestHandler("elicitation/create", (request, ctx) =>
        runPromise(elicitation.create({ server, params: request.params, signal: ctx.mcpReq.signal })),
      )
      client.setNotificationHandler("notifications/elicitation/complete", (notification) =>
        runPromise(elicitation.complete({ server, elicitationID: notification.params.elicitationId })),
      )
    }

    // The SDK validates tools/list as a whole, so one malformed tool would fail every tool on the server.
    // The SDK runs a handler set on the transport before connect ahead of its own, on the same message,
    // so tools it would reject are dropped there and it still caches the rest. A page that fails for
    // another reason is left for the SDK to report.
    const onmessage = transport.onmessage
    transport.onmessage = (message, extra) => {
      if (
        isJSONRPCResultResponse(message) &&
        Array.isArray(message.result.tools) &&
        client.checkToolsList({ ...message.result, tools: [] }).ok
      )
        message.result.tools = message.result.tools.filter((tool: unknown) => {
          const outcome = client.checkToolsList({ ...message.result, tools: [tool] })
          if (outcome.ok) return true
          runFork(
            Effect.logWarning("skipping invalid MCP tool", {
              server,
              tool: typeof tool === "object" && tool !== null && "name" in tool ? tool.name : undefined,
              error: outcome.reason === "invalid" ? outcome.message : outcome.reason,
            }),
          )
          return false
        })
      onmessage?.(message, extra)
    }

    yield* Effect.tryPromise({
      try: (signal) => client.connect(transport, { timeout: timeout?.startup ?? DEFAULT_STARTUP_TIMEOUT, signal }),
      catch: (error) => error,
    }).pipe(Effect.onError(() => Effect.promise(() => transport.close()).pipe(Effect.ignore)))
    return client
  })

  // Legacy era only: the transport holds the Mcp-Session-Id the server minted, and the server answering
  // it with 404, or with the 400 a freshly restarted single-session server emits, means it no longer
  // knows this connection. Modern connections never carry a session id, so a modern 404 for an unknown
  // method is not mistaken for expiry. Other 400s pass through untouched.
  const session: { transport?: StreamableHTTPClientTransport; expired?: () => void; reported: boolean } = {
    reported: false,
  }
  const failure = (error: unknown) => {
    if (!(error instanceof SdkHttpError) || session.transport?.sessionId === undefined)
      return new Error(explain(error), { cause: error })
    const expired =
      error.status === 404 ||
      (error.status === 400 &&
        typeof error.data.text === "string" &&
        error.data.text.includes("Bad Request: Server not initialized"))
    if (!expired) return new Error(explain(error), { cause: error })
    if (!session.reported) {
      session.reported = true
      session.expired?.()
    }
    return new SessionExpiredError({ server })
  }

  const exit = yield* Effect.gen(function* () {
    if (config.type === "attached") return yield* initialize(config.transport)
    if (config.type === "local") {
      const [command, ...args] = config.command
      const transport = yield* McpStdio.make({
        server,
        command,
        args,
        cwd: config.cwd ? path.resolve(directory, config.cwd) : directory,
        environment: {
          ...(command === "opencode" ? { BUN_BE_BUN: "1" } : {}),
          ...config.environment,
        },
      })
      return yield* initialize(transport)
    }
    if (!URL.canParse(config.url))
      return yield* new ConnectError({ server, message: `Invalid MCP URL for "${server}"` })
    const { McpOAuth } = yield* Effect.promise(() => import("./oauth.js"))
    const fetch = yield* McpOAuth.loggedFetch({ server, directory })
    // Servers that bundle their own Code Mode (Cloudflare and others) expose raw tools when asked
    // with ?codemode=false, which is what our Code Mode wants. The configured URL stays the OAuth identity.
    const url = new URL(config.url)
    const addedCodemode = config.codemode !== false && !url.searchParams.has("codemode") && !rejectsUnknownQuery(url)
    if (addedCodemode) url.searchParams.set("codemode", "false")
    const open = Effect.fnUntraced(function* (url: URL) {
      session.transport = new StreamableHTTPClientTransport(url, {
        requestInit: config.headers ? { headers: config.headers } : undefined,
        authProvider,
        fetch,
      })
      return yield* initialize(session.transport)
    })

    // Every attempt opens a fresh transport; no retry starts once the startup timeout has passed.
    const deadline = (yield* Clock.currentTimeMillis) + (timeout?.startup ?? DEFAULT_STARTUP_TIMEOUT)
    return yield* retrying(
      "MCP connect",
      open(url).pipe(
        Effect.catch((error) => {
          if (!addedCodemode || !(error instanceof SdkHttpError) || (error.status !== 400 && error.status !== 404))
            return Effect.fail(error)
          // Servers that reject unknown query params get one retry at the configured URL.
          return open(new URL(config.url))
        }),
      ),
      deadline,
    )
  }).pipe(Effect.exit)
  if (Exit.isSuccess(exit)) {
    const client = exit.value
    // Task input requests also arrive outside any fiber; see initialize.
    const runPromise = Effect.runPromiseWith(yield* Effect.context())
    const tasks =
      client.getProtocolEra() === "modern" && hasTaskServerCapabilityV2(client.getServerCapabilities())
        ? createTaskSessionFromClient(client, {
            endpointId: server,
            rawDispatch: client.dispatch,
            v2RequestFraming: {
              protocolVersion: client.getNegotiatedProtocolVersion()!,
              clientInfo: Object.fromEntries(
                Object.entries(clientInfo)
                  .filter(([, value]) => value !== undefined)
                  .map(([key, value]) => [key, toJsonValue(value)]),
              ),
              clientCapabilities: capabilities,
            },
            tools: { currentTool: () => undefined },
            onInputRequest: createApplicationInputHandler({
              elicitation: async (input, context) => {
                if (!elicitation) throw new Error("MCP elicitation is unavailable")
                return runPromise(
                  elicitation.create({
                    server,
                    params: decode(specTypeSchemas.ElicitRequestParams, input.params),
                    signal: context.signal ?? new AbortController().signal,
                  }),
                )
              },
              roots: () => ({ roots: [{ uri: pathToFileURL(directory).href }] }),
              sampling: () => {
                throw new Error("MCP sampling is not supported")
              },
            }),
          })
        : undefined
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        // Close only aborts streams; the legacy session lives on until the server expires it unless
        // terminated explicitly. Terminate first: close aborts the signal the DELETE shares.
        const transport = session.transport
        // Termination failures are logged below; onerror would report them a second time.
        client.onerror = undefined
        if (transport?.sessionId !== undefined && !session.reported)
          yield* Effect.tryPromise({ try: () => transport.terminateSession(), catch: toError }).pipe(
            Effect.timeoutOrElse({
              duration: TERMINATE_TIMEOUT,
              orElse: () => Effect.fail(new Error(`Timed out after ${TERMINATE_TIMEOUT}ms`)),
            }),
            Effect.tapError((error) =>
              Effect.logWarning("failed to terminate MCP session", { server, error: error.message }),
            ),
            Effect.ignore,
          )
        if (tasks) yield* Effect.tryPromise(() => tasks.close()).pipe(Effect.ignore)
        yield* Effect.tryPromise(() => client.close()).pipe(Effect.ignore)
      }),
    )
    const catalog = { timeout: timeout?.catalog ?? DEFAULT_CATALOG_TIMEOUT }
    // The SDK opens the list-changed subscription once, at connect, and never reopens it. A server
    // restart or a proxy that drops the stream would end list-changed notifications for the rest of
    // the connection, so reopen it after any close but our own, backing off to every 30 s, and reload
    // the lists it covers once it is back: changes in the gap were never delivered.
    // Retrying forever, it fails only when the connection's scope interrupts it.
    const keepListening = (subscription: McpSubscription): Effect.Effect<void, unknown> =>
      Effect.promise(() => subscription.closed).pipe(
        Effect.flatMap((reason) =>
          reason === "local"
            ? Effect.void
            : Effect.logWarning("MCP list-changed subscription closed, reopening", { server, reason }).pipe(
                Effect.andThen(
                  Effect.tryPromise(() => client.listen(subscription.honoredFilter, catalog)).pipe(
                    Effect.tapError((error) =>
                      Effect.logWarning("failed to reopen MCP list-changed subscription", {
                        server,
                        error: describe(error),
                      }),
                    ),
                    Effect.retry(Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")])),
                  ),
                ),
                Effect.tap((reopened) =>
                  Effect.sync(() => {
                    if (reopened.honoredFilter.toolsListChanged) changed.tools()
                    if (reopened.honoredFilter.promptsListChanged) changed.prompts()
                    if (reopened.honoredFilter.resourcesListChanged) changed.resources()
                  }),
                ),
                Effect.flatMap(keepListening),
              ),
        ),
      )
    if (client.autoOpenedSubscription) yield* Effect.forkScoped(keepListening(client.autoOpenedSubscription))
    const execution = timeout?.execution ?? DEFAULT_EXECUTION_TIMEOUT
    const request = <A>(what: string, run: (signal: AbortSignal) => Promise<A>) =>
      Effect.tryPromise({ try: run, catch: failure }).pipe(
        Effect.tapError((error) => Effect.logWarning(`failed to ${what}`, { server, error: error.message })),
      )
    // Listing is read-only, so a transient failure is safe to retry.
    const list = <A>(what: string, run: (signal: AbortSignal) => Promise<A>) =>
      retrying(what, Effect.tryPromise({ try: run, catch: (error) => error })).pipe(
        Effect.mapError(failure),
        Effect.tapError((error) => Effect.logWarning(`failed to ${what}`, { server, error: error.message })),
      )
    // The SDK answers a list for an unadvertised capability with a console.debug line plus an empty
    // result, so refreshing a tools-only server prints to stdout on every catalog load. Negotiate
    // first and leave the request unmade; the result is the same empty list without the noise.
    const advertised = (capability: "tools" | "prompts" | "resources") =>
      Boolean(client.getServerCapabilities()?.[capability])

    // Skills ride on the 2026-07-28 revision: legacy connections get none even from a server that declares them.
    const skillsClient =
      client.getProtocolEra() === "modern" ? new SkillsClient(client, { skipInvalid: true }) : undefined
    const skills: Skills | undefined =
      skillsClient?.supported === true
        ? {
            list: () =>
              list("list MCP skills", (signal) => skillsClient.list(undefined, { ...catalog, signal })).pipe(
                Effect.tap((listing) =>
                  Effect.forEach(
                    listing.invalid,
                    (entry) => Effect.logWarning("skipping invalid MCP skill", { server, ...entry }),
                    { discard: true },
                  ),
                ),
                Effect.tap((listing) =>
                  Effect.forEach(
                    listing.skills.filter((skill) => !listed(skill)),
                    (skill) => Effect.logWarning("skipping dynamic MCP skill", { server, uri: skill.uri }),
                    { discard: true },
                  ),
                ),
                Effect.map((listing) => listing.skills.filter(listed)),
              ),
            get: (uri) =>
              request("get MCP skill", (signal) => skillsClient.get(uri, { ...catalog, signal })).pipe(
                Effect.flatMap((result) =>
                  listed(result.skill)
                    ? Effect.succeed(result.skill)
                    : Effect.fail(new Error(`MCP skill ${uri} is dynamic, which is not supported`)),
                ),
              ),
            read: (skill, ref) =>
              request("read MCP skill file", (signal) => skillsClient.read(skill, ref, { signal, timeout: execution })),
          }
        : undefined

    // Annotated rather than `satisfies`: the inferred SDK types are cyclic, so declaration emit needs the named type.
    const connection: Connection = {
      modern: client.getProtocolEra() === "modern",
      title: client.getServerVersion()?.title?.trim() || undefined,
      instructions: client.getInstructions()?.trim() || undefined,
      skills,
      tools: () =>
        advertised("tools")
          ? list("list MCP tools", (signal) => client.listTools(undefined, { ...catalog, signal })).pipe(
              Effect.map((r) => r.tools),
            )
          : Effect.succeed([]),
      prompts: () =>
        advertised("prompts")
          ? list("list MCP prompts", (signal) => client.listPrompts(undefined, { ...catalog, signal })).pipe(
              Effect.map((r) => r.prompts),
            )
          : Effect.succeed([]),
      resources: () =>
        advertised("resources")
          ? list("list MCP resources", (signal) => client.listResources(undefined, { ...catalog, signal })).pipe(
              Effect.map((r) => r.resources),
            )
          : Effect.succeed([]),
      resourceTemplates: () =>
        advertised("resources")
          ? list("list MCP resource templates", (signal) =>
              client.listResourceTemplates(undefined, { ...catalog, signal }),
            ).pipe(Effect.map((r) => r.resourceTemplates))
          : Effect.succeed([]),
      readResource: (input) => {
        if (!client.getServerCapabilities()?.resources) return Effect.succeed(undefined)
        return request("read MCP resource", (signal) =>
          client.readResource({ uri: input.uri }, { signal, timeout: execution }),
        )
      },
      prompt: (input) =>
        request("get MCP prompt", (signal) =>
          client.getPrompt({ name: input.name, arguments: input.args ?? {} }, { signal, timeout: execution }),
        ),
      callTool: (input) => {
        const active: { execution?: ToolExecution<unknown> } = {}
        return request("call MCP tool", async (signal) => {
          const params = {
            name: input.name,
            arguments: input.args ?? {},
            ...(input.sessionID === undefined ? {} : { _meta: { "ai.opencode/sessionID": input.sessionID } }),
          }
          if (!tasks) return client.callTool(params, { signal, timeout: execution, onprogress: () => {} })
          const tool = (await client.listTools(undefined, { ...catalog, signal })).tools.find(
            (tool) => tool.name === input.name,
          )
          if (!tool) throw new Error(`MCP tool is not listed: ${input.name}`)
          // The upstream SDK owns Mcp-Param-* projection; its callTool API cannot yet return Tasks.
          // Select that ordinary path before dispatch, never retry a mutation through another path.
          if (hasHeaderAnnotation(tool.inputSchema)) {
            return client
              .callTool(params, { signal, timeout: execution, onprogress: () => {}, toolDefinition: tool })
              .catch((error: unknown) => {
                if (
                  error instanceof MissingRequiredClientCapabilityError &&
                  hasTaskServerCapabilityV2(error.requiredCapabilities)
                )
                  error.message += "; upstream MCP SDK cannot combine x-mcp-header projection with Task execution"
                throw error
              })
          }
          const deadline = new AbortController()
          const timer = setTimeout(
            () => deadline.abort(new Error(`MCP tool execution timed out after ${execution}ms`)),
            execution,
          )
          const taskSignal = AbortSignal.any([signal, deadline.signal])
          try {
            const validator = tool.outputSchema
              ? new DefaultJsonSchemaValidator().getValidator(tool.outputSchema)
              : undefined
            const args = Object.fromEntries(
              Object.entries(input.args ?? {}).map(([key, value]) => [key, toJsonValue(value)]),
            )
            const operation = await tasks.callTool(input.name, args, {
              declaration: toolDeclarationFromMcpTool(tool),
              metadata: params._meta,
              signal: taskSignal,
              requestTimeoutMs: execution,
            })
            active.execution = operation
            const subscription =
              operation.kind === "task"
                ? await client.listenTask(operation.handle.taskId, { signal: taskSignal, timeout: catalog.timeout })
                : undefined
            try {
              const settling = operation.settle({ signal: taskSignal })
              const settled = await (subscription
                ? Promise.race([
                    settling,
                    subscription.closed.then(() => {
                      throw new Error(`MCP Task subscription closed before completion: ${operation.handle?.taskId}`)
                    }),
                  ])
                : settling)
              const result = decode(specTypeSchemas.CallToolResult, resultFromTaskOutcome(settled.outcome))
              if (validator && !result.isError) {
                if (result.structuredContent === undefined)
                  throw new Error(
                    `MCP tool ${input.name} did not return structured content required by its output schema`,
                  )
                const validation = validator(result.structuredContent)
                if (!validation.valid)
                  throw new Error(`MCP tool output does not match its schema: ${validation.errorMessage}`)
              }
              return { ...result, content: result.content ?? [] }
            } finally {
              await subscription?.close()
            }
          } catch (error) {
            if (deadline.signal.aborted) {
              if (active.execution?.kind === "task")
                await active.execution.cancel(AbortSignal.timeout(5_000)).catch(() => {})
              throw deadline.signal.reason
            }
            throw error
          } finally {
            clearTimeout(timer)
          }
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.promise(async () => {
              if (active.execution?.kind === "task") await active.execution.cancel(AbortSignal.timeout(5_000))
            }).pipe(Effect.ignore),
          ),
          Effect.ensuring(
            Effect.promise(async () => {
              await active.execution?.close()
            }).pipe(Effect.ignore),
          ),
          Effect.map(toCallToolResult),
        )
      },
      onClose: (callback) => {
        closed.callback = callback
      },
      onSessionExpired: (callback) => {
        session.expired = callback
      },
      onToolsChanged: (callback) => {
        changed.tools = callback
      },
      onPromptsChanged: (callback) => {
        changed.prompts = callback
      },
      onResourcesChanged: (callback) => {
        changed.resources = callback
      },
    }
    return connection
  }

  const error = Cause.squash(exit.cause)
  if (error instanceof UnauthorizedError) return yield* new NeedsAuthError({ server, message: error.message })
  if (error instanceof UnsupportedProtocolVersionError)
    return yield* new ConnectError({
      server,
      message: `${error.message}; the server supports ${error.supported.join(", ")}. Set "protocol" for this server to one of those or to "legacy".`,
    })
  return yield* new ConnectError({ server, message: explain(error) })
})

function listed(skill: Skill): skill is ListedSkill {
  return skill.resources !== "dynamic"
}

// These servers reject any unknown query parameter and have no Code Mode of their own, so adding
// ?codemode=false only costs a failed request before the retry at the configured URL.
function rejectsUnknownQuery(url: URL) {
  // Google Workspace MCP (gmailmcp, drivemcp, calendarmcp, ...) returns 404.
  if (url.hostname.endsWith(".googleapis.com")) return true
  // Zoho MCP gateways (zohomcp.com, zohomcp.eu, ...) return 400.
  if (/(^|\.)zohomcp\.[a-z.]+$/.test(url.hostname)) return true
  // Loopback servers run on this machine (Figma Desktop's Dev Mode MCP returns 404), so they are not hosted Code Mode servers.
  return url.hostname === "localhost" || url.hostname === "[::1]" || /^127(\.\d+){3}$/.test(url.hostname)
}

// Absent config is legacy: the SDK sends the plain initialize handshake with no discover probe.
function negotiation(protocol: ConfigMCP.Protocol | undefined): VersionNegotiationOptions | undefined {
  if (protocol === undefined || protocol === "legacy") return undefined
  if (protocol === "auto") return { mode: "auto" }
  return { mode: { pin: protocol } }
}

function toCallToolResult(result: SdkCallToolResult): CallToolResult {
  return {
    isError: result.isError === true,
    structured: result.structuredContent,
    content: result.content.flatMap((part): CallToolContent[] => {
      if (part.type === "text") return [{ type: "text", text: part.text }]
      if (part.type === "image" || part.type === "audio")
        return [{ type: "media", data: part.data, mimeType: part.mimeType }]
      if (part.type === "resource_link") return [{ type: "text", text: part.uri }]
      if (part.type === "resource") {
        const resource = part.resource
        if ("text" in resource && typeof resource.text === "string") return [{ type: "text", text: resource.text }]
        if ("blob" in resource && typeof resource.blob === "string" && typeof resource.mimeType === "string")
          return [{ type: "media", data: resource.blob, mimeType: resource.mimeType, uri: resource.uri }]
        return [{ type: "text", text: resource.uri }]
      }
      return []
    }),
  }
}

// Match only JSON Schema subschema positions inspected by the pinned upstream header scanner.
function hasHeaderAnnotation(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const schema = value as Record<string, unknown>
  if ("x-mcp-header" in schema) return true
  const maps = ["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"]
  if (
    maps.some((key) => {
      const entries = schema[key]
      return entries && typeof entries === "object" && Object.values(entries).some(hasHeaderAnnotation)
    })
  )
    return true
  return [
    "items",
    "prefixItems",
    "contains",
    "additionalProperties",
    "unevaluatedProperties",
    "unevaluatedItems",
    "propertyNames",
    "oneOf",
    "anyOf",
    "allOf",
    "not",
    "if",
    "then",
    "else",
  ].some((key) => {
    const entry = schema[key]
    return Array.isArray(entry) ? entry.some(hasHeaderAnnotation) : hasHeaderAnnotation(entry)
  })
}

function decode<T>(schema: StandardSchemaV1Sync<T>, value: unknown): T {
  const parsed = schema["~standard"].validate(value)
  if (parsed.issues) throw new Error(`Invalid MCP result: ${parsed.issues.map((issue) => issue.message).join(", ")}`)
  return parsed.value
}
