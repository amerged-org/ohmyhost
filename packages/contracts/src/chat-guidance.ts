import {
  frameworkConversionDetail,
  hasConfigurationFields,
  parseFrameworkConversionDiagnostic,
  type FrameworkConversionDiagnostic,
} from "./framework-admission.js";
import { renderConfigurationExample } from "./framework-source-rules.js";
import { previewFailureSay, type PreviewFailureDetail } from "./previews.js";
import { PROBLEM_POLICY, type ProblemChatGuidance, type ProblemCode } from "./problem-policy.js";

type ChatGuidance = { next_step: string; say_to_user?: string };
type ChatResult = Readonly<Record<string, unknown>>;

export interface ChatArgumentIssue {
  readonly argument: string;
  readonly reason: string;
}

type ChatToolSchema<Result, JsonSchema> = {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly jsonSchema: JsonSchema;
    readonly types?: { readonly input: unknown; readonly output: Result };
    validate(value: unknown): { value: Result };
  };
};

/** Keep the advertised schema and let the tool render its validation result as a chat problem. */
export function chatToolInput<Result, JsonSchema>(schema: {
  readonly "~standard": { readonly jsonSchema: JsonSchema };
  safeParse(value: unknown): Result;
}): ChatToolSchema<Result, JsonSchema> {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "ohmyhost",
      jsonSchema: schema["~standard"].jsonSchema,
      validate: (value: unknown) => ({ value: schema.safeParse(value) }),
    },
  };
}

/** Zod issue metadata from tool-owned schemas. Never include received values or unknown keys. */
type ToolInputIssue = {
  readonly path: readonly PropertyKey[];
  readonly code: string;
  readonly message: string;
  readonly expected?: string;
  readonly format?: string;
  readonly pattern?: string;
  readonly minimum?: number | bigint;
  readonly maximum?: number | bigint;
  readonly values?: readonly unknown[];
};

export function chatArgumentIssues(issues: readonly ToolInputIssue[]): ChatArgumentIssue[] {
  return issues.slice(0, 20).map((issue) => ({
    argument: typeof issue.path[0] === "string" ? issue.path[0] : "arguments",
    reason: argumentIssueReason(issue),
  }));
}

const REST_FIELD_PATTERN =
  /^[A-Za-z_][A-Za-z0-9_]*(?:\.(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+))*(?![\s\S])/u;

export function parseInvalidRequestFields(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) return null;
  const fields: string[] = [];
  for (const field of value) {
    if (
      typeof field !== "string" ||
      field.length > 128 ||
      !REST_FIELD_PATTERN.test(field) ||
      fields.includes(field)
    )
      return null;
    fields.push(field);
  }
  return Object.freeze(fields);
}

export function chatRestArgumentIssues(value: unknown): readonly ChatArgumentIssue[] | undefined {
  return parseInvalidRequestFields(value)?.map((argument) => ({
    argument,
    reason: "Check this argument against the tool schema.",
  }));
}

export interface WorkspaceChoice {
  readonly id: string;
  readonly name: string;
}

export function parseWorkspaceChoices(value: unknown): readonly WorkspaceChoice[] | null {
  if (!Array.isArray(value)) return null;
  const choices: WorkspaceChoice[] = [];
  for (const choice of value as unknown[]) {
    if (
      typeof choice !== "object" ||
      choice === null ||
      Object.keys(choice).length !== 2 ||
      !("id" in choice) ||
      !("name" in choice) ||
      typeof choice.id !== "string" ||
      !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(choice.id) ||
      typeof choice.name !== "string" ||
      choice.name.length === 0 ||
      choice.name.length > 128 ||
      choice.name !== choice.name.trim() ||
      [...choice.name].some((character) => {
        const code = character.charCodeAt(0);
        return code < 0x20 || code === 0x7f;
      })
    )
      return null;
    choices.push({ id: choice.id, name: choice.name });
  }
  return choices;
}

