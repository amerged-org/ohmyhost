import { executeContainerJob, type ContainerJobOperationId } from "@ohmyhost/sdk-ts";
import { executeConnectionCommand, type ConnectionCommand } from "@ohmyhost/product-cli";
import { randomUUID } from "node:crypto";
import { parsePreviewView } from "@ohmyhost/contracts";
import {
  executeManagedMail,
  executeSharedMail,
  type ManagedMailCommand,
  type SharedMailCommand,
} from "@ohmyhost/sdk-ts";
import { executeNativeAuth, type NativeAuthCommand } from "@ohmyhost/product-cli";
import {
  assertProjectDatabaseAccess,
  assertProjectDatabaseAccessCredential,
  assertProjectDatabaseAccessPage,
  assertProjectDatabaseWriteReceipt,
} from "@ohmyhost/contracts/database-access";
import { assertOrganizationAccount } from "@ohmyhost/contracts/credit-pricing";
import { assertDatabaseComputeRead } from "@ohmyhost/contracts/database-compute";
import {
  assertDatabaseExecutionUsagePage,
  assertDatabaseSchedule,
  assertDatabaseSchedulePage,
  assertDatabaseScheduleDeleted,
  assertDatabaseScheduleRunAccepted,
  assertDatabaseScheduleRunPage,
  assertDatabaseWebhookCreated,
  assertDatabaseWatch,
  assertDatabaseWatchDeleted,
  assertDatabaseWatchPage,
  DATABASE_WATCH_DEFAULT_SCHEMA,
  assertDatabaseWebhookDeleted,
  assertDatabaseWebhookDeliveryPage,
  assertDatabaseWebhookPage,
  assertDatabaseWebhookReplayAccepted,
  assertDatabaseWebhookTest,
  assertDatabaseWebhookSubscription,
  assertDatabaseWebhookSubscriptionActivation,
} from "@ohmyhost/contracts/database-events";
import type { DatabaseComputeSelection } from "@ohmyhost/contracts/database-sizes";
import {
  assertProjectContext,
  assertProjectNotesReceipt,
} from "@ohmyhost/contracts/project-context";
import { lstat, open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  assertProjectExport,
  assertProjectExportDownloadLink,
  EXPORT_PASSWORD_MIN_CHARACTERS,
  exportPasswordMeetsMinimum,
} from "@ohmyhost/contracts/project-exports";
import { parseUserApiKeyPage } from "@ohmyhost/contracts/user-api-keys";
import { parseFeedbackReceipt, parseFeedbackStatus } from "@ohmyhost/contracts/feedback";
import { assertOrganizationCreditUsage } from "@ohmyhost/contracts/credit-pricing";
import {
  assertBillingCheckout,
  assertBillingPortal,
  assertRecharge,
} from "@ohmyhost/contracts/billing";
import {
  createProjectDevAccessTicket,
  ensureProjectDevShareLink,
  setProjectDevAccessMode,
  getProjectPoweredByFlag,
  setProjectPoweredByFlag,
  rotateProjectDevShareLink,
  revokeProjectDevShareLink,
  getProjectPreview,
  openProjectPreview,
  stopProjectPreview,
  rotateProjectPreviewToken,
  createCloudflareDnsAuthorization,
  getAccountProfile,
  getCloudflareDnsAuthorizationStatus,
  getProjectContext,
  setProjectNotes,
  getDatabaseCompute,
  changeDatabaseCompute,
  migrateDatabase,
  createClient,
  createProjectExport,
  getProjectExport,
  createProjectExportDownloadLink,
  createUserApiKey,
  listUserApiKeys,
  revokeUserApiKey,
  createBillingCheckout,
  getBillingCheckout,
  createBillingPortal,
  getBillingRecharge,
  configureBillingRecharge,
  planPaidProjectDomain,
  applyPaidProjectDomain,
  getPaidProjectDomain,
  deletePaidProjectDomain,
  getOrganizationCredits,
  getOrganizationAccount,
  getOrganizationReferral,
  getOrganizationCreditUsage,
  getProjectCreditBudget,
  setProjectCreditBudget,
  createDeployment,
  createProject,
  addProjectDevelopmentEnvironment,
  planProjectDataChange,
  createProjectDataChange,
  submitFeedback,
  getFeedback,
  createOrganization,
  createSecretInputRequest,
  deleteEnvironmentSecret,
  deleteProject,
  getCurrentIdentity,
  getDeployment,
  changeProjectHandle,
  getProjectHandleAvailability,
  getOperation,
  getProject,
  getProjectSource,
  getProjectStatus,
  getSecretInputRequest,
  linkProjectSource,
  connectGithubOrganization,
  getGithubOrganizationConnection,
  disconnectGithubOrganization,
  listOrganizationMcpConnections,
  revokeOrganizationMcpConnection,
  listDeployments,
  listEnvironmentSecrets,
  listFunctionRuns,
  getDeploymentLogs,
  listProjects,
  planDeployment,
  planDeploymentRollback,
  planDeploymentPromotion,
  promoteDeployment,
  queryProjectDatabase,
  writeProjectDatabase,
  createProjectDatabaseAccess,
  listProjectDatabaseAccess,
  revokeProjectDatabaseAccess,
  createProjectDatabaseWebhook,
  activateDatabaseWebhookSubscription,
  deactivateDatabaseWebhookSubscription,
  getDatabaseWebhookSubscription,
  listProjectDatabaseWebhooks,
  deleteProjectDatabaseWebhook,
  createProjectDatabaseTable,
  createProjectDatabaseWatch,
  listProjectDatabaseWatches,
  deleteProjectDatabaseWatch,
  testProjectDatabaseWebhook,
  listProjectDatabaseWebhookDeliveries,
  replayProjectDatabaseWebhookDelivery,
  listProjectDatabaseSchedules,
  setProjectDatabaseSchedule,
  deleteProjectDatabaseSchedule,
  listProjectDatabaseScheduleRuns,
  runProjectDatabaseSchedule,
  getProjectDatabaseExecutionUsage,
  planProjectDeletion,
  rollbackDeployment,
  reconcileOperation,
  streamOperationEvents,
  type DevAccessTicket,
  type DevAccessState,
  type PoweredByFlag,
  type OrganizationReferral,
  type CloudflareDnsAuthorization,
  type CloudflareDnsAuthorizationStatus,
  type OhMyHostClient,
  type Operation,
  type OperationEvent,
  type ProjectCreateOperation,
  type ProjectSource,
} from "@ohmyhost/sdk-ts";

