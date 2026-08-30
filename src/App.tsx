import { useEffect, useMemo, useState } from "react";
import type {
  CaptureState,
  CommandDefinition,
  VoicePhase,
  VoiceSnapshot,
} from "@shared/contracts";
import {
  useMicrophoneBridge,
  type MicrophoneBridge,
} from "./audio/useMicrophoneBridge";
import { formatError, getVoiceApi, isElectronRuntime } from "./api";
import { useVoiceSnapshot } from "./hooks/useVoiceSnapshot";
import { useCaptureState } from "./hooks/useCaptureState";
import { useCaptureExecutor } from "./hooks/useCaptureExecutor";
import { Onboarding } from "./Onboarding";

type Screen = "live" | "commands" | "system";

const phaseCopy: Record<VoicePhase, { kicker: string; lines: [string, string, string] }> = {
  disabled: { kicker: "STANDBY / MANUAL ARM", lines: ["READY", "FOR", "INTENT."] },
  connecting: { kicker: "SECURE LINK / OPENING", lines: ["MAKING", "THE", "LINK."] },
  listening: { kicker: "LIVE / SERVER VAD", lines: ["LISTENING", "FOR", "INTENT."] },
  speech: { kicker: "VOICE / ACTIVE", lines: ["SPEECH", "IN", "MOTION."] },
  "awaiting-final": { kicker: "UTTERANCE / CLOSING", lines: ["MAKING", "IT", "FINAL."] },
  closing: { kicker: "SESSION / CLOSING", lines: ["CLOSING", "THE", "LINK."] },
  error: { kicker: "LINK / INTERRUPTED", lines: ["CHECK", "THE", "SYSTEM."] },
};

function formatClock(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1_000));
  const minutes = Math.floor(total / 60).toString().padStart(2, "0");
  const seconds = (total % 60).toString().padStart(2, "0");
  return `${minutes}:${seconds}`;
}

function StatusStamp({ good, children }: { good: boolean; children: React.ReactNode }) {
  return <span className={`status-stamp ${good ? "is-good" : ""}`}>{children}</span>;
}

function Rail({ active, setActive, phase }: { active: Screen; setActive: (value: Screen) => void; phase: VoicePhase }) {
  return (
    <aside className="rail">
      <div className="traffic-spacer" />
      <button className="brand" onClick={() => setActive("live")} aria-label="Open live view">
        <span className="brand-mark">V/C</span>
        <span className="brand-copy">CODEX<br />VOICE CONTROL</span>
      </button>
      <nav className="rail-nav" aria-label="Primary">
        {(["live", "commands", "system"] as Screen[]).map((item, index) => (
          <button
            key={item}
            className={active === item ? "active" : ""}
            onClick={() => setActive(item)}
          >
            <span>0{index + 1}</span>
            {item.toUpperCase()}
          </button>
        ))}
      </nav>
      <div className="rail-footer">
        <span className={`phase-dot phase-${phase}`} />
        <span>{phase.replace("-", " ").toUpperCase()}</span>
        <small>LOCAL CONTROL / 0.1</small>
      </div>
    </aside>
  );
}

function Waveform({ level, phase }: { level: number; phase: VoicePhase }) {
  const bars = useMemo(
    () => Array.from({ length: 48 }, (_, index) => {
      const wave = 0.18 + Math.abs(Math.sin(index * 0.71)) * 0.5;
      const speech = phase === "speech" ? 0.22 : 0.04;
      return Math.max(0.08, Math.min(1, wave * (level * 2.8 + speech)));
    }),
    [level, phase],
  );
  return (
    <div className="waveform" aria-label="Microphone level">
      {bars.map((height, index) => (
        <i key={index} style={{ height: `${Math.round(height * 100)}%` }} />
      ))}
    </div>
  );
}

