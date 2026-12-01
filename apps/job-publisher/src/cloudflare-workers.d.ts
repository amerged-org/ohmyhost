declare module "*.jobtemplate" {
  const source: string;
  export default source;
}
declare module "cloudflare:workers" {
  export class WorkerEntrypoint<Env> {
    public constructor(ctx: unknown, env: Env);
    protected readonly env: Env;
    protected readonly ctx: { waitUntil(promise: Promise<unknown>): void };
  }
  export class DurableObject<Env> {
    protected readonly env: Env;
    protected readonly ctx: unknown;
    public constructor(ctx: unknown, env: Env);
  }
  export class WorkflowEntrypoint<Env> {
    public constructor(ctx: unknown, env: Env);
    protected readonly env: Env;
  }
}
