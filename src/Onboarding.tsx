import { useState } from "react";
import type { VoiceSnapshot } from "@shared/contracts";
import { formatError, getVoiceApi } from "./api";

interface OnboardingProps {
  snapshot: VoiceSnapshot;
  setSnapshot(snapshot: VoiceSnapshot): void;
}

const steps = ["WELCOME", "MICROPHONE", "ACCESSIBILITY", "CODEX", "READY"];

export function Onboarding({ snapshot, setSnapshot }: OnboardingProps) {
  const step = snapshot.settings.onboardingStep;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<VoiceSnapshot>) {
    setBusy(true);
    setError(null);
    try {
      setSnapshot(await action());
    } catch (cause) {
      setError(formatError(cause));
    } finally {
      setBusy(false);
    }
  }

  async function finish() {
    await run(() => getVoiceApi().updateSettings({ onboardingComplete: true }));
  }

  async function goTo(nextStep: number) {
    await run(() => getVoiceApi().updateSettings({ onboardingStep: nextStep }));
  }

  const permissionReady = snapshot.microphonePermission === "granted";
  const accessibilityReady = snapshot.accessibility === "trusted" && snapshot.fnMonitorAvailable;
  const codexReady = snapshot.auth === "ready";

  return (
    <main className="onboarding-shell">
      <aside className="onboarding-rail">
        <div className="onboarding-brand">
          <span>V/C</span>
          <b>CODEX<br />VOICE CONTROL</b>
        </div>
        <div className="onboarding-index">
          <span>FIRST RUN / SETUP</span>
          <strong>{String(step + 1).padStart(2, "0")} / 05</strong>
        </div>
        <ol>
          {steps.map((label, index) => (
            <li key={label} className={index === step ? "active" : index < step ? "done" : ""}>
              <span>0{index + 1}</span>
              <b>{label}</b>
            </li>
          ))}
        </ol>
        <div className="onboarding-safety">
          <span>DEFAULT STATE</span>
          <b>MICROPHONE / OFF</b>
          <small>NO AUDIO PLAYBACK</small>
        </div>
      </aside>

      <section className="onboarding-stage">
        <header>
          <span>LOCAL SETUP · USER-CONTROLLED PERMISSIONS</span>
          <button
            onClick={() => void finish()}
            disabled={busy || (step === 2 && !accessibilityReady)}
          >{step === 2 && !accessibilityReady ? "ACCESS REQUIRED" : "DO THIS LATER"}</button>
        </header>

        {step === 0 && (
          <div className="onboarding-page welcome-page">
            <span className="onboarding-kicker">VOICE INPUT / WITHOUT THE BUTTON</span>
            <h1>SPEAK.<br /><em>PAUSE.</em><br />KEEP GOING.</h1>
            <p>CODEX 전사 스트림, 정확 일치 음성 명령, macOS 텍스트 입력을 한 로컬 앱에서 설정합니다.</p>
            <button className="onboarding-primary" onClick={() => void goTo(1)}>
              BEGIN SETUP <b>↗</b>
            </button>
          </div>
        )}

        {step === 1 && (
          <div className="onboarding-page permission-page">
            <span className="onboarding-kicker">01 / AUDIO INPUT</span>
            <h1>MIC /<br />ACCESS.</h1>
            <div className={`permission-card ${permissionReady ? "ready" : ""}`}>
              <span>MACOS PERMISSION</span>
              <strong>{snapshot.microphonePermission.toUpperCase()}</strong>
              <p>이 단계는 권한만 요청합니다. 녹음·전송·재생은 시작하지 않습니다.</p>
            </div>
            <div className="onboarding-actions">
              <button
                className="onboarding-primary"
                disabled={busy || permissionReady}
                onClick={() => void run(() => getVoiceApi().requestMicrophonePermission())}
              >{permissionReady ? "MICROPHONE READY" : "REQUEST MICROPHONE"}</button>
              <button className="onboarding-secondary" onClick={() => void goTo(2)}>CONTINUE</button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="onboarding-page permission-page">
            <span className="onboarding-kicker">02 / TEXT DELIVERY</span>
            <h1>TYPE /<br />ACCESS.</h1>
            <div className={`permission-card ${accessibilityReady ? "ready" : ""}`}>
              <span>CODEX VOICE CONTROL</span>
              <strong>{snapshot.accessibility.toUpperCase()}</strong>
              <p>시스템 설정의 손쉬운 사용에는 “Codex Voice Control” 하나만 표시됩니다. 이 도우미 하나가 전역 fn 키를 감지하고, fn을 누른 순간 앞에 있던 앱의 선택된 입력창에만 텍스트와 Return을 보냅니다.</p>
            </div>
            <div className="onboarding-action-grid">
              <button
                className="onboarding-primary"
                disabled={busy || accessibilityReady}
                onClick={() => void run(() => getVoiceApi().requestAccessibility())}
              >REQUEST ACCESS</button>
              <button
                className="onboarding-secondary"
                onClick={() => void getVoiceApi().openAccessibilitySettings()}
              >OPEN SYSTEM SETTINGS</button>
              <button
                className="onboarding-secondary"
                disabled={busy}
                onClick={() => void run(() => getVoiceApi().refreshAccessibility())}
              >REFRESH STATUS</button>
              <button
                className="onboarding-secondary"
                disabled={busy || !accessibilityReady}
                onClick={() => void goTo(3)}
              >CONTINUE</button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="onboarding-page permission-page">
            <span className="onboarding-kicker">03 / TRANSCRIPTION SESSION</span>
            <h1>CODEX /<br />LINK.</h1>
            <div className={`permission-card ${codexReady ? "ready" : ""}`}>
              <span>APP-SERVER AUTH</span>
              <strong>{snapshot.auth.toUpperCase()}</strong>
              <p>기존 Codex 로그인을 확인합니다. 토큰은 메모리에만 있고 화면·설정·로그에 저장하지 않습니다.</p>
            </div>
            <div className="onboarding-actions">
              <button
                className="onboarding-primary"
                disabled={busy || codexReady}
                onClick={() => void run(() => getVoiceApi().checkCodexAuth())}
              >{codexReady ? "CODEX CONNECTED" : "CHECK CODEX SESSION"}</button>
              <button className="onboarding-secondary" onClick={() => void goTo(4)}>CONTINUE</button>
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="onboarding-page ready-page">
            <span className="onboarding-kicker">04 / SETUP SUMMARY</span>
            <h1>READY /<br /><em>WHEN</em> YOU ARE.</h1>
            <div className="setup-summary">
              <div><span>MICROPHONE</span><strong>{snapshot.microphonePermission.toUpperCase()}</strong></div>
              <div><span>ACCESSIBILITY</span><strong>{snapshot.accessibility.toUpperCase()}</strong></div>
              <div><span>FN MONITOR</span><strong>{snapshot.fnMonitorAvailable ? "ARMED" : "OFFLINE"}</strong></div>
              <div><span>CODEX SESSION</span><strong>{snapshot.auth.toUpperCase()}</strong></div>
              <div><span>TAP MODE</span><strong>CONTINUOUS</strong></div>
              <div><span>HOLD MODE</span><strong>PUSH TO TALK</strong></div>
            </div>
            <button className="onboarding-primary finish-button" disabled={busy} onClick={() => void finish()}>
              OPEN VOICE CONTROL <b>↗</b>
            </button>
          </div>
        )}

        {error && <div className="onboarding-error">{error}</div>}
      </section>
    </main>
  );
}
