import { useEffect, useRef } from "react";
import type { CaptureState } from "@shared/contracts";
import type { MicrophoneBridge } from "../audio/useMicrophoneBridge";
import { formatError, getVoiceApi } from "../api";

export function useCaptureExecutor(
  state: CaptureState,
  microphone: MicrophoneBridge,
): void {
  const handled = useRef(new Set<string>());

  useEffect(() => {
    if (state.sessionId === 0) return;
    const action = state.phase === "starting"
      ? "start"
      : state.phase === "stopping"
        ? "stop"
        : null;
    if (!action) return;

    const operationId = `${state.sessionId}:${action}`;
    if (handled.current.has(operationId)) return;
    handled.current.add(operationId);

    const api = getVoiceApi();
    if (action === "start") {
      api.reportCaptureLifecycle({ sessionId: state.sessionId, status: "starting" });
      void microphone.start(
        state.targetBundleId ?? undefined,
        state.targetContextId ?? undefined,
        state.targetMode ?? "configured",
      ).then(() => {
        api.reportCaptureLifecycle({ sessionId: state.sessionId, status: "active" });
      }).catch((error) => {
        api.reportCaptureLifecycle({
          sessionId: state.sessionId,
          status: "error",
          error: formatError(error),
        });
      });
      return;
    }

    api.reportCaptureLifecycle({ sessionId: state.sessionId, status: "stopping" });
    void microphone.stop().then(() => {
      api.reportCaptureLifecycle({ sessionId: state.sessionId, status: "stopped" });
    }).catch((error) => {
      api.reportCaptureLifecycle({
        sessionId: state.sessionId,
        status: "error",
        error: formatError(error),
      });
    });
  }, [
    microphone.start,
    microphone.stop,
    state.phase,
    state.sessionId,
    state.targetBundleId,
    state.targetContextId,
    state.targetMode,
  ]);
}
