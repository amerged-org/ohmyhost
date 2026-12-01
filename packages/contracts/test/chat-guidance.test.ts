import { expect, it } from "vitest";
import { PROBLEM_POLICY } from "../src/problem-policy.js";
import {
  parsePreviewView,
  previewDataView,
  previewFailureView,
  previewRetryAfterSeconds,
} from "../src/preview-view.js";
import {
  GUEST_POOL_ORGANIZATION_ID,
  PREVIEW_FAILURE_CODES,
  previewCapabilitiesForOrganization,
  previewFailureNeedsNewSource,
  previewFailureNextStep,
  previewFailureSay,
  suggestMigrationRenames,
} from "../src/previews.js";
import {
  deploymentGuidance,
  operationWorkGuidance,
  previewGuidance,
  projectCreateGuidance,
  renderChatProblem,
  sourceSaveGuidance,
  withChatGuidance,
} from "../src/chat-guidance.js";

it("guides the next action for preview, source save, project creation, and deployment results", () => {
  const url = "https://preview.example.invalid";
  const source = { sequence: 1, commit_sha: "a".repeat(40) };
  expect(previewGuidance({ url, source: null, status: "starting" })).toEqual({
    next_step:
      "Nothing is saved in this project yet, so the preview has nothing to show. Save the app with source_changes first; the preview follows the saved version.",
  });
  expect(previewGuidance({ url, source, status: "ready", ready_to_show: true })).toEqual({
    next_step:
      "The preview shows the saved version. Give the user this link exactly as returned and ask whether they want to see it.",
    say_to_user: `Your app is ready as a private preview: ${url} Do you want to see it?`,
  });
  expect(previewGuidance({ url, source, status: "sleeping", ready_to_show: false })).toEqual({
    next_step:
      "The preview is paused and starts again when the link is opened. Give the user the link exactly as returned.",
    say_to_user: `Your preview is paused. It starts again when you open the link: ${url}`,
  });
  const starting = {
    next_step:
      "The preview is still starting or applying the saved version, which usually takes under a minute. Read preview_get again in about 10 seconds, for at most 2 minutes, before giving the user the link exactly as returned.",
    say_to_user: "Your preview is starting. This takes up to a minute.",
  };
  expect(previewGuidance({ url, source, status: "starting", ready_to_show: false })).toEqual(
    starting,
  );
  expect(previewGuidance({ url, source, status: "ready" })).toEqual(starting);
  // The environment's database decides whether the app may be shown, and the user answers where the files apply.
  const files = ["20261123093000_create_inquiries.sql", "20261123094500_add_status.sql"];
  const declared = { enabled: true, migrations: files, filesSha256: "a".repeat(64) };
  const base = {
    dataMode: "isolated" as const,
    appliedPaths: [] as string[],
    filesApplied: false,
    developmentAvailable: false,
  };
  const states = [
    previewDataView({ environment: "prod", appliedDatabase: null, registered: false, ...base }),
    previewDataView({
      environment: "prod",
      appliedDatabase: { enabled: false, migrations: [] },
      registered: false,
      ...base,
    }),
    previewDataView({ environment: "prod", appliedDatabase: declared, registered: false, ...base }),
    previewDataView({
      environment: "dev",
      appliedDatabase: declared,
      registered: true,
      dataMode: "shared",
      appliedPaths: [files[0] as string],
      filesApplied: false,
      developmentAvailable: true,
    }),
    previewDataView({
      environment: "prod",
      appliedDatabase: declared,
      registered: true,
      dataMode: "isolated",
      appliedPaths: files,
      filesApplied: true,
      developmentAvailable: true,
    }),
    // The same names with other contents, or a source recorded without digest, are never ready.
    previewDataView({
      environment: "prod",
      appliedDatabase: declared,
      registered: true,
      dataMode: "isolated",
      appliedPaths: files,
      filesApplied: false,
      developmentAvailable: true,
    }),
    previewDataView({
      environment: "prod",
      appliedDatabase: { enabled: true, migrations: files },
      registered: true,
      dataMode: "isolated",
      appliedPaths: files,
      filesApplied: true,
      developmentAvailable: false,
    }),
  ];
  expect(states.map((data) => data?.state ?? null)).toEqual([
    null,
    "not_required",
    "needs_database",
    "migrations_pending",
    "ready",
    "migrations_pending",
    "migrations_pending",
  ]);
  // A Paid project with Dev offers Dev from a Prod preview too; a project without it applies to Prod only.
  expect(states[4]?.options).toEqual([["dev"], ["dev", "prod"]]);
  expect(states[6]?.options).toEqual([["prod"]]);
  expect(states[3]).toMatchObject({
    shares_data_with: "prod",
    options: [["dev"], ["dev", "prod"]],
    pending_files: [files[1]],
  });
  // The database never delays the link: the preview shows the app, saving data waits for publication, and the question
  // where to apply the tables follows the link.
  const shown = { url, source, applied_source: source, status: "ready", ready_to_show: true };
  const link = `Your app is ready as a private preview: ${url} Do you want to see it? The preview shows your app; saving data works once it is published.`;
  expect(previewGuidance({ ...shown, data: states[1] })?.say_to_user).toBe(
    `Your app is ready as a private preview: ${url} Do you want to see it?`,
  );
  expect(previewGuidance({ ...shown, data: states[2] })).toEqual({
    next_step: expect.stringContaining("Ask the user where to apply the database changes"),
    say_to_user: `${link} Your app stores data. I can create its tables in your live database, which is the one your published site will use. Shall I do that?`,
  });
  expect(previewGuidance({ ...shown, data: states[2] })?.next_step).toContain("does not save data");
  expect(previewGuidance({ ...shown, data: states[3] })?.say_to_user).toBe(
    `${link} I saved new database changes. I can apply them in your Dev database, or in Dev and Prod. Which do you want? Dev and Prod are one database here, so either choice changes both.`,
  );
  expect(previewGuidance({ ...shown, data: states[3] })?.next_step).toContain(
    `commit_sha ${source.commit_sha}`,
  );
  expect(previewGuidance({ ...shown, data: states[4] })?.say_to_user).toBe(link);
  const waiting = { ...shown, ready_to_show: false };
  // A newer saved version still being applied never asks about the database of the version it replaces.
  expect(
    previewGuidance({
      ...waiting,
      applied_source: { ...source, sequence: 0 },
      data: states[2],
    }),
  ).toEqual(starting);
  const failed = previewFailureView(
    {
      code: "source_migration_filename_noncanonical",
      detail: { paths: ["postgres/migrations/0001_inquiries.sql"] },
      sourceSequence: 1,
      failedAt: "2026-11-23T09:30:00.000000Z",
    },
    1,
  );
  expect(failed?.retryable).toBe(false);
  expect(
    previewGuidance({ url, source, status: "cold", ready_to_show: false, failure: failed }),
  ).toEqual({
    next_step: expect.stringContaining(
      "Rename postgres/migrations/0001_inquiries.sql to postgres/migrations/20261123093000_inquiries.sql",
    ),
    say_to_user:
      "Your app could not start because a database file is named in a way the platform does not accept. I am renaming it.",
  });
  expect(
    previewFailureView(
      {
        code: "startup_failed",
        detail: null,
        sourceSequence: 1,
        failedAt: "2026-11-23T09:30:00.000000Z",
      },
      2,
    ),
  ).toBeNull();
  // Every suggested rename passes the inspector's own file name rule, also when a folder is refused.
  const canonical = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)*\d{14}_[a-z0-9][a-z0-9_-]*\.sql$/u;
  const renames = suggestMigrationRenames(
    ["postgres/migrations/_draft/0001_inquiries.sql", "postgres/migrations/0002_Users Table.sql"],
    "2026-11-23T09:30:00.000000Z",
  );
  expect(renames.map((item) => item.to)).toEqual([
    "postgres/migrations/20261123093000_users_table.sql",
    "postgres/migrations/20261123093001_inquiries.sql",
  ]);
  for (const item of renames)
    expect(canonical.test((item.to as string).slice("postgres/migrations/".length))).toBe(true);
  // Every code reads as an action and a sentence; only the ones a new save can change never retry.
  const failedAt = "2026-11-23T09:30:00.000000Z";
  for (const code of PREVIEW_FAILURE_CODES) {
    const record = { code, detail: null, sourceSequence: 1, failedAt };
    const view = previewFailureView(record, 1);
    expect(view?.next_step.length).toBeGreaterThan(30);
    expect(previewFailureSay(code)).toEqual(expect.any(String));
    expect(previewRetryAfterSeconds(record, view, Date.parse(failedAt) + 4_000)).toBe(
      previewFailureNeedsNewSource(code) ? null : 6,
    );
  }
  // A failed lockfile update tells the app to check its package names, not to write a lockfile.
  const updateFailed = {
    code: "startup_install_failed",
    detail: { rule: "lockfile_update_failed" },
    sourceSequence: 1,
    failedAt,
  } as const;
  for (const [rule, advice] of [
    ["lockfile_update_failed", /Check the package names and versions you added/u],
    ["lockfile_update_refused", /could not preserve the saved dependency pins/u],
    ["lockfile_outdated", /updates lockfiles only for pnpm apps/u],
    ["timeout", /dependency install ran out of time/u],
  ] as const)
    expect(previewFailureNextStep({ ...updateFailed, detail: { rule } })).toMatch(advice);
  expect(previewFailureNextStep({ ...updateFailed, detail: null })).toMatch(
    /package manager's error/u,
  );
  expect(previewFailureSay("startup_install_failed", { rule: "lockfile_outdated" })).toMatch(
    /updates lockfiles only for pnpm apps/u,
  );
  expect(previewFailureSay("unknown")).toBeNull();
  const open = {
    id: "01J00000000000000000000001",
    project_id: "01J00000000000000000000002",
    environment: "prod",
    status: "cold",
    url: `https://${"a".repeat(51)}a.preview.omh.st`,
    source,
    applied_source: null,
    ready_to_show: false,
    expires_at: "2026-11-24T09:30:00.000Z",
    failure: {
      ...failed,
      detail: { paths: ["postgres/migrations/0001_inquiries.sql"], rule: "r", path: "p" },
    },
    retry_after_seconds: null,
    data: states[3],
  };
  expect(parsePreviewView(open)).toBe(open);
  expect(() => parsePreviewView({ ...open, data: { ...states[3], state: "other" } })).toThrow();
  expect(() => parsePreviewView({ ...open, data: { ...states[3], options: [] } })).toThrow();
  for (const detail of [{ paths: [""] }, { other: "x" }])
    expect(() => parsePreviewView({ ...open, failure: { ...open.failure, detail } })).toThrow();
  expect(() => parsePreviewView({ ...open, retry_after_seconds: 11 })).toThrow();
  expect(previewGuidance({ url, source, status: "ready", ready_to_show: "true" })).toEqual(
    starting,
  );

  expect(sourceSaveGuidance({ state: "succeeded" })).toEqual({
    next_step:
      "The version is saved. Open the preview with preview_open for this project (environment dev if the workspace is Paid and the project has Dev, prod otherwise) and give the user the link when ready_to_show is true.",
  });
  const saving = {
    next_step:
      "The save is being finished. Read operation_get until it succeeds, then open the preview with preview_open for this project (environment dev if the workspace is Paid and the project has Dev, prod otherwise).",
  };
  expect(sourceSaveGuidance({ state: "queued" })).toEqual(saving);
  expect(sourceSaveGuidance({ state: "running" })).toEqual(saving);
  expect(sourceSaveGuidance({ state: "failed" })).toBeNull();

  const project = { state: "queued", project_id: "01J00000000000000000000002" };
  expect(projectCreateGuidance(project)).toEqual({
    next_step:
      "Call preview_open to show the starter when ready_to_show is true. Use prod on Free, and dev on Paid if the project has Dev. Use source_changes when saving the user's own app code.",
    say_to_user: "Your project is set up. I’ll open a private preview of your starter.",
  });
  expect(projectCreateGuidance(project, false)).toEqual({
    next_step:
      "The project exists. Read operation_get until it succeeds, then read the source binding with source_get. If there is no source, use source_initialize for managed source or source_link for the chosen GitHub repository.",
    say_to_user: "Your project is set up. Let’s connect your code.",
  });
  expect(projectCreateGuidance({ ...project, state: "failed" })).toBeNull();
  expect(projectCreateGuidance({ state: "queued" })).toBeNull();

  expect(deploymentGuidance({ status: "active" })).toEqual({
    next_step:
      "The deployment is online, which does not prove the app works. Open its address and try the app's main action before telling the user it works.",
  });
  const building = { status: "building" };
  expect(deploymentGuidance(building)).toBeNull();

  expect(withChatGuidance("unknown_tool", project)).toBe(project);
  expect(withChatGuidance("project_create", "unavailable")).toBe("unavailable");
  expect(withChatGuidance("deployment_get", building)).toBe(building);
  const queuedOperation = { id: "01J00000000000000000000002", state: "queued" };
  for (const name of ["database_migrate", "delete_execute", "deployment_create"]) {
    expect(withChatGuidance(name, queuedOperation)).toEqual({
      ...queuedOperation,
      next_step: "Read operation_get using this operation's id until it finishes.",
    });
    const finished = { ...queuedOperation, state: "succeeded" };
    expect(withChatGuidance(name, finished)).toBe(finished);
  }

  const progress = { phase: "waiting_for_mail", suggested_action: "Run ohmyhost mail status." };
  expect(
    withChatGuidance("operation_get", {
      progress,
      work: { next_step: "Read mail_domain_status." },
    }),
  ).toEqual({
    progress: { phase: "waiting_for_mail" },
    work: { next_step: "Read mail_domain_status." },
    next_step: "Read mail_domain_status.",
  });
  const stepAt = "2026-11-22T10:00:00.000Z";
  const slow = operationWorkGuidance({
    kind: "deployment",
    state: "running",
    step: "building",
    stepAt,
    now: new Date(Date.parse(stepAt) + 601_000),
  });
  expect(slow).toMatchObject({
    wait_reason: "taking_longer_than_usual",
    next_step: "Keep waiting. Read operation_get again in 60 seconds.",
  });

  const ready = { url, source, status: "ready", ready_to_show: true, next_step: "Existing step" };
  expect(withChatGuidance("preview_open", ready)).toEqual({
    ...ready,
    say_to_user: `Your app is ready as a private preview: ${url} Do you want to see it?`,
  });
});

