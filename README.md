# dsh-opencode-session

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH)
Host plugin for OpenCode:

- **Session header** — injects `x-opencode-session`, fixing `400 MissingSessionID`
  and keeping session affinity and prompt-cache routing stable.
- **Free models** — built-in `opencode-free` and `opencode-zen-free` routes, with
  live `/models` + models.dev catalogs and mapped Go-plan fallback when the
  anonymous free quota is spent.
- **Model sync** — periodically reconciles the OpenCode Go `llm-pi-ai` model
  list with upstream `/models`, adding new chat models and dropping retired ones.
- **Multi-key pool** — rotates OpenCode Go API keys with cooldowns, proactive
  usage guards and same-request failover.
- **Management page** — **Plugins → Installed plugins → dsh-opencode-session**
  has an interactive **Account pool settings & maintenance** panel: add or
  remove accounts, set/update/clear any account's key (including the backup),
  edit pool settings, and read each key's health and rolling / weekly /
  monthly usage. `/opencode-pool` remains the in-chat text report.

![OpenCode model selector, account pool, and usage report](docs/preview.svg)

The plugin page shows this illustration with the title and capability summary
above, followed by the live management panel described below. Configuration is
still stored in the profile plugin row, and `/opencode-pool` remains available
in chat.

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

### The catalog follows what actually works

The endpoint advertises models it will not serve right now: a free lane answers
`429` with a `retry-after`, and an account-gated id answers `400`/`403` with
"isn't included in …". Those rows are hidden from the selector until their
cooldown window ends, so a model pick is a working pick instead of a failed
first turn:

- `429` (rate limit) → hidden for its `retry-after`; without a usable header,
  `rateLimitCooldownMs` (default 10 minutes). Cooldowns are floored at 1 minute
  and capped at 24 hours.
- `402` (quota) → 30 minutes unless a `retry-after` says otherwise.
- `MODEL_UNSUPPORTED` (plan/region/entitlement refusal) → 24 hours.

Streaming a cooling model directly still reaches the endpoint and reports the
real failure — the cooldown only affects what `listModels` advertises. In-band
SSE errors are classified the same way, so a mid-stream `FreeUsageLimitError`
also cools the model down. Cooldowns are per process and per route; a restart
clears them, and `hideUnavailable: false` turns the filtering off entirely.

When a whole lane is cooling down, its rows stay visible with a **Cooling down**
badge instead of the provider disappearing from the selector. A `429` on
`GET /models` follows its own `retry-after` too, so a rate-limited listing is not
re-requested every five minutes.

Both catalog sources are also fetched at most once per TTL even when the
selector and a model call race each other, and a *failed* `models.dev` fetch
backs off for 5 minutes instead of suppressing the metadata for a whole day.
A stream that stops producing chunks for longer than `streamIdleTimeoutMs`
(default 2 minutes) is aborted with a retryable `TRANSPORT` failure instead of
hanging the turn.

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

When the authenticated free route is listed in `pool.providers` (for example
`providers: [opencode-go, opencode-free]`), free-model **streams** draw from the
same account pool as paid routes: rotation, per-account cooldowns, usage guards
and pre-stream key failover all apply. The `/models` listing keeps using the
route's `apiKeyEnv` credential. The anonymous Zen lane is never pooled.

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
            # optional: free-limit fallback to the Go plan (spends Go quota)
            fallbackModels:
              deepseek-v4.1-flash-free: deepseek-v4.1-flash
              mimo-v2.6-flash-free: mimo-v2.6-flash
              hy4-flash-free: hy4-flash
              iceman-free: iceman-contributor-free
```

Every key accepted at the top level is also accepted per channel and overrides
it for that channel only; `enabled: false` on one entry leaves the others
alone. A channel that omits `route` gets `opencode-free-<n>`.

Both lanes are the same upstream account pool: the anonymous lane's quota is
per egress IP and can already be spent (it answers `429 FreeUsageLimitError`
with a `retry-after`), while the Go lane is metered by your plan. Registering
both does not double your quota; it only lets the selector show everything each
lane actually serves.

### When the anonymous free lane hits its limit

The anonymous Zen lane's free quota is metered by the upstream per egress IP.
When it is spent, the gateway answers `429` with `FreeUsageLimitError` /
`Free usage limit reached` and a `Retry-After` of roughly an hour or more, even
when an OpenCode Go API key is configured. That is an upstream quota wall, not
a bad key or request shape; the anonymous lane cannot recover it locally.

To keep selected free models usable, configure `fallbackModels` on the channel:

```yaml
          - route: opencode-zen-free
            baseURL: https://opencode.ai/inference/openai/v1
            anonymous: true
            fallbackModels:
              deepseek-v4.1-flash-free: deepseek-v4.1-flash
              mimo-v2.6-flash-free: mimo-v2.6-flash
              hy4-flash-free: hy4-flash
              iceman-free: iceman-contributor-free