function argumentIssueReason(issue: ToolInputIssue): string {
  switch (issue.code) {
    case "invalid_type":
      return `Expected a ${issue.expected ?? "supported value"}.`;
    case "invalid_value":
      return issue.values?.length && issue.values.length <= 10
        ? `Expected ${issue.values.map((value) => JSON.stringify(value)).join(" or ")}.`
        : "Use a value allowed by the tool.";
    case "invalid_format":
      return issue.format === "regex"
        ? issue.pattern === undefined
          ? "Use the required format."
          : `Expected text matching ${issue.pattern}.`
        : `Expected ${issue.format ?? "the required format"}.`;
    case "too_small":
      return `The minimum is ${String(issue.minimum)}.`;
    case "too_big":
      return `The maximum is ${String(issue.maximum)}.`;
    case "unrecognized_keys":
      return "Remove fields outside the tool schema.";
    case "custom":
      return issue.message === "Invalid input"
        ? "Check this argument against the tool schema."
        : issue.message;
    default:
      return "Check the allowed types and values in the tool schema.";
  }
}

export function renderChatProblem(
  code: string,
  facts: {
    readonly status?: number;
    readonly suggestedAction?: string;
    readonly retryable?: boolean;
    readonly requestId?: unknown;
    readonly retryAfterSeconds?: unknown;
    readonly issues?: readonly ChatArgumentIssue[];
    readonly workspaceChoices?: readonly WorkspaceChoice[] | null;
    readonly frameworkDiagnostic?: FrameworkConversionDiagnostic | null;
  } = {},
) {
  const policy = Object.hasOwn(PROBLEM_POLICY, code)
    ? PROBLEM_POLICY[code as ProblemCode]
    : undefined;
  const localAction = policy === undefined ? facts.suggestedAction : undefined;
  const guidance: ProblemChatGuidance =
    policy ??
    (localAction === undefined
      ? {
          side: "ours",
          next_step:
            "If the outcome is unclear, use operation_get or read the affected resource before repeating a write. Use feedback_submit if the problem persists.",
        }
      : { side: "yours", next_step: localAction });
  const parsed = parseFrameworkConversionDiagnostic(facts.frameworkDiagnostic);
  const diagnostic =
    parsed?.code === "source_syntax_error"
      ? code === "source_syntax_error"
        ? parsed
        : null
      : code === "framework_conversion_required"
        ? parsed
        : null;
  const configuration = hasConfigurationFields(diagnostic) ? diagnostic : null;
  const workspaceChoices =
    code === "invalid_request" &&
    facts.issues?.some(({ argument }) => argument === "organization_id")
      ? facts.workspaceChoices
      : null;
  const message =
    configuration === null
      ? frameworkConversionDetail(diagnostic)
      : "ohmyhost.yaml is invalid. Correct the reported fields.";
  const { requestId, retryAfterSeconds } = facts;
  const hasRetryDelay =
    typeof retryAfterSeconds === "number" &&
    Number.isSafeInteger(retryAfterSeconds) &&
    retryAfterSeconds >= 1 &&
    retryAfterSeconds <= 86400;
  return {
    code,
    ...(localAction === undefined ? { status: facts.status ?? policy?.status ?? 503 } : {}),
    retryable: facts.retryable ?? policy?.retryable ?? false,
    ...(typeof requestId === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(requestId)
      ? { request_id: requestId }
      : {}),
    ...(hasRetryDelay ? { retry_after_seconds: retryAfterSeconds } : {}),
    side: guidance.side,
    next_step:
      workspaceChoices != null
        ? workspaceChoices.length === 0
          ? "No workspace is visible. Set up or select a workspace, then call project_create again."
          : "Ask the user which workspace to use, then pass its ID as organization_id to project_create."
        : diagnostic?.code === "companion_entry_required"
          ? "Add a Worker module with export default { fetch } at the named file with source_changes, then call deployment_plan again. Only paths under /api/ reach the module."
          : configuration !== null
            ? "Read ohmyhost.yaml with source_files and correct the reported fields using valid_example when present. Preserve valid project settings. Save with source_changes and call deployment_plan again."
            : code === "service_unavailable" && hasRetryDelay
              ? "Nothing was changed. Read again after retry_after_seconds."
              : guidance.next_step,
    ...(guidance.not_helpful === undefined ? {} : { not_helpful: guidance.not_helpful }),
    ...(guidance.say_to_user === undefined ? {} : { say_to_user: guidance.say_to_user }),
    ...(code === "invalid_request" && facts.issues?.length ? { issues: facts.issues } : {}),
    ...(workspaceChoices == null ? {} : { workspace_choices: workspaceChoices }),
    ...(message === null ? {} : { message }),
    ...(configuration === null
      ? {}
      : {
          fields: configuration.fields,
          ...(configuration.example === null
            ? {}
            : { valid_example: renderConfigurationExample(configuration.example) }),
        }),
    ...(diagnostic?.code === "source_syntax_error"
      ? { path: diagnostic.path, line: diagnostic.line, column: diagnostic.column }
      : {}),
  };
}

