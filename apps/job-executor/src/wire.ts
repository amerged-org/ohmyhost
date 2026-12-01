export interface JobScope {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
}

export interface VersionScope extends JobScope {
  readonly versionId: string;
  readonly region: "eu" | "us";
  /** OCI manifest digest including its sha256: prefix. */
  readonly imageDigest: string;
}

export interface Attempt {
  readonly scope: JobScope;
  readonly runId: string;
  readonly generation: number;
}

export interface Claim {
  readonly versionId: string;
  readonly region: "eu" | "us";
  readonly state: string;
  readonly imageDigest: string;
  readonly entrypoint: readonly string[];
  readonly inputRefs: readonly string[];
  readonly parametersRef: string | null;
  readonly maxRuntimeSeconds: number;
  readonly launchDeadline: string;
}

export type Outcome = "succeeded" | "cancelled" | "timed_out" | "failed" | "infrastructure_failed";
export interface Completion {
  readonly outcome: Outcome;
  readonly elapsedMs: number | null;
  readonly outputRefs: readonly string[];
}

export interface CorePort {
  claimAttempt(attempt: Attempt): Promise<Claim>;
  getAttempt(attempt: Attempt): Promise<{ state: string; cancelledAt?: string | null }>;
  markRunning(attempt: Attempt): Promise<{ state: string; runDeadline?: string | null }>;
  finishAttempt(attempt: Attempt & Completion & { stopObserved: true }): Promise<{ state: string }>;
}

export interface FilePort {
  readInput(command: Attempt & { fileRef: string }): Promise<Response>;
  readParameters(command: Attempt & { parametersRef: string }): Promise<Response>;
  stageOutput(
    command: Attempt & { ordinal: number; mediaType: string; sizeBytes: number },
    body: ReadableStream<Uint8Array>,
  ): Promise<{ fileRef: string }>;
}

export interface DurableStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  setAlarm(timestamp: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface Guest {
  start(digest: string): void;
  ready(signal: AbortSignal): Promise<void>;
  execute(attempt: Attempt, claim: Claim, signal: AbortSignal): Promise<string[]>;
  destroy(): Promise<void>;
  stopped(): Promise<boolean>;
}

export interface GuestProcess {
  readonly stdout: ReadableStream<Uint8Array> | null;
  readonly exitCode: Promise<number>;
}
export interface Container {
  readonly running: boolean;
  readonly images: Readonly<Record<string, string>>;
  start(command: { image: string; instance: "basic"; enableInternet: false }): void;
  exec(
    command: string[],
    options: {
      stdin?: ReadableStream<Uint8Array>;
      stdout: "pipe" | "ignore";
      stderr: "ignore";
      signal: AbortSignal;
    },
  ): Promise<GuestProcess>;
  inspect(): Promise<{ image: string } | null>;
  signal(signo: number): void;
  monitor(): Promise<void>;
  destroy(): Promise<void>;
}
export class CustomerJobError extends Error {}