```

- On the first free-limit `429`, the adapter remembers the lane's reset window
  (`Retry-After`, clamped to 1 minute … 24 hours) and retries the same request
  against the authenticated Go endpoint
  (`https://opencode.ai/inference/go/v1`, overridable with `fallbackBaseURL`)
  using the mapped Go-plan model. When a pool is configured, the fallback
  request draws from the same pool accounts and health/usage guards.
- While the window lasts, mapped models go straight to the Go fallback without
  touching the exhausted free lane, and unmapped free models are omitted from
  the advertised catalog (a direct call returns a local `RATE_LIMIT` with the
  remaining time). After the window the free lane is tried again.
- **Fallback spends OpenCode Go quota** on the mapped model. Remove the mapping
  if you want strictly free-only behavior and prefer to wait for the reset.
  The authenticated Go lane (`opencode-free`) is separate and can also expose
  plan-included free models such as `iceman-contributor-free`; those do not use
  the anonymous egress-IP bucket.

### Automatic model updates

Two layers keep model lists current without manual profile edits:

1. **Built-in free routes** cache `GET /models` for 5 minutes and
   `models.dev/api.json` for 24 hours, and a background pass refreshes each
   registered free catalog every 5 minutes. Newly free models therefore appear
   on the next selector refresh; price-only retirements drop out automatically.
2. **OpenCode Go paid route** — enable `modelSync` to reconcile the configured
   pi-ai provider (`llm-pi-ai` → `opencode-go`) with
   `https://opencode.ai/inference/go/v1/models` every `intervalMs` (default 6 h,
   plus once shortly after startup):

```yaml
    modelSync:
      enabled: true
      intervalMs: 21600000
      provider: opencode-go
      includeFree: true
```

   Sync keeps existing entries in their current picker order and preserves
   their names and extra fields, updates capacities/modalities from upstream,
   appends new catalog-known chat models, and removes models the upstream no
   longer lists. Embedding and decision models are not added to the chat
   picker. Only ids described by pi-ai's installed `opencode-go` catalog are
   written: a profile model entry cannot declare its own protocol, so a model
   newer than the installed pi-ai catalog would be rejected on this
   multi-protocol route. Sync skips those until pi-ai/DSH updates its catalog
   (then refresh the snapshot in `lib/models.js`). It writes only
   `providers[provider].models` through DSH's `configEditor`, so other
   providers and profile fields stay untouched. Without `configEditor`, a
   missing credential, or an uneditable row the sync logs a warning and keeps
   the existing list. It is off unless `modelSync` is configured.

## OpenCode Go account pool

The plugin can maintain several OpenCode Go API keys as one resource pool and
use them for existing OpenCode Go provider routes and, when listed in
`providers`, the built-in authenticated free-model lane. Paid routes work inside
the plugin's fetch bridge, so DSH keeps its normal OpenCode Go catalog,
protocols (Completions, Responses, Anthropic Messages) and model selection; the
bridge only chooses the account and swaps the request's `Authorization` key.
The built-in free adapter performs the same account selection inside its own
stream loop.

```yaml
- id: opencode-go-session-header
  name: dsh-opencode-session
  config:
    providers: [opencode, opencode-go, opencode-go-responses, opencode-go-anthropic]
    pool:
      enabled: true
      providers: [opencode-go, opencode-go-responses, opencode-go-anthropic, opencode-free]
      strategy: round-robin
      stickySessions: true
      usageProbe:
        enabled: true
        url: https://opencode.ai/zen/go/v1/usage
        intervalMs: 60000
        thresholdPercent: 95
        timeoutMs: 5000
      accounts:
        - id: main
          apiKeyEnv: OPENCODE_GO_API_KEY
        - id: backup
          apiKeyEnv: OPENCODE_GO_API_KEY_2
      rateLimitCooldownMs: 600000
      quotaCooldownMs: 1800000
      authCooldownMs: 86400000
```