function SessionMetrics({ snapshot, elapsed }: { snapshot: VoiceSnapshot; elapsed: number }) {
  const metrics = [
    ["SESSION", snapshot.sessionStartedAt ? formatClock(elapsed) : "—"],
    ["VAD CLOSE", `${snapshot.settings.silenceDurationMs} MS`],
    ["DELIVERY", snapshot.deliveryMode.toUpperCase()],
    ["UTTERANCES", snapshot.utteranceCount.toString().padStart(2, "0")],
    ["TARGET", snapshot.activeTargetBundleId ?? (snapshot.settings.outputMode === "codex" ? "CODEX" : "SCRATCH")],
    ["ROLLOVERS", snapshot.reconnectCount.toString().padStart(2, "0")],
  ];
  return (
    <div className="metrics-grid">
      {metrics.map(([label, value]) => (
        <div key={label}>
          <span>{label}</span>
          <strong>{value}</strong>
        </div>
      ))}
    </div>
  );
}

function LiveView({
  snapshot,
  setSnapshot,
  microphone,
  capture,
}: {
  snapshot: VoiceSnapshot;
  setSnapshot: (value: VoiceSnapshot) => void;
  microphone: MicrophoneBridge;
  capture: CaptureState;
}) {
  const [elapsed, setElapsed] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const phase = phaseCopy[snapshot.phase];

  useEffect(() => {
    const timer = window.setInterval(() => {
      setElapsed(snapshot.sessionStartedAt ? Date.now() - snapshot.sessionStartedAt : 0);
    }, 500);
    return () => window.clearInterval(timer);
  }, [snapshot.sessionStartedAt]);

  async function toggleListening() {
    setNotice(null);
    try {
      const action = capture.phase === "idle" || capture.phase === "error"
        ? "start"
        : "stop";
      await getVoiceApi().requestCapture(action);
    } catch (error) {
      setNotice(formatError(error));
    }
  }

  async function changeOutput(outputMode: "codex" | "scratch") {
    setSnapshot(await getVoiceApi().updateSettings({ outputMode }));
  }

  const captureEngaged =
    capture.phase === "starting" ||
    capture.phase === "active" ||
    capture.phase === "stopping";
  const listenLabel = capture.phase === "starting"
    ? "CANCEL START"
    : capture.phase === "active"
      ? "STOP LISTENING"
      : capture.phase === "stopping"
        ? capture.error ? "RECOVERING…" : "STOPPING…"
        : "START LISTENING";
  const targetBundleId = capture.targetBundleId ?? snapshot.activeTargetBundleId;
  const targetDisplayName = targetBundleId === "com.openai.codex"
    ? "Codex"
    : capture.targetDisplayName ?? targetBundleId ?? "Frontmost editor";
  const targetInitial = Array.from(targetDisplayName)[0]?.toUpperCase() ?? "•";

  return (
    <section className="view live-view">
      <header className="topline">
        <div>
          <span className="eyebrow">SYSTEM-WIDE PUSH TO TALK · CODEX TRANSCRIPTION / MACOS</span>
          <h1>VOICE / CONTROL</h1>
        </div>
        <div className="status-row">
          <StatusStamp good={snapshot.auth === "ready"}>AUTH {snapshot.auth}</StatusStamp>
          <StatusStamp good={snapshot.accessibility === "trusted"}>AX {snapshot.accessibility}</StatusStamp>
          <StatusStamp good={snapshot.fnMonitorAvailable}>FN {snapshot.fnMonitorAvailable ? "ARMED" : "OFFLINE"}</StatusStamp>
          <StatusStamp good={isElectronRuntime()}>LOCAL HOST</StatusStamp>
        </div>
      </header>

      <div className="live-grid">
        <article className="hero-ticket">
          <div className="ticket-index">
            <span>LIVE INPUT / 001</span>
            <span>{snapshot.postProcessing
              ? "CONTEXT CORRECTION · LUNA MAX"
              : snapshot.fnMonitorAvailable
                ? `CAPTURE ${capture.phase.toUpperCase()} · TAP FN / HOLD`
                : phase.kicker}</span>
          </div>
          <div className="hero-copy" aria-live="polite">
            {phase.lines.map((line) => <span key={line}>{line}</span>)}
          </div>
          <Waveform level={microphone.level} phase={snapshot.phase} />
          <div className="hero-controls">
            <button
              className={`listen-button ${captureEngaged ? "is-stop" : ""}`}
              onClick={() => void toggleListening()}
              disabled={capture.phase === "stopping"}
            >
              <span>{listenLabel}</span>
              <b>{captureEngaged ? "■" : "●"}</b>
            </button>
            <div className="output-switch" aria-label="Manual session output target">
              <button
                className={snapshot.settings.outputMode === "codex" ? "active" : ""}
                onClick={() => void changeOutput("codex")}
              >CODEX</button>
              <button
                className={snapshot.settings.outputMode === "scratch" ? "active" : ""}
                onClick={() => void changeOutput("scratch")}
              >SCRATCH</button>
            </div>
          </div>
          {(notice || capture.error || microphone.error || snapshot.error) && (
            <div className="error-ribbon">{notice || capture.error || microphone.error || snapshot.error}</div>
          )}
          <SessionMetrics snapshot={snapshot} elapsed={elapsed} />
        </article>

        <aside className="live-sidebar">
          <section className="paper-panel target-panel">
            <div className="section-label"><span>PUSH TARGET</span><b>01</b></div>
            <h2>FN-DOWN<br />APP.</h2>
            <div className="target-identity">
              {capture.targetIconDataUrl ? (
                <img className="target-app-icon" src={capture.targetIconDataUrl} alt="" />
              ) : (
                <span className="target-app-icon target-app-icon-fallback" aria-hidden="true">
                  {targetInitial}
                </span>
              )}
              <div>
                <strong>{targetDisplayName}</strong>
                <span>{targetBundleId ?? "FRONTMOST EDITOR"}</span>
              </div>
            </div>
            <p>{capture.targetContextId ? "AX TARGET PINNED / BACKGROUND" : "FOREGROUND FALLBACK"}</p>
          </section>
          <section className="dark-panel command-panel">
            <div className="section-label"><span>ARMED COMMAND</span><b>02</b></div>
            <h3>“{snapshot.settings.commands[0]?.phrases[0] ?? "—"}”</h3>
            <p>PRESS RETURN / CONSUME PHRASE</p>
            <i className={snapshot.settings.commands[0]?.enabled ? "armed" : ""} />
          </section>
        </aside>
      </div>

      <section className="ledger">
        <div className="section-heading">
          <div><span>03 / TRANSCRIPT LEDGER</span><h2>LIVE UTTERANCES</h2></div>
          <span>IN MEMORY / {snapshot.transcripts.length.toString().padStart(2, "0")}</span>
        </div>
        {snapshot.transcripts.length === 0 ? (
          <div className="empty-ledger"><span>NO TRANSCRIPT EVENTS</span><small>— WAITING FOR MANUAL START</small></div>
        ) : (
          <div className="ledger-rows">
            {snapshot.transcripts.map((entry, index) => (
              <div className="ledger-row" key={entry.id}>
                <b>{String(index + 1).padStart(2, "0")}</b>
                <p>{entry.text || `[${entry.commandId}]`}</p>
                <span>{entry.stage.toUpperCase()} / {entry.route.toUpperCase()}</span>
                <time>{new Date(entry.createdAt).toLocaleTimeString("ko-KR", { hour12: false })}</time>
              </div>
            ))}
          </div>
        )}
      </section>
    </section>
  );
}

