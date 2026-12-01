---
name: ohmyhost-deploy-github
description: Deploy an explicitly selected or already bound GitHub application to ohmyho.st, verify Dev and publish the exact version to Prod. Also use for its requested rollback, deletion, Dev/Prod data changes or GitHub disconnection. Use ohmyhost-deploy for an unbound app, which is published as it is before GitHub is set up; use troubleshooting for a stuck operation.
---

# Deploy a GitHub app

Use the [customer voice](../ohmyhost-get-started/references/customer-voice.md) in replies.

Anyone can read the [ohmyho.st platform source](https://github.com/amerged-org/ohmyhost) to trace a build or deployment, and the [managed PostgreSQL source](https://github.com/amerged-org/cloudflare-postgres) to trace a database change. Your app’s code stays in your project.

Read the installed CLI help or MCP tool schemas before supplying arguments. Use the customer's selected repository and branch.

Read the saved checkout binding and `source_get` before this workflow. A managed binding is
authoritative; use **ohmyhost-deploy** rather than adding a GitHub remote or replacing its source.
An existing Git repository is not proof that it is hosted on GitHub: inspect its remotes and
the selected project. If an unbound local app has no saved binding and the customer has not
asked for GitHub, do not ask a routing question: **ohmyhost-deploy** publishes the working
directory first and GitHub is the later step for deployment on every push. Use this workflow
when the customer explicitly chooses GitHub.

Converting a GitHub-backed project to managed source uses the same project, URLs and data.
Follow the explicit switch path in **ohmyhost-deploy**; do not create a replacement project or
invent a source generation. Before a generation-aware change, call `source_get` with
`include_binding: true`; the default keeps the released GitHub source view. Do not
unlink the existing source before its replacement is complete.
For a native switch, use the [source switch steps](../ohmyhost-deploy/SKILL.md#switch-source-on-the-existing-project).
The remote hosting connection cannot read GitHub files by itself: use the client's actual
repository/file context or state the missing capability; never invent a replacement tree.

To disconnect the workspace's GitHub connection, an Owner runs `ohmyhost github disconnect --organization ULID --yes --json` (MCP `github_disconnect` with `confirmed: true`; REST `DELETE /v1/organizations/{organization_id}/github`). It revokes the connection and every repository grant under it, so auto-deploy and linked sources stop at once; the GitHub App stays installed for other workspaces, and `github connect` starts a new connection. Read `github_status` afterwards.

## Connected chat with a GitHub source

The source choice follows the selected repository and user preference, including when the agent
runs in a cloud environment. Use this flow when the authenticated remote tools are available;
the local CLI flow below remains available for a local checkout.

1. Complete the remote OAuth flow in **ohmyhost-get-started**. Reuse the saved
   project through `project_list`, `project_get` and `project_context_get`. For a new GitHub app,
   send `source_provider: "github"` explicitly to `project_create`, together with the user's
   organization, name, region, data mode and Dev access choice. This avoids queuing a managed
   template over the selected GitHub source.
2. Develop and push the actual repository through the client's available repository tools.
   Inspect the repository-root `ohmyhost.yaml`, lockfile and selected application root through
   those tools. Use **ohmyhost-build-portable-app** to resolve framework/configuration blockers.
   If this client cannot read or write the selected repository, state the concrete missing
   capability; a connected hosting tool does not itself provide GitHub editing.
3. Read `github_status` for the selected workspace. When a connection is needed, call
   `github_connect` with one saved key and present its private `url`. The existing signed-in
   portal leads the user through **Continue to GitHub** and the official GitHub authorization;
   whoever completes it must be signed in to the portal as the same person who started it.
   Return to `github_status` to confirm the result. Do not request a provider token or construct
   a GitHub callback. Then call `source_link` with the same project and selected repository
   owner/name, observe its accepted operation, and confirm the binding with `source_get`.
4. Show the bound branch through the [preview workflow](../ohmyhost-deploy/references/preview.md).
   Compare `applied_source.commit_sha` to the exact pushed commit selected for deployment.
   If it differs or is unavailable, explain which version the preview can show and keep the selected deployment commit.
   For a requested deployment, set any required credentials first.
   For required credentials in Dev or Prod, pass the secret `names` in one `secret_input_request`
   for the project and environment. Share the 24-hour, one-use `url` only with the person who
   sets the values. Each field has Dice and Copy buttons. One Save submits all fields.
   Use `connection_status` for the result by name. Keep secret values out of chat and tool calls.
   Plan the exact pushed commit for the requested `dev` or `prod` environment with `deployment_plan`, create the reviewed plan with
   `deployment_create`, and observe its original `operation_get`. For your own verification, open
   public Dev at the returned URL or use a one-use `project_dev_access_create` ticket for protected
   Dev. A repeated request issues a new ticket and revokes the unused one, so a key does not replay it.
   Use the preview workflow for sharing the requested address and verifying a real save for a data app.
5. When publication is requested and the current role and token permit it, use `promotion_plan`
   and `deployment_promote` with the actual ETag, confirmation and idempotency guards, or plan an
   exact commit directly into Prod for shared or isolated data. Shared-data migrations affect
   both environments when Dev exists. Supply Prod's own credentials, observe completion and verify the public result.

## Local checkout with GitHub

1. Run `ohmyhost init --dry-run --json` in that repository. A blocked repository reports `status: "blocked"` and exits non-zero while still returning the full analysis; read `blockers` rather than the exit code alone. Resolve returned blockers and requirements; preserve existing auth, migrations and configuration. Without an `ohmyhost.yaml`, run `ohmyhost init --json` once no blockers remain: it writes the file at the repository root (`--root DIR` picks one of several apps, `--region eu` for an EU project). Commit and push it before planning. Init never overwrites an existing file: it answers `repository_configuration_exists`, while `--dry-run` still analyzes the repository. Use the portable-app Skill for source changes, or the Supabase Skill only for a requested migration.
2. Complete installation, login and organization selection with the ohmyhost-get-started Skill; use `identity_get` to confirm the selected organization and `projects_list` to reuse an existing project. When several ohmyho.st logins are saved, or the prompt names a user and organization, run every authenticated call as that one login (`--profile-name` / `profile_name`) and confirm it with `identity_get` first; `init` is offline and takes no login flag. For a new project, Dev and Prod are created by default. Set `include_development_environment: false` only when the customer explicitly wants Prod only; `project_development_add` can add Dev later. When Dev is included, the first project takes the platform defaults, Dev protected by a shareable link and shared data, and you report them with the commands that change them (`ohmyhost project dev-access mode --project ULID --mode public --idempotency-key KEY --yes --json`, and the data-change flow below) instead of asking: public lets anyone with the Dev URL open it, and shared data means migrations and writes reach Dev and Prod alike, while isolated data uses two databases that consume credits separately. A customer who states another choice gets it through `project_create` with `dev_access_mode` and `data_mode`. A later change never copies data. An explicit region wins over a supplied browser-location hint; the region is the one question, asked once if the sign-in message did not already ask it. Preserve an existing project's region and never use the agent IP. The API defaults to `us`; new projects provision their PGCF database, new files, build sandbox and build objects in the selected US or EU region. Existing projects moved to US with their owner's authorization use US databases. Read `database_compute_get.region` for the observed database location. A database migration preserves existing R2 object locations. The customer API cannot change the region after creation and prices are identical in both regions. `storage.jurisdiction` in `ohmyhost.yaml` must match an existing R2 bucket or reservation's recorded jurisdiction, which survives an operator database or project-region migration. Only new storage uses the current project region. Read the `Storage jurisdiction` line in `ohmyhost project context --project ULID --json` (MCP `project_context_get`) before changing storage configuration. If it reports `unavailable`, report the request through feedback; do not substitute the current project region. Preserve established storage configuration; offline `init` writes `us` unless it gets `--region eu`. Transactional mail is sent from the platform's mail region and is not a per-project choice. Hosting needs no mail domain: ask whether the app should send or receive email, and configure one only when the customer wants mail or the app declares `mail.enabled`; a Dev URL, a new project or a Better Auth package alone never calls for one. Mail requires Paid access: without it, `mail_setup` answers `paid_plan_required`. An app declaring `mail.enabled` also needs its configured mail domain before deployment (`mail_domain_required`); activate Paid and configure mail, or set `mail.enabled: false` when the app sends no mail.
3. Read `github_status` for the workspace. When needed, use `github_connect` once, open its single `authorization_url` in a browser signed in to ohmyho.st as the same person who started it (any other account is refused and consumes nothing) and repeat the same key until connected; on `failed` or `expired`, resolve `last_failure` as the get-started Skill describes and connect with a new key. Then use `source_link` for the selected repository and observe its returned operation; it needs no second browser consent for a covered repository. Missing repository access is repaired through status's `connection.settings_url`, followed by the same link/key. Errors name the account the call ran as (`acting_as`): `resource_not_found` means that login cannot see the project, `github_connection_required` means this workspace has no GitHub connection yet, and `repository_not_installed` means the App installation does not cover the repository. Each workspace connects GitHub on its own, so the same repository can be linked in the workspaces of separate accounts. Read `source_get`, then `deployment_plan` for the exact pushed commit. For `github_source_access_denied`, check the GitHub App installation and grant access to the repository before planning again. For archived source size or format refusals, follow the MCP result’s `next_step` and plan the corrected commit. Review the plan's costs, requirements and effects; quote `estimated_cost.credits` as the credits held for this build only. Measured build seconds are charged and the rest is released.
4. Read `project_status` for environment IDs. Supply required application secrets for the chosen environment. A customer at a terminal uses the stdin command returned by `secret_set_command`. A customer without one gets the protected form from `secret_form_request` (CLI `ohmyhost secret form create`) as the last line of the reply; read the result with `secret_form_status`. In a remote chat use `secret_input_request`.
5. Show the bound branch through the [preview workflow](../ohmyhost-deploy/references/preview.md). Compare its applied commit to the exact deployment commit as in the remote workflow. For a requested deployment, execute `deployment_create` with the plan for that exact commit and one saved idempotency key. Reuse that key if the response is uncertain. Poll `operation_get` for the accepted operation at its suggested interval; another build is not a status check. A workspace has at most four open builds: `build_capacity_reached` (429) means wait for one to finish, then start the deployment again with a new key. After success, some requests can still reach the previous version for up to 30 seconds; recheck before calling a change missing.
6. To verify the deployment yourself, start by checking its target. For Dev, read `dev_access_mode` and its URL from project status. Public Dev opens at the clean URL. For protected Dev, call `project_dev_share_link_get`: its owner-only `share_url` can be reused by multiple visitors without automatic expiry. Open it in your verification browser to receive a session, then verify the clean URL, application login if present, and a real read/write flow. For declared `functions.crons`, confirm in `function_runs_list` that a due run succeeded; deployment logs do not show runs. Use the preview workflow for sharing the requested address. `project_dev_share_link_rotate` or `project_dev_share_link_revoke` blocks old links and sessions on their next request. Opening the link signs that browser in for 12 hours and lands on the Dev root `/`; open it again after that. After rotation or revocation, that browser's page loads redirect to <https://ohmyho.st/>. `project_dev_access_mode_set` switches an existing project between public and protected Dev; switching back to protected creates a new link. Never put the link in notes, source or logs. For a direct Prod deployment, verify the Prod URL and its meaningful flow instead.
7. If step 5 already deployed to Prod, verify that operation and do not create another deployment. Otherwise, if production publication is requested, either promote the verified Dev deployment with `promotion_plan` and `promotion_execute`, or plan the commit straight into Prod with `deployment_plan` and `environment: "prod"`, including when data is shared. Before either, set Prod's own secrets using step 4 and the Prod environment ID from `project_status`: secrets are never copied from Dev, and a missing one often fails Prod's health check (`runtime_candidate_failed`). Shared-data migrations and writes affect Dev too when it exists. Isolated promotion applies schema migrations without copying Dev records; test that existing Prod records survive. "Dev only" means leaving Prod undeployed; no separate project mode is needed.
8. After the first working Prod deployment, ask the customer once whether their site should show the small "Powered by ohmyho.st" flag on its right edge. While it shows, the project's custom domain uses no domain credits on any plan and also works on Free. Each Stripe Paid period adds 250 credits to the workspace, however many projects show the flag: 1,250 instead of 1,000 monthly credits, 25% more. Switch it only on their answer with `powered_by_flag_set` (`ohmyhost project flag set`); never enable it by default. It shows on Prod addresses within about 30 seconds and only in HTML pages a browser opens; check it in a browser, or send `Sec-Fetch-Dest: document` for an automated check.
9. To undo a release when the customer asks, read `deployments_list` (CLI `ohmyhost deployment list --project ULID --json`; `deployment get --project ULID --deployment ULID --json` reads one): the live deployment has `status: active`, and an earlier one that was live has `status: rolled_back`. Use `rollback_plan` for that deployment, then `rollback_execute` with the plan's `resource_etag` as `if_match`, its `confirmation_token` and a saved idempotency key; poll the returned operation (CLI `ohmyhost rollback plan` and `ohmyhost rollback`). Rollback reactivates the artifact in its own environment without a rebuild and switches its crons, but never reverts migrations: the older code must work with the current schema. If its health check fails, `runtime_candidate_failed` and the `HEALTH_CHECK_FAILED` deployment diagnostic explain the failure, and the current version stays live. Promotion, rollback and deletion plans expire after ten minutes; on `confirmation_expired` or `etag_mismatch`, plan again.

Share the working address and any action the customer needs. If an operation stalls, use the troubleshooting Skill. Read `project_context_get` when resuming; use `project_notes_set` with its current notes version to retain a short decision or unfinished task, never credentials or signed links.

## Change Dev/Prod data or reset Dev

Only a workspace Owner/Admin can change data assignments. Read `project_context_get` and
`project_status`, then use `project_data_plan` (CLI `ohmyhost project data plan --project ULID
--change CHANGE --json`) for the customer's chosen action:

| Change                    | Result                                                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isolate_prod_keeps_data` | Shared to isolated: Prod keeps the existing database and its files; Dev gets a fresh empty data area. Redeploy Dev.                                                     |
| `isolate_dev_keeps_data`  | Shared to isolated: Dev keeps the existing database and its files; Prod gets a fresh empty data area and is unavailable until redeployed.                               |
| `share_prod_keeps_data`   | Isolated to shared: requires an existing Prod database, keeps Prod's data and files, and deletes Dev's database, files and deployment. Redeploy Dev to use Prod's data. |
| `reset_dev`               | Isolated only: deletes Dev's database, files and deployment and gives Dev a fresh empty data area. Redeploy Dev; Prod stays.                                            |

Review the plan's effects and destructive effects with the customer before execution. After their
explicit confirmation, pass the exact `change`, `resource_etag` as `if_match`,
`confirmation_token`, one saved `idempotency_key` and `confirmed: true` to `project_data_change`.
The CLI equivalent is `ohmyhost project data change --project ULID --change CHANGE --if-match ETAG
--confirmation-token TOKEN --idempotency-key KEY --yes --wait --json`. The plan lives ten minutes;
an expired confirmation or changed ETag requires a fresh plan and review. Follow `operation_get`;
after an uncertain response reuse the same key, never start another reset to retry. Finish or
reconcile an operation already changing that project before requesting another change.

No action copies data, and ordinary usage prices apply. A new database is provisioned lazily
when a database-enabled app next deploys. Cloudflare R2 files follow the same data identity; shared
Dev/Prod see the same file keys, while a fresh isolated or reset data area can reuse keys from
the old area. A key remains create-once within one data area, including after deletion.
Customer secrets, access mode and region stay; sharing and reset renew a protected Dev link,
so retrieve its new `share_url` after the operation. Deleted Dev data and files cannot be restored
by switching back; a SQL export contains database records only, not files.

## Delete a project

Delete only on the customer's explicit request. `delete_plan` (CLI `ohmyhost delete plan`)
returns the effects, `resource_etag` and a `confirmation_token` valid for ten minutes. Review
those effects and obtain confirmation before `delete_execute` (CLI `ohmyhost delete --project
ULID --if-match ETAG --confirmation-token TOKEN --idempotency-key KEY --yes --json`). Use the
plan's `resource_etag` unchanged as `if_match`, its `confirmation_token`, and one idempotency key.
If the plan is stale, get a fresh one. Read the returned operation with `operation_get` until it reaches a
terminal state. Deletion permanently removes Dev and Prod deployments, databases, files,
function schedules, stored SQL exports, and the domain, mail and DNS records ohmyho.st created.
When database records matter, create and download a SQL export first. Files need their own
application download before deletion. If the operation ends `failed`, follow its
suggested action and plan deletion again once no other project operation runs.

Skill release 0.1.93. Compare it with the version at <https://ohmyho.st/client-release.json>. If your copy is older, refresh the installed Skill or plugin before following its instructions.