- `accounts` — string shorthand (`OPENCODE_GO_API_KEY_2`) or `{id, apiKeyEnv}`
  entries. `apiKeyEnv` is a DSH credential reference resolved on every request
  (credentials service first, then `process.env`), so adding or rotating a key
  needs no restart. Never put the raw key in the plugin config.
- `providers` — routes whose requests draw from the pool. Default
  `[opencode-go]`. Add `opencode-go-responses` / `opencode-go-anthropic` when
  your profile uses those split routes, and `opencode-free` to pool the
  authenticated Go free-model lane. The anonymous Zen free lane is never pooled
  even if its route is listed.
- `strategy` — `round-robin` (default) spreads new conversations across healthy
  accounts and keeps each conversation sticky to its assigned account across
  turns (bounded LRU affinity, 1024 sessions), preserving prompt-cache affinity.
  Set `stickySessions: false` to rotate on every request instead (each request
  moves to the next healthy account, at the cost of prompt-cache affinity).
  `fill-first` always uses the earliest configured healthy account and moves to
  the next only while it is cooling.
- `usageProbe` — optional proactive quota guard, enabled by default only when
  this block (or `true`) is present. The pool warms the official
  `GET https://opencode.ai/zen/go/v1/usage` endpoint for each account when it
  activates and refreshes it on a background timer every `intervalMs` (default
  60 s; `timeoutMs` default 5 s). The response's `rolling`, `weekly` and
  `monthly` meters already report `percent`, `status` and `resetsAt`. An
  account is cooled until the latest reset among its breached meters when any
  meter is `rate-limited` (`USAGE_LIMITED`) or reaches `thresholdPercent`
  (default 95, `USAGE_THRESHOLD`). A later probe that shows the account
  underneath the threshold releases that guard. Only the first-ever reading
  for an account waits during selection, so a freshly configured key is
  guarded immediately; after that an expired reading is served from cache
  (stale-while-revalidate) while one background probe refreshes it. Model
  requests therefore never wait for the usage endpoint's latency or timeout
  again. A failed probe logs a warning, does not block traffic, keeps any
  previous reading, and is retried after one interval. A probe overlapping a
  credential rotation is aborted and its old-key result discarded. The probe
  uses the raw fetch, so it is not session-patched.
- Cooldowns — HTTP `429` cools as `RATE_LIMIT`, `402` as `QUOTA`, and a
  credential-level `401`/`403` as `AUTH`. A provider `retry-after` wins; the
  fallback defaults above are clamped to 1 minute … 24 hours. A model-level
  refusal (for example a 403 saying the model is not included in the plan) is
  not blamed on the account and neither cools nor rotates it.
- Failover — a pre-stream `401`/`402`/`403`/`429` on one key retries the same
  request on the next healthy key when its body is replayable (ordinary JSON
  requests are). An in-band finish error `RATE_LIMIT` / `QUOTA` / `AUTH` also
  cools the account that produced it, so the next call moves to another key.
  `5xx`, transport errors and `400` are left to DSH's normal retry policy.
- Exhaustion — when every account is cooling, the paid-route bridge answers
  locally with `429`, a `retry-after` for the earliest recovery and error type
  `opencode_go_pool_exhausted`, without calling upstream. The built-in free
  adapter ends with a `RATE_LIMIT` failure carrying the earliest recovery time.
  When no pooled credential resolves at all on a paid route, the original
  request falls through untouched; on the pooled free route it fails with
  `MISSING_CREDENTIAL`.
- Maintenance — each key's current secret is fingerprinted in memory. Changing
  a stored credential value resets that account's cooldown and cached usage
  immediately; removing a credential clears its cached usage and cooldown and
  marks it unconfigured. State and counters reset when the process restarts.
  Transitions log `[opencode-go-pool] account "<id>" ...` through the DSH
  logger. The exported `createOpenCodeGoPool(...).snapshot()` returns
  secret-free account diagnostics (configured, health, cooldown code/until,
  attempts, successes, failures, cached usage meters and usage probe error
  time), and `pool.refresh(force?)` refreshes those facts on demand.

### Checking keys and usage

Run `/opencode-pool` in DSH for a per-account report: strategy, credential refs,
whether each key is configured, cooldown code and remaining time, rolling /
weekly / monthly used percentages with reset times, probe failures, and request
counts. `/opencode-pool refresh` bypasses the usage cache for an immediate
probe; without arguments the cached reading is reused while fresh.