function CommandsView({ snapshot, setSnapshot }: { snapshot: VoiceSnapshot; setSnapshot: (value: VoiceSnapshot) => void }) {
  const command = snapshot.settings.commands[0];
  const [phraseText, setPhraseText] = useState(command?.phrases.join(" / ") ?? "");
  useEffect(() => setPhraseText(command?.phrases.join(" / ") ?? ""), [command]);
  if (!command) return null;

  async function save(patch: Partial<CommandDefinition> = {}) {
    const phrases = phraseText.split("/").map((item) => item.trim()).filter(Boolean);
    const next = { ...command, ...patch, phrases: phrases.length > 0 ? phrases : command.phrases };
    setSnapshot(await getVoiceApi().updateCommand(next));
  }

  return (
    <section className="view">
      <header className="topline">
        <div><span className="eyebrow">EXACT MATCHING · STABLE SEGMENT OR FINAL</span><h1>COMMAND / ROUTER</h1></div>
        <StatusStamp good={command.enabled}>{command.enabled ? "ARMED" : "DISABLED"}</StatusStamp>
      </header>
      <div className="command-sheet">
        <div className="command-number">01</div>
        <div className="command-title">
          <span>COMMAND ID / {command.id}</span>
          <h2>{command.label}</h2>
        </div>
        <button className={`square-toggle ${command.enabled ? "active" : ""}`} onClick={() => void save({ enabled: !command.enabled })}>
          {command.enabled ? "ON" : "OFF"}
        </button>
        <label className="field phrase-field">
          <span>EXACT PHRASES / SEPARATE WITH “/”</span>
          <input value={phraseText} onChange={(event) => setPhraseText(event.target.value)} />
        </label>
        <div className="command-specs">
          <div><span>ACTION</span><strong>RETURN</strong></div>
          <div><span>TARGET</span><strong>FN-DOWN APP</strong></div>
          <div><span>COOLDOWN</span><strong>{command.cooldownMs} MS</strong></div>
          <div><span>TRANSCRIPT</span><strong>CONSUMED</strong></div>
        </div>
        <button className="save-button" onClick={() => void save()}>SAVE COMMAND <b>↗</b></button>
      </div>
      <section className="routing-rule">
        <span>SAFETY RULE / 001</span>
        <p>ONLY AN EXACT UNDELIVERED SEGMENT FIRES.<br />LONGER TEXT NEVER NEAR-MATCHES.</p>
      </section>
      <section className="ledger command-log">
        <div className="section-heading"><div><span>02 / ACTION LEDGER</span><h2>COMMAND IDS ONLY</h2></div></div>
        {snapshot.commandLog.length === 0 ? <div className="empty-ledger"><span>NO COMMANDS FIRED</span></div> : snapshot.commandLog.map((entry) => (
          <div className="ledger-row" key={entry.id}><b>↳</b><p>{entry.commandId}</p><span>{entry.status}</span><time>{new Date(entry.createdAt).toLocaleTimeString("ko-KR", { hour12: false })}</time></div>
        ))}
      </section>
    </section>
  );
}

