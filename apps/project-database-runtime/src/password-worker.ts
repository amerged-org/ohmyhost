import { WorkerEntrypoint } from "cloudflare:workers";
import { hashPassword, PASSWORD_HASH_UNAVAILABLE, verifyPassword } from "./password-hashing.js";

interface PasswordWorkerBindings {
  readonly PASSWORD_HASH_LIMITER: {
    limit(input: { key: string }): Promise<{ success: boolean }>;
  };
}

/** Private compute service. Only the database Worker forwards authorized, bounded calls. */
export default class PasswordWorker extends WorkerEntrypoint<PasswordWorkerBindings> {
  /** The provider refuses a Worker without an event handler; this one has no route and serves nothing. */
  public fetch() {
    return new Response(null, { status: 404 });
  }

  public async hashPassword(key: string, password: string) {
    if (!(await this.env.PASSWORD_HASH_LIMITER.limit({ key })).success)
      return PASSWORD_HASH_UNAVAILABLE;
    return hashPassword(password);
  }

  public async verifyPassword(key: string, password: string, hash: string) {
    if (!(await this.env.PASSWORD_HASH_LIMITER.limit({ key })).success)
      return PASSWORD_HASH_UNAVAILABLE;
    return verifyPassword(password, hash);
  }
}