Example report while the optional backup credential is still unset:

```text
OpenCode Go 账号池 · round-robin（每次请求轮换）
用量探测：每 60s，阈值 95%（用量为已用百分比；/opencode-pool refresh 强制刷新）

main (OPENCODE_GO_API_KEY) · 可用
  用量：5h 滚动 4%，重置 2026-12-27 02:54 · 周 20%，重置 2026-12-28 08:00 · 月 84%，重置 2027-01-02 14:49

backup (OPENCODE_GO_API_KEY_2) · 密钥未配置（跳过）

共 2 个账号：1 可用 · 0 冷却中 · 1 未配置
```

The report never prints a key value or bearer token. A missing credential
reference (for example `OPENCODE_GO_API_KEY_2` before the second key is stored)
is listed as unconfigured and skipped. This command complements the existing
`dsh-usage-plus` composer strip: that strip reads the current route's single
configured credential, while `/opencode-pool` reports every pooled account,
which is what you need when requests rotate between keys.

### Configuring and maintaining keys in the plugin page

Open **Plugins → Installed plugins → dsh-opencode-session** (in Chinese,
**插件 → 已安装插件 → OpenCode 模型、会话头与账号池**). Below the guide and
illustration, the **Account pool settings & maintenance** panel shows:

- **Accounts & keys** — one card per configured account with its credential
  reference, availability (available / cooling down / missing key), cooldown
  reason and recovery time, request / success / failure counters, last used
  time, and the official rolling, weekly and monthly used percentages with
  their reset times. A key from the credential store is shown only as the
  provider's masked preview; environment-sourced keys show their source and
  no value.
- **Set / update key** — on the backup (`backup`, `OPENCODE_GO_API_KEY_2`) or
  any other account row, choose **Set key** or **Update key**, paste the API
  key into the write-only password field and save. The value is written with
  `ctx.credentials.set()` to the DSH credential store, never to plugin
  configuration, and is never returned to the browser. The next model request
  resolves it immediately; rotating a key resets that account's cooldown and
  cached usage. **Clear key** unsets the stored value (an environment or
  `.env` fallback keeps applying if present).
- **Add / remove account** — **Add account** takes an account id, a credential
  reference (defaults to the next unused `OPENCODE_GO_API_KEY_<n>`) and an
  optional key to save immediately. **Remove account** removes the account from
  `pool.accounts`; when the key is stored, the confirmation can also delete it
  from the credential store. A credential reference shared by another account
  is never deleted.
- **Pool settings** — enable/disable the pool, choose `round-robin` or
  `fill-first`, toggle sticky sessions, enable or disable proactive usage
  probing, adjust its threshold / interval / timeout, and tune the 429, 402
  and 401/403 cooldown fallbacks. Saving validates the values, writes through
  `configEditor.edit()` to this row only, then reloads the plugin
  configuration; all other rows, channels, header rules and provider routes
  are preserved.
- **Refresh usage** — probes every configured account immediately and updates
  the meters; the page also polls cached status while open and refreshes
  stale usage on its normal interval. Request counters are process-local and
  reset on restart; quota percentages come from the official usage endpoint.

The panel talks only to same-origin, loopback-fenced routes under
`/api/dsh-opencode-session/` registered on the optional Host `webServer`, so a
profile without the Web client keeps working unchanged. If the DSH credential
store reports its writer lock as busy, the page shows a retryable error
instead of claiming the key was saved. DSH serializes credential writes with
`$DSH_HOME/.credentials.yaml.lock`; if saving keeps failing, close other DSH
processes and retry, and remove a leftover lock file only after DSH is fully
closed and no writer is active (an empty lock from an interrupted process is
not taken over automatically).

The route's own provider credential (for example `opencode-go`'s configured
`OPENCODE_GO_API_KEY`) must still resolve once so the built-in adapter reaches
the fetch bridge; the pool then overrides the key per request. Keep that
reference present and include it in `accounts` if it should also carry traffic.
Account selection covers inference calls under `llm/stream` and the built-in
free adapter's chat streams; a provider's separate `GET /models` listing is not
pooled.

## Configuration

