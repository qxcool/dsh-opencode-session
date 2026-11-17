# dsh-opencode-session

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH)
Host plugin with two related capabilities:

1. **Built-in OpenCode free models** — registers an LLM provider route
   (`opencode-free` by default) that advertises and streams OpenCode's free
   models, so they appear in DSH's model selector **without editing the
   profile**.
2. **`x-opencode-session` header injection** — automatically sends a stable
   per-conversation `x-opencode-session` header on model calls routed to
   **OpenCode / OpenCode Go** provider profiles.

## Why

Since 2026-09-05 OpenCode's relay requires an `x-opencode-session` header on
API requests (tracked upstream in
[deepseek-harness discussion #5495](https://github.com/deepseek-ai/deepseek-harness/discussions/5495));
without it, requests fail with `400 MissingSessionID`-style errors. Requests
that share the same header value are pinned to the same upstream backend,
which is also what keeps OpenCode's prompt cache warm across the turns of one
conversation.

The same plugin now also carries the provider itself: instead of adding an
OpenCode provider profile by hand, installing this bundle registers one adapter
route. Its requests carry the full OpenCode client header set (including
`x-opencode-session`) itself, and credentials are resolved on every request, so
a rotated key reaches the next model call without a restart.

## Install

From the npm registry (once published):

```sh
dsh plugin --profile web add dsh-opencode-session
```

From a local checkout:

```sh
dsh plugin --profile web add ./path/to/dsh-opencode-session
```

Then **fully restart** your dsh profile (bundle layers are read at startup).
The startup log shows both registrations:

```
[opencode-go-session-header] active for providers [opencode, opencode-go, opencode-go-responses, opencode-go-anthropic] with mode session-id
[opencode-go-session-header] registered free-model provider "opencode-free" (OpenCode Free) at https://opencode.ai/inference/go/v1
```

If you run DSH from a source checkout instead, load it as an overlay:
`pnpm dsh web --patch ./cordis.patch.yml`.

## Built-in free models

After a restart, the model selector shows a provider group named
**OpenCode Free** (`opencode-free`) with the free models the endpoint reports.
Every advertised row carries a **Free** badge.

The catalog is built from two sources:

1. `GET <baseURL>/models` (5 minute cache) — which models the endpoint serves;
2. `https://models.dev/api.json` (24 hour cache, `opencode-go` then `opencode`
   sections) — which of them are free, plus their capacities, input modalities
   and thinking ladders.

**Free-ness is decided by price, not by the name.** A model whose every
declared price is zero is free; an id ending in `-free` that turns out to be
priced stays hidden (`longcat-2.5-preview-free` kept its name after being
retired). When the metadata document is unreachable the `-free` id filter is
the fallback, then the static table. A failed refresh in either source keeps the
last good catalog instead of collapsing to the static list.

`modelsDevURL: false` disables the metadata fetch entirely (offline use);
`excludeModels: [id]` hides a model the endpoint lists but refuses (for
example `beam-free`, which answers *"not available in your country"*).

A rejection that names the model rather than the credential — free-tier
refusal, "not included in OpenCode Go", a region lock — arrives in DSH as
`MODEL_UNSUPPORTED`, so the fix it suggests is switching models, not
re-entering the key.

Authentication is resolved **per request**, in this order:

1. the DSH credentials service (`ctx.get('credentials').resolve(apiKeyEnv)`),
2. `process.env[apiKeyEnv]`,
3. the literal `public` bearer when `anonymous: true`,
4. otherwise the call fails with `MISSING_CREDENTIAL` (the listing still falls
   back to the static catalog, so the models stay visible).

The default endpoint is the **authenticated Go route**
(`https://opencode.ai/inference/go/v1`) and the default credential reference is
`OPENCODE_GO_API_KEY`. For the anonymous Zen free lane, point `baseURL` at
`https://opencode.ai/inference/v1` and set `anonymous: true`; the adapter then
also presents an official-client-shaped session id, which that lane validates.

### Minimal configuration

```yaml
- insert:
    - id: opencode-go-session-header
      name: dsh-opencode-session
      config:
        apiKeyEnv: OPENCODE_GO_API_KEY   # resolved per request
        # anonymous: true                # for the anonymous free lane instead
        # baseURL: https://opencode.ai/inference/v1
```

To pin the advertised list (for example to a curated set, or because your
endpoint's `/models` is unreliable):

```yaml
        models:
          - longcat-2.5-free
          - hy4-flash-free
          - id: some-new-free-model
            name: Some New Free Model
            contextWindow: 262144
            maxTokens: 65536
```

### Two free lanes in one plugin row

The Go endpoint and the anonymous Zen endpoint are **separate channels with
separate catalogs**, so each advertises its own free models. Register both with
`channels`:

```yaml
- insert:
    - id: opencode-go-session-header
      name: dsh-opencode-session
      config:
        # header injection stays shared
        providers: [opencode, opencode-go, opencode-go-responses, opencode-go-anthropic]
        mode: session-id
        channels:
          # authenticated Go lane: your key, Go's own catalog
          - route: opencode-free
            displayName: OpenCode Free
            baseURL: https://opencode.ai/inference/go/v1
            apiKeyEnv: OPENCODE_GO_API_KEY
            modelsDevProviderKeys: [opencode-go, opencode]
            excludeModels: [beam-free, iceman-contributor-free]
          # anonymous Zen lane: no key, Zen's own catalog
          - route: opencode-zen-free
            displayName: OpenCode Zen Free
            baseURL: https://opencode.ai/inference/openai/v1
            anonymous: true
            modelsDevProviderKeys: [opencode]
```

Every key accepted at the top level is also accepted per channel and overrides
it for that channel only; `enabled: false` on one entry leaves the others
alone. A channel that omits `route` gets `opencode-free-<n>`.

Both lanes are the same upstream account pool: the anonymous lane's quota is
per egress IP and can already be spent (it answers `429 FreeUsageLimitError`
with a `retry-after`), while the Go lane is metered by your plan. Registering
both does not double your quota; it only lets the selector show everything each
lane actually serves.

## Configuration

The plugin row lives in the bundle's `cordis.patch.yml`; all keys are optional:

```yaml
- insert:
    - id: opencode-go-session-header
      name: dsh-opencode-session
      config:
        # ── header injection (original behavior) ──
        providers: [opencode, opencode-go, opencode-go-responses, opencode-go-anthropic]   # route keys to attach the header to
        mode: session-id                     # 'session-id' | 'uuid'
        debug: false
        debugFile: null                      # optional absolute path
        # ── built-in free-model provider ──
        enabled: true                        # register the provider route
        route: opencode-free                 # provider route key
        displayName: OpenCode Free           # name in the model selector
        baseURL: https://opencode.ai/inference/go/v1
        apiKeyEnv: OPENCODE_GO_API_KEY
        anonymous: false                     # true -> literal `public` bearer
        includeAll: false                    # true -> keep paid models too
        # modelsDevURL: false                # disable the metadata fetch
        # excludeModels: [beam-free]         # hide ids the endpoint still lists
        # models: [...]                      # static fallback catalog
        # channels: [...]                    # one route per free lane (see above)
        # toolGate: true                     # free-lane read/shell tool shape
        # sessionIdMode: auto                # 'auto' | 'session-id' | 'opencode'
        # userAgent: opencode/latest/2.0.26/cli
```

- `providers` — provider route keys whose requests get the injected header. The
  defaults cover the four route keys the wire-protocol split serves OpenCode
  under (`opencode`, `opencode-go`, `opencode-go-responses`,
  `opencode-go-anthropic`); add your own route key when you serve OpenCode
  through a custom provider name. The built-in `opencode-free` route does **not**
  need to be listed: its adapter sets the header on its own requests.
- `mode`
  - `session-id` (default) — header value = the DSH session id of the model
    call. Unique per conversation, stable across turns, compaction, retries
    and process restarts.
  - `uuid` — a random UUID derived once per DSH session id (opaque; kept in
    memory, so it resets when the process restarts).
- `debug` — log every streamed call that receives the header via
  `ctx.logger` (the dsh process console).
- `debugFile` — optional absolute path. When set, every streamed call that
  receives the header appends one JSON line
  (`{"ts","provider","model","session","header","value"}`) to that file —
  handy when the dsh console is not visible.
- `enabled` — set `false` to keep only the header-injection behavior and skip
  the provider registration.
- `route` / `displayName` — route key and selector name of the built-in
  provider. Route keys must be unique among registered adapters; if another
  adapter already owns the route, the plugin warns and skips registration
  (`DUPLICATE_ADAPTER`) instead of failing.
- `baseURL` — endpoint root; `/models` and `/chat/completions` are appended.
- `apiKeyEnv` — credential reference resolved before every request.
- `anonymous` — `true` uses `public` when no key is configured, and switches the
  session-id policy to the official-client shape (see `sessionIdMode`).
- `models` — static fallback entries (`id` or `{id,name,contextWindow,maxTokens}`).
- `modelsDevURL` — metadata document used for the free decision, capacities,
  modalities and thinking ladders. Default `https://models.dev/api.json`;
  `false` disables the fetch, leaving the `-free` id filter in charge.
- `excludeModels` — ids to keep out of the advertised catalog, applied to every
  source. Handler for a model the endpoint lists but refuses for your account or
  region.
- `includeAll` — keep paid models in the advertisement as well. Streaming still
  works for any id the route resolves; the catalog filter is only about what the
  selector shows.
- `toolGate` — enforce the free-lane tool shape: inject the official client's
  `read` and `shell` definitions and rename conflicting caller tools. Default
  `true`; set `false` on an endpoint that rejects the extra definitions.
- `sessionIdMode` — `auto` (default): authenticated routes send the DSH session
  id verbatim; `anonymous: true` sends an official-client-shaped id derived
  from it. Force `session-id` or `opencode` to override.
- `userAgent` — override the OpenCode client User-Agent
  (`opencode/<channel>/<version>/<client>`, major version >= 2).

To override configuration in a profile without editing the package, add a
row with the same id in the profile's own `cordis.patch.yml` (it replaces the
whole `config`, so restate every key).

## How it works

1. Listens on the `llm/stream` waterfall. A call whose `options.provider`
   names a configured OpenCode route and which carries a `sessionId` is
   driven through an `AsyncLocalStorage` store holding the header value.
2. `globalThis.fetch` is patched once. While such a store is active, the
   outgoing request receives `x-opencode-session: <value>` (unless it already
   carries the header — an existing value always wins).
3. The adapter registers itself with `ctx.llm.registerAdapter([route], adapter)`
   inside a `ctx.effect`. It is a duck-typed `LlmAdapter` (no `@deepseek-ai/*`
   import): `providerInfo`, `providerRetryPolicy`, `imageRequestPricing`,
   `imageRequestTarget`, `listModels`, `resolveModel`, `prepareCall` and
   `stream`. `stream` posts an OpenAI-style `chat/completions` request
   (`stream: true`, `stream_options.include_usage`) and translates the SSE
   deltas into DSH `StreamChunk`s:
   - `block-start` / `text-delta` / `block-end` for text,
   - `block-start` / `reasoning-delta` / `block-end` for `reasoning_content`,
   - `block-start` / `tool-call-delta` / `block-end` for tool calls (a block is
     announced only once its name is known, so a nameless fragment can never
     become an unexecutable call),
   - `usage` (cache hits are reported separately from uncached input tokens),
   - a terminal `finish` mapped to `stop` / `tool-calls` / `max-tokens` /
     `aborted` / `error` (with a provider-neutral `failure` code, `status` and
     `providerRetryAfterMs` when known). Truncated streams and half-parsed tool
     arguments report `max-tokens`; zero-block responses report
     `EMPTY_RESPONSE` instead of a silent stop.
4. Every request the adapter makes carries `Authorization`,
   `x-opencode-session` / `x-opencode-session-id` / `x-session-affinity` /
   `x-session-id` (same value), `x-opencode-project`, `x-opencode-client` and
   the OpenCode client User-Agent.
5. Both registrations are fiber-scoped ctx effects: stopping / updating /
   unloading the plugin restores the original `fetch`, removes the listener and
   releases the provider route.

Non-OpenCode providers, requests without a `sessionId` (some auxiliary
hand-built calls), and unrelated fetches pass through untouched.

## Notes / limitations

- **Route conflict** — a profile that already defines a provider with the same
  route key makes the plugin log `DUPLICATE_ADAPTER` and skip the built-in
  provider (header injection keeps working). Point `route` at another key to
  use both.
- **Model listing header** — the header-injection patcher only covers
  `llm/stream` calls. The built-in adapter adds the header to its own model
  listing; a *different* provider's one-shot `GET <baseURL>/models` is a
  separate flow and is not patched.
- **Host network stack** — the header patcher relies on DSH outbound LLM
  requests going through the Node global `fetch`. If a future DSH version swaps
  its network stack, the plugin stops injecting (symptom: the 400 comes back).
  The built-in adapter reads `globalThis.fetch` per request for the same reason.
- **Default `max_tokens`** — `resolveModel` reports `defaultMaxTokens`
  (262144 by default) because DSH materializes it when the caller omits one;
  adjust it through `models[].maxTokens` if your free model rejects that cap.
- **Image input** — the adapter advertises `text` + `image` modalities and
  inlines images as `image_url` data URLs through the mounted attachment
  service (`ctx.attachments.readImage`). If the profile has no attachment
  service, image requests fail explicitly with `UNSUPPORTED_CONTENT`; images are
  never silently dropped. Models that do not accept images still fail upstream.
- **Free-lane shape gate** — the anonymous lane validates the client shape
  (User-Agent, four session-id headers, project header, `read`/`shell` tool
  definitions). The defaults target that shape. On an endpoint that rejects the
  injected tools, set `toolGate: false`; on an endpoint that rejects the
  OpenCode User-Agent, set `userAgent`.
- **Attribution trade-off** — provider requests carry the OpenCode client
  User-Agent (required by the free-lane shape gate) rather than the standard
  harness User-Agent. Keep that in mind if you route other traffic through this
  provider.
- **Reasoning effort** — the provider does not advertise a reasoning-effort
  menu; a caller-supplied `reasoningEffort` is forwarded as `reasoning_effort`
  only when present.
- **No idle timeout** — the adapter relies on the caller's abort signal; a
  stalled upstream stream is not cut off by the plugin.
- **Tested DSH versions** — the duck-typed adapter surface was verified against
  DSH `0.2.2-rc.3` (`StreamChunk` / `LlmAdapter` / `registerAdapter`). Older
  releases that still use inline `tool-result` blocks are handled by the
  message serializer, but the adapter registration API is newer than DSH
  `0.1.x`.
- **No real-network test** — the test suite uses a local `node:http` server
  only, so the first live run of a published bundle is the first integration
  test against the real endpoint.

## Development

```sh
node --check lib/index.js
node --check lib/adapter.js
npm test        # existing header tests + adapter tests (local fake HTTP/SSE server)
```

## Publishing (for maintainers)

The package is plain ESM JavaScript with zero dependencies; `npm test` runs
automatically via `prepublishOnly`.

```sh
npm login                       # once, with your npm account
npm pack --dry-run              # preview exactly what lands in the tarball
npm publish                     # files = lib/, cordis.patch.yml, README.md, locale/
```

## License

MIT