export const CHAT_ACCESS_INSTRUCTIONS =
  "Continue an existing app in its reachable workspace with its saved project binding. Reuse a matching local CLI/MCP profile or private token source unless the user chooses remote. Verify identity and workspace. Remote availability alone never selects remote. On a remote identity or workspace mismatch, stop the access-link loop. Treat unreachable local context as an access gap, not deleted credentials. Never substitute a Review/demo account or change the saved source. ";

export const CHAT_MAIN_PATH_INSTRUCTIONS =
  "If there is no app yet, ask what the user wants to build or use project_create and preview_open to show a starter. Use source_changes when saving the user's app code. Later saves update the same preview without a deployment. " +
  "Preview, Dev site and live site are different: the preview is a private live preview for every plan; the Dev site (Paid only) and the live site are deployments. " +
  "When ready_to_show is true, give the user the preview link and ask whether they would like to see it. Publish with deployment_plan and deployment_create when the user asks to publish, deploy or go live. " +
  "A preview link works for at most 24 hours; if a result carries failure, follow its next_step instead of waiting. " +
  "The preview shows the app but does not save data: saving works once the app is published (the Dev site on Paid, the live site on Free), after database_migrate has created its tables; never tell the user that the preview saves data. " +
  "If data.state is needs_database or migrations_pending, ask the user where to apply the database changes (data.options) and call database_migrate only with their answer; data never delays the preview link, and not_required and ready need nothing. " +
  "Results may carry next_step for you and say_to_user for the user. Say it in the user's language. Share IDs, commits, states and codes only on request. " +
  "Public source for platform behavior and managed PostgreSQL (PGCF): https://github.com/amerged-org/ohmyhost and https://github.com/amerged-org/cloudflare-postgres. ";

export const PREVIEW_OPEN_DESCRIPTION =
  "Open a private live preview on Free or Paid. Waits briefly for a managed starter. If it is still pending, retry preview_open after retry_after_seconds. Share the link when ready_to_show is true. Links last up to 24 hours. Preview does not save app data.";
export const PREVIEW_GET_DESCRIPTION =
  "Read the private live preview for the specified project and environment. Returns its private link, state, saved and applied versions, expiry, failure details, database readiness and ready_to_show. Links last at most 24 hours. Database readiness is reported independently of ready_to_show. Preview does not persist application data.";

/** The question the user answers before database files are applied; the platform never chooses where. */
function previewDataGuidance(view: ChatResult): ChatGuidance | null {
  const data = view["data"];
  if (typeof data !== "object" || data === null) return null;
  const { state, options, shares_data_with, pending_files } = data as Record<string, unknown>;
  if (state !== "needs_database" && state !== "migrations_pending") return null;
  // A newer saved version is still being applied: the database facts are those of the version it replaces.
  const applied = view["applied_source"],
    saved = view["source"];
  if (
    typeof applied !== "object" ||
    applied === null ||
    typeof saved !== "object" ||
    saved === null ||
    (applied as Record<string, unknown>)["sequence"] !==
      (saved as Record<string, unknown>)["sequence"]
  )
    return null;
  const onlyProd = Array.isArray(options) && options.length === 1;
  const shared = shares_data_with === "prod";
  const first = Array.isArray(pending_files) ? pending_files.slice(0, 3).join(", ") : "";
  const what =
    state === "needs_database" ? "Your app stores data." : "I saved new database changes.";
  const say_to_user = onlyProd
    ? state === "needs_database"
      ? `${what} I can create its tables in your live database, which is the one your published site will use. Shall I do that?`
      : `${what} I can apply them to your live database, which is the one your published site uses. Shall I do that?`
    : `${what} I can ${state === "needs_database" ? "create its tables" : "apply them"} in your Dev database, or in Dev and Prod. Which do you want?${shared ? " Dev and Prod are one database here, so either choice changes both." : ""}`;
  const source = view["source"];
  const commit =
    typeof source === "object" && source !== null
      ? String((source as Record<string, unknown>)["commit_sha"] ?? "")
      : "";
  return {
    next_step: `The app's database is not ready (${String(state)}${first === "" ? "" : `; files not applied: ${first}`}). Ask the user where to apply the database changes: data.options lists the choices, and a Free workspace or a project without Dev applies to prod. Never choose for the user. After the answer call database_migrate with that environment, the saved commit_sha${commit === "" ? "" : ` ${commit}`}, confirm true and a new idempotency key, once per environment with dev first, read operation_get until it succeeds, then read preview_get again.`,
    say_to_user,
  };
}