The plugin row lives in the bundle's `cordis.patch.yml`; all keys are optional.
The pool settings and accounts can also be edited from the management page
above; this YAML remains the complete reference:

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
        # modelSync:                         # auto-sync OpenCode Go models
        #   enabled: true
        #   intervalMs: 21600000              # 6 hours
        #   provider: opencode-go
        #   includeFree: true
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
        # hideUnavailable: true              # hide recently refused models
        # rateLimitCooldownMs: 600000        # 429 without retry-after
        # headers: {x-team: platform}        # extra headers, merged last
        # streamIdleTimeoutMs: 120000        # 0/false disables the idle timeout
        # sessionIdMode: auto                # 'auto' | 'session-id' | 'opencode'
        # userAgent: opencode/latest/2.0.26/cli
        # fallbackModels:                    # free-limit fallback (spends Go quota)
        #   deepseek-v4.1-flash-free: deepseek-v4.1-flash
        # fallbackBaseURL: https://opencode.ai/inference/go/v1
        # ── OpenCode Go account pool (off until accounts exist) ──
        # pool:
        #   enabled: true
        #   providers: [opencode-go, opencode-free]   # authenticated Go lanes only
        #   strategy: round-robin
        #   stickySessions: true
        #   usageProbe:
        #     enabled: true
        #     url: https://opencode.ai/zen/go/v1/usage
        #     intervalMs: 60000
        #     thresholdPercent: 95
        #     timeoutMs: 5000
        #   accounts:
        #     - id: main
        #       apiKeyEnv: OPENCODE_GO_API_KEY
        #     - id: backup
        #       apiKeyEnv: OPENCODE_GO_API_KEY_2
        #   rateLimitCooldownMs: 600000
        #   quotaCooldownMs: 1800000
        #   authCooldownMs: 86400000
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
- `apiKeyEnv` — credential reference resolved before every request for the
  catalog and non-pooled streams. When the route is listed in `pool.providers`,
  authenticated chat streams use the pooled accounts instead.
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
- `hideUnavailable` — keep models that recently refused a real request out of
  the advertised catalog until their cooldown ends. Default `true`; `false`
  advertises the raw endpoint listing (a model whose last request was a `429`
  stays visible and pickable).
- `rateLimitCooldownMs` — fallback cooldown for a `429` that carries no usable
  `retry-after` (default 10 minutes). Clamped to 1 minute … 24 hours.
- `headers` — extra request headers merged **last**, so they may override
  `authorization`, `user-agent` or any OpenCode header. Use it for an account
  session token, a team/project header or a different client identity; values are
  never logged.
- `streamIdleTimeoutMs` — abort a response stream that produced no chunk for that
  long (default 120000 = 2 minutes; `0` or `false` disables it). The caller's
  abort signal cannot catch this case, because a stalled socket emits no event.
- `sessionIdMode` — `auto` (default): authenticated routes send the DSH session
  id verbatim; `anonymous: true` sends an official-client-shaped id derived
  from it. Force `session-id` or `opencode` to override.
- `userAgent` — override the OpenCode client User-Agent
  (`opencode/<channel>/<version>/<client>`, major version >= 2).
- `fallbackModels` — optional map from an advertised free model id to a Go-plan
  model id. Used only when the free lane answers a `FreeUsageLimitError` `429`:
  the same request is retried through `fallbackBaseURL` with the mapped model,
  and the limited lane is skipped until its reset window ends. This consumes
  Go-plan quota. Must be set on the affected channel when `channels` is used.
- `fallbackBaseURL` — authenticated endpoint for `fallbackModels`; defaults to
  `https://opencode.ai/inference/go/v1`.
- `modelSync` — optional automatic model-list sync (off unless present; `true`
  uses defaults). `intervalMs` sets the periodic refresh; `provider` selects
  the pi-ai provider key (default `opencode-go`); `includeFree` (default
  `true`) includes upstream free chat models in the paid route's list.
  `entryId` (default `llm-pi-ai`) and `url` override the target profile row and
  `/models` endpoint. Sync uses the target's `apiKeyEnv` credential (fallback
  `OPENCODE_GO_API_KEY`).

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
   When `pool` is configured for the call's route, the same bridge also picks a
   healthy account, overrides `Authorization`, and applies the cooldown/failover
   rules above. With `usageProbe` enabled, it warms the Go usage meters at
   startup, then keeps them fresh on a background timer; model-request
   selection reads only the cached meters after the first reading per account
   and never waits for the usage endpoint. Probes use the raw fetch rather
   than the patched bridge. Concurrent requests share one in-flight credential
   resolution, and a conversation already pinned to a healthy account takes a
   fast path that skips the global rotation queue (the account is re-checked
   for health and affinity after resolution).
   Built-in free lanes are excluded from this fetch bridge: the authenticated
   Go free adapter selects pool accounts itself so its `x-opencode-project` and
   authorization stay tied to the same key, while the anonymous Zen lane stays
   keyless.