it("gives each problem reviewed guidance with an MCP tool and no CLI command", () => {
  expect(renderChatProblem("reconciliation_required")).toMatchObject({
    side: "ours",
    next_step: expect.stringMatching(
      /ask the user to confirm.*Once they confirm.*operation_reconcile.*original write’s idempotency key.*second time.*stop.*feedback_submit.*operation ID/u,
    ),
  });
  expect(renderChatProblem("database_not_set_up")).toMatchObject({
    side: "not_set_up",
    next_step: expect.stringMatching(
      /For a read request, stop.*When the user requests setup.*shared-data effect.*wait for their environment choice before calling database_migrate/u,
    ),
  });
  expect(renderChatProblem("service_unavailable", { retryAfterSeconds: 5 })).toMatchObject({
    retry_after_seconds: 5,
    next_step: "Nothing was changed. Read again after retry_after_seconds.",
  });
  expect(renderChatProblem("connection_revoked")).toHaveProperty(
    "say_to_user",
    "Please reconnect ohmyho.st to continue.",
  );
  expect(renderChatProblem("reconciliation_exhausted")).toHaveProperty(
    "say_to_user",
    "This operation got stuck on our side.",
  );
  expect(renderChatProblem("unknown_api_code", { status: 409 })).toMatchObject({
    status: 409,
    side: "ours",
    next_step: expect.stringContaining("feedback_submit"),
  });
  for (const [code, entry] of Object.entries(PROBLEM_POLICY)) {
    const guidance = entry as { side?: string; next_step?: string; not_helpful?: string };
    expect(guidance.not_helpful ?? "", code).not.toMatch(
      /(?:^please\b|\b(?:i|me|my|mine|we|us|our|ours)\b)/iu,
    );
    expect(["yours", "ours", "not_set_up"], code).toContain(guidance.side);
    expect(guidance.next_step, code).toMatch(/\b[a-z]+(?:_[a-z]+)+\b/u);
    expect(guidance.next_step, code).not.toMatch(
      /(?:\bohmyhost\s+|\b(?:npx|pnpm|npm|bun|yarn)\s+|--[a-z])/iu,
    );
  }
  expect(
    previewCapabilitiesForOrganization({ organizationId: GUEST_POOL_ORGANIZATION_ID, paid: true }),
  ).toMatchObject({ tier: "guest", runtimeEgress: false, database: true, nativeAuth: false });
  expect(
    previewCapabilitiesForOrganization({
      organizationId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      paid: false,
    }),
  ).toMatchObject({ tier: "free", devPreview: false, runtimeEgress: true });
  expect(
    previewCapabilitiesForOrganization({
      organizationId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      paid: true,
    }),
  ).toMatchObject({ tier: "paid", devPreview: true, runtimeEgress: true });
});