import type {
  IdentityReport,
  LocalMcpProductClient,
  WorkspaceReport,
  WorkspaceSelectionReport,
} from "./local-server.js";
import {
  createAuthenticatedProductTransport,
  resolveProductCliEnvironment,
  prepareUserTokenFile,
  preparePrivateSecretFile,
  readPrivateWebhookCreateRequest,
  ProductApiAuthenticationError,
  parseDevAccessTicket,
  parseDevAccessState,
  parsePoweredByFlag,
  parseOrganizationReferral,
  parseCloudflareDnsAuthorization,
  parseCloudflareDnsAuthorizationStatus,
  parsePaidDomain,
  parsePaidDomainPlan,
  parseGithubDisconnection,
  parseOperation,
  parseProjectDataChangePlan,
  parseProjectSource,
  parseAccountProfile,
  parseCurrentIdentity,
  chooseWorkspace,
  publicProfile,
  publicWorkspace,
  selectWorkspace,
  InteractiveSessionRequiredError,
  createProfileRegistry,
  GeneratedSdkManagedSourceApi,
  type ManagedSourceApi,
  type AuthenticatedProductApiOverrides,
  type EffectiveContext,
  type LocalProfile,
  type ProfileRegistry,
  type WorkspaceSession,
  type DatabaseTableAnswer,
  assertDatabaseTableAnswer,
} from "@ohmyhost/product-cli";

export class OperationEventsUnavailableError extends Error {
  public constructor() {
    super("Operation events unavailable");
    this.name = "OperationEventsUnavailableError";
  }
}

/** A saved login whose credential this call read but could not use; it names that login. */
export class SavedLoginCredentialError extends ProductApiAuthenticationError {
  public constructor(
    code: ProductApiAuthenticationError["code"],
    readonly profile: LocalProfile,
    record?: string,
  ) {
    super(code, record);
  }
}

/**
 * One client per tool call, for the login that call asked for. The process binding and the call's
 * own arguments choose it, so another agent's choice never changes which account a call uses.
 */
export async function createAuthenticatedLocalMcpClient(
  signal: AbortSignal,
  overrides: Omit<AuthenticatedProductApiOverrides, "productApiOrigin" | "selector"> = {},
): Promise<LocalMcpProductClient> {
  const platform = resolveProductCliEnvironment(overrides.environment);
  const registry =
    overrides.profiles ?? createProfileRegistry(platform.credentialService, overrides.platform);
  // The login whose credential is read is the one a failed renewal concerns.
  let read: LocalProfile | undefined;
  // Every member is the registry's own; only credential() is observed.
  const profiles: ProfileRegistry = new Proxy(registry, {
    get: (target, property) => {
      if (property === "credential")
        return (profile: LocalProfile) => {
          read = profile;
          return target.credential(profile);
        };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value as () => unknown).bind(target) : value;
    },
  });

  try {
    const transport = await createAuthenticatedProductTransport(signal, {
      ...overrides,
      profiles,
      selector: "mcp",
    });
    return new GeneratedSdkLocalMcpClient(
      transport.baseUrl,
      transport.accessToken,
      transport.fetch,
      transport.workspace,
      transport.context,
      platform.commandPrefix,
    );
  } catch (error) {
    if (error instanceof ProductApiAuthenticationError && read !== undefined)
      throw new SavedLoginCredentialError(error.code, read, error.record);
    throw error;
  }
}

/** A database event answer must belong to the environment and name that were asked for. */
function requireScope(matches: boolean): void {
  if (!matches) throw new TypeError("Database event scope mismatch");
}

export class GeneratedSdkLocalMcpClient implements LocalMcpProductClient {
  public readonly managedSource: ManagedSourceApi;
  public readonly productApiOrigin: string;
  #client: OhMyHostClient;

  #workspace: WorkspaceSession | undefined;

  readonly #context: EffectiveContext;

  readonly #commandPrefix: string;

  readonly #rescope: (accessToken: string) => OhMyHostClient;

  public constructor(
    baseUrl: string,
    accessToken: string,
    fetch: typeof globalThis.fetch,
    workspace?: WorkspaceSession,
    context?: EffectiveContext,
    commandPrefix = "OHMYHOST_ENVIRONMENT=production ohmyhost",
  ) {
    this.#rescope = (token) => createClient({ auth: token, baseUrl, fetch, throwOnError: true });
    this.#client = this.#rescope(accessToken);
    this.productApiOrigin = baseUrl;
    this.managedSource = new GeneratedSdkManagedSourceApi(() => this.#client);
    this.#workspace = workspace;
    this.#context = context ?? {
      credential: workspace === undefined ? "environment_token" : "profile",
      profile: workspace?.profile ?? null,
    };
    this.#commandPrefix = commandPrefix;
  }

  public actingAs(): IdentityReport["context"] {
    return this.#contextReport();
  }