3. The adapter registers itself with `ctx.llm.registerAdapter([route], adapter)`
   inside a `ctx.effect`. It is a duck-typed `LlmAdapter` (no `@deepseek-ai/*`
   import): `providerInfo`, `providerRetryPolicy`, `imageRequestPricing`,
   `imageRequestTarget`, `listModels`, `resolveModel`, `prepareCall` and
   `stream`. `listModels` reads the same catalog cache `stream` uses and hides
   any model whose cooldown window is still in force (see *The catalog follows
   what actually works*); `resolveModel` loads that cache too, so capacities and
   thinking ladders stay accurate even before the first listing. `stream` posts
   an OpenAI-style `chat/completions` request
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
- **Availability cooldowns** — a model that answered `429`/`402`/a plan refusal
  is hidden from the selector for its window (see *The catalog follows what
  actually works*). On a pooled free route, account-scoped `401`/`402`/`403`/
  `429` failures cool the account and rotate instead of hiding the model.
  The table lives in the adapter instance, so a restart clears it, and a model
  hidden for a stale reason returns when its window ends. `hideUnavailable:
  false` advertises the raw endpoint listing instead.
- **Idle streams** — a stream that stalls for `streamIdleTimeoutMs` ends with a
  retryable `TRANSPORT` failure (`ERR_STREAM_IDLE`-style message in
  `failure.message`); raise the value for models that legitimately think for
  longer before their first chunk.
- **Account pool boundaries** — external provider routes are pooled through
  `globalThis.fetch` under an `llm/stream` call; the built-in authenticated free
  adapter selects accounts inside its own stream loop. A non-replayable request
  body is not retried after a failed attempt; model listing calls and unrelated
  fetches keep using the route's original key. Pool health, usage cache and
  stats are process-local, so restart clears them. Usage probing requires
  network access to the configured usage URL and one request per account per
  interval. After the first reading, an expired cached reading is served
  stale-while-revalidate: a request selected before the background refresh
  lands can still use an account whose new reading crosses the threshold; the
  next selection sees the refreshed guard.
- **Free-limit fallback** — the anonymous free lane's per-egress-IP quota is
  controlled upstream; `fallbackModels` trades that wall for Go-plan usage on
  the mapped model. The lane reset window and breaker are process-local. An
  in-band SSE free-limit error after the stream started is not replayed; only a
  pre-stream `429` triggers the fallback. Fallback requires either a resolvable
  `apiKeyEnv` or pooled accounts.
- **Model sync** — sync reads `/models` with the profile's Go credential and
  needs the profile `configEditor`; a row overridden by the home patch or a
  command-line overlay cannot be saved, and the existing list stays in place.
  It updates only the target pi-ai provider's `models` list, not
  `subagent-model-selection-settings.allowedModels` or custom fallback maps.
  New upstream model ids receive text/image modalities and capacities from
  `/models`; thinking ladders are only as rich as pi-ai's installed catalog
  and the profile's fields. Models absent from the installed pi-ai catalog are
  skipped (as above).
- **Attribution trade-off** — provider requests carry the OpenCode client
  User-Agent (required by the free-lane shape gate) rather than the standard
  harness User-Agent. Keep that in mind if you route other traffic through this
  provider.
- **Reasoning effort** — the provider does not advertise a reasoning-effort
  menu; a caller-supplied `reasoningEffort` is forwarded as `reasoning_effort`
  only when present.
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
node --check lib/admin.js
node --check client.js
npm test        # header, adapter, pool, model sync, admin API and client registration tests
npm run bench:hotpath   # account-pool hot-path microbenchmark (fresh / stale / burst)
```

## Publishing (for maintainers)

The package is plain ESM JavaScript with zero dependencies; `npm test` runs
automatically via `prepublishOnly`.

```sh
npm login                       # once, with your npm account
npm pack --dry-run              # preview exactly what lands in the tarball
npm publish                     # files = lib/, client.js, cordis.patch.yml, README.md, locale/, docs/, icon.svg
```

## License

MIT
