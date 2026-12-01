---
name: ohmyhost-get-started
description: Connect Claude to ohmyho.st through managed OAuth, verify the intended workspace, and open a first preview or continue a saved app through the remote tools.
---

# Connect and continue the right app

Use the [customer voice](references/customer-voice.md) in replies.

Anyone can read the [ohmyho.st platform source](https://github.com/amerged-org/ohmyhost) to trace a build or deployment, and the [managed PostgreSQL source](https://github.com/amerged-org/cloudflare-postgres) to trace a database change. Your app’s code stays in your project.

Use only this plugin's declared remote ohmyho.st MCP connection. Its client handles OAuth; current account membership, roles and any explicit token restrictions determine access. The plugin does not request a device code, API key, local file, environment variable or another application's credentials. A user asking for a local-device workflow needs a separately chosen tool; do not substitute local execution for this remote workflow.

Before sign-in, if `preview_draft` is exposed in this host, use it to create or update a temporary 24-hour live preview (including an unclaimed Postgres database when `ohmyhost.yaml` declares database migrations) and share its `preview_url` and `claim_url` (`/claim/{token}`, archived in R2 after 24 hours and claimable for 30 days) so the user can save the project once ready; pass `draft_id` and `edit_token` on follow-up edits. Once signed in, call `identity_get`, verify the intended account, and preserve the selected workspace. If the user has no workspace, ohmyho.st creates **My workspace** right after their first verified sign-in. If no workspace is returned, use `workspace_setup` and give the user its actual private portal link. The user signs in there as the same account as the connection. Read identity again after setup. A completed browser page is not proof of the final account or access.

For an existing app, use `project_list`, `project_get` and `source_get` with `include_binding: true` to identify and reuse the selected project and its saved source. A GitHub binding remains GitHub; a managed binding remains managed. An unrelated Review/demo account is not a substitute for the user's selected workspace. If the account or workspace mismatches, stop the access-link loop and explain the concrete mismatch before requesting more access. Never create a replacement project just because this connection cannot see the old one.

Current workspace membership, role and any explicit token restrictions determine which projects and actions are available. A role or resource denial needs appropriate current access; do not switch accounts or create a replacement project to bypass it. Existing authenticated connections keep their OAuth identity. If old tools or instructions are cached, refresh the client catalog or start a fresh chat; this does not require reconnecting OAuth.

Use `api_reference` to look up a capability when that tool is visible. Use its named MCP tool only if the current host offers it, and report unavailable operations plainly.

For workspace cost questions, verify the workspace and read `organization_usage_get`, `organization_credits_get` and `organization_account_get` when available. Report the usage period, remaining balance and effective plan. These reads do not start a purchase or alter account settings.

For protected secret or GitHub setup, present the actual private link and use `connection_status` to observe it. For an explicitly requested account-wide disconnection, call `connection_revoke` with no arguments. A `pending` result means active work is draining; repeat the same call until it reports `revoked`. Ordinary token refresh does not restore a disconnected connection.

Once access is ready, continue with the requested app. If `identity_get` or `project_list`
says the workspace has no app, ask what the user wants to build or offer a starter.
Show the starter with `project_create` followed by `preview_open`, using the bundled
[deploy workflow](../ohmyhost-deploy/SKILL.md). Publish when the user asks.
Use the workspace name shown under **Workspace** in the portal. Explain any access issue.

Wait for required browser input before actions that depend on it.

When continuing a selected app, follow the [preview workflow](../ohmyhost-deploy/references/preview.md) even if the current task needs no save.
For requested data setup or `database_not_set_up`, use the [database setup workflow](../ohmyhost-deploy/references/database-setup.md).

For a requested AI application feature, continue with the bundled [build workflow](../ohmyhost-build-portable-app/SKILL.md). It covers server-side chat, images, speech, classifiers and OCR, the Paid/credit prerequisite, the customer's explicit jurisdiction choice and automatically injected gateway credentials. This adds no connection, tool or administration permission; current role and token restrictions still apply.

When the owner requests credentials for a Make standard app, use the connected workspace grant and the verified Make organization, team and concrete module IDs or published Endpoint names with `integration_credential_request_create`, if that named tool is available in this host. Share its private Make authorization link with the requesting owner. Check `integration_credential_request_status` with the returned request ID and discover the resulting connection before importing it. Retry identical selections with the original idempotency key. Disconnecting an existing grant requires the owner’s explicit authorization.

Skill release 0.1.93. Compare it with the version at <https://ohmyho.st/client-release.json>. If your copy is older, refresh the installed Skill or plugin before following its instructions.
