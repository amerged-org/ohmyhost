import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { TokenRefreshRejectedError } from "../src/cli.js";
import { LoginGoneError, renewLogin } from "../src/credential-refresh.js";
import type { CredentialStore, CurrentCredential } from "../src/credential-store.js";
import {
  FileCredentialStoreRefusedError,
  OwnerOnlyFileCredentialStore,
} from "../src/file-credential-store.js";
import {
  LoginOwnershipTimeoutError,
  linuxProcessProbe,
  type ProcessProbe,
} from "../src/login-ownership.js";
import { FileProfileRegistry, type LocalProfile } from "../src/profile-store.js";
import { selectWorkspace } from "../src/workspace.js";

const temporaryDirectories: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

const EXPIRED = "2020-01-01T00:00:00.000Z";
const ORGANIZATION = { id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", workos_id: "org_01TEST", name: "Acme" };
const LOGIN_DIRECTORY = join(
  ".ohmyhost",
  "profiles",
  "ohmyhost",
  "credentials",
  "profile.user-a.none",
);

/** A provider that, like the real one, accepts each refresh token once and issues the next. */
class RotatingProvider {
  calls = 0;
  #current = "refresh-0";
  #gate: Promise<void> | undefined;
  #release: (() => void) | undefined;

  hold(): void {
    this.#gate = new Promise((resolve) => (this.#release = resolve));
  }

  open(): void {
    this.#release?.();
  }

  async refresh(refreshToken: string): Promise<CurrentCredential> {
    this.calls += 1;
    await this.#gate;
    if (refreshToken !== this.#current) throw new TokenRefreshRejectedError();
    this.#current = `refresh-${String(this.calls)}`;
    return {
      accessToken: `access-${String(this.calls)}`,
      refreshToken: this.#current,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
  }
}

const processProbe = (pid: number, alive: ReadonlySet<number>): ProcessProbe => ({
  self: async () => ({ host: "host", namespace: "ns", pid, start: `start-${String(pid)}` }),
  state: async (owner) =>
    owner.host !== "host" || owner.namespace !== "ns"
      ? "unknown"
      : alive.has(owner.pid)
        ? "alive"
        : "gone",
});

interface World {
  readonly home: string;
  readonly directory: string;
  readonly profile: LocalProfile;
  /** The CLI, the local MCP server and a third process, on one set of login files. */
  readonly a: FileProfileRegistry;
  readonly b: FileProfileRegistry;
  readonly c: FileProfileRegistry;
  readonly provider: RotatingProvider;
}

const twoProcesses = async (): Promise<World> => {
  const home = await temporaryHome();
  const alive = new Set([101, 102, 103]);
  const registry = (pid: number): FileProfileRegistry =>
    new FileProfileRegistry("ohmyhost", {
      home,
      indexDirectory: join(home, ".ohmyhost", "profiles", "ohmyhost"),
      ownerId: ownerId(),
      probe: processProbe(pid, alive),
      waitMs: 400,
      pollMs: 5,
    });
  const profile: LocalProfile = {
    name: "main",
    userId: "user-a",
    organizationId: null,
    organizationName: null,
  };
  const a = registry(101);
  await a.save(profile, { accessToken: "access-0", refreshToken: "refresh-0", expiresAt: EXPIRED });
  return {
    home,
    directory: join(home, LOGIN_DIRECTORY),
    profile,
    a,
    b: registry(102),
    c: registry(103),
    provider: new RotatingProvider(),
  };
};

const renew = (
  registry: FileProfileRegistry,
  { profile, provider }: World,
  store: CredentialStore = registry.credential(profile),
) =>
  renewLogin({
    registry,
    login: profile,
    store,
    usable: (credential) => Date.parse(credential.expiresAt ?? "") > Date.now() + 30_000,
    renew: (credential) => provider.refresh(credential.refreshToken),
    rejected: (error) => error instanceof TokenRefreshRejectedError,
    forget: () => registry.remove(profile),
  });

const until = async (condition: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 400 && !condition(); attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(condition()).toBe(true);
};

/** A record of another process that never released the login. */
const plantOwner = async (world: World, pid: number, namespace: string): Promise<void> => {
  await writeFile(
    join(world.directory, "owner-2.json"),
    JSON.stringify({
      version: 1,
      number: 2,
      host: "host",
      namespace,
      pid,
      start: `start-${String(pid)}`,
    }),
    { mode: 0o600 },
  );
};

const deferred = (): { readonly done: Promise<void>; readonly finish: () => void } => {
  let finish!: () => void;
  return { done: new Promise<void>((resolve) => (finish = resolve)), finish };
};

/** Each row names the credential that must be readable afterwards and how often the provider was asked. */
const interleavings: ReadonlyArray<{
  readonly name: string;
  readonly providerCalls: number;
  readonly access: string | undefined;
  readonly run: (world: World) => Promise<LocalProfile | undefined>;
}> = [
  {
    name: "a read during a write leaves the writer's temporary file alone",
    providerCalls: 0,
    access: "access-0",
    run: async (world) => {
      // The name an earlier reader used to delete: another writer's temporary file is not its to remove.
      const temporary = join(world.directory, ".credentials.next");
      await writeFile(temporary, "partial", { mode: 0o600 });
      await expect(world.b.credential(world.profile).read()).resolves.toMatchObject({
        accessToken: "access-0",
      });
      expect(await readdir(world.directory)).toContain(".credentials.next");
      return undefined;
    },
  },
  {
    name: "two refreshes of one credential ask the provider once",
    providerCalls: 1,
    access: "access-1",
    run: async (world) => {
      const both = await Promise.all([renew(world.a, world), renew(world.b, world)]);
      expect(both.map(({ credential }) => credential.accessToken)).toEqual([
        "access-1",
        "access-1",
      ]);
      return undefined;
    },
  },
  {
    name: "a spent token cannot remove a login that another process renewed",
    providerCalls: 1,
    access: "access-1",
    run: async (world) => {
      world.provider.hold();
      const first = renew(world.a, world);
      await until(() => world.provider.calls === 1);
      const second = renew(world.b, world);
      world.provider.open();
      await Promise.all([first, second]);
      expect(await world.b.list()).toEqual([world.profile]);
      return undefined;
    },
  },
  {
    name: "a refresh that completes after a logout does not bring the login back",
    providerCalls: 0,
    access: undefined,
    run: async (world) => {
      const held = deferred();
      const finish = deferred();
      const logout = world.b.owning([world.profile], async () => {
        held.finish();
        await finish.done;
        await world.b.remove(world.profile);
      });
      await held.done;
      const refresh = expect(renew(world.a, world)).rejects.toBeInstanceOf(LoginGoneError);
      finish.finish();
      await Promise.all([logout, refresh]);
      expect(await world.a.list()).toEqual([]);
      return undefined;
    },
  },
  {
    name: "a workspace selection during a refresh spends the renewed token",
    providerCalls: 2,
    access: "access-2",
    run: async (world) => {
      world.provider.hold();
      const refresh = renew(world.a, world);
      await until(() => world.provider.calls === 1);
      const selection = selectWorkspace(
        {
          store: world.b.credential(world.profile),
          refresher: { refresh: async (token) => await world.provider.refresh(token) },
          profiles: world.b,
          profile: world.profile,
        },
        ORGANIZATION,
        new AbortController().signal,
        async () => ({
          actor_id: "user:user-a",
          email: null,
          organization_ids: [ORGANIZATION.id],
          organizations: [{ id: ORGANIZATION.id, name: ORGANIZATION.name }],
        }),
      );
      world.provider.open();
      await refresh;
      const bound = await selection;
      expect(bound.organizationId).toBe(ORGANIZATION.id);
      expect(await world.a.list()).toEqual([bound]);
      return bound;
    },
  },
  {
    name: "an owner suspended before it saves keeps its login while a second process gives up",
    providerCalls: 1,
    access: "access-1",
    run: async (world) => {
      const resume = deferred();
      const base = world.a.credential(world.profile);
      const suspended: CredentialStore = {
        read: () => base.read(),
        clear: () => base.clear(),
        replace: async (credential) => {
          await resume.done;
          await base.replace(credential);
        },
      };
      const owner = renew(world.a, world, suspended);
      await until(() => world.provider.calls === 1);
      const waiter: unknown = await renew(world.b, world).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(waiter).toBeInstanceOf(LoginOwnershipTimeoutError);
      expect(waiter).toMatchObject({ record: join(LOGIN_DIRECTORY, "owner-2.json") });
      expect(world.provider.calls).toBe(1);
      await expect(world.b.credential(world.profile).read()).resolves.toMatchObject({
        accessToken: "access-0",
      });
      resume.finish();
      await owner;
      return undefined;
    },
  },
  {
    name: "two waiters that find a gone owner elect exactly one",
    providerCalls: 1,
    access: "access-1",
    run: async (world) => {
      await plantOwner(world, 999, "ns");
      const both = await Promise.all([renew(world.b, world), renew(world.c, world)]);
      expect(both.map(({ credential }) => credential.accessToken)).toEqual([
        "access-1",
        "access-1",
      ]);
      return undefined;
    },
  },
  {
    name: "a logout that cannot become the owner leaves the login in place and names the record",
    providerCalls: 0,
    access: "access-0",
    run: async (world) => {
      await plantOwner(world, 777, "other-namespace");
      const refused: unknown = await world.b.remove(world.profile).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(LoginOwnershipTimeoutError);
      expect(await world.a.list()).toEqual([world.profile]);
      return undefined;
    },
  },
  {
    name: "a record that is listed but cannot be read waits its turn instead of spinning",
    providerCalls: 0,
    access: "access-0",
    run: async (world) => {
      await symlink(join(world.directory, "nowhere"), join(world.directory, "owner-2.json"));
      await expect(renew(world.b, world)).rejects.toBeInstanceOf(LoginOwnershipTimeoutError);
      return undefined;
    },
  },
  {
    name: "a record from another PID namespace is never taken over",
    providerCalls: 0,
    access: "access-0",
    run: async (world) => {
      await plantOwner(world, 777, "other-namespace");
      await expect(renew(world.b, world)).rejects.toBeInstanceOf(LoginOwnershipTimeoutError);
      return undefined;
    },
  },
];

describe.skipIf(process.platform === "win32")("explicit owner-only file credential store", () => {
  it("atomically writes owner-only credentials and clears them", async () => {
    const directory = await temporaryDirectory();
    const store = new OwnerOnlyFileCredentialStore(directory, ownerId());

    await store.replace({
      accessToken: "access-a",
      refreshToken: "refresh-a",
      expiresAt: "2026-08-18T01:00:00.000Z",
    });

    await expect(store.read()).resolves.toEqual({
      accessToken: "access-a",
      refreshToken: "refresh-a",
      expiresAt: "2026-08-18T01:00:00.000Z",
    });
    expect((await lstat(directory)).mode & 0o777).toBe(0o700);
    expect((await lstat(join(directory, "credentials.json"))).mode & 0o777).toBe(0o600);
    await store.clear();
    await expect(store.read()).resolves.toBeUndefined();
  });

  it("refuses a symbolic link, another owner or mode and an unsafe ancestor with a fixed reason", async () => {
    const home = await temporaryHome();
    const profiles = join(home, ".ohmyhost", "profiles");
    const root = join(profiles, "credentials");
    const directory = join(root, "login");
    const location = { ancestors: [join(home, ".ohmyhost"), profiles], root, home };
    const refusal = async (
      operation: Promise<unknown>,
      path: string,
      reason: FileCredentialStoreRefusedError["reason"],
    ): Promise<void> => {
      const error: unknown = await operation.then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(FileCredentialStoreRefusedError);
      expect(error).toMatchObject({ path, reason });
    };
    const store = new OwnerOnlyFileCredentialStore(directory, ownerId(), location);
    const credential = {
      accessToken: "replacement-access",
      refreshToken: "replacement-refresh",
      expiresAt: "2026-08-18T01:00:00.000Z",
    };
    await store.replace(credential);
    expect((await lstat(directory)).mode & 0o777).toBe(0o700);
    expect((await lstat(root)).mode & 0o777).toBe(0o700);

    await chmod(directory, 0o755);
    await refusal(
      store.read(),
      join(".ohmyhost", "profiles", "credentials", "login"),
      "wrong_mode",
    );
    await chmod(directory, 0o700);
    await refusal(
      new OwnerOnlyFileCredentialStore(directory, ownerId() + 1, location).read(),
      ".ohmyhost",
      "another_owner",
    );
    await chmod(profiles, 0o770);
    await refusal(store.read(), join(".ohmyhost", "profiles"), "wrong_mode");
    await chmod(profiles, 0o700);
    await rm(join(directory, "credentials.json"));
    await symlink(join(home, "target"), join(directory, "credentials.json"));
    await writeFile(join(home, "target"), "preserve-target", { mode: 0o600 });
    await refusal(
      store.replace(credential),
      join(".ohmyhost", "profiles", "credentials", "login", "credentials.json"),
      "symbolic_link",
    );
    expect(await readFile(join(home, "target"), "utf8")).toBe("preserve-target");
    expect((await readdir(directory)).filter((name) => name.endsWith(".next"))).toEqual([]);
    await rm(join(directory, "credentials.json"));
    await rm(join(home, ".ohmyhost"), { recursive: true });
    await mkdir(join(home, "elsewhere", "profiles"), { recursive: true, mode: 0o700 });
    await symlink(join(home, "elsewhere"), join(home, ".ohmyhost"));
    await refusal(store.read(), ".ohmyhost", "symbolic_link");
  });

  it.each(interleavings)(
    "keeps one readable login between two processes: $name",
    async ({ run, providerCalls, access }) => {
      const world = await twoProcesses();
      const read = await run(world);
      expect(world.provider.calls).toBe(providerCalls);
      expect((await world.a.credential(read ?? world.profile).read())?.accessToken).toBe(access);
      world.provider.open();
    },
  );

  it("names its own process and calls only a process that no longer exists gone", async () => {
    const probe = linuxProcessProbe();
    const self = await probe.self();
    expect(self).toMatchObject({ pid: process.pid, host: hostname() });
    // Another host, or a namespace that cannot be read, is never called gone, on any platform.
    await expect(probe.state({ ...self, host: "elsewhere" })).resolves.toBe("unknown");
    await expect(probe.state({ ...self, namespace: undefined })).resolves.toBe("unknown");
    if (process.platform !== "linux") return;
    expect(self.namespace).toMatch(/^pid:\[\d+\]$/u);
    expect(self.start).toMatch(/^\d+$/u);
    await expect(probe.state(self)).resolves.toBe("alive");
    const child = spawn(process.execPath, ["-e", "0"]);
    await once(child, "exit");
    await expect(probe.state({ ...self, pid: child.pid ?? 0, start: "1" })).resolves.toBe("gone");
  });

  it("logout removes both active and temporary artifacts even when the active path is corrupt", async () => {
    const directory = await temporaryDirectory();
    await mkdir(directory, { mode: 0o700 });
    const credentialPath = join(directory, "credentials.json");
    const temporaryPath = join(directory, ".credentials.next");
    await symlink(join(directory, "missing-target"), credentialPath);
    await writeFile(temporaryPath, "uncommitted-token", { mode: 0o600 });
    const store = new OwnerOnlyFileCredentialStore(directory, ownerId());

    await expect(store.clear()).resolves.toBeUndefined();
    await expect(lstat(credentialPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(temporaryPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

const temporaryHome = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "ohmyhost-product-cli-"));
  temporaryDirectories.push(root);
  return root;
};

const temporaryDirectory = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "ohmyhost-product-cli-"));
  temporaryDirectories.push(root);
  const directory = join(root, "credentials");
  return directory;
};

const ownerId = (): number => {
  const value = process.getuid?.();
  if (value === undefined) throw new Error("POSIX owner ID is unavailable");
  return value;
};