function SystemView({ snapshot, setSnapshot }: { snapshot: VoiceSnapshot; setSnapshot: (value: VoiceSnapshot) => void }) {
  const [notice, setNotice] = useState<string | null>(null);
  async function requestAccessibility() {
    setNotice("SYSTEM SETTINGS REQUESTED — RETURN HERE AND PRESS REFRESH.");
    setSnapshot(await getVoiceApi().requestAccessibility());
  }
  async function refreshAccessibility() {
    setSnapshot(await getVoiceApi().refreshAccessibility());
    setNotice(null);
  }
  async function updateSilence(value: number) {
    setSnapshot(await getVoiceApi().updateSettings({ silenceDurationMs: value }));
  }

  return (
    <section className="view">
      <header className="topline">
        <div><span className="eyebrow">LOCAL BOUNDARY · NO STORED CREDENTIALS</span><h1>SYSTEM / CONTROL</h1></div>
        <StatusStamp good={snapshot.auth === "ready"}>PROTOCOL 001</StatusStamp>
      </header>
      <div className="system-grid">
        <section className="system-block paper-panel">
          <div className="section-label"><span>AUTH BROKER</span><b>01</b></div>
          <h2>{snapshot.auth.toUpperCase()}</h2>
          <dl>
            <div><dt>SOURCE</dt><dd>CODEX APP-SERVER</dd></div>
            <div><dt>STORAGE</dt><dd>MEMORY ONLY</dd></div>
            <div><dt>ENDPOINT</dt><dd>DICTATION / STREAM</dd></div>
          </dl>
        </section>
        <section className="system-block paper-panel">
          <div className="section-label"><span>ACCESSIBILITY</span><b>02</b></div>
          <h2>{snapshot.accessibility.toUpperCase()}</h2>
          <dl>
            <div><dt>HELPER</dt><dd>{snapshot.helperVersion ?? "NOT FOUND"}</dd></div>
            <div><dt>FN MONITOR</dt><dd>{snapshot.fnMonitorAvailable ? "ARMED" : "OFFLINE"}</dd></div>
            <div><dt>SCOPE</dt><dd>TEXT + ALLOWLISTED KEYS</dd></div>
            <div><dt>INPUT MONITOR</dt><dd>NOT REQUIRED</dd></div>
          </dl>
          <div className="button-pair">
            <button onClick={() => void requestAccessibility()}>REQUEST ACCESS</button>
            <button onClick={() => void refreshAccessibility()}>REFRESH</button>
          </div>
          <button
            className="rerun-onboarding"
            onClick={() => void getVoiceApi().updateSettings({ onboardingComplete: false, onboardingStep: 0 }).then(setSnapshot)}
          >RUN ONBOARDING AGAIN</button>
          {notice && <p className="system-notice">{notice}</p>}
        </section>
        <section className="system-block dark-panel full-width">
          <div className="section-label"><span>TRANSCRIPTION</span><b>03</b></div>
          <div className="provider-row">
            <button
              className={snapshot.settings.provider === "codex-stream" ? "active" : ""}
              onClick={() => void getVoiceApi().updateSettings({ provider: "codex-stream" }).then(setSnapshot)}
            >
              <span>01</span><strong>CODEX STREAM</strong><small>READY / SEGMENT STREAM</small>
            </button>
            <button className="unavailable" disabled>
              <span>02</span><strong>LOCAL WHISPER</strong><small>RUNTIME REQUIRED / NEXT</small>
            </button>
          </div>
          <label className="silence-control">
            <span>UTTERANCE CLOSE</span>
            <input
              type="range"
              min="300"
              max="2000"
              step="100"
              value={snapshot.settings.silenceDurationMs}
              onChange={(event) => void updateSilence(Number(event.target.value))}
            />
            <b>{snapshot.settings.silenceDurationMs} MS</b>
          </label>
          <button
            className={`login-toggle ${snapshot.settings.postEditEnabled ? "active" : ""}`}
            onClick={() => void getVoiceApi().updateSettings({
              postEditEnabled: !snapshot.settings.postEditEnabled,
            }).then(setSnapshot)}
          >
            <span>LIVE REFINE</span>
            <strong>UTTERANCE CORRECTION</strong>
            <small>{snapshot.settings.postEditEnabled ? "ON / LUNA MEDIUM / 4S RAW FALLBACK" : "OFF / DIRECT SEGMENTS"}</small>
          </button>
          <button
            className={`login-toggle ${snapshot.settings.launchAtLogin ? "active" : ""}`}
            onClick={() => void getVoiceApi().updateSettings({ launchAtLogin: !snapshot.settings.launchAtLogin }).then(setSnapshot)}
          >
            <span>STARTUP</span>
            <strong>LAUNCH AT LOGIN</strong>
            <small>{snapshot.settings.launchAtLogin ? "ON / STARTS MUTED" : "OFF"}</small>
          </button>
        </section>
      </div>
    </section>
  );
}

export default function App() {
  const [screen, setScreen] = useState<Screen>("live");
  const [snapshot, setSnapshot] = useVoiceSnapshot();
  const capture = useCaptureState();
  const microphone = useMicrophoneBridge();
  useCaptureExecutor(capture, microphone);

  if (!snapshot.settings.onboardingComplete) {
    return <Onboarding snapshot={snapshot} setSnapshot={setSnapshot} />;
  }
  return (
    <main className="app-shell">
      <Rail active={screen} setActive={setScreen} phase={snapshot.phase} />
      <div className="content">
        {screen === "live" && (
          <LiveView
            snapshot={snapshot}
            setSnapshot={setSnapshot}
            microphone={microphone}
            capture={capture}
          />
        )}
        {screen === "commands" && <CommandsView snapshot={snapshot} setSnapshot={setSnapshot} />}
        {screen === "system" && <SystemView snapshot={snapshot} setSnapshot={setSnapshot} />}
      </div>
    </main>
  );
}
