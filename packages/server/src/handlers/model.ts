import { Model } from "@opencode/core/model"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"
import { ServerAuth } from "../auth"
import { Plugin } from "@opencode/core/plugin/service"

export const ModelHandler = HttpApiBuilder.group(Api, "server.model", (handlers) =>
  Effect.gen(function* () {
    // Hosted clients must not receive the pre-policy snapshot during cold activation.
    const hosted = (yield* ServerAuth.Config).trustedLocalProxy
    return handlers
      .handle(
        "model.list",
        Effect.fnUntraced(function* (ctx) {
          if (hosted) yield* Plugin.awaitActivation
          const models = yield* Model.Service
          return yield* response(models.available(ctx.query.types))
        }),
      )
      .handle(
        "model.default",
        Effect.fnUntraced(function* () {
          if (hosted) yield* Plugin.awaitActivation
          const models = yield* Model.Service
          return yield* response(models.default())
        }),
      )
  }),
)
