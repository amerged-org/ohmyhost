import { pbkdf2Sync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {
    constructor(
      protected readonly ctx: unknown,
      protected readonly env: unknown,
    ) {}
  },
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class
  RpcTarget: class {},
  DurableObject: class {
    constructor(
      protected readonly ctx: unknown,
      protected readonly env: unknown,
    ) {}
  },
}));

import {
  hashPassword,
  PASSWORD_HASH_UNAVAILABLE,
  verifyPassword,
} from "../src/password-hashing.js";
import PasswordWorker from "../src/password-worker.js";
import { ProjectDatabaseEnvironment, ProjectDatabaseService } from "../src/worker-service.js";

const projectId = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const environmentId = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
const scope = {
  organizationId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  projectId,
  physicalEnvironmentId: environmentId,
  region: "us" as const,
  environmentId,
  registrationVersion: 1,
};

describe("platform password hashing", () => {
  it("verifies the fixed legacy PBKDF2 record through the scoped quota without accepting other work factors", async () => {
    const limit = vi.fn(async () => ({ success: true }));
    const worker = new PasswordWorker({} as never, { PASSWORD_HASH_LIMITER: { limit } });
    const service = new ProjectDatabaseService({ props: scope }, {
      DATABASE_REGION: "us",
      DATABASE_ENVIRONMENTS: {
        jurisdiction: () => ({ getByName: () => ({ authorizePassword: async () => true }) }),
      },
      PASSWORD_WORKER: worker,
    } as never);
    const password = "Café ①";
    const salt = Buffer.alloc(16, 42);
    const digest = pbkdf2Sync(password.normalize("NFKC"), salt, 160000, 32, "sha256");
    const hash = [
      "pbkdf2-sha256-v1",
      "160000",
      salt.toString("base64url"),
      digest.toString("base64url"),
    ].join("$");
    await expect(
      service.verifyPassword({ hash, password: password.normalize("NFD") }),
    ).resolves.toBe(true);
    await expect(service.verifyPassword({ hash, password: "other" })).resolves.toBe(false);
    limit.mockResolvedValue({ success: false });
    await expect(service.verifyPassword({ hash, password })).resolves.toBe(
      PASSWORD_HASH_UNAVAILABLE,
    );
    for (const malformed of [
      hash.replace("160000", "999999"),
      hash.replace("v1$", "v2$"),
      hash.replace(salt.toString("base64url"), salt.toString("base64url").slice(0, -1) + "B"),
      hash.slice(0, -1) + "B",
      hash + "\n",
    ]) {
      await expect(service.verifyPassword({ hash: malformed, password })).resolves.toBe(false);
    }
    expect(limit.mock.calls).toEqual(Array(3).fill([{ key: `${projectId}:${environmentId}` }]));
  });

  it("hashes and verifies stock scrypt, and refuses before deriving once the quota is spent", async () => {
    const hash = hashPassword("pässword");
    expect(hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/u);
    expect(verifyPassword("pässword", hash)).toBe(true);
    expect(verifyPassword("other", hash)).toBe(false);
    expect(verifyPassword("pässword", hash)).toBe(true);

    const keys: string[] = [];
    let allowed = true;
    const worker = new PasswordWorker({} as never, {
      PASSWORD_HASH_LIMITER: {
        async limit({ key }: { key: string }) {
          keys.push(key);
          return { success: allowed };
        },
      },
    });
    const issued = await worker.hashPassword("project:env", "secret");
    expect(typeof issued).toBe("string");
    expect(await worker.verifyPassword("project:env", "secret", issued as string)).toBe(true);
    allowed = false;
    expect(await worker.hashPassword("project:env", "secret")).toBe(PASSWORD_HASH_UNAVAILABLE);
    expect(await worker.verifyPassword("project:env", "secret", hash)).toBe(
      PASSWORD_HASH_UNAVAILABLE,
    );
    expect(keys).toEqual(Array(4).fill("project:env"));
  });

  it("registers a fetch handler that serves nothing, so the provider accepts the private Worker", async () => {
    const worker = new PasswordWorker({} as never, {} as never);
    const response = await worker.fetch();
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
  });

  it("forwards bounded input with the authorized project environment key and fails closed otherwise", async () => {
    const calls: unknown[][] = [];
    const worker = {
      async hashPassword(...args: unknown[]) {
        calls.push(["hash", ...args]);
        return "hashed";
      },
      async verifyPassword(...args: unknown[]) {
        calls.push(["verify", ...args]);
        return true;
      },
    };
    let authorize: () => Promise<boolean> = async () => true;
    const env = {
      DATABASE_REGION: "us" as const,
      PASSWORD_WORKER: worker as { hashPassword: never; verifyPassword: never } | undefined,
      DATABASE_ENVIRONMENTS: {
        jurisdiction() {
          return this;
        },
        getByName() {
          return { authorizePassword: () => authorize() };
        },
      },
    };
    const service = new ProjectDatabaseService({ props: scope }, env as never);
    const stored = `${"a".repeat(32)}:${"b".repeat(128)}`;
    const key = `${projectId}:${environmentId}`;

    expect(await service.hashPassword("secret")).toBe("hashed");
    expect(await service.verifyPassword({ password: "secret", hash: stored })).toBe(true);
    expect(calls).toEqual([
      ["hash", key, "secret"],
      ["verify", key, "secret", stored],
    ]);
    expect(await service.verifyPassword({ password: "secret", hash: "short" })).toBe(false);
    expect(calls).toHaveLength(2);
    await expect(service.hashPassword(7)).rejects.toThrow("password_hash_input_invalid");
    await expect(service.hashPassword("x".repeat(4097))).rejects.toThrow(
      "password_hash_input_invalid",
    );
    await expect(service.verifyPassword("nope")).rejects.toThrow("password_hash_input_invalid");

    authorize = async () => {
      throw new Error("registry unavailable");
    };
    expect(await service.hashPassword("secret")).toBe(PASSWORD_HASH_UNAVAILABLE);
    authorize = async () => false;
    await expect(service.hashPassword("secret")).rejects.toThrow("project_database_unavailable");
    authorize = async () => true;
    worker.hashPassword = async () => {
      throw new Error("worker down");
    };
    expect(await service.hashPassword("secret")).toBe(PASSWORD_HASH_UNAVAILABLE);
    env.PASSWORD_WORKER = undefined;
    expect(await service.hashPassword("secret")).toBe(PASSWORD_HASH_UNAVAILABLE);
  });

  it("denies password authorization for an environment with no active registration", async () => {
    const storage = {
      async get() {
        return undefined;
      },
      async put() {},
    };
    const object = new ProjectDatabaseEnvironment({ storage }, {
      DATABASE_REGION: "us",
      DATABASE_REGISTRY_KEY: btoa("k".repeat(32)),
    } as never);
    expect(await object.authorizePassword(scope)).toBe(false);
  });
});