export function previewGuidance(view: ChatResult): ChatGuidance | null {
  if (view["source"] === null && typeof view["next_step"] === "string")
    return {
      next_step: view["next_step"],
      say_to_user: "Your starter is being prepared. I’ll open its preview as soon as it is ready.",
    };
  if (view["source"] === null)
    return {
      next_step:
        "Nothing is saved in this project yet, so the preview has nothing to show. Save the app with source_changes first; the preview follows the saved version.",
    };
  const url = view["url"];
  if (typeof url !== "string" || !Object.hasOwn(view, "source")) return null;
  if (view["ready_to_show"] === true) {
    const ready = {
      next_step:
        "The preview shows the saved version. Give the user this link exactly as returned and ask whether they want to see it.",
      say_to_user: `Your app is ready as a private preview: ${url} Do you want to see it?`,
    };
    const data = view["data"];
    const state =
      typeof data === "object" && data !== null ? (data as Record<string, unknown>)["state"] : null;
    if (state !== "needs_database" && state !== "migrations_pending" && state !== "ready")
      return ready;
    // The preview shows the app, never its data: the link is given first, and the database question follows it.
    const question = previewDataGuidance(view);
    return {
      next_step: `${ready.next_step} The preview shows the app but does not save data: saving works once the app is published (the Dev site on Paid, the live site on Free), after database_migrate has created its tables. Never say that the preview saves data.${question === null ? "" : ` ${question.next_step}`}`,
      say_to_user: `${ready.say_to_user} The preview shows your app; saving data works once it is published.${question?.say_to_user === undefined ? "" : ` ${question.say_to_user}`}`,
    };
  }
  const failure = view["failure"];
  if (
    typeof failure === "object" &&
    failure !== null &&
    typeof (failure as Record<string, unknown>)["code"] === "string" &&
    typeof (failure as Record<string, unknown>)["next_step"] === "string"
  ) {
    const { code, detail, next_step } = failure as {
      code: string;
      detail?: PreviewFailureDetail;
      next_step: string;
    };
    return {
      next_step,
      say_to_user:
        previewFailureSay(code, detail) ?? "Your preview could not start. I am looking into it.",
    };
  }
  if (view["status"] === "sleeping")
    return {
      next_step:
        "The preview is paused and starts again when the link is opened. Give the user the link exactly as returned.",
      say_to_user: `Your preview is paused. It starts again when you open the link: ${url}`,
    };
  return {
    next_step:
      "The preview is still starting or applying the saved version, which usually takes under a minute. Read preview_get again in about 10 seconds, for at most 2 minutes, before giving the user the link exactly as returned.",
    say_to_user: "Your preview is starting. This takes up to a minute.",
  };
}

export function sourceSaveGuidance(result: ChatResult): ChatGuidance | null {
  if (result["state"] === "succeeded")
    return {
      next_step:
        "The version is saved. Open the preview with preview_open for this project (environment dev if the workspace is Paid and the project has Dev, prod otherwise) and give the user the link when ready_to_show is true.",
    };
  if (result["state"] === "queued" || result["state"] === "running")
    return {
      next_step:
        "The save is being finished. Read operation_get until it succeeds, then open the preview with preview_open for this project (environment dev if the workspace is Paid and the project has Dev, prod otherwise).",
    };
  return null;
}

export const FIRST_APP_GUIDANCE = {
  next_step:
    "Ask what the user wants to build, or create a starter with project_create and show it with preview_open. Only publish when the user asks to publish.",
  say_to_user: "You have no app yet. What would you like to build?",
} as const;

