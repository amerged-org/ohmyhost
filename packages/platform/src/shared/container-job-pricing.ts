/** Each published meter prices the measured duration of one fixed resource profile, in milliseconds. */
export const CONTAINER_RUN_METER = "container-job.basic.duration";
export const CONTAINER_BUILD_METER = "container-job.build.duration";
export const CONTAINER_JOB_UNIT = "millisecond";
export const CONTAINER_BUILD_MAX_MS = 480_000;

export interface ContainerJobRate {
  readonly unitsPerCharge: string;
  readonly creditMicros: string;
}

/** Ceil once at settlement. The Core's credit primitives accept safe whole microcredits. */
export function containerJobCharge(elapsedMs: number, rate: ContainerJobRate): number {
  if (!Number.isSafeInteger(elapsedMs) || elapsedMs < 0)
    throw new RangeError("Invalid container job duration");
  const units = BigInt(rate.unitsPerCharge);
  const credits = BigInt(rate.creditMicros);
  if (units <= 0n || credits <= 0n) throw new RangeError("Invalid container job rate");
  const value = Number((BigInt(elapsedMs) * credits + units - 1n) / units);
  if (!Number.isSafeInteger(value)) throw new RangeError("Container job charge exceeds precision");
  return value;
}
