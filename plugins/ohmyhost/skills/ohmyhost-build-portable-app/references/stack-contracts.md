# Portable application contracts

Use this reference only when implementing framework or capability code. Product decisions come from `ohmyhost init` and the public CLI, not from provider examples.

For a new app in chat, follow the [Vite and API companion workflow](chat-stack.md).
Use the [source pointers](source-pointers.md) for exact package and configuration rules.

## Source and compatibility

- Pin exactly one of `npm`, `pnpm`, `yarn`, or `bun` in `packageManager` and commit exactly one matching frozen lockfile. A chat-built app starts from the `vite-react` template and its lockfile and edits only `package.json`; when the saved pnpm manifest differs, preview and build may resolve added dependencies while preserving every saved pin, and the update stays in the build or preview, and a missing package or version fails with a line that names it. The direct build commands are `npm run build`, `pnpm run build`, `yarn run build`, or `bun run build`. Bun is pinned to `1.2.22`, and Yarn must be 3.0.0 or later (for example `yarn@4.9.4`). Installs are frozen and skip lifecycle scripts (`--ignore-scripts`, or Yarn `--mode=skip-build`); commit generated inputs instead of depending on postinstall. Yarn installs with the `node-modules` linker even when `.yarnrc.yml` selects Plug'n'Play.
- Supported framework config extensions are `.js`, `.mjs`, and `.ts`.
- Next.js, Vite and TanStack Start need at least their security floor, with no upper bound: Next `16.4.5`, Vite `5.4.6`, TanStack Start `1.168.60`; older releases, prereleases and older majors are refused. The GitHub Advisory Database published [GHSA-mfr8-8qww-v76h](https://github.com/advisories/GHSA-mfr8-8qww-v76h) on 16 November 2026: it affects Next.js 16.3.0 through 16.4.4 and is fixed in 16.4.5. Next.js 16.4.0 and older 16.x releases had already been refused following the 22 October 2026 security advisories. The version that `package-lock.json` (v2/v3) or `pnpm-lock.yaml` (v6/v9) resolves decides when it represents the current specifier. For pnpm v9 importer drift or an unresolved version, admission checks the exact version or `^`/`~` range in `package.json`; a range spanning the floor is `pending` until the build checks the installed version. Passing this check does not guarantee that a later release builds; OpenNext, for example, refuses a Next major it does not support yet. Next.js 15 builds stopped on 21 October 2026, when the pinned OpenNext started refusing Next.js 15 as an unsupported major; a Next.js 15 app now moves to Next.js 16.4.5 or later. Use Next.js 16 for new work. A deployment that is already live keeps running, but an affected app remains exposed until rebuilt on a fixed release.
- `package.json` scripts.build is exactly `next build` or `next build --webpack` for Next.js. Vite and TanStack Start use `vite build`, optionally with one `tsc`, `tsc --noEmit`, `tsc -b` or `tsc --build` stage before or after it joined by `&&`. Arbitrary preparation, `cd`, traversal and lifecycle hooks are outside this build contract. Builds use Node.js 24 and stop after eight minutes; runtime secrets are absent from the build. Commit intentional public build values. Gzipped Worker limits are 10 MiB for Next.js and 5 MiB for other Workers. Ordinary public static assets are limited to 10 MiB per file and 25 MiB/1,000 files in total; a static runtime also needs `index.html`. The complete deployment archive, including public assets, private SSG cache, Worker modules, migrations and archive metadata, is at most 30 MiB compressed and 64 MiB expanded.
- The platform supplies OpenNext `1.20.9` and Wrangler `4.125.0` for hosted builds. Keep dependencies used by application code, such as `@opennextjs/cloudflare` for `getCloudflareContext`, in the app’s matching manifest and lockfile. Leave generated deployment configuration, platform bindings and `OHMYHOST_BASE_PATH` to the hosting service.
- Hosted Web Crypto PBKDF2 (`deriveBits` and `deriveKey`) allows at most 100,000 iterations even when local `wrangler dev` accepts more, so use Native Auth (scrypt) for passwords or keep PBKDF2 within the hosted limit.

## The customer chooses application authentication

For new login flows, choose ohmyho.st Native Auth first when the project meets its rollout and readiness requirements. Hosted Native Auth handles passwords in a private platform Worker. Hosting does not automatically add end-user authentication. The customer or their agent integrates the chosen library/service into the application and owns its user flows, authorization and provider account/configuration. This is separate from WorkOS authenticating the customer to ohmyho.st, `ohmyhost login`, `OHMYHOST_TOKEN`, GitHub consent and protected Dev browser access. Never reuse ohmyho.st's WorkOS tenant, platform keys or agent token for an application's users.

The supported application-auth interfaces include [Better Auth](https://better-auth.com/docs/installation) and customer-owned [WorkOS AuthKit](https://workos.com/docs/authkit/). Better Auth has retained integration proof; hosted WorkOS Next.js has proof, while other framework/provider combinations need their own hosted evidence. Other OAuth/OIDC integrations must satisfy the actual browser, server, secrets and egress contracts and pass their application tests; a declared origin does not establish complete provider support. Public applications need no auth. Keep other existing customer choices; framework/runtime capability checks apply equally to all dependencies. Use the provider's current first-party SDK/guide for the actual browser or server runtime. Browser integrations use their documented public client identifiers and origin/callback settings; do not request or expose server API/client secrets in a Vite browser bundle. Server integrations use only customer-owned server runtime secrets.

The existing structured platform auth integration accepts `none` or pinned `better-auth`. `none` disables only that managed integration; it does not mean that the application has no login. Do not invent `auth.provider: workos` or another unsupported configuration field. Init reports `application-auth-review` for recognized, unselected auth SDK evidence without enabling managed database/auth/mail. Selecting the optional managed Better Auth integration requires explicit `auth.provider: better-auth` and `database.enabled: true`, with Better Auth pinned exactly to `1.7.7`. Managed mail is optional for verified-user/session/token flows. The private bridge uses ohmyho.st Mail for verification/reset sends; those calls need `mail.enabled: true`, Paid access and the customer's verified sender. For a custom Resend callback, preserve the application-owned Better Auth handler with `auth.provider: none`; that choice disables only the managed bridge, not application login. Preserve the selected auth and sender. An ordinary Better Auth or mail SDK dependency selects no managed capability. A detected mail SDK is also evidence to review, not consent to enable Paid platform mail. Database migration files are separate evidence and do not identify an auth provider. Source admission does not reject SDKs by vendor name; the actual runtime, egress, migration and artifact contracts still apply. Older installed clients/platforms may report `better-auth-conversion` or `supabase_migration_required`: discover/update the installed release and report its limitation instead of treating it as consent to replace auth or delete users.

The released password-first `auth.provider: omh-native` path is restricted to projects approved by the existing launch allowlist and explicitly selects an Omh-operated, headless end-user directory. It requires Paid access, the customer's own verified sender authorized for the project, and a verified application identity on the same registrable main domain as that sender, plus a canonical origin; read readiness before claiming activation. Google and GitHub activation is restricted to projects on the Native Auth launch allowlist. Each provider starts disabled and requires its own customer-owned OAuth application and credentials for that environment. It uses a separately metered project Auth database and separate Dev/Prod directories, even when business data is shared. Native alone does not require a business database or turn static Vite/Astro into a server; static files remain public. The app owns login screens and authorizes its business records after server-side session validation. Native reserves `/api/auth/v1`; detected literal route conflicts must move, and dynamic routes under that namespace are shadowed. Keep an existing customer provider unless the customer chooses otherwise, and never copy users or provider secrets between environments. Source deployment declares capability; an Owner pause survives redeployment. Configuration and user administration are Owner-only. Set the approved canonical origin and application-owned form paths through Owner configuration; `primary` selects the primary origin. The default allowed redirects are `/`, `/login`, `/reset-password` and `/accept-invitation`; reset and invitation paths must belong to the selected allowlist. Paths are local and contain no query, fragment, escapes or dot segments. Changing origin fences existing sessions and pending flows. An unavailable runtime is an error, not proof that a user is signed out. Native management commands and tools require CLI and MCP 0.1.50 or newer. Verify the approved project's readiness and real hosted flow; this release does not qualify every project, environment or lifecycle operation. General availability, performance and recovery qualification remain open.

For Native Google or GitHub sign-in, select the project and logical environment. Read `native_auth_config_get` for the current revision and `native_auth_provider_get` for the exact `callbackUrl`. If the callback is null, first configure the approved canonical origin. The customer registers that URL with their Google Web OAuth client or GitHub OAuth App. Prepare `native_auth_provider_secret_input_request` with the provider, current revision, client ID and `enabled: true`. In remote MCP the customer enters the secret into the protected portal while signed in as the connected account. In local MCP use the returned stdin-only command. Read back provider status before wiring `signIn.social` with an approved same-origin return path. Keep Dev and Prod credentials isolated. Confirm the provider callback, protected access and logout on the deployed environment. See the [application authentication guide](https://docs.ohmyho.st/application-auth).

For browser signup, verification and password-reset mail operations, create an operation key before the first call with `createNativeAuthIdempotencyKey()` and pass it as `headers: { 'Idempotency-Key': key }` in the Better Auth fetch options. Retain the same key for a retry after an uncertain result; do not automatically retry a mutation with a new key. A 503 from these operations means the message was not delivered: the platform does not retry the send itself, so replay the same request with the same key within an hour to deliver it. The SDK may generate a fallback, but does not return that generated key after a lost response, so a caller cannot safely recover it later.

`BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` are reserved for the platform-managed integration and cannot be set through the customer secret command. An application that owns its Better Auth setup uses its own secret name, for example `APP_AUTH_SECRET`, and maps that value explicitly to Better Auth's `secret` option. Use an application-owned `APP_URL` for its `baseURL`; it must match the trusted Dev/Prod origin. Do not enable managed auth merely to acquire that name or weaken the reserved-name check. Keep platform-owned credentials and application-owned auth configuration separate.

For the agent's feedback, state:

- The customer's chosen/existing auth system, whether it runs in the app or externally, and the evidence for runtime/SDK compatibility. Preserve the choice unless the customer authorizes a change.
- Missing configuration: customer-owned provider tenant/project, exact Dev/Prod login/callback/logout origins, necessary egress destinations and required secret **names**. Use the normal secret handoff for values: the CLI stdin command locally for a customer at a terminal, `secret_form_request` locally for one without, or, from a native chat, a `secret_input_request` link for an application secret. Public client IDs/publishable keys are different from private API keys; follow that provider's documentation.
- Who stores users/sessions and who sends verification/reset mail. An external provider's mail does not automatically need ohmyho.st mail or Paid access. The managed Better Auth bridge requires its database and sends its email actions through ohmyho.st Mail from the customer's own verified sender (ohmyho.st has no sender of its own); verified-user/session/token flows need no sender. Keep a custom Resend callback in the application-owned Better Auth handler. Only calls through managed ohmyho.st Mail need its capability, Paid access and verified sender; missing sender for that capability is `mail_domain_required`. Report that dependency instead of removing email verification.
- What was tested: sign-in, callback, authenticated and forbidden access, session handling and sign-out on the real application. For isolated environments, keep auth configuration/sessions/data isolated and register both callback origins; promotion must not copy Dev users or private credentials to Prod.
- The specific blocker or next action. Keep “customer configuration missing”, “runtime incompatible” and “not yet verified” distinct in the explanation; these are explanatory categories, not new API error codes. Report a suspected platform limitation through feedback, without credentials or user records.

Example feedback: “This app uses your WorkOS AuthKit account. The ohmyho.st CLI login is separate. Configure this app's Dev/Prod callback URLs and the listed server-secret names. End-user login is not verified until the deployed callback and protected-route tests pass.”

## PostgreSQL and Auth

- Access to ohmyho.st-managed PostgreSQL uses `OHMYHOST_DATABASE`. Database-provider management, direct migration credentials and managed connection URLs are platform-private. This does not forbid a customer's compatible auth SDK from calling their own external identity provider.
- Call the database with `createPrivateDatabaseClient` from `@ohmyhost/customer-runtime`; see [database-runtime.md](database-runtime.md) for the working example, what is not available and what it costs. There is no connection string or customer socket; interactive transactions use the bounded `withConnection(callback)` scope. Keep canonical expand-only migrations under the path reported by init.
- A held scope allows two concurrent transaction/auth connections per physical data area (shared Dev/Prod share them), 100 statements, 30 seconds total and five seconds idle. Close it before storage transfers, email, AI calls or other network waits. An adapter for an existing acquire/close port must release the underlying scope in `finally`; never keep a request-wide transaction open while processing a file.
- An optional Kysely `0.29.5` dialect is available from `@ohmyhost/customer-runtime/database-kysely`: `createPrivateDatabaseDialect(env.OHMYHOST_DATABASE)` for `new Kysely({ dialect })`. Its `db.transaction().execute(async trx => ...)` uses the actual leased connection with BEGIN/COMMIT or ROLLBACK and close; the same bounds apply. For application-owned Better Auth `1.7.7`, use its own migrated schema, normally `public`: `database: { db: db.withSchema("public"), type: "postgres", transaction: true }`. This is separate from the managed auth-lane bridge; `auth.provider: none` provisions no auth tables. The library transaction path is tested; hosted signup/mail still needs application verification. This does not claim Drizzle transaction support.
- For application-owned Better Auth, [initialize once per Worker isolate](#app-owned-password-hashing) and set `advanced.database.validateSchema: false` when migrations apply and validate the auth schema before deployment.
- SQL `DATE` and `date[]` elements retain the `YYYY-MM-DD` wire string. They are calendar days, not timezone-bearing JavaScript dates; preserve existing timestamp decoding and normalize only the field that the application's contract requires.
- When the customer selects the verified Better Auth integration, it owns schema `auth`, UUID IDs, `/api/auth`, secure host-only cookies, database sessions, verification/reset callbacks, and session revocation. Mail is selected separately; preserve the customer's configured sender. Authorization remains explicit in each use case.
- Read hosted secrets/bindings from the framework context: for Next.js on this runtime, `getCloudflareContext({ async: true }).env`. Keep an explicit local test adapter where useful, but do not activate a localhost-only test factory in production or trust the request Host header as configuration. Check the session, tenant and application repositories through the same hosted database adapter as health.
- A newly isolated database can have correct tables but no tenant, administrator or application configuration. Use the application's existing, owner-authorized bootstrap/seed path with its real password hashing and tenant/membership rules. Keep this as a controlled one-off script or existing private administrative workflow; do not add a public bootstrap route or a production test-mode switch. Verify login after bootstrap, without copying Dev users into Prod.

- For interactive work a customer can issue a time-bound direct PostgreSQL login with `ohmyhost database access create` / MCP `database_access_create` (mode `read` or `write`, 5 minutes to 24 hours, at most three active per environment) and open it with `ohmyhost database psql`. The connection URI and `psql` command are returned exactly once: use them immediately, never store or commit a connection string or password, and revoke the credential when finished. Such a login can never change schema, and it gets no implicit row bypass: its holder can set `ohmyhost.request_claims` and act as any application user, so treat a credential as read (or write) access to all application rows. Application code keeps using `OHMYHOST_DATABASE`.

Application background: [Better Auth PostgreSQL](https://better-auth.com/docs/adapters/postgresql). Customer code uses the scoped database binding; provider connection examples do not replace it.

## Files, mail, functions, and secrets

- Import the storage client from `@ohmyhost/customer-runtime/storage`. The Storage Gateway owns raw R2 bindings, signed operations, quotas, receipts, and cleanup. `storage.jurisdiction` accepts `us` or `eu` and must match the project's recorded R2 bucket jurisdiction, including an existing bucket reservation. Existing buckets retain their location through a database or project-region migration; do not rewrite their configuration to the current project region. For a project without a recorded bucket or reservation, the chosen project region is used (`--region`, default `us`). A mismatch fails the plan with `storage_jurisdiction_conflict`. Read the `Storage jurisdiction` line in `ohmyhost project context --project ULID --json` (MCP `project_context_get`) before changing storage configuration. If it reports `unavailable`, report the request through feedback; do not substitute the current project region. `ohmyhost init` is offline: it writes `us` unless `--region eu` is supplied and preserves an existing configuration. Preserve established storage configuration when resuming a project; use its chosen region only when preparing new storage.
- Upgrade the CLI/MCP to the current published version first. Then install the runtime under its import name with this exact line in the `dependencies` of `package.json`: `"@ohmyhost/customer-runtime": "npm:@amerged/ohmyhost-runtime@0.1.82"`. The `vite-react` starter already contains it and its lockfile resolves it: never remove it, and a chat client without init or npm keeps that line and adds no other spec. A local checkout may read the current version from what init reports under `runtime.packages.customerRuntime` (`companion.packages.customerRuntime` and `worker.packages.customerRuntime` are equivalent fields); the form is always `"@ohmyhost/customer-runtime": "npm:@amerged/ohmyhost-runtime@<version>"`. Refresh and commit the lockfile with the project's package manager. Every `@ohmyhost/customer-runtime/*` import stays unchanged. A bare `@ohmyhost/customer-runtime` version fails the platform build, and an `https://ohmyho.st/releases/…` runtime URL stops resolving once a later release replaces the website downloads, so replace such a URL with the alias. Use the version init reports; older runtime versions carry no compatibility promise.
- A storage-enabled deployment needs four runtime values and **no** `FILES` bucket binding: the plain values `OHMYHOST_STORAGE_GATEWAY_URL`, `OHMYHOST_PROJECT_ID`, `OHMYHOST_ENVIRONMENT_ID`, and the secret `OHMYHOST_STORAGE_KEY`. Resolve them from the server framework context or Worker request and use `(request) => fetch(request, { redirect: "manual" })` for both `fetch` and `capabilityFetch`. A legacy customer gateway binding may remain attached until a later platform release removes it; that transport is unsupported. Invalid options answer non-retryable `gateway_configuration_invalid` naming the option; the clients run only on the server.
- The gateway hop is global `fetch` to `OHMYHOST_STORAGE_GATEWAY_URL`: the egress policy handles the injected origin and forwards supported fixed POST routes to the private gateway. The origin is allowed automatically, does not count among the 11 customer origins, and never goes in `runtime.egress.allow`. Signed R2 URLs use global `fetch` too. Non-retryable 403 `gateway_not_enabled` means enable the capability and redeploy; 403 `gateway_route_denied` means use the current client's supported route, method and query. Neither is fixed by editing the allow-list. Mail and storage share a project-keyed Cloudflare limiter of 1,200 calls per minute per Cloudflare location; it is approximate rather than a globally strict quota. 429 `gateway_rate_limited` and transient 503 `gateway_unavailable` are retryable with a delay and the original idempotency keys. Malformed/non-JSON answers are `gateway_response_invalid` with the received status and no upstream text.
- Files are create-once logical names within an immutable data area: shared Dev/Prod use one namespace, isolated environments use separate namespaces. Each name is at most 512 UTF-8 bytes; slash-separated segments start/end with letters or digits and contain only letters, digits, `.`, `_` and `-`, with no traversal. Idempotency keys are 1–128 letters/digits/`._:-`. Content type is a lowercase `type/subtype` without parameters. Uploads and the physical bucket quota are at most 1 GiB, including open reservations; signed capabilities last five minutes. A deletion never makes a used name reusable inside that identity. A reset creates a fresh namespace, so the same logical name can be used again. `storage_quota_exceeded` needs deleting unneeded objects or a smaller upload; `storage_conflict` needs resolving the original name/key receipt rather than retrying a conflicting payload. `storage_upload_expired` needs a new objectKey and idempotencyKey. `storage_delete_pending` means wait until retryAt, then repeat the original deletion; `data_change_in_progress` means observe that operation; `storage_binding_data_changed` means this environment's data area changed during the request: read its current state and issue a new request. After an isolate or reset, redeploy the affected environment before relying on its files: until then a previous deployment follows the environment's current file area while its database calls already fail. Data assignment changes retain exact existing locators, without moving blobs.
- Store a file with `upload` (or `reserveUpload` &rarr; PUT to the signed URL &rarr; `completeUpload`) and serve it with `createSignedRead`; `deleteObject` releases quota. If `ohmyhost.yaml` declares storage while no source calls `createPrivateStorageClient`, init blocks `storage_client_missing` instead of reporting a clean deployment that fails at the first upload. After uncertain completion, repeat `upload()` with the same bytes, objectKey and idempotencyKey: a create-only PUT's 412 completes the existing reservation. `storage_upload_rejected` is retryable only for 5xx or 429. For recoverable multi-object work, persist reservation/transfer IDs and cleanup progress before transfers; call `completeUpload(transferId)` to reconcile.
- `readMany({ objectKeys })` reads 1–4,000 distinct logical keys through one streaming gateway call. Iterate every result and consume or cancel each found body before the next item; `not_found` is explicit. Completion requires the final frame and exact EOF. Malformed, oversized or truncated framing fails as `gateway_response_invalid`; an aborted read is not a completed batch. `deleteMany({ objects: [{ objectKey, idempotencyKey }] })` accepts the same key limit and distinct per-object keys. Its ordered outcomes are completed, pending with retryAt, or failed with code/retryable. Control JSON/framing is at most 4 MiB, independent of streamed payload bytes. Keep an application manifest for selection/pagination; there is no bucket-list API. Persist outcomes and replay only pending/retryable items with their original keys.
- A completed deletion requires verified payload erasure; an accepted request, elapsed upload link or old absence receipt alone does not release quota. Prior conditional uploads cannot restore a completed file. Large or interrupted batches may acknowledge only a subset: retain all keys and retry pending/retryable items. `deleteMany` applies one configured deadline across headers and complete JSON; timeout does not undo durable per-file progress. Binary `readMany` keeps its bounded per-frame timeout and requires complete iteration.
- When the browser's CSP permits only same-origin connections, upload through an application route instead of exposing a provider URL or weakening CSP. Authorize an opaque, short-lived capability against the real upload reservation, tenant, MIME, byte length and expiry. Keep the platform storage key and signed R2 URLs server-side. Bound bytes while reading; an identical completed PUT retry may return success without writing again, while different bytes must conflict.
- For inspected private files, use a distinct staging key per capability and an immutable final key. Read the staged ETag conditionally, inspect those bounded bytes, write the final object and verify its metadata before committing the application record. Keep staging through the commit; use a durable, bounded cleanup journal afterward, fenced against active upload/processing work. A comment or an unconsumed outbox event is not a running cleanup path. Original downloads remain authorized, conditional and bounded; a signed GET URL is not a signed HEAD capability.
- Set upload limits to the smallest limit across ingress, storage, content inspection, downstream APIs and response handling. Reuse one application policy in browser hints, routes and provider adapters; a successful storage upload does not prove the parser or AI service can accept it. Preserve truthful decoder and validation failures.
- Use authenticated same-origin framework routes for bounded request work. Vite may use the companion source contract returned by init; TanStack Start and Next.js retain their native server routes/functions. A project without a web framework sets `runtime.mode: functions` and writes `src/ohmyhost/worker.ts` as a module Worker: `export default { async fetch(request, env, ctx) {…}, async scheduled(controller, env, ctx) {…} }`. It keeps `build.install` only and receives the same database, files, mail, secret and egress bindings as an edge app.
- Declare scheduled work only through `functions.crons` in `ohmyhost.yaml`: one to eight unique five-field UTC crons with a five-minute minimum. A field is `*` or one canonical integer; minute is an integer or `*/5` through `*/59`, never bare `*`. Sunday is `0`; ranges, lists, names and shortcuts are refused. Day-of-month and weekday must both match when both are fixed. The handler is the `scheduled(controller, env, ctx)` member of the **default export** of `src/ohmyhost/worker.ts` (functions runtime, Next.js, TanStack Start) or of the Vite companion `src/ohmyhost/companion.ts`. Named exports are never invoked; init blocks `worker_module_default_export_required` and `scheduled_handler_required` with the file path. The platform runs one attempt per cron and UTC minute with a 120-second deadline, retries a thrown error or platform failure up to three attempts, and honors `controller.noRetry()`. Retries retain the original `scheduledTime`, so make side effects idempotent. Dev and Prod schedules follow their own active deployments and can both write the same shared data; decide which owns a task. Finished runs are retained seven days. Each run is billed as one request plus its CPU credits. Runs are visible through `ohmyhost function runs` / MCP `function_runs_list` (per environment, newest first), not through deployment logs.
- `src/ohmyhost/worker.ts` is bundled by the platform on its own, outside the framework build: tsconfig `paths` resolve, but Vite-only aliases, framework virtual modules and modules that declare TanStack Start server functions or Next.js route handlers do not. Import plain application modules (repositories, storage and database clients from `@ohmyhost/customer-runtime/database`, `/storage` or `/mail`) and keep framework entry code out of the Worker module.
- HTTP and scheduled customer Workers have 50 ms CPU and ten subrequests per invocation. Network waiting does not consume CPU, but database, gateway and signed-object calls consume requests; batch and page work accordingly. A resource-limit dispatch failure answers HTTP 503 with `x-ohmyhost-error: runtime_resource_limit_exceeded`. A trusted Cloudflare outcome can later confirm `CPU_LIMIT_EXCEEDED` in the sampled deployment log, with the literal route path when available. A functions module must always export a default `fetch`, including a schedules-only application. Init blocks `functions.crons` on a static runtime as `runtime_mode_unsupported`.
- Select a small work batch and per-call timeouts that fit the 120-second scheduled deadline. Persist claims, retry state and cleanup progress before acknowledging work; close database scopes before provider calls. Import narrow runtime modules rather than barrel files that pull Next.js routes into the scheduled bundle. Verify that a due run actually completes through `function_runs_list`.
- For LLMs, images, speech, classifiers and OCR through the ohmyho.st AI gateway, declare `ai: { enabled: true, jurisdiction: eu | any }` in `ohmyhost.yaml` (the jurisdiction has no default) and redeploy. The platform injects `OHMYHOST_AI_BASE_URL` (the gateway origin plus `/v1`) and the secret `OHMYHOST_AI_KEY` into the Worker; use an OpenAI-compatible SDK with those two values from server code only. The gateway origin is allowed automatically and never listed in `runtime.egress.allow`. The gateway authorizes the key against the active revision's plan, so a rollback or promotion without `ai` stops the calls. A static runtime refuses `ai` as `runtime_mode_unsupported`. Calls answer `402 paid_plan_required` on a Free workspace; see [the AI gateway reference](ai.md) for the error codes.
- For ohmyho.st-managed transactional mail, use `createTransactionalMailClient` from `@ohmyhost/customer-runtime/mail` with `OHMYHOST_MAIL_GATEWAY_URL`, `OHMYHOST_MAIL_KEY`, `OHMYHOST_PROJECT_ID` and `fetch: (request) => fetch(request, { redirect: "manual" })` from server code. The egress policy delivers `POST /v1/send` to the private gateway; the injected origin is allowed automatically and never listed. A send can take several seconds: `timeoutMilliseconds` defaults to 10000, accepts 100–30000, and bounds response headers. Keep the same message and idempotency key after uncertainty. A missing URL or key is a configuration error. Enable the capability and redeploy for `gateway_not_enabled`; use supported routes for `gateway_route_denied`; report persistent gateway faults with `feedback_submit`. Legacy customer mail gateway bindings are unsupported. Do not call mail or storage from health routes: the deploy-time probe runs under the same limits and egress policy as live traffic (50 ms CPU, 10 subrequests), and a health check must not send mail. Verification/reset mail owned by an external identity provider stays with that integration. The mail runtime values exist only when deployed source sets `mail.enabled: true`; a verified domain alone does not install them, and promotion/rollback of undeclared source removes them. Install application-owned private values through stdin-based CLI commands; source lists secret names, never values. See [mail.md](mail.md) for sending and receiving; runtime attachment downloads are currently unsupported.

Resolve `env` from the hosted server request. This complete file example uses the same global
transport for gateway calls and signed-object bytes; keep both the key and signed URLs server-side.

```ts
import { createPrivateStorageClient } from "@ohmyhost/customer-runtime/storage";

const storage = createPrivateStorageClient({
  endpoint: env.OHMYHOST_STORAGE_GATEWAY_URL,
  key: env.OHMYHOST_STORAGE_KEY,
  projectId: env.OHMYHOST_PROJECT_ID,
  environmentId: env.OHMYHOST_ENVIRONMENT_ID,
  fetch: (request) => fetch(request, { redirect: "manual" }),
  capabilityFetch: (request) => fetch(request, { redirect: "manual" }),
});
await storage.upload({
  idempotencyKey: "example-upload-1",
  objectKey: "checks/example.txt",
  contentType: "text/plain",
  bytes: new TextEncoder().encode("hello"),
});
const download = await storage.createSignedRead("checks/example.txt");
const response = await fetch(
  new Request(download.url, {
    method: download.operation,
    headers: download.requiredHeaders,
    redirect: "manual",
  }),
);
if (!response.ok) throw new Error("File download failed");
const contents = await response.text();
await storage.deleteObject({
  idempotencyKey: "example-delete-1",
  objectKey: "checks/example.txt",
});
```

Choose a fresh logical key for each real file and durable idempotency keys for its upload and
deletion. For business data, persist the file/transfer identity before network work and close
database transactions before any transfer.

## Source capability declarations

Preserve an existing `ohmyhost.yaml`. Init detects SQL migrations under `postgres/migrations` or `supabase/migrations`, R2 declarations/bindings and `supabase/storage`; this is evidence to review, not permission to migrate an external service. A database declaration has `enabled: true` and its `migrations` path; files use `storage: { provider: r2, jurisdiction: us|eu, public: false }`. Static Vite/TanStack builds serve assets; Next.js, server TanStack and Vite companions use edge mode; plain Workers use functions mode. A runtime mismatch or `auto` fails planning as `framework_conversion_required`. Enable only actual application capabilities.

Server egress uses `runtime.egress.allow`: at most 11 exact HTTPS customer origins, without trailing slash, paths, credentials, ports, IP literals or local names. Each origin is a public DNS name with at least one dot, whose labels are 1 to 63 lowercase letters, digits or hyphens that start and end with a letter or digit (no underscore, no trailing dot); a name that fails this is refused when `ohmyhost.yaml` is read, before any build. The platform adds mail, storage-gateway, R2, AI and browser origins itself when the application uses them; they are never listed, and together they count against the 16-origin limit, so the 11 customer origins still fit when all five are added.
An omitted customer origin answers 403 `Egress denied`; a redirect answers 502 `Egress upstream unavailable` (304 is retained). Call the final destination and declare its origin. Customer Workers cannot open sockets. Browser origins below are a separate declaration and do not authorize server fetches.

The runtime does not inject a public app URL or an environment-name variable. Declare application-owned origin secrets separately for Dev and Prod. Only managed Better Auth receives its reserved platform base URL. Secret names must be uppercase letters/digits/underscore, begin with a letter and be at most 128 characters; `OHMYHOST_*` and the fixed platform names are reserved for set.

`runtime.healthcheck` defaults to `/`, is a path without a query, and must answer a cookieless GET with 2xx directly within five seconds. An authenticated redirect fails. Health is a minimal public response without secrets; success does not prove other flows.

## Browser media and microphone

Same-origin and `blob:` audio/video playback (`media-src 'self' blob:`) is allowed by default across all runtimes (static, edge, and `functions`); stream stored media through an authorized application route instead of embedding a signed R2 URL.

Microphone access stays blocked by default. Server-rendered HTML can opt in with `Permissions-Policy: microphone=(self)` in `public/_headers` (or as a response header from a `functions` Worker) and a redeployment; static asset pages cannot opt in. Anything broader is ignored, and camera and geolocation stay blocked.

```text
/*
  Permissions-Policy: microphone=(self)
```

## Browser security (CSP)

Next.js and TanStack Start HTML run under nonce CSP: `script-src 'self' 'nonce-…'` and `style-src 'self' 'nonce-…'`, without unsafe-inline. Each request carries a fresh `x-nonce`; the server wrapper adds it to every rendered script/style tag, including hand-written blocks. Inline `style=""` attributes (also inside SVG) and event handlers stay blocked. Move them to CSS/listeners. Tags created later in the browser need the current nonce (the wrapper supplies a `csp-nonce` meta tag); an unnonced tag is blocked. Vite/static pages get no automatic script/style nonces and permit no inline code. Check the deployed response's Content-Security-Policy and actual browser behavior.

Declare only the browser capabilities the application uses in the committed configuration:

```yaml
runtime:
  mode: edge
  browser:
    connect: [https://api.customer.example, wss://events.customer.example]
    scripts: [https://cdn.customer.example]
    styles: [https://cdn.customer.example]
    images: [https://images.customer.example]
    fonts: [https://fonts.customer.example]
    frames: [https://embed.customer.example]
    frameAncestors: [https://portal.customer.example]
    workers: { self: true, blob: false }
    cors:
      origins: [https://portal.customer.example]
      credentials: false
```

Omitted groups retain restrictive defaults. Each origin group permits at most sixteen distinct exact HTTPS origins; only `connect` also accepts WSS. No wildcards, paths or script/style inline/eval opt-out exist. Resource groups extend their matching CSP directive; worker flags allow only self/blob. `frameAncestors` controls who may embed the app; `frames` controls what it embeds. Application CORS must echo the actual declared origin and its own allowed methods/headers. Cross-origin requests with cookies also require explicit `credentials: true`; undeclared CORS headers are stripped. Same-origin non-GET requests still require matching Origin when cookies are present. Static pages have no default connect permission; use a declared browser destination or an edge companion for application API work. Verify required browser flows, including OAuth callback/pop-up behavior, on the deployed app: these tested declaration interfaces do not prove arbitrary providers or exported Lovable apps work.

Frames, workers and external resources stay blocked when undeclared; service workers, eval/WASM execution and sockets have no general support promise. Do not change CSP to fake a decoder or authentication success.
The gateway replaces application CSP and drops Set-Cookie with a Domain attribute; keep session
cookies host-only. OAuth form-post callbacks must satisfy the explicit CORS/origin policy;
verify the provider's chosen callback mode instead of assuming a redirect proves a session.

## App-owned password hashing

For a deployed Dev or Prod Worker using managed PostgreSQL (`database.enabled: true`), use the existing server-side `OHMYHOST_DATABASE` binding. Pass it from the actual request context. This example configures the `emailAndPassword.password` callbacks for [Better Auth](https://better-auth.com/docs/authentication/email-password) with `auth.provider: none` in `ohmyhost.yaml`.

```ts
import { APIError } from "better-auth/api";

type CustomerPasswordUnavailable = {
  readonly status: 503;
  readonly code: "password_hash_unavailable";
  readonly retry_after_seconds: number;
};

export type CustomerPasswordBinding = {
  hashPassword(password: string): Promise<string | CustomerPasswordUnavailable>;
  verifyPassword(input: {
    hash: string;
    password: string;
  }): Promise<boolean | CustomerPasswordUnavailable>;
};

async function callPasswordBinding<Result>(call: () => Promise<Result>): Promise<Result> {
  try {
    return await call();
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "password_hash_input_invalid" ||
        error.message === "project_database_unavailable")
    ) {
      throw error;
    }
    temporarilyUnavailable(60);
  }
}

function temporarilyUnavailable(retryAfterSeconds: number): never {
  throw new APIError(
    "SERVICE_UNAVAILABLE",
    {
      code: "password_hash_unavailable",
      message: "Password checks are temporarily unavailable.",
      retry_after_seconds: retryAfterSeconds,
    },
    { "Retry-After": String(retryAfterSeconds) },
  );
}

export function emailAndPassword(binding: CustomerPasswordBinding) {
  return {
    enabled: true,
    password: {
      async hash(password: string) {
        const result = await callPasswordBinding(() => binding.hashPassword(password));
        if (typeof result !== "string") temporarilyUnavailable(result.retry_after_seconds);
        return result;
      },
      async verify(input: { hash: string; password: string }) {
        const result = await callPasswordBinding(() => binding.verifyPassword(input));
        if (typeof result !== "boolean") temporarilyUnavailable(result.retry_after_seconds);
        return result;
      },
    },
  };
}
```

Keep the Better Auth instance and its Kysely adapter at module scope. Initialize them lazily from the first auth request's environment bindings and reuse them for the life of the isolate. For a migrated schema, `advanced.database.validateSchema: false` disables Better Auth 1.7.7's automatic database introspection at initialization and on the request path. Apply and validate the schema with migrations before directing traffic to the handler.

Bursts beyond the project's database connection capacity can raise retryable `database_unavailable` errors. Surface them from the auth handler as HTTP 503 with `Retry-After` and let the client retry after that interval.

```ts
import { betterAuth } from "better-auth";
import { APIError, isAPIError } from "better-auth/api";
import { Kysely } from "kysely";
import { CustomerRuntimeError, type CustomerDatabaseBinding } from "@ohmyhost/customer-runtime";
import { createPrivateDatabaseDialect } from "@ohmyhost/customer-runtime/database-kysely";
import { emailAndPassword, type CustomerPasswordBinding } from "./password-binding";

type AuthEnvironment = {
  OHMYHOST_DATABASE: CustomerDatabaseBinding & CustomerPasswordBinding;
  APP_AUTH_SECRET: string;
  APP_URL: string;
};

const databaseUnavailableBody = {
  code: "database_unavailable",
  message: "Sign-in is temporarily unavailable. Please try again shortly.",
};
const databaseUnavailableHeaders = { "Retry-After": "1" };

function isDatabaseUnavailable(error: unknown) {
  return (
    error instanceof CustomerRuntimeError &&
    error.code === "database_unavailable" &&
    error.retryable
  );
}

function createAuth(env: AuthEnvironment) {
  const db = new Kysely({ dialect: createPrivateDatabaseDialect(env.OHMYHOST_DATABASE) });
  return betterAuth({
    baseURL: env.APP_URL,
    secret: env.APP_AUTH_SECRET,
    database: { db: db.withSchema("public"), type: "postgres", transaction: true },
    advanced: { database: { validateSchema: false } },
    emailAndPassword: emailAndPassword(env.OHMYHOST_DATABASE),
    onAPIError: {
      onError(error, ctx) {
        if (isDatabaseUnavailable(error)) {
          throw new APIError(
            "SERVICE_UNAVAILABLE",
            databaseUnavailableBody,
            databaseUnavailableHeaders,
          );
        }
        if (!isAPIError(error) || error.status === "INTERNAL_SERVER_ERROR") {
          ctx.logger.error("Auth handler failed", error);
        }
      },
    },
  });
}

let auth: ReturnType<typeof createAuth> | undefined;

export async function handleAuth(request: Request, env: AuthEnvironment): Promise<Response> {
  try {
    auth ??= createAuth(env);
    return await auth.handler(request);
  } catch (error) {
    if (!isDatabaseUnavailable(error)) throw error;
    return Response.json(databaseUnavailableBody, {
      status: 503,
      headers: databaseUnavailableHeaders,
    });
  }
}
```

Keep the starter's `0.1.81` runtime pin and the application's existing secrets, tables and mail callbacks. The platform runs the default Better Auth scrypt algorithm and returns the same `salt:digest` format. A stock Better Auth verifier can read these hashes after rollback. For existing credentials the binding also verifies `pbkdf2-sha256-v1$160000$<salt>$<digest>` with a 16-byte salt and 32-byte digest encoded as canonical unpadded base64url. Verification preserves stored records and their work factor.

Keep Better Auth's password policy and the app's account-level attempt limits. The binding rejects raw input over 4 KiB before normalization. Hashing and verification share about 600 calls per minute per project and customer environment at each Cloudflare location. The callback maps returned service failures and rejected password RPCs to `503 password_hash_unavailable` with `Retry-After`. Rejected calls use a 60-second delay. Explicit input and registration denials still propagate. The stateless service can process the password and, during verification, the existing hash transiently outside the project region.

When the UI receives `password_hash_unavailable`, use `Retry-After` or `retry_after_seconds` for the wait. For sign-in and other reusable requests, show “Please try again shortly” and allow a retry after that interval. Better Auth 1.7.7 consumes the reset token before hashing. On the reset screen, tell the user to request a fresh reset link after the stated wait and send them to the reset-link request form.

Live Preview's database binding supports SQL only. Test the password flow on a deployed Dev site. Apps without managed PostgreSQL can use Native Auth or an external identity provider that performs password hashing on its own service.

## Form and admin apps

For a new protected form with a separate admin view, Next.js App Router and TypeScript provide pages and server-side route handlers in the same application. The public Next Native Auth example at commit `d9c39a68b39b30f8045da8f123065ebddfb1ab58` includes `pnpm@10.28.2`, its application manifest and the frozen dependency graph used by the example. Use the same two files as a pair. Check current framework admission if you change dependencies. A host that cannot write the 156 KB lockfile byte for byte (a ChatGPT chat has no npm) uses the `vite-react` template instead; with a local checkout, add packages with the pinned package manager, which resolves the lockfile. [Pinned example](https://github.com/amerged-org/ohmyhost/tree/d9c39a68b39b30f8045da8f123065ebddfb1ab58/fixtures/cloudflare-preview/next-native-auth)

| File in the pinned example |   Bytes | SHA-256                                                            |
| -------------------------- | ------: | ------------------------------------------------------------------ |
| `package.json`             |   1,108 | `9b8e8bec0bbb496d6539c0e4c3638f3d57195e11d7c759a084106737d3561406` |
| `pnpm-lock.yaml`           | 156,377 | `e13c965dd1ad90a775b2e5ac662cf2f1cc5647ba2ed07eeba0462e751fa6f217` |

Keep Next.js App Router handlers on their default Node.js runtime by omitting route-level `export const runtime = 'edge'`, even when `ohmyhost.yaml` selects `runtime.mode: edge`.

In a Next.js server handler, type the bindings that the app declares in `ohmyhost.yaml`. For an app using PostgreSQL and Omh Native Auth:

```ts
import { getCloudflareContext } from "@opennextjs/cloudflare";
import {
  createPrivateDatabaseClient,
  type CustomerDatabaseBinding,
} from "@ohmyhost/customer-runtime/database";
import {
  createNativeAuthServer,
  type NativeAuthBinding,
} from "@ohmyhost/customer-runtime/auth-server";

export async function formServices() {
  const { env } = await getCloudflareContext({ async: true });
  const bindings = env as unknown as {
    OHMYHOST_DATABASE: CustomerDatabaseBinding;
    OHMYHOST_AUTH: NativeAuthBinding;
  };
  return {
    db: createPrivateDatabaseClient(bindings.OHMYHOST_DATABASE),
    auth: createNativeAuthServer(bindings.OHMYHOST_AUTH),
  };
}
```

An app with its own sign-in can use just the database binding and its chosen auth configuration. Check required JSON fields or database values with `typeof value === "string"` before passing them to a string parameter.

For Omh Native Auth, check project rollout, Paid coverage, sender and authorized origin. Use `createNativeAuthBrowser()` for browser signup, verification, sign-in and sign-out. On the server, `await auth.requireUser(request)` returns the verified user’s `id` and `email`. Use the ID for ownership and the app’s role lookup. Show the returned email if the interface identifies the signed-in account. `getSession(request)` returns a session or `null`; handle service errors separately. [Application authentication](https://docs.ohmyho.st/application-auth)

For a hosted check, a guest opens the sign-in screen, a verified customer creates a record, and an authorized admin reads the same record ID after reload. Check that the customer's own session cannot read the protected admin data, and that logout ends access. Use separate browser sessions for the two users. If the requested app uses private files, confirm the owner downloads the original bytes and another identity receives none at the same application URL.

## Framework notes

- Vite static applications need no server companion. With or without a companion, an unknown file path answers `index.html` with HTTP 200, so client-side routing reloads work; render not-found in the client router. Keep Vite `base` unset or `/`. Add the returned companion source only when the application uses database, Auth, mail, files, request functions, or schedules.
- The functions runtime is a plain Worker module without a framework: `runtime.mode: functions`, `build.install` only, no `build.command` or `build.output`, HTTP through `fetch` and schedules through `scheduled`. Do not add customer Wrangler configuration.
- TanStack Start uses its native server routes/functions. Import `tanstackStart` from `@tanstack/react-start/plugin/vite`. Static mode needs `tanstackStart({ prerender: { enabled: true } })` and no Cloudflare plugin; edge mode calls `cloudflare({ viteEnvironment: { name: "ssr" } })` before `tanstackStart()`. Unknown paths return 404. Keep Vite `base` unset or `/`. Use root-relative URLs for bundled assets so they work on every app hostname. Deployment builds use the native TanStack server entry, including `src/server.ts` or the Vite plugin's `server.entry` option. To select a separate Worker entry, set top-level `main` to a source file inside the application root in `wrangler.jsonc`, `wrangler.json` or `wrangler.toml`. Default-export an object with `fetch(request, env, ctx)` or a `WorkerEntrypoint` class with a `fetch(request)` method. ohmyho.st supplies its own bindings and routes.
- Next.js Workers builds use the platform OpenNext 1.20.9 overlay and Webpack, including `proxy.ts` Node middleware. The service supplies `--webpack` for Next 16 and later; Next 15 already uses Webpack and does not accept that option; customers do not need to rename middleware or add platform tools/configuration. A committed `open-next.config.ts` is ignored because ohmyho.st writes its own OpenNext configuration, but two `open-next.config` variants (`.js`, `.mjs`, `.ts`) are still refused as `framework_config_ambiguous`; keep at most one. Custom loaders must support Webpack; a Turbopack-only configuration is not evidence of a compatible Workers build. Keep route handlers, RSC/SSR, assets and images framework-native. Use a default-exported next.config, without `output: standalone`/`export` or non-root `basePath`/`assetPrefix`, and pin exact React and react-dom versions. Cache Components (`cacheComponents: true`, also with `partialPrefetching: true` as `create-next-app` 16.4 writes them) build within the Cache Components rules below. CLI 0.1.32 and older still refuse them in `ohmyhost init` as `next_cache_components_unsupported`; upgrade the CLI and MCP instead of removing them. Unknown paths return 404.
- The Webpack build ignores Turbopack rules. A next.config that names the loader `@tailwindcss/turbopack` is refused as `next_tailwind_turbopack_only` unless the application root has a PostCSS configuration that Webpack reads: a `postcss` object in package.json, `.postcssrc.json`, `postcss.config.json`, `.postcssrc.js` or `postcss.config.js`/`.mjs`/`.cjs` (not `postcss.config.ts`, and not a file in a parent directory). `create-next-app` 16.4 with Tailwind CSS, its `--yes` default, writes only that Turbopack rule, so the site would deploy without its Tailwind classes. Add `postcss.config.mjs` to the application root with `export default { plugins: { "@tailwindcss/postcss": {} } }` and remove the Turbopack rule. Use the package manager to add `@tailwindcss/postcss` to devDependencies at the same version as `tailwindcss` and to remove `@tailwindcss/turbopack`, so the lockfile records both; then commit, push and plan the new commit. An app created with `--no-tailwind` needs no change.
- Next.js server files must be included in its output-file traces. The platform carries traced JSON, text and other non-executable inputs in the Worker filesystem at their application-relative paths, within the existing module and artifact budgets. For dynamically selected files that Next cannot infer, use the ordinary Next.js `outputFileTracingIncludes` configuration. These private runtime files do not become public HTTP assets; files under `public` keep their normal public behavior. Absolute paths, escaping symlinks, missing inputs and native addons are refused.
- Workers cannot generate JavaScript from strings at request time (`eval` or `new Function`). In particular, rendering MDX through `next-mdx-remote/rsc` at request time fails even when a Node build succeeds. Compile trusted repository MDX to ordinary ES modules with `@mdx-js/mdx` and `outputFormat: "program"` during the Next build, then statically import the generated components. Preserve the canonical content, existing component mappings and remark plugins. A deterministic generator awaited by the default-exported Next config keeps `scripts.build` exactly `next build`; provide declarations for generated imports so a fresh checkout can typecheck. Verify actual article/detail routes and client navigation on the Worker, not just its landing page.

- A dependency that loads WebAssembly through Node filesystem APIs needs a runtime-compatible entrypoint. Prefer its existing `workerd` conditional export, or a small package adapter that statically imports the same pinned `.wasm` modules for Workers and retains the Node entrypoint for local use. Preserve upstream licenses and validation. The shared pipeline carries validated Workers-compatible JavaScript, MJS and WASM modules for plain functions Workers, Vite edge companions, TanStack Start edge and Next.js. Auxiliary modules are at most 5 MiB each, and the Worker/artifact budgets still apply; do not turn them into arbitrary public assets or replace a failing decoder with an always-successful result.
- Customer-owned custom domains use the normal Paid-domain flow. Native addons and non-functional Workers Node APIs remain typed blockers; the Node proxy filename alone is not a blocker.

### Next.js private SSG cache

Pages rendered during the Next.js build use an immutable cache carried with that deployment.
Ordinary request-time rendering and route handlers remain available. Cache payloads are private:
direct HTTP requests to the reserved cache paths must return 404. Verify both page rendering and
that private cache payloads cannot be downloaded from the deployed origin.

The private cache defaults to **32 MiB**. CLI/MCP **0.1.28 or later** accept optional
`build.ssg_cache_max_mib` in `ohmyhost.yaml`: an integer from **1 to 64**, measured in MiB. Keep the
existing build settings and add this field only when choosing a different capacity, for example:

```yaml
build:
  install: pnpm install --frozen-lockfile --ignore-scripts
  command: pnpm run build
  output: .open-next/assets
  ssg_cache_max_mib: 48
```

Use the repository's own package manager and existing commands. A larger private cache does not
increase the separate **25 MiB** public-asset allowance. Public assets, private cache, Worker
modules, migrations and archive metadata together must still fit **30 MiB compressed and 64 MiB
expanded**. Leave room for the other archive contents when selecting the cache capacity: setting
`ssg_cache_max_mib: 64` does not guarantee that 64 MiB of cache fits alongside the rest of the
deployment. Read the named limit in a failed build: increase this setting only for the private SSG-cache limit;
reduce output when a different limit is exceeded. Commit and push the configuration change,
then plan and deploy that new commit.

Cloudflare Static Assets have no cache storage charge: provider storage cost **0 × 1.5 = 0 credits** on
ohmyho.st. Choosing a larger capacity does not add a storage fee. Build compute and Worker
request/CPU charges remain unchanged; a cached page can still execute Worker code. See
[Cloudflare Static Assets billing](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/).

The default cache is refreshed by a new deployment. Time-based revalidation remains unsupported; on-demand `revalidatePath` requires the explicit writable mode below.
Cache Components follow the rules below. Preserve existing static pages; do not force every page to
render dynamically to work around a platform packaging error. If the build log begins a diagnostic
with `ohmyho.st platform:`, report its operation ID through feedback. An `ohmyho.st packaging:`
line identifies an output limit or a Next.js cache rule the application can address. A prerendered
page whose URL path is longer than about 95 bytes may not fit the deployment archive; that line then
names the page: shorten its URL or render it on request.

### Next.js Cache Components

Next.js 16 Cache Components build and run here, also with `partialPrefetching: true`. A page's
prerendered static shell comes from the private SSG cache, and its Suspense holes render for each
request. `"use cache"` directives are admitted, and so are these `next/cache` functions imported
or re-exported by name: `cacheLife`, `cacheTag`, `unstable_cacheLife`, `unstable_cacheTag`, `io`,
`navigation`, `prefetch`, `refresh` and `unstable_noStore`. These rules apply:

- The cache is read-only: request-time `"use cache"` values are never stored, so a later request
  computes them again. Concurrent identical calls in one isolate may share one computation, so a
  cached function must depend on request data only through its arguments.
- A `"use cache"` value in a static shell stays frozen until the next deployment. Every built-in
  `cacheLife` profile, including the default, revalidates, so the build refuses such a value unless
  it uses `cacheLife({ revalidate: Infinity, expire: Infinity })`. Otherwise call the cached
  function inside a Suspense boundary after reading request data (for example `await connection()`).
- In the default read-only mode, every other `next/cache` use is refused, including `revalidateTag`, `revalidatePath`,
  `updateTag`, `unstable_expireTag`, `unstable_expirePath`, `unstable_cache`, default and
  namespace imports and `export *`. So are `res.revalidate`, fetch `next.revalidate` values other
  than `0` or `false`, and time-based revalidation of prerendered pages and route handlers.
- Each dynamic page needs a static shell: read `params` inside a Suspense boundary, without
  `ensureStatic` and without a root layout inside a dynamic segment. With
  `partialPrefetching: true`, dynamic pages must not use `generateStaticParams`. Otherwise Next.js
  prerenders the page while a visitor waits, and Workers stop that request and later requests for
  the same page.
- The runtime caps `experimental.maxPostponedStateSize` at 25 MB and keeps a smaller value.

A refused build ends with one fixed `ohmyho.st packaging:` line that names the fix; apply it, then
commit, push and deploy the new commit. These lines begin:

- `Next.js on-demand or time-based revalidation is not supported by this read-only hosting cache.`
- `Next.js time-based revalidation of prerendered pages and route handlers is not supported by this read-only hosting cache.` (without Cache Components)
- `Next.js time-based revalidation of prerendered pages and route handlers is not supported by this read-only hosting cache: a revalidate setting or a "use cache" value in a Cache Components static shell would stay frozen until the next deployment.`
- `Next.js Cache Components pages that are prerendered while a visitor waits are not supported by this hosting:`

## Completion

Verify each requested capability through the customer's supported interfaces and the protected Dev application. Run promotion/rollback/deletion only within their authorized scope; repeated deletion and absence proofs are for explicitly disposable acceptance projects. A root HTTP `200` alone does not prove application authentication or other required flows.

### Opt-in Next.js path revalidation

For an application that needs `revalidatePath`, declare `build.next_revalidate_path: true` in `ohmyhost.yaml`. The platform supplies the private writable cache and its OpenNext overlay; do not install or configure provider bindings. This opt-in currently requires an exact Next.js 16.4.5 pin with the platform-pinned OpenNext; initial qualification used 16.4.1, which is now refused. Use `revalidatePath` during a Server Action or Route Handler, including page and layout invalidation. `revalidateTag`, timed ISR and revalidation deliberately deferred until after the response (`after`/`waitUntil`) are outside this v1 scope.

This opt-in buffers responses before success so a failed invalidation returns an error: at most 12 MiB and 30 seconds. The default mode keeps streaming. Cache data is separated by project, environment and deployment; promotion and rollback retain separate scopes. A concurrent invalidation can refuse a stale in-flight cache write, including one for another path, so handle a transient unavailable response. Verify fresh content after the mutation and a working error path with the cache unavailable.
