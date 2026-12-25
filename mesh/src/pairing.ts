// Pairing: the RFC 8628 device flow for a watch device. The owner approves at the verification URL and chooses the handles; this module
// only starts the flow, shows the code and polls the token endpoint at the pace the server sets.

import { AbortedError, ApiError, NetworkError, type DeviceAuthorization, type NeedwingApi, type PairingToken } from "./api.js";

export type PairingFailure = "access_denied" | "expired_token" | "aborted";

export class PairingError extends Error {
  constructor(readonly code: PairingFailure, message: string) {
    super(message);
    this.name = "PairingError";
  }
}

export interface PairingClock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const realClock: PairingClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError());
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = (): void => { clearTimeout(timer); reject(new AbortedError()); };
    signal?.addEventListener("abort", onAbort, { once: true });
  }),
};

/** RFC 8628 §3.5: `slow_down` adds 5 seconds to the interval, for this and every later poll. */
const SLOW_DOWN_STEP_SECONDS = 5;
const MAX_INTERVAL_SECONDS = 60;

export interface PairOptions {
  readonly api: NeedwingApi;
  readonly deviceName?: string;
  readonly receiver?: string;
  /** Called once with what the person has to do. */
  readonly onCode: (authorization: Pick<DeviceAuthorization, "user_code" | "verification_uri" | "verification_uri_complete" | "expires_in">) => void;
  readonly clock?: PairingClock;
  readonly signal?: AbortSignal;
}

/** Runs the device flow to the end: resolves with the token pair (once), or throws `PairingError` (denied, expired, aborted). */
export async function pairDevice(options: PairOptions): Promise<PairingToken> {
  const clock = options.clock ?? realClock;
  const authorization = await options.api.startDeviceAuthorization({
    ...(options.deviceName !== undefined ? { deviceName: options.deviceName } : {}),
    ...(options.receiver !== undefined ? { receiver: options.receiver } : {}),
  }, options.signal).catch((error: unknown) => {
    throw error instanceof AbortedError ? new PairingError("aborted", "pairing was cancelled") : error;
  });
  options.onCode({
    user_code: authorization.user_code,
    verification_uri: authorization.verification_uri,
    ...(authorization.verification_uri_complete !== undefined ? { verification_uri_complete: authorization.verification_uri_complete } : {}),
    expires_in: authorization.expires_in,
  });
  const deadline = clock.now() + authorization.expires_in * 1000;
  let intervalSeconds = Math.max(1, authorization.interval);
  let networkFailures = 0;
  for (;;) {
    try {
      await clock.sleep(intervalSeconds * 1000, options.signal);
    } catch {
      throw new PairingError("aborted", "pairing was cancelled");
    }
    if (clock.now() >= deadline) throw new PairingError("expired_token", "the code expired before it was approved");
    try {
      return await options.api.pollToken(authorization.device_code, options.signal);
    } catch (error) {
      if (error instanceof AbortedError) throw new PairingError("aborted", "pairing was cancelled");
      if (error instanceof NetworkError) {
        // A dropped poll is not an answer: ask again at the same pace until the code expires. Many in a row mean the network is gone.
        networkFailures += 1;
        if (networkFailures >= 20) throw error;
        continue;
      }
      networkFailures = 0;
      if (!(error instanceof ApiError)) throw error;
      switch (error.code) {
        case "authorization_pending":
          continue;
        case "slow_down":
          intervalSeconds = Math.min(MAX_INTERVAL_SECONDS, intervalSeconds + SLOW_DOWN_STEP_SECONDS);
          continue;
        case "access_denied":
          throw new PairingError("access_denied", "the owner denied the pairing");
        case "expired_token":
          throw new PairingError("expired_token", "the code expired before it was approved");
        default:
          throw error;
      }
    }
  }
}
