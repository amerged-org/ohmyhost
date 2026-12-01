import {
  collectOutputs,
  countBytes,
  MAX_MANIFEST_BYTES,
  MAX_TRANSFER_BYTES,
  readJson,
} from "./files.js";
import {
  CustomerJobError,
  type Attempt,
  type Claim,
  type Container,
  type FilePort,
  type Guest,
} from "./wire.js";

const HELPER = "/omh-job-io";
const SIGTERM = 15;
const STOP_GRACE_MS = 2000;
export class ContainerGuest implements Guest {
  constructor(
    private readonly container: Container,
    private readonly files: FilePort,
  ) {}
  start(digest: string): void {
    const image = this.container.images["job"];
    if (!image || !image.endsWith("@" + digest) || !/^sha256:[a-f0-9]{64}$/u.test(digest))
      throw new Error("job_image_unavailable");
    this.container.start({ image, instance: "basic", enableInternet: false });
  }
  private async invoke(
    args: string[],
    signal: AbortSignal,
    stdin?: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const p = await this.container.exec([HELPER, ...args], {
      stdout: "ignore",
      stderr: "ignore",
      signal,
      ...(stdin ? { stdin } : {}),
    });
    if ((await p.exitCode) !== 0) throw new CustomerJobError("job_command_failed");
  }
  async ready(signal: AbortSignal): Promise<void> {
    await this.invoke(["prepare"], signal);
    if ((await this.container.inspect())?.image !== this.container.images["job"])
      throw new Error("job_image_changed");
  }
  async execute(attempt: Attempt, claim: Claim, signal: AbortSignal): Promise<string[]> {
    let size = 0;
    const inputs: { path: string }[] = [];
    for (const fileRef of claim.inputRefs) {
      const file = await this.files.readInput({ ...attempt, fileRef });
      if (!file.ok || !file.body) throw new Error("job_input_unavailable");
      const path = String(inputs.length);
      const stream = countBytes(file.body, (length) => {
        size += length;
        if (size > MAX_TRANSFER_BYTES) throw new CustomerJobError("job_inputs_too_large");
      });
      await this.invoke(["input", path], signal, stream);
      inputs.push({ path });
    }
    let parameters: unknown = {};
    if (claim.parametersRef !== null) {
      const params = await this.files.readParameters({
        ...attempt,
        parametersRef: claim.parametersRef,
      });
      if (!params.ok || !params.body) throw new Error("job_parameters_unavailable");
      parameters = await readJson(params.body, MAX_MANIFEST_BYTES);
    }
    const manifest = new Blob([JSON.stringify({ inputs, parameters })]).stream();
    await this.invoke(["manifest"], signal, manifest);
    await this.invoke(["run", ...claim.entrypoint], signal);
    const list = await this.container.exec([HELPER, "outputs"], {
      stdout: "pipe",
      stderr: "ignore",
      signal,
    });
    if (!list.stdout) throw new CustomerJobError("job_output_missing");
    const [value, code] = await Promise.all([
      readJson(list.stdout, MAX_MANIFEST_BYTES),
      list.exitCode,
    ]);
    if (code !== 0) throw new CustomerJobError("job_manifest_invalid");
    return collectOutputs(
      attempt,
      value,
      async (path) => {
        const p = await this.container.exec([HELPER, "output", path], {
          stdout: "pipe",
          stderr: "ignore",
          signal,
        });
        if (!p.stdout) throw new CustomerJobError("job_output_missing");
        return { body: p.stdout, exit: p.exitCode };
      },
      this.files,
    );
  }
  async destroy(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const instance = await this.container.inspect();
      if (!this.container.running && !instance) return;
      // A starting instance has no image yet and may not accept signals.
      if (this.container.running && instance?.image) {
        this.container.signal(SIGTERM);
        const graceful = await Promise.race([
          this.container.monitor().then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), STOP_GRACE_MS);
          }),
        ]);
        if (graceful && (await this.stopped())) return;
      }
    } catch {
      // A signal/monitor/readback failure still requires whole-instance destruction.
    } finally {
      clearTimeout(timer);
    }
    await this.container.destroy();
  }
  async stopped(): Promise<boolean> {
    return !this.container.running && (await this.container.inspect()) === null;
  }
}
