import { Provider } from "@opencode/core/provider"
import { ProviderNotFoundError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"
import { ServerAuth } from "../auth"
import { Plugin } from "@opencode/core/plugin/service"

export const ProviderHandler = HttpApiBuilder.group(Api, "server.provider", (handlers) =>
  Effect.gen(function* () {
    // Hosted clients must not receive the pre-policy snapshot during cold activation.
    const hosted = (yield* ServerAuth.Config).trustedLocalProxy
    return handlers
      .handle(
        "provider.list",
        Effect.fnUntraced(function* () {
          if (hosted) yield* Plugin.awaitActivation
          const providers = yield* Provider.Service
          return yield* response(providers.available())
        }),
      )
      .handle(
        "provider.get",
        Effect.fnUntraced(function* (ctx) {
          if (hosted) yield* Plugin.awaitActivation
          const providers = yield* Provider.Service
          const provider = yield* providers.get(ctx.params.providerID)
          if (!provider)
            return yield* new ProviderNotFoundError({
              providerID: ctx.params.providerID,
              message: `Provider not found: ${ctx.params.providerID}`,
            })
          return yield* response(Effect.succeed(provider))
        }),
      )
  }),
)