  /** Which account this call acts as, without any credential. */
  #contextReport(): IdentityReport["context"] {
    const profile = this.#workspace?.profile ?? this.#context.profile;
    return {
      credential: this.#context.credential,
      profile: profile === null ? null : publicProfile(profile),
    };
  }

  /**
   * Bind this call's login, which has no organization yet, and continue with its new credential.
   * A login in another organization keeps it; the provider verifies the account first.
   */
  async #bind(
    organization: Parameters<typeof selectWorkspace>[1],
    signal: AbortSignal,
  ): Promise<LocalProfile> {
    const session = this.#interactiveSession();
    const bound = await selectWorkspace(session, organization, signal, (token) =>
      getCurrentIdentity({}, { client: this.#rescope(token) }),
    );
    const store = session.profiles.credential(bound);
    const credential = await store.read();
    if (credential === undefined) throw new InteractiveSessionRequiredError();
    this.#workspace = { ...session, store, profile: bound };
    this.#client = this.#rescope(credential.accessToken);
    return bound;
  }

  public async changeDatabaseCompute(
    input: {
      projectId: string;
      environment: "dev" | "prod";
      idempotencyKey: string;
    } & DatabaseComputeSelection,
  ) {
    return changeDatabaseCompute(
      {
        project_id: input.projectId,
        body: {
          environment: input.environment,
          ...(input.memoryMiB === undefined
            ? { profile: input.profile }
            : { memory_mib: input.memoryMiB }),
          confirm: true,
        },
        "Idempotency-Key": input.idempotencyKey,
      },
      { client: this.#client },
    );
  }
  public async migrateDatabase(input: {
    projectId: string;
    environment: "dev" | "prod";
    commitSha: string;
    idempotencyKey: string;
  }) {
    return migrateDatabase(
      {
        project_id: input.projectId,
        environment: input.environment,
        commit_sha: input.commitSha,
        confirm: true,
        "Idempotency-Key": input.idempotencyKey,
      },
      { client: this.#client },
    );
  }
  public async getDatabaseCompute(input: { projectId: string; environment: "dev" | "prod" }) {
    const value = await getDatabaseCompute(
      { project_id: input.projectId, environment: input.environment },
      { client: this.#client },
    );
    assertDatabaseComputeRead(value);
    if (
      "project_id" in value &&
      (value.project_id !== input.projectId || value.environment !== input.environment)
    )
      throw new TypeError("Compute response scope mismatch");
    return value;
  }
  public async getProjectContext(projectId: string) {
    const result = await getProjectContext({ project_id: projectId }, { client: this.#client });
    assertProjectContext(result);
    if (result.project_id !== projectId) throw new TypeError("Project context scope mismatch");
    return result;
  }
  public async setProjectNotes(input: {
    projectId: string;
    markdown: string;
    expectedVersion: number;
    idempotencyKey: string;
  }) {
    const result = await setProjectNotes(
      {
        project_id: input.projectId,
        markdown: input.markdown,
        expected_version: input.expectedVersion,
        "Idempotency-Key": input.idempotencyKey,
      },
      { client: this.#client },
    );
    assertProjectNotesReceipt(result);
    return result;
  }
  public async createProjectExport(
    input: Parameters<LocalMcpProductClient["createProjectExport"]>[0],
  ) {
    const password = await readExportPasswordFile(input.passwordFile);
    return createProjectExport(
      { project_id: input.projectId, password, "Idempotency-Key": input.idempotencyKey },
      { client: this.#client },
    );
  }
  public async getProjectExport(input: Parameters<LocalMcpProductClient["getProjectExport"]>[0]) {
    const result = await getProjectExport(
      { project_id: input.projectId, export_id: input.exportId },
      { client: this.#client },
    );
    assertProjectExport(result);
    return result;
  }
  public async createProjectExportDownloadLink(
    input: Parameters<LocalMcpProductClient["createProjectExportDownloadLink"]>[0],
  ) {
    const result = await createProjectExportDownloadLink(
      { project_id: input.projectId, export_id: input.exportId },
      { client: this.#client },
    );
    assertProjectExportDownloadLink(result);
    return result;
  }
  public async createUserApiKey(input: Parameters<LocalMcpProductClient["createUserApiKey"]>[0]) {
    const file = await prepareUserTokenFile(input.outputPath);
    try {
      const result = await createUserApiKey(
        {
          organization_id: input.organizationId,
          name: input.name,
          ...(input.permissions === undefined
            ? {}
            : {
                permissions: [...input.permissions] as NonNullable<
                  Parameters<typeof createUserApiKey>[0]["permissions"]
                >,
              }),
          "Idempotency-Key": input.idempotencyKey,
        },
        { client: this.#client },
      );
      return await file.save(result);
    } finally {
      await file.close();
    }
  }
  public async listUserApiKeys(input: Parameters<LocalMcpProductClient["listUserApiKeys"]>[0]) {
    return parseUserApiKeyPage(
      await listUserApiKeys(
        { organization_id: input.organizationId, ...(input.after ? { after: input.after } : {}) },
        { client: this.#client },
      ),
    );
  }
  public async revokeUserApiKey(input: Parameters<LocalMcpProductClient["revokeUserApiKey"]>[0]) {
    await revokeUserApiKey(
      { organization_id: input.organizationId, key_id: input.keyId },
      { client: this.#client },
    );
  }
  public async getCurrentIdentity(signal: AbortSignal): Promise<IdentityReport> {
    const identity = await getCurrentIdentity({}, { client: this.#client });
    // A session signed in before a workspace could be selected carries none, and then every
    // project call answers with an empty page that reads like an empty account.
    if (this.#workspace === undefined || parseCurrentIdentity(identity).organization_ids.length > 0)
      return { ...identity, context: this.#contextReport() };
    const selection = chooseWorkspace(await this.#readWorkspaces(), undefined);
    if (selection.outcome !== "selected") return { ...identity, context: this.#contextReport() };
    // The workspace lives in the access token, so the repaired identity needs the new one.
    await this.#bind(selection.organization, signal);
    return {
      ...(await getCurrentIdentity({}, { client: this.#client })),
      context: this.#contextReport(),
    };
  }
  public async changeProjectHandle(input: {
    projectId: string;
    handle: string;
    ifMatch: string;
    idempotencyKey: string;
  }) {
    return changeProjectHandle(
      {
        project_id: input.projectId,
        "Idempotency-Key": input.idempotencyKey,
        "If-Match": input.ifMatch,
        handle: input.handle,
      },
      { client: this.#client },
    );
  }
  public async checkProjectHandle(input: { handle: string }) {
    return getProjectHandleAvailability({ handle: input.handle }, { client: this.#client });
  }
  public async planPaidDomain(input: { projectId: string; hostname: string }) {
    const value = await planPaidProjectDomain(
      { project_id: input.projectId, paidDomainRequest: { hostname: input.hostname } },
      { client: this.#client },
    );
    parsePaidDomainPlan(value);
    return value;
  }
  public async applyPaidDomain(input: {
    projectId: string;
    hostname: string;
    idempotencyKey: string;
  }) {
    const value = await applyPaidProjectDomain(
      {
        project_id: input.projectId,
        paidDomainRequest: { hostname: input.hostname },
        "Idempotency-Key": input.idempotencyKey,
      },
      { client: this.#client },
    );
    parsePaidDomain(value);
    return value;
  }
  public async getPaidDomain(projectId: string) {
    const value = await getPaidProjectDomain({ project_id: projectId }, { client: this.#client });
    parsePaidDomain(value);
    return value;
  }
  public async deletePaidDomain(input: {
    projectId: string;
    hostname: string;
    idempotencyKey: string;
  }) {
    const value = await deletePaidProjectDomain(
      {
        project_id: input.projectId,
        paidDomainRequest: { hostname: input.hostname },
        "Idempotency-Key": input.idempotencyKey,
      },
      { client: this.#client },
    );
    parsePaidDomain(value);
    return value;
  }
  public async getOrganizationAccount(organizationId: string) {
    const account = await getOrganizationAccount(
      { organization_id: organizationId },
      { client: this.#client },
    );
    assertOrganizationAccount(account);
    return account;
  }
  public async getOrganizationReferral(organizationId: string): Promise<OrganizationReferral> {
    return parseOrganizationReferral(
      await getOrganizationReferral({ organization_id: organizationId }, { client: this.#client }),
    );
  }
  public getOrganizationCredits(organizationId: string) {
    return getOrganizationCredits({ organization_id: organizationId }, { client: this.#client });
  }
  public async createBillingCheckout(
    input: Parameters<LocalMcpProductClient["createBillingCheckout"]>[0],
  ) {
    const value = await createBillingCheckout(
      {
        organization_id: input.organizationId,
        offer: input.offer,
        packs: input.packs,
        "Idempotency-Key": input.idempotencyKey,
      },
      { client: this.#client },
    );
    assertBillingCheckout(value);
    return value;
  }
  public async getBillingCheckout(
    input: Parameters<LocalMcpProductClient["getBillingCheckout"]>[0],
  ) {
    const value = await getBillingCheckout(
      { organization_id: input.organizationId, checkout_id: input.checkoutId },
      { client: this.#client },
    );
    assertBillingCheckout(value);
    return value;
  }
  public async getBillingRecharge(organizationId: string) {
    const value = await getBillingRecharge(
      { organization_id: organizationId },
      { client: this.#client },
    );
    assertRecharge(value);
    return value;
  }
  public async configureBillingRecharge(
    input: Parameters<LocalMcpProductClient["configureBillingRecharge"]>[0],
  ) {
    const value = await configureBillingRecharge(
      {
        organization_id: input.organizationId,
        "Idempotency-Key": input.idempotencyKey,
        enabled: input.enabled,
        monthly_limit_minor: input.monthlyLimitMinor,
        consent: input.consent,
        revision: input.revision,
      },
      { client: this.#client },
    );
    assertRecharge(value);
    return value;
  }
  public async createBillingPortal(organizationId: string) {
    const value = await createBillingPortal(
      { organization_id: organizationId, body: {} },
      { client: this.#client },
    );
    assertBillingPortal(value);
    return value;
  }
  public async getOrganizationCreditUsage(organizationId: string) {
    const value = await getOrganizationCreditUsage(
      { organization_id: organizationId },
      { client: this.#client },
    );
    assertOrganizationCreditUsage(value);
    return value;
  }
  public getProjectCreditBudget(projectId: string) {
    return getProjectCreditBudget({ project_id: projectId }, { client: this.#client });
  }
  public setProjectCreditBudget(
    input: Parameters<LocalMcpProductClient["setProjectCreditBudget"]>[0],
  ) {
    return setProjectCreditBudget(
      {
        project_id: input.projectId,
        "Idempotency-Key": input.idempotencyKey,
        setProjectCreditBudgetRequest: { amount_micros: input.amountMicros, mode: input.mode },
      },
      { client: this.#client },
    );
  }
  public async createOrganization(
    input: Parameters<LocalMcpProductClient["createOrganization"]>[0],
    signal: AbortSignal,
  ): Promise<WorkspaceSelectionReport> {
    // A user API token cannot own a new workspace, so it is refused before anything is sent.
    const current = this.#interactiveSession().profile;
    const created = await createOrganization(
      {
        "Idempotency-Key": input.idempotencyKey,
        createOrganizationRequest: {
          name: input.name,
          ...(input.signupSource === undefined ? {} : { signup_source: input.signupSource }),
        },
      },
      { client: this.#client },
    );
    // A login in another organization keeps it, so no other agent using it moves along; the new
    // workspace gets its own login instead.
    if (current.organizationId !== null && current.organizationId !== created.id)
      return {
        organization: { id: created.id, name: created.name },
        selected: current.organizationId,
        profile: publicProfile(current),
        next_action: `Run '${this.#commandPrefix} login --organization ${created.id} --user ${current.userId} --json' to add a login for the new workspace as the same user, then pass its profile_name.`,
      };
    // A created workspace only becomes usable once the access token carries it.
    return this.selectOrganization(created.id, signal);
  }

  public async listOrganizations(): Promise<WorkspaceReport> {
    const session = this.#interactiveSession();
    return {
      organizations: (await this.#readWorkspaces()).map(publicWorkspace),
      selected: session.profile.organizationId,
      profile: publicProfile(session.profile),
    };
  }

  public async selectOrganization(
    organizationId: string,
    signal: AbortSignal,
  ): Promise<WorkspaceSelectionReport> {
    this.#interactiveSession();
    const selection = chooseWorkspace(await this.#readWorkspaces(), organizationId);
    if (selection.outcome !== "selected")
      throw new Error(`ORGANIZATION_NOT_FOUND:${organizationId}`);
    const profile = await this.#bind(selection.organization, signal);
    return {
      organization: publicWorkspace(selection.organization),
      selected: selection.organization.id,
      profile: publicProfile(profile),
    };
  }

  async #readWorkspaces() {
    this.#interactiveSession();
    return parseAccountProfile(await getAccountProfile({ client: this.#client })).organizations;
  }

  #interactiveSession(): WorkspaceSession {
    if (this.#workspace === undefined) throw new InteractiveSessionRequiredError();
    return this.#workspace;
  }
  public listProjects(input: Parameters<LocalMcpProductClient["listProjects"]>[0]) {
    return listProjects(
      {
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      },
      { client: this.#client },
    );
  }
  public getProject(projectId: string) {
    return getProject({ project_id: projectId }, { client: this.#client });
  }
  public async preview(
    action: "get" | "open" | "stop" | "rotate",
    input: { projectId: string; environment: "dev" | "prod"; idempotencyKey?: string },
  ) {
    const args = { project_id: input.projectId, environment: input.environment };
    const result =
      action === "get"
        ? await getProjectPreview(args, { client: this.#client })
        : action === "open"
          ? await openProjectPreview(args, { client: this.#client })
          : input.idempotencyKey === undefined
            ? (() => {
                throw new TypeError("Preview idempotency key is required");
              })()
            : action === "stop"
              ? await stopProjectPreview(
                  { ...args, "Idempotency-Key": input.idempotencyKey },
                  { client: this.#client },
                )
              : await rotateProjectPreviewToken(
                  { ...args, "Idempotency-Key": input.idempotencyKey },
                  { client: this.#client },
                );
    return parsePreviewView(result, input);
  }
  public async ensureDevShareLink(projectId: string): Promise<DevAccessState> {
    const result = parseDevAccessState(
      await ensureProjectDevShareLink({ project_id: projectId }, { client: this.#client }),
    );
    if (result.project_id !== projectId) throw new TypeError("Unexpected Dev share project");
    return result;
  }
  public async setDevAccessMode(input: {
    projectId: string;
    mode: "protected" | "public";
    idempotencyKey: string;
  }): Promise<DevAccessState> {
    return parseDevAccessState(
      await setProjectDevAccessMode(
        {
          project_id: input.projectId,
          "Idempotency-Key": input.idempotencyKey,
          setDevAccessModeRequest: { mode: input.mode },
        },
        { client: this.#client },
      ),
    );
  }
  public async getPoweredByFlag(projectId: string): Promise<PoweredByFlag> {
    return parsePoweredByFlag(
      await getProjectPoweredByFlag({ project_id: projectId }, { client: this.#client }),
    );
  }
  public async setPoweredByFlag(input: {
    projectId: string;
    enabled: boolean;
    idempotencyKey: string;
  }): Promise<PoweredByFlag> {
    return parsePoweredByFlag(
      await setProjectPoweredByFlag(
        {
          project_id: input.projectId,
          "Idempotency-Key": input.idempotencyKey,
          setPoweredByFlagRequest: { enabled: input.enabled },
        },
        { client: this.#client },
      ),
    );
  }
  public async rotateDevShareLink(input: {
    projectId: string;
    idempotencyKey: string;
  }): Promise<DevAccessState> {
    return parseDevAccessState(
      await rotateProjectDevShareLink(
        { project_id: input.projectId, "Idempotency-Key": input.idempotencyKey },
        { client: this.#client },
      ),
    );
  }
  public async revokeDevShareLink(input: {
    projectId: string;
    idempotencyKey: string;
  }): Promise<DevAccessState> {
    return parseDevAccessState(
      await revokeProjectDevShareLink(
        { project_id: input.projectId, "Idempotency-Key": input.idempotencyKey },
        { client: this.#client },
      ),
    );
  }
  public async createDevAccessTicket(projectId: string): Promise<DevAccessTicket> {
    const ticket = parseDevAccessTicket(
      await createProjectDevAccessTicket({ project_id: projectId }, { client: this.#client }),
    );
    if (ticket.project_id !== projectId) throw new TypeError("Unexpected Dev access project");
    return ticket;
  }
  public async authorizeCloudflareDns(
    input: Parameters<LocalMcpProductClient["authorizeCloudflareDns"]>[0],
  ): Promise<CloudflareDnsAuthorization> {
    return parseCloudflareDnsAuthorization(
      await createCloudflareDnsAuthorization(
        {
          project_id: input.projectId,
          createCloudflareDnsAuthorizationRequest: { zone: input.zone },
          "Idempotency-Key": input.idempotencyKey,
        },
        { client: this.#client },
      ),
    );
  }
  public async getCloudflareDnsStatus(
    projectId: string,
  ): Promise<CloudflareDnsAuthorizationStatus> {
    const status = parseCloudflareDnsAuthorizationStatus(
      await getCloudflareDnsAuthorizationStatus(
        { project_id: projectId },
        { client: this.#client },
      ),
    );
    return { ...status, scopes: [...status.scopes] };
  }
  public getProjectStatus(projectId: string) {
    return getProjectStatus({ project_id: projectId }, { client: this.#client });
  }
  public async writeDatabase(input: Parameters<LocalMcpProductClient["writeDatabase"]>[0]) {
    const value = await writeProjectDatabase(
      {
        project_id: input.projectId,
        "Idempotency-Key": input.idempotencyKey,
        projectDatabaseWriteRequest: {
          environment: input.environment,
          statement: input.statement,
          parameters: [...input.parameters],
        },
      },
      { client: this.#client },
    );
    assertProjectDatabaseWriteReceipt(value);
    return value;
  }
  public queryDatabase(input: Parameters<LocalMcpProductClient["queryDatabase"]>[0]) {
    return queryProjectDatabase(
      {
        project_id: input.projectId,
        projectDatabaseQueryRequest: {
          environment: input.environment,
          statement: input.statement,
          parameters: [...input.parameters],
        },
      },
      { client: this.#client },
    );
  }
  /** The connection URI exists only in this response and is never stored by the client. */
  public async createDatabaseAccess(
    input: Parameters<LocalMcpProductClient["createDatabaseAccess"]>[0],
  ) {
    const value = await createProjectDatabaseAccess(
      {
        project_id: input.projectId,
        projectDatabaseAccessRequest: {
          environment: input.environment,
          mode: input.mode,
          ttl_seconds: input.ttlSeconds,
          label: input.label,
        },
      },
      { client: this.#client },
    );
    assertProjectDatabaseAccessCredential(value);
    return value;
  }
  public async listDatabaseAccess(
    input: Parameters<LocalMcpProductClient["listDatabaseAccess"]>[0],
  ) {
    const value = await listProjectDatabaseAccess(
      {
        project_id: input.projectId,
        ...(input.environment === undefined ? {} : { environment: input.environment }),
      },
      { client: this.#client },
    );
    assertProjectDatabaseAccessPage(value);
    return value;
  }
  public async revokeDatabaseAccess(
    input: Parameters<LocalMcpProductClient["revokeDatabaseAccess"]>[0],
  ) {
    const value = await revokeProjectDatabaseAccess(
      { project_id: input.projectId, access_id: input.accessId },
      { client: this.#client },
    );
    assertProjectDatabaseAccess(value);
    return value;
  }
  public async listDatabaseWebhooks(
    input: Parameters<LocalMcpProductClient["listDatabaseWebhooks"]>[0],
  ) {
    const environment = input.environment ?? "dev";
    const value = await listProjectDatabaseWebhooks(
      { project_id: input.projectId, environment },
      { client: this.#client },
    );
    assertDatabaseWebhookPage(value);
    requireScope(value.items.every((webhook) => webhook.environment === environment));
    return value;
  }
  public async listDatabaseWatches(
    input: Parameters<LocalMcpProductClient["listDatabaseWatches"]>[0],
  ) {
    const environment = input.environment ?? "dev";
    const value = await listProjectDatabaseWatches(
      { project_id: input.projectId, environment },
      { client: this.#client },
    );
    assertDatabaseWatchPage(value);
    requireScope(value.items.every((watch) => watch.environment === environment));
    return value;
  }
  public async createDatabaseWatch(
    input: Parameters<LocalMcpProductClient["createDatabaseWatch"]>[0],
  ) {
    const value = await createProjectDatabaseWatch(
      {
        project_id: input.projectId,
        "Idempotency-Key": input.idempotencyKey,
        databaseWatchCreateRequest: {
          environment: input.environment,
          ...(input.schema === undefined ? {} : { schema: input.schema }),
          table: input.table,
          columns: [...input.columns],
          ...(input.operations === undefined ? {} : { operations: [...input.operations] }),
        },
      },
      { client: this.#client },
    );
    assertDatabaseWatch(value);
    requireScope(
      value.environment === input.environment &&
        value.table === input.table &&
        value.schema === (input.schema ?? DATABASE_WATCH_DEFAULT_SCHEMA),
    );
    return value;
  }
  public async createDatabaseTable(
    input: Parameters<LocalMcpProductClient["createDatabaseTable"]>[0],
  ): Promise<DatabaseTableAnswer> {
    const value = await createProjectDatabaseTable(
      {
        project_id: input.projectId,
        "Idempotency-Key": input.idempotencyKey,
        databaseTableCreateRequest: {
          environment: input.environment,
          table: input.table,
          columns: [...input.columns],
          ...(input.primaryKey === undefined || input.primaryKey.length === 0
            ? {}
            : { primary_key: [...input.primaryKey] }),
        },
      },
      { client: this.#client },
    );
    assertDatabaseTableAnswer(value);
    requireScope(
      value.table.environment === input.environment && value.table.table === input.table,
    );
    return value;
  }
  public async deleteDatabaseWatch(
    input: Parameters<LocalMcpProductClient["deleteDatabaseWatch"]>[0],
  ) {
    const value = await deleteProjectDatabaseWatch(
      {
        project_id: input.projectId,
        environment: input.environment,
        "Idempotency-Key": input.idempotencyKey,
        watch_id: input.watchId,
      },
      { client: this.#client },
    );
    assertDatabaseWatchDeleted(value);
    requireScope(value.id === input.watchId);
    return value;
  }
  /** The signing secret exists only in this response and is never stored by the client. */
  public async createDatabaseWebhook(
    input: Parameters<LocalMcpProductClient["createDatabaseWebhook"]>[0],
  ) {
    // Header values are read from an owner-private file, like the activation's, never from an argument.
    const request = await readPrivateWebhookCreateRequest({
      url: input.url,
      eventTypes: input.eventTypes,
      headersFile: input.headersFile ?? null,
    });
    const value = await createProjectDatabaseWebhook(
      {
        project_id: input.projectId,
        environment: input.environment,
        "Idempotency-Key": input.idempotencyKey,
        databaseWebhookCreateRequest: {
          ...request,
          event_types: [...request.event_types],
          headers: { ...request.headers },
        },
      },
      { client: this.#client },
    );
    assertDatabaseWebhookCreated(value);
    requireScope(value.environment === input.environment);
    return value;
  }
  public async getDatabaseWebhookSubscription(
    input: Parameters<LocalMcpProductClient["getDatabaseWebhookSubscription"]>[0],
  ) {
    const value = await getDatabaseWebhookSubscription(
      {
        project_id: input.projectId,
        environment: input.environment,
        subscription_id: input.subscriptionId,
      },
      { client: this.#client },
    );
    assertDatabaseWebhookSubscription(value);
    requireScope(value.id === input.subscriptionId && value.environment === input.environment);
    return value;
  }
  public async activateDatabaseWebhookSubscription(
    input: Parameters<LocalMcpProductClient["activateDatabaseWebhookSubscription"]>[0],
  ) {
    const request = await readPrivateWebhookCreateRequest({
      url: input.url,
      eventTypes: input.eventTypes,
      headersFile: input.headersFile ?? null,
    });
    const file = await preparePrivateSecretFile(input.outputPath);
    try {
      const value = await activateDatabaseWebhookSubscription(
        {
          project_id: input.projectId,
          environment: input.environment,
          subscription_id: input.subscriptionId,
          generation: input.generation,
          "Idempotency-Key": input.idempotencyKey,
          databaseWebhookCreateRequest: {
            ...request,
            event_types: [...request.event_types],
            headers: { ...request.headers },
          },
        },
        { client: this.#client },
      );
      assertDatabaseWebhookSubscriptionActivation(value);
      requireScope(
        value.id === input.subscriptionId &&
          value.environment === input.environment &&
          value.generation === input.generation,
      );
      await file.save(value.secret);
      const subscription = {
        id: value.id,
        environment: value.environment,
        state: value.state,
        generation: value.generation,
        provider_id: value.provider_id,
      };
      return { ...subscription, secret_file: file.path };
    } finally {
      await file.close();
    }
  }
  public async deactivateDatabaseWebhookSubscription(
    input: Parameters<LocalMcpProductClient["deactivateDatabaseWebhookSubscription"]>[0],
  ) {
    const value = await deactivateDatabaseWebhookSubscription(
      {
        project_id: input.projectId,
        environment: input.environment,
        subscription_id: input.subscriptionId,
        generation: input.generation,
        "Idempotency-Key": input.idempotencyKey,
      },
      { client: this.#client },
    );
    assertDatabaseWebhookSubscription(value);
    requireScope(
      value.id === input.subscriptionId &&
        value.environment === input.environment &&
        value.generation === input.generation &&
        value.state === "inactive",
    );
    return value;
  }
  public async testDatabaseWebhook(
    input: Parameters<LocalMcpProductClient["testDatabaseWebhook"]>[0],
  ) {
    const value = await testProjectDatabaseWebhook(
      {
        "Idempotency-Key": input.idempotencyKey ?? randomUUID(),
        project_id: input.projectId,
        environment: input.environment,
        webhook_id: input.webhookId,
      },
      { client: this.#client },
    );
    assertDatabaseWebhookTest(value);
    return value;
  }
  public async deleteDatabaseWebhook(
    input: Parameters<LocalMcpProductClient["deleteDatabaseWebhook"]>[0],
  ) {
    const value = await deleteProjectDatabaseWebhook(
      {
        "Idempotency-Key": input.idempotencyKey ?? randomUUID(),
        project_id: input.projectId,
        environment: input.environment,
        webhook_id: input.webhookId,
      },
      { client: this.#client },
    );
    assertDatabaseWebhookDeleted(value);
    requireScope(value.id === input.webhookId);
    return value;
  }
  public async listDatabaseWebhookDeliveries(
    input: Parameters<LocalMcpProductClient["listDatabaseWebhookDeliveries"]>[0],
  ) {
    const value = await listProjectDatabaseWebhookDeliveries(
      {
        project_id: input.projectId,
        environment: input.environment ?? "dev",
        ...(input.webhookId === undefined ? {} : { webhook_id: input.webhookId }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      },
      { client: this.#client },
    );
    assertDatabaseWebhookDeliveryPage(value);
    requireScope(
      input.webhookId === undefined ||
        value.items.every((delivery) => delivery.webhook_id === input.webhookId),
    );
    return value;
  }
  public async replayDatabaseWebhookDelivery(
    input: Parameters<LocalMcpProductClient["replayDatabaseWebhookDelivery"]>[0],
  ) {
    const value = await replayProjectDatabaseWebhookDelivery(
      {
        "Idempotency-Key": input.idempotencyKey ?? randomUUID(),
        project_id: input.projectId,
        environment: input.environment,
        delivery_id: input.deliveryId,
      },
      { client: this.#client },
    );
    assertDatabaseWebhookReplayAccepted(value);
    requireScope(value.delivery_id === input.deliveryId);
    return value;
  }
  public async listDatabaseSchedules(
    input: Parameters<LocalMcpProductClient["listDatabaseSchedules"]>[0],
  ) {
    const environment = input.environment ?? "dev";
    const value = await listProjectDatabaseSchedules(
      { project_id: input.projectId, environment },
      { client: this.#client },
    );
    assertDatabaseSchedulePage(value);
    requireScope(value.items.every((schedule) => schedule.environment === environment));
    return value;
  }
  public async setDatabaseSchedule(
    input: Parameters<LocalMcpProductClient["setDatabaseSchedule"]>[0],
  ) {
    const value = await setProjectDatabaseSchedule(
      {
        project_id: input.projectId,
        name: input.name,
        environment: input.environment,
        databaseScheduleSetRequest: {
          ...(input.cron === undefined ? {} : { cron: input.cron }),
          ...(input.everySeconds === undefined ? {} : { every_seconds: input.everySeconds }),
          statements: [...input.statements],
          ...(input.timeoutMs === undefined ? {} : { timeout_ms: input.timeoutMs }),
          ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
          confirm: true,
        },
      },
      { client: this.#client },
    );
    assertDatabaseSchedule(value);
    requireScope(value.name === input.name && value.environment === input.environment);
    return value;
  }
  public async deleteDatabaseSchedule(
    input: Parameters<LocalMcpProductClient["deleteDatabaseSchedule"]>[0],
  ) {
    const value = await deleteProjectDatabaseSchedule(
      { project_id: input.projectId, name: input.name, environment: input.environment },
      { client: this.#client },
    );
    assertDatabaseScheduleDeleted(value);
    requireScope(value.name === input.name);
    return value;
  }
  public async listDatabaseScheduleRuns(
    input: Parameters<LocalMcpProductClient["listDatabaseScheduleRuns"]>[0],
  ) {
    const value = await listProjectDatabaseScheduleRuns(
      {
        project_id: input.projectId,
        name: input.name,
        environment: input.environment ?? "dev",
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      },
      { client: this.#client },
    );
    assertDatabaseScheduleRunPage(value);
    requireScope(value.items.every((run) => run.schedule === input.name));
    return value;
  }
  public async runDatabaseSchedule(
    input: Parameters<LocalMcpProductClient["runDatabaseSchedule"]>[0],
  ) {
    const value = await runProjectDatabaseSchedule(
      {
        "Idempotency-Key": input.idempotencyKey ?? randomUUID(),
        project_id: input.projectId,
        name: input.name,
        environment: input.environment,
      },
      { client: this.#client },
    );
    assertDatabaseScheduleRunAccepted(value);
    requireScope(value.schedule === input.name);
    return value;
  }
  public async getDatabaseExecutionUsage(
    input: Parameters<LocalMcpProductClient["getDatabaseExecutionUsage"]>[0],
  ) {
    const value = await getProjectDatabaseExecutionUsage(
      {
        project_id: input.projectId,
        environment: input.environment ?? "dev",
        from: input.from,
        to: input.to,
        granularity: input.granularity,
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      },
      { client: this.#client },
    );
    assertDatabaseExecutionUsagePage(value);
    return value;
  }
  public planPromotion(input: Parameters<LocalMcpProductClient["planPromotion"]>[0]) {
    return planDeploymentPromotion(
      { project_id: input.projectId, source_deployment_id: input.sourceDeploymentId },
      { client: this.#client },
    );
  }
  public promote(input: Parameters<LocalMcpProductClient["promote"]>[0]) {
    return promoteDeployment(
      {
        project_id: input.projectId,
        source_deployment_id: input.sourceDeploymentId,
        "If-Match": input.ifMatch,
        "X-Confirmation-Token": input.confirmationToken,
        "Idempotency-Key": input.idempotencyKey,
      },
      { client: this.#client },
    );
  }
  public async getSource(projectId: string): Promise<ProjectSource> {
    const source = await getProjectSource({ project_id: projectId }, { client: this.#client });
    if (source !== null) parseProjectSource(source);
    return source as ProjectSource;
  }
  public async getOperation(operationId: string): Promise<Operation> {
    return parseOperation(
      await getOperation({ operation_id: operationId }, { client: this.#client }),
    );
  }
  public reconcileOperation(input: Parameters<LocalMcpProductClient["reconcileOperation"]>[0]) {
    return reconcileOperation(
      {
        "Idempotency-Key": input.idempotencyKey,
        operation_id: input.operationId,
      },
      { client: this.#client },
    );
  }
  public sharedMail(input: SharedMailCommand) {
    return executeSharedMail(this.#client, input);
  }

  public managedMail(input: ManagedMailCommand) {
    return executeManagedMail(this.#client, input);
  }

  public containerJob(operation: ContainerJobOperationId, input: Record<string, unknown>) {
    return executeContainerJob(this.#client, operation, input);
  }
  public nativeAuth(input: NativeAuthCommand) {
    return executeNativeAuth(this.#client, input);
  }
  public planDelete(projectId: string) {
    return planProjectDeletion({ project_id: projectId }, { client: this.#client });
  }

  public async submitFeedback(input: {
    report: import("@ohmyhost/sdk-ts").FeedbackSubmission;
    idempotencyKey: string;
  }): Promise<import("@ohmyhost/sdk-ts").FeedbackReceipt> {
    return parseFeedbackReceipt(
      await submitFeedback(
        { "Idempotency-Key": input.idempotencyKey, feedbackSubmission: input.report },
        { client: this.#client },
      ),
    );
  }

  public async getFeedback(
    feedbackId: string,
    cursor?: string,
  ): Promise<import("@ohmyhost/sdk-ts").FeedbackStatus> {
    return parseFeedbackStatus(
      await getFeedback(
        { feedback_id: feedbackId, ...(cursor === undefined ? {} : { cursor }) },
        { client: this.#client },
      ),
    ) as import("@ohmyhost/sdk-ts").FeedbackStatus;
  }

  public async planProjectDataChange(
    input: Parameters<LocalMcpProductClient["planProjectDataChange"]>[0],
  ) {
    return parseProjectDataChangePlan(
      await planProjectDataChange(
        { project_id: input.projectId, projectDataChangeRequest: { change: input.change } },
        { client: this.#client },
      ),
    );
  }
  public async createProjectDataChange(
    input: Parameters<LocalMcpProductClient["createProjectDataChange"]>[0],
  ): Promise<Operation> {
    return parseOperation(
      await createProjectDataChange(
        {
          project_id: input.projectId,
          projectDataChangeRequest: { change: input.change },
          "If-Match": input.ifMatch,
          "X-Confirmation-Token": input.confirmationToken,
          "Idempotency-Key": input.idempotencyKey,
        },
        { client: this.#client },
      ),
    );
  }
  public createProject(
    input: Parameters<LocalMcpProductClient["createProject"]>[0],
  ): Promise<ProjectCreateOperation> {
    return createProject(
      {
        ...(input.idempotencyKey === undefined ? {} : { "Idempotency-Key": input.idempotencyKey }),
        createProjectRequest: {
          ...(input.organizationId === undefined ? {} : { organization_id: input.organizationId }),
          name: input.name,
          ...(input.dataMode === undefined ? {} : { data_mode: input.dataMode }),
          ...(input.devAccessMode === undefined ? {} : { dev_access_mode: input.devAccessMode }),
          ...(input.includeDevelopmentEnvironment === undefined
            ? {}
            : { include_development_environment: input.includeDevelopmentEnvironment }),
          ...(input.region === undefined ? {} : { region: input.region }),
          ...(input.source === undefined ? {} : { source: input.source }),
        },
      },
      { client: this.#client },
    );
  }

  public addProjectDevelopmentEnvironment(
    input: Parameters<LocalMcpProductClient["addProjectDevelopmentEnvironment"]>[0],
  ) {
    return addProjectDevelopmentEnvironment(
      { project_id: input.projectId, "Idempotency-Key": input.idempotencyKey, body: {} },
      { client: this.#client },
    );
  }

  public connection(command: ConnectionCommand) {
    return executeConnectionCommand(this.#client, new URL(this.productApiOrigin).origin, command);
  }

  public connectGithub(input: Parameters<LocalMcpProductClient["connectGithub"]>[0]) {
    return connectGithubOrganization(
      {
        organization_id: input.organizationId,
        "Idempotency-Key": input.idempotencyKey,
        connectGithubOrganizationRequest: {},
      },
      { client: this.#client },
    );
  }

  public getGithubConnection(organizationId: string) {
    return getGithubOrganizationConnection(
      { organization_id: organizationId },
      { client: this.#client },
    );
  }

  public async disconnectGithub(organizationId: string) {
    return parseGithubDisconnection(
      await disconnectGithubOrganization(
        { organization_id: organizationId },
        { client: this.#client },
      ),
    );
  }

  public listOrganizationMcpConnections(organizationId: string) {
    return listOrganizationMcpConnections(
      { organization_id: organizationId },
      { client: this.#client },
    );
  }

  public revokeOrganizationMcpConnection(input: { organizationId: string; connectionId: string }) {
    return revokeOrganizationMcpConnection(
      { organization_id: input.organizationId, connection_id: input.connectionId },
      { client: this.#client },
    );
  }

  public linkSource(input: Parameters<LocalMcpProductClient["linkSource"]>[0]) {
    return linkProjectSource(
      {
        "Idempotency-Key": input.idempotencyKey,
        project_id: input.projectId,
        linkProjectSourceRequest: {
          repository_owner: input.repositoryOwner,
          repository_name: input.repositoryName,
        },
      },
      { client: this.#client },
    );
  }

  public planDeployment(input: Parameters<LocalMcpProductClient["planDeployment"]>[0]) {
    return planDeployment(
      {
        project_id: input.projectId,
        planDeploymentRequest: {
          commit_sha: input.commitSha,
          ...(input.environment === undefined ? {} : { environment: input.environment }),
        },
      },
      { client: this.#client },
    );
  }

  public createDeployment(input: Parameters<LocalMcpProductClient["createDeployment"]>[0]) {
    return createDeployment(
      {
        "Idempotency-Key": input.idempotencyKey,
        project_id: input.projectId,
        createDeploymentRequest: { plan_id: input.planId },
      },
      { client: this.#client },
    );
  }

  public listDeployments(input: Parameters<LocalMcpProductClient["listDeployments"]>[0]) {
    return listDeployments(
      {
        project_id: input.projectId,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      },
      { client: this.#client },
    );
  }

  public getDeployment(input: Parameters<LocalMcpProductClient["getDeployment"]>[0]) {
    return getDeployment(
      { project_id: input.projectId, deployment_id: input.deploymentId },
      { client: this.#client },
    );
  }

  public async listOperationEvents(
    operationId: string,
    signal: AbortSignal,
    maxEvents: number,
  ): Promise<readonly OperationEvent[]> {
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const timer = setTimeout(() => controller.abort(), 10_000);
    let streamFailed = false;
    try {
      const result = await streamOperationEvents(
        { operation_id: operationId },
        {
          client: this.#client,
          signal: controller.signal,
          sseMaxRetryAttempts: 1,
          onSseError: () => {
            if (!controller.signal.aborted) streamFailed = true;
          },
          headers: { Accept: "text/event-stream" },
        },
      );
      const events: OperationEvent[] = [];
      for await (const event of result.stream) {
        events.push(event);
        if (
          events.length >= maxEvents ||
          ["OperationSucceeded", "OperationFailed", "OperationCancelled"].includes(event.type)
        ) {
          controller.abort();
          break;
        }
      }
      if (streamFailed || events.length === 0) throw new OperationEventsUnavailableError();
      return events;
    } finally {
      clearTimeout(timer);
      controller.abort();
      signal.removeEventListener("abort", abort);
    }
  }

  public listEnvironmentSecrets(
    input: Parameters<LocalMcpProductClient["listEnvironmentSecrets"]>[0],
  ) {
    return listEnvironmentSecrets(
      { project_id: input.projectId, environment_id: input.environmentId },
      { client: this.#client },
    );
  }

  public getDeploymentLogs(input: Parameters<LocalMcpProductClient["getDeploymentLogs"]>[0]) {
    return getDeploymentLogs(
      {
        project_id: input.projectId,
        deployment_id: input.deploymentId,
        limit: input.limit,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      },
      { client: this.#client },
    );
  }

  public listFunctionRuns(input: Parameters<LocalMcpProductClient["listFunctionRuns"]>[0]) {
    return listFunctionRuns(
      { project_id: input.projectId, environment_id: input.environmentId, limit: input.limit },
      { client: this.#client },
    );
  }

  public deleteEnvironmentSecret(
    input: Parameters<LocalMcpProductClient["deleteEnvironmentSecret"]>[0],
  ) {
    return deleteEnvironmentSecret(
      {
        "Idempotency-Key": input.idempotencyKey,
        project_id: input.projectId,
        environment_id: input.environmentId,
        secret_name: input.name,
      },
      { client: this.#client },
    );
  }

  public createSecretInputRequest(
    input: Parameters<LocalMcpProductClient["createSecretInputRequest"]>[0],
  ) {
    return createSecretInputRequest(
      {
        project_id: input.projectId,
        environment_id: input.environmentId,
        createSecretInputRequest: { names: [...input.names] },
      },
      { client: this.#client },
    );
  }

  public getSecretInputRequest(
    input: Parameters<LocalMcpProductClient["getSecretInputRequest"]>[0],
  ) {
    return getSecretInputRequest(
      {
        project_id: input.projectId,
        environment_id: input.environmentId,
        request_id: input.requestId,
      },
      { client: this.#client },
    );
  }

  public planRollback(input: Parameters<LocalMcpProductClient["planRollback"]>[0]) {
    return planDeploymentRollback(
      { project_id: input.projectId, target_deployment_id: input.deploymentId },
      { client: this.#client },
    );
  }

  public rollback(input: Parameters<LocalMcpProductClient["rollback"]>[0]) {
    return rollbackDeployment(
      {
        "Idempotency-Key": input.idempotencyKey,
        "If-Match": input.ifMatch,
        "X-Confirmation-Token": input.confirmationToken,
        project_id: input.projectId,
        target_deployment_id: input.deploymentId,
      },
      { client: this.#client },
    );
  }

  public deleteProject(input: Parameters<LocalMcpProductClient["deleteProject"]>[0]) {
    return deleteProject(
      {
        "Idempotency-Key": input.idempotencyKey,
        "If-Match": input.ifMatch,
        "X-Confirmation-Token": input.confirmationToken,
        project_id: input.projectId,
      },
      { client: this.#client },
    );
  }
}

/** User-controlled password input only; no writes or credential persistence. */
async function readExportPasswordFile(path: string): Promise<string> {
  const buffer = Buffer.alloc(1025);
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if (!isAbsolute(path)) throw new Error();
    const before = await lstat(path);
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.size < 1 ||
      before.size > 1024 ||
      (process.platform !== "win32" && (before.mode & 0o077) !== 0)
    )
      throw new Error();
    file = await open(path, "r");
    const after = await file.stat();
    if (after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size)
      throw new Error();
    const read = await file.read(buffer, 0, 1025, 0);
    if (read.bytesRead < 1 || read.bytesRead > 1024) throw new Error();
    const value = new TextDecoder("utf-8", { fatal: true }).decode(
      buffer.subarray(0, read.bytesRead),
    );
    if (!value.trim() || !exportPasswordMeetsMinimum(value)) throw new Error();
    return value;
  } catch {
    throw new Error(
      `EXPORT_PASSWORD_FILE_INVALID: Choose an existing private UTF-8 password file of at least ${EXPORT_PASSWORD_MIN_CHARACTERS} characters and 1–1024 bytes.`,
    );
  } finally {
    buffer.fill(0);
    await file?.close();
  }
}
