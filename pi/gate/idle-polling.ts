import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { versionCheck } from "./harness-version.ts";

export function idlePolling(harness: ReturnType<typeof versionCheck>) {
  let shutdownRequested = false;
  let sessionCtx: ExtensionContext;
  let timer: NodeJS.Timeout | undefined;
  let quietSince = 0;
  let settled = false;
  return {
    endWhenIdle() {
      if (shutdownRequested || !harness.check() || (!settled && harness.unreadableAtStart)) return;
      // The host records a turn as failed when Pi exits before it has finalized that turn.
      if (Date.now() - quietSince < 5000) return;
      try {
        if (!sessionCtx.isIdle() || sessionCtx.hasPendingMessages()) return;
        shutdownRequested = true;
        sessionCtx.shutdown();
      } catch {
        // Pi invalidates extension contexts on session replacement or reload.
        clearInterval(timer);
      }
    },
    agentSettled() {
      quietSince = Date.now();
      settled = true;
    },
    start(ctx: ExtensionContext, tick: () => void) {
      sessionCtx = ctx;
      quietSince = Date.now();
      settled = false;
      clearInterval(timer);
      timer = setInterval(tick, 10_000).unref();
    },
    stop() {
      clearInterval(timer);
    },
  };
}
