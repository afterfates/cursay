import { useCallback, useEffect, useRef, useState } from "react";
import type { CaptureTargetMode, VoiceSnapshot } from "@shared/contracts";
import { formatError, getVoiceApi, isElectronRuntime } from "../api";

export interface MicrophoneBridge {
  level: number;
  error: string | null;
  start(
    targetBundleId?: string,
    targetContextId?: string,
    targetMode?: CaptureTargetMode,
  ): Promise<VoiceSnapshot>;
  stop(): Promise<VoiceSnapshot>;
}

export function useMicrophoneBridge(): MicrophoneBridge {
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const workletRef = useRef<AudioWorkletNode | null>(null);
  const activeRef = useRef(false);
  const operationRef = useRef<Promise<unknown>>(Promise.resolve());

  const enqueue = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const current = operationRef.current.then(task, task);
    operationRef.current = current.then(() => undefined, () => undefined);
    return current;
  }, []);

  const releaseLocal = useCallback(async () => {
    workletRef.current?.disconnect();
    sourceRef.current?.disconnect();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    const context = contextRef.current;
    workletRef.current = null;
    sourceRef.current = null;
    streamRef.current = null;
    contextRef.current = null;
    if (context && context.state !== "closed") await context.close();
    setLevel(0);
    getVoiceApi().sendMicrophoneLevel(0);
    activeRef.current = false;
  }, []);

  const start = useCallback((
    targetBundleId?: string,
    targetContextId?: string,
    targetMode: CaptureTargetMode = "configured",
  ) => enqueue(async () => {
    if (activeRef.current) return getVoiceApi().getSnapshot();
    setError(null);
    try {
      if (!isElectronRuntime()) {
        throw new Error("Microphone capture is available only inside the desktop app.");
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        video: false,
      });
      streamRef.current = stream;
      const context = new AudioContext({ latencyHint: "interactive" });
      contextRef.current = context;
      await context.audioWorklet.addModule("./pcm16-worklet.js");
      const source = context.createMediaStreamSource(stream);
      const worklet = new AudioWorkletNode(context, "pcm16-capture", {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: 1,
      });
      sourceRef.current = source;
      workletRef.current = worklet;
      worklet.port.onmessage = (event: MessageEvent<unknown>) => {
        const payload = event.data as { type?: string; bytes?: ArrayBuffer; value?: number };
        if (payload.type === "frame" && payload.bytes instanceof ArrayBuffer) {
          getVoiceApi().sendAudio(payload.bytes);
        } else if (payload.type === "level" && typeof payload.value === "number") {
          const value = Math.max(0, Math.min(1, payload.value));
          setLevel(value);
          getVoiceApi().sendMicrophoneLevel(value);
        }
      };
      const startPromise = getVoiceApi().start({
        sampleRate: context.sampleRate,
        targetMode,
        targetBundleId,
        targetContextId,
      });
      source.connect(worklet);
      const snapshot = await startPromise;
      activeRef.current = true;
      return snapshot;
    } catch (cause) {
      await releaseLocal();
      const message = formatError(cause);
      setError(message);
      throw new Error(message);
    }
  }), [enqueue, releaseLocal]);

  const stop = useCallback(() => enqueue(async () => {
    setError(null);
    try {
      await releaseLocal();
      return await getVoiceApi().stop();
    } catch (cause) {
      const message = formatError(cause);
      setError(message);
      throw new Error(message);
    }
  }), [enqueue, releaseLocal]);

  useEffect(() => {
    return () => {
      void releaseLocal();
    };
  }, [releaseLocal]);

  return { level, error, start, stop };
}