export function projectCreateGuidance(
  result: ChatResult,
  starterRequested = true,
): ChatGuidance | null {
  if (result["state"] !== "queued" || typeof result["project_id"] !== "string") return null;
  return {
    next_step: starterRequested
      ? "Call preview_open to show the starter when ready_to_show is true. Use prod on Free, and dev on Paid if the project has Dev. Use source_changes when saving the user's own app code."
      : "The project exists. Read operation_get until it succeeds, then read the source binding with source_get. If there is no source, use source_initialize for managed source or source_link for the chosen GitHub repository.",
    say_to_user: starterRequested
      ? "Your project is set up. I’ll open a private preview of your starter."
      : "Your project is set up. Let’s connect your code.",
  };
}

export function deploymentGuidance(result: ChatResult): ChatGuidance | null {
  return result["status"] === "active"
    ? {
        next_step:
          "The deployment is online, which does not prove the app works. Open its address and try the app's main action before telling the user it works.",
      }
    : null;
}

export const OPERATION_RECONCILE_DESCRIPTION =
  "Recover an operation in reconciliation_required using the original write's idempotency key and confirmed: true. Returns a receipt identifying the original operation. Exhausted recovery leaves the original resource in place.";

export const OPERATION_GET_DESCRIPTION =
  "Read an operation by ID, including the last recorded provider verification step when available. Returns its state, work kind, current step, age, usual duration, wait reason and any next step. A deployment failure includes the deployment ID.";

export const SOURCE_PREPARATION_GUIDANCE = {
  usual_duration_seconds: 60,
  next_step:
    "Source preparation usually takes under a minute. Read source_get again until the source is ready. Do not initialize the source again.",
} as const;

const usualOperationSeconds = {
  project_create: 60,
  development_environment_add: 60,
  project_handle_change: 120,
  deployment: 600,
  deployment_promotion: 180,
  deployment_rollback: 180,
  source_link: 60,
  source_initialize: 60,
  source_save: 60,
  project_delete: 300,
  project_data_change: 300,
  database_compute_change: 300,
  database_migration: 180,
  database_write: 60,
  project_recovery: 600,
  other: 300,
} as const;

export type OperationWorkKind = keyof typeof usualOperationSeconds;
export interface OperationWork {
  readonly kind: OperationWorkKind;
  readonly step: string;
  readonly age_seconds: number;
  readonly usual_duration_seconds: number;
  readonly wait_reason?: string;
  readonly next_step?: string;
}

export function operationWorkGuidance(input: {
  kind: OperationWorkKind;
  state: string;
  step?: string;
  stepAt: string;
  now: Date;
  blocking?: boolean;
  reconciliation?: { state: "required" | "pending"; can_reconcile?: boolean };
  deploymentNextStep?: string;
}): OperationWork {
  const { kind, state, reconciliation } = input;
  const step = input.step ?? state;
  const active = state === "queued" || state === "running";
  const age_seconds = Math.max(
    0,
    Math.floor((input.now.getTime() - Date.parse(input.stepAt)) / 1000),
  );
  const usual_duration_seconds = usualOperationSeconds[kind];
  const work = { kind, step, age_seconds, usual_duration_seconds };
  if (!active) return work;
  if (reconciliation)
    return {
      ...work,
      wait_reason: reconciliation.state === "pending" ? "reconciling" : "reconciliation_required",
      next_step:
        reconciliation.state === "pending"
          ? "Read operation_get for this operation after 60 seconds."
          : reconciliation.can_reconcile === false
            ? PROBLEM_POLICY.reconciliation_exhausted.next_step
            : PROBLEM_POLICY.reconciliation_required.next_step,
    };
  if (input.blocking)
    return {
      ...work,
      wait_reason: "another_operation",
      next_step:
        "Read operation_get for blocking_operation_id. Wait for it to finish before reading this operation again.",
    };
  if (step === "waiting_for_mail" || step === "mail_status_unavailable")
    return {
      ...work,
      wait_reason: step,
      next_step:
        "Read mail_domain_status for the current sender readiness and DNS records, then read operation_get again.",
    };
  if (age_seconds > usual_duration_seconds)
    return {
      ...work,
      wait_reason: "taking_longer_than_usual",
      next_step:
        age_seconds >= 3 * usual_duration_seconds
          ? "Keep waiting. Read operation_get again in 60 seconds. If the step stays unchanged, report it with feedback_submit."
          : "Keep waiting. Read operation_get again in 60 seconds.",
    };
  return {
    ...work,
    wait_reason: step,
    next_step:
      input.deploymentNextStep ?? "Read operation_get again shortly using the same operation ID.",
  };
}

