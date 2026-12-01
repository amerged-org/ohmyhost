import {
  createProjectProvisioningConsumer,
  createProjectProvisioningPublisher,
  createProductCommandConsumer,
  createProductCommandPublisher,
} from "@ohmyhost/orchestrator";
import { SystemClock, SystemEntropy, createUlidFactory, parseUlid } from "@ohmyhost/platform";
import type { CorePublisherBindings, CoreConsumerBindings } from "./core-bindings.js";
import {
  createCoreProvisioningOutbox,
  createCoreProductClaims,
  createCoreProvisioningPersistence,
  createCoreManagedSourceState,
} from "./core-persistence.js";
import {
  createDirectProjectProvisioningDispatch,
  createDirectProductCommandDispatch,
  createCloudflareProjectProvisioningWorkflow,
  createCloudflareProductCommandWorkflow,
} from "./cloudflare-adapters.js";
import { createQueueMessageRouter } from "./composition.js";
import {
  createManagedSourcePublicationConsumer,
  projectClaimedPublication,
} from "./managed-source-jobs.js";
const ids = (clock: SystemClock) => createUlidFactory({ clock, entropy: new SystemEntropy() });
/** Bounded publisher order and deadlines with separate claim, send and acknowledge calls. */
export function createCoreScheduledPublisher(bindings: CorePublisherBindings, limit: 1 | 10 = 10) {
  const clock = new SystemClock(),
    identities = ids(clock),
    binding = bindings.PROJECT_DISPATCH_RUNTIME;
  const provisioning = createProjectProvisioningPublisher({
    outbox: createCoreProvisioningOutbox(binding, clock, identities),
    queue: createDirectProjectProvisioningDispatch(bindings.PROJECT_PROVISIONING_WORKFLOW),
    queueSendTimeoutMilliseconds: 5_000,
    classifyQueueError: () => "uncertain",
  });
  const product = createProductCommandPublisher({
    claims: createCoreProductClaims(binding, clock, identities),
    queue: createDirectProductCommandDispatch(bindings.DEPLOYMENT_WORKFLOW),
  });
  const managedProcessor = createManagedSourcePublicationConsumer({
    state: createCoreManagedSourceState(binding),
    processor: bindings.MANAGED_SOURCE_PROCESSOR,
  });
  const managed = async (observeCandidate = false) => {
    if (
      await binding.recoverManagedSourceDispatch({
        now: clock.now().toISOString(),
        auditEventId: identities.next(),
      })
    )
      return { status: "reconciliation_required" as const };
    const recovered = await binding.sweepExhaustedManagedSourceDispatch({
      now: clock.now().toISOString(),
      ...(observeCandidate ? { observeCandidate: true } : {}),
    });
    if (recovered === true) return { status: "reconciliation_required" as const };
    if (recovered) {
      try {
        await managedProcessor.consume(JSON.stringify(recovered));
      } catch {
        // Core retained and deferred the original candidate. Regular claims must still run.
      }
    }
    const claimed = await binding.claimManagedSourceDispatch({
      now: clock.now().toISOString(),
      attemptId: identities.next(),
    });
    if (claimed === null) return { status: "idle" as const };
    const message = projectClaimedPublication({
      ...claimed,
      eventId: parseUlid(claimed.eventId),
      organizationId: parseUlid(claimed.organizationId),
      projectId: parseUlid(claimed.projectId),
      operationId: parseUlid(claimed.operationId),
      billingEpochId: parseUlid(claimed.billingEpochId),
      attemptId: parseUlid(claimed.attemptId),
      claimedAt: claimed.claimedAt,
      leaseExpiresAt: claimed.leaseExpiresAt,
    });
    let completed = false;
    try {
      completed = (await managedProcessor.consume(JSON.stringify(message))).status === "completed";
    } catch {
      // An RPC can lose the reply after the Git push. Replay must reobserve the original journal.
    }
    if (!completed) {
      const result = await binding.failManagedSourceDispatch({
        eventId: claimed.eventId,
        attemptId: claimed.attemptId,
        errorCode: "MANAGED_SOURCE_PROCESSOR_UNCERTAIN",
        failedAt: clock.now().toISOString(),
        auditEventId: identities.next(),
      });
      if (result === null) throw new Error("Managed source dispatch attempt is stale");
      return { status: result.outcome };
    }
    if (
      !(await binding.acknowledgeManagedSourceDispatch({
        eventId: claimed.eventId,
        attemptId: claimed.attemptId,
        now: clock.now().toISOString(),
      }))
    )
      throw new Error("Managed source dispatch attempt is stale");
    return { status: "published" as const };
  };
  return Object.freeze({
    publishOne: async () => {
      // A failing recovery is one operation's stuck state: it must not hold back the publishing of every tenant.
      try {
        for (let i = 0; i < limit; i++)
          if (
            (await binding.recoverProductExecutionLease({ now: clock.now().toISOString() })) ===
            null
          )
            break;
      } catch (error) {
        console.error(
          "operation_lease_recovery_failed",
          error instanceof Error ? error.message : "unknown",
        );
      }
      let provisioningResult = await provisioning.publishOne();
      for (let i = 1; i < limit && provisioningResult.status === "published"; i++)
        provisioningResult = await provisioning.publishOne();
      let productResult = await product.publishOne();
      for (let i = 1; i < limit && productResult.status === "published"; i++)
        productResult = await product.publishOne();
      let managedSourceResult = await managed(true);
      for (let i = 1; i < limit && managedSourceResult.status === "published"; i++)
        managedSourceResult = await managed();
      return {
        provisioning: provisioningResult,
        product: productResult,
        managedSource: managedSourceResult,
      };
    },
  });
}
export function createCoreQueueConsumer(bindings: CoreConsumerBindings) {
  const clock = new SystemClock();
  return createQueueMessageRouter({
    provisioning: createProjectProvisioningConsumer({
      workflow: createCloudflareProjectProvisioningWorkflow(bindings.PROJECT_PROVISIONING_WORKFLOW),
      ...createCoreProvisioningPersistence(bindings.PROJECT_WORKFLOW_RUNTIME, clock, ids(clock)),
    }),
    product: createProductCommandConsumer(
      createCloudflareProductCommandWorkflow(bindings.DEPLOYMENT_WORKFLOW),
    ),
    ...(bindings.MANAGED_SOURCE_PROCESSOR
      ? {
          managedSource: createManagedSourcePublicationConsumer({
            state: createCoreManagedSourceState(bindings.PROJECT_DISPATCH_RUNTIME),
            processor: bindings.MANAGED_SOURCE_PROCESSOR,
          }),
        }
      : {}),
  });
}
export function createCoreWorkflowPersistence(
  binding: import("./core-persistence.js").ProjectWorkflowRuntimeBinding,
) {
  const clock = new SystemClock();
  return createCoreProvisioningPersistence(binding, clock, ids(clock));
}
