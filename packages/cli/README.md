# Native web hosting

`opencode serve` hosts the built web app and API together. Supply the instance's
`OPENCODE_PASSWORD` through the process environment, then bind the private listener.

```sh
opencode serve --hostname 127.0.0.1 --port 4096 --base-path /computer/c/example/
```

`OPENCODE_BASE_PATH` supplies the same setting when the flag is omitted, including for a
managed service. The default is `/`. The HTTP gateway removes the path before forwarding
requests to OpenCode. Native API routes remain `/api/...`.

The same Rune Web bundle works across mounts. The host inserts the HTML base before the
browser resolves the boot module. Rune uses the module URL to resolve deep links, and
the browser sends API requests to the mounted server. For external pairing use `opencode
pair --url https://example.com/computer/c/example/`. The server redirects a pairing link
back to this mount.

Serve a canonical trailing slash at the mount entry. Forward WebSocket upgrades and
unbuffered SSE as well as ordinary HTTP, retaining the public host for native
same-origin cookie checks. Authenticate and authorize the selected private instance at
the gateway.

MCP OAuth remains native. For a remote browser, configure the remote server's
`oauth.redirect_uri` and fixed `oauth.callback_port`, and forward that callback to the
instance's private loopback listener with its configured pathname unchanged. The normal
web-prefix stripping route alone does not expose that separate listener.

For an authenticated local proxy inside a private sandbox, explicitly delegate admission
with the following flag.

```sh
opencode serve --trusted-local-proxy --hostname 127.0.0.1 --port 4096 --base-path /computer/c/example/
```

This mode accepts only literal `127.0.0.1` or `::1` and foreground serving. It rejects
`--service`, `--stdio`, and either password environment variable, including an empty
configured value. It does not register a managed service, publish local or remote
connection URLs, or issue pairing links/cookies. The native API has no inner password in
this mode. The proxy must authenticate the user, authorize the selected sandbox, reject
cross-origin mutations/upgrades and strip inbound browser credentials before forwarding.
Keep the listener inside the private sandbox loopback namespace and reach it through
authenticated native forwarding. Ordinary `serve` continues to generate or require its
native password.

Trusted local proxy mode also serves the UI online-only. Responses use `private,
no-store`, the shell does not register a service worker, and worker scripts are
unavailable. The outer gateway must preserve these cache restrictions so a later visit
reaches current browser admission. Normal serving retains PWA offline support.

Trusted proxy mounts have separate Rune browser state. The host provides a
mount-specific storage prefix to the boot module and the Wasm storage backend for
settings, projects, tokens, drafts and local caches. Use a distinct stable mount per
instance. Browser storage on a shared origin provides UI separation. The gateway remains
responsible for admission on every request.
