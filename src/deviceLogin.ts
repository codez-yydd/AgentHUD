import { cancelKimiDeviceAuth, pollKimiDeviceAuth, startKimiDeviceAuth } from "./api";
import type { KimiDeviceAuthInfo, KimiDevicePollResult } from "./types";

export interface CredentialOAuthFlow {
  onStart: (region: string | null) => Promise<KimiDeviceAuthInfo>;
  onPoll: (sessionId: string) => Promise<KimiDevicePollResult>;
  onCancel: (sessionId: string) => Promise<void>;
}

export const kimiOAuthFlow: CredentialOAuthFlow = {
  onStart: startKimiDeviceAuth,
  onPoll: pollKimiDeviceAuth,
  onCancel: cancelKimiDeviceAuth,
};

type Terminal = Exclude<KimiDevicePollResult["status"], "pending" | "slow_down">;

interface Callbacks {
  ready: (info: KimiDeviceAuthInfo) => void;
  slowed: () => void;
  done: (status: Terminal, message?: string) => void;
}

// One owner per attempt, including the time before onStart returns a session ID.
export function startDeviceLogin(
  flow: CredentialOAuthFlow,
  region: string | null,
  callbacks: Callbacks
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let session: string | undefined;
  let interval = 0;
  let deadline = 0;

  function release(id: string) {
    void flow.onCancel(id).catch(() => {
      // Window shutdown may also close IPC. Unclaimed sessions expire in Rust.
    });
  }

  function cancel() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    if (session) release(session);
  }

  function fail(error: unknown) {
    if (stopped) return;
    cancel();
    callbacks.done("error", String(error));
  }

  function schedule(wait: number) {
    const remaining = deadline - Date.now();
    // A long Retry-After must never overflow setTimeout and cause a tight loop.
    const delay = Math.min(wait * 1000, remaining);
    timer = setTimeout(() => {
      if (!session || stopped) return;
      if (Date.now() >= deadline) {
        cancel();
        callbacks.done("expired");
        return;
      }
      flow.onPoll(session).then((result) => {
        if (stopped) return;
        if (result.status === "pending" || result.status === "slow_down") {
          // RFC 8628 §3.5 applies the extra five seconds to all later polls.
          if (result.status === "slow_down") {
            interval += 5;
            callbacks.slowed();
          }
          schedule(Math.max(interval, result.retryAfter ?? 0));
          return;
        }
        if (result.status === "error") cancel();
        stopped = true;
        callbacks.done(result.status, result.message);
      }, fail);
    }, Math.max(0, Math.ceil(delay)));
  }

  flow.onStart(region).then((info) => {
    if (stopped) {
      release(info.sessionId);
      return;
    }
    session = info.sessionId;
    interval = Math.max(2, info.interval);
    deadline = Date.now() + Math.min(info.expiresIn * 1000, 2_147_483_647);
    callbacks.ready(info);
    schedule(interval);
  }, fail);
  return cancel;
}