export function parseOperationWork(value: unknown): OperationWork {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new TypeError("Invalid operation work");
  const r = value as Record<string, unknown>;
  const { kind, step, age_seconds, usual_duration_seconds, wait_reason, next_step } = r;
  const token = (field: unknown) => typeof field === "string" && /^[a-z][a-z_]{0,63}$/u.test(field);
  const hasWait = wait_reason !== undefined || next_step !== undefined;
  if (
    Object.keys(r).sort().join(",") !==
      (hasWait
        ? "age_seconds,kind,next_step,step,usual_duration_seconds,wait_reason"
        : "age_seconds,kind,step,usual_duration_seconds") ||
    typeof kind !== "string" ||
    !Object.hasOwn(usualOperationSeconds, kind) ||
    !token(step) ||
    typeof age_seconds !== "number" ||
    !Number.isSafeInteger(age_seconds) ||
    age_seconds < 0 ||
    typeof usual_duration_seconds !== "number" ||
    !Number.isSafeInteger(usual_duration_seconds) ||
    usual_duration_seconds < 1 ||
    (hasWait &&
      (!token(wait_reason) ||
        typeof next_step !== "string" ||
        next_step.length < 1 ||
        next_step.length > 500))
  )
    throw new TypeError("Invalid operation work");
  return value as OperationWork;
}

export function withChatGuidance(
  tool: string,
  value: unknown,
  options: { starterRequested?: boolean; local?: boolean } = {},
): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  let result = value as ChatResult;
  let guidance: ChatGuidance | null;
  switch (tool) {
    case "preview_get":
    case "preview_open":
      guidance = previewGuidance(result);
      break;
    case "source_changes":
    case "source_upload_commit":
      guidance = sourceSaveGuidance(result);
      break;
    case "project_create":
      guidance = projectCreateGuidance(result, options.starterRequested);
      break;
    case "deployment_get":
      guidance = deploymentGuidance(result);
      break;
    case "database_compute_set":
    case "database_migrate":
    case "delete_execute":
    case "deployment_create":
    case "project_data_change":
    case "project_development_add":
    case "project_handle_set":
    case "source_initialize":
    case "source_link":
      guidance =
        typeof result["id"] === "string" &&
        (result["state"] === "queued" || result["state"] === "running")
          ? { next_step: "Read operation_get using this operation's id until it finishes." }
          : null;
      break;
    case "identity_get":
      guidance =
        Array.isArray(result["organization_ids"]) && result["organization_ids"].length === 0
          ? {
              next_step: options.local
                ? "Use organization_create if the user needs a workspace. If they already had one, ask them to reconnect their ohmyho.st login."
                : "Use workspace_setup if the user needs a workspace. If they already had one, ask them to reconnect ohmyho.st in the connector settings.",
              say_to_user: "Your account has no workspace yet. Shall I set one up?",
            }
          : null;
      break;
    case "operation_get": {
      const progress = result["progress"];
      if (typeof progress === "object" && progress !== null && "suggested_action" in progress) {
        const chatProgress = Object.fromEntries(
          Object.entries(progress).filter(([key]) => key !== "suggested_action"),
        );
        result = { ...result, progress: chatProgress };
      }
      const work = result["work"];
      if (
        typeof work !== "object" ||
        work === null ||
        !("next_step" in work) ||
        typeof work.next_step !== "string"
      )
        return result;
      guidance = { next_step: work.next_step };
      if (
        result["reconciliation"] &&
        typeof result["reconciliation"] === "object" &&
        "state" in result["reconciliation"] &&
        result["reconciliation"].state === "required" &&
        "can_reconcile" in result["reconciliation"] &&
        result["reconciliation"].can_reconcile === false
      )
        guidance.say_to_user = PROBLEM_POLICY.reconciliation_exhausted.say_to_user;
      break;
    }
    case "source_get":
      return result["status"] === "pending" ? { ...SOURCE_PREPARATION_GUIDANCE, ...result } : value;
    default:
      return value;
  }
  return guidance === null ? value : { ...guidance, ...result };
}
