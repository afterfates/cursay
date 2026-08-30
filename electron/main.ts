import path from "node:path";
import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
} from "electron";
import type {
  CaptureLifecycleEvent,
  CaptureRequest,
  CaptureState,
  CommandDefinition,
  DictationPrepareRequest,
  DictationTransportFailureCode,
  SettingsPatch,
  VoiceSnapshot,
  MicrophonePermissionState,
  PushToTalkEvent,
  TargetBindingEvent,
} from "../shared/contracts.js";
import { ActionBridge } from "./services/ActionBridge.js";
import { CodexAuthBroker } from "./services/CodexAuthBroker.js";
import { SettingsStore } from "./services/SettingsStore.js";
import { VoiceController } from "./services/VoiceController.js";
import { LoginLaunchAgent } from "./services/LoginLaunchAgent.js";
import { CaptureCoordinator } from "./services/CaptureCoordinator.js";
import {
  getTargetIconCacheKey,
  getTargetIconCandidates,
} from "./services/TargetIconResolver.js";

let mainWindow: BrowserWindow | null = null;
let pushToTalkOverlay: BrowserWindow | null = null;
let tray: Tray | null = null;
let controller: VoiceController | null = null;
let actionBridge: ActionBridge | null = null;
let loginLaunchAgent: LoginLaunchAgent | null = null;
let quitting = false;
const captureCoordinator = new CaptureCoordinator();
const captureTargetContexts = new Map<number, string>();
const targetIconCache = new Map<string, Promise<string | null>>();
let overlayHideTimer: NodeJS.Timeout | null = null;
let overlayMicrophoneLevel = 0;
const ESCAPE_ACCELERATOR = "Escape";

const OVERLAY_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
*{box-sizing:border-box}html,body{width:100%;height:100%;margin:0;overflow:hidden;background:transparent}
body{display:grid;place-items:center}.pill{position:relative;display:flex;align-items:center;justify-content:center;width:92px;height:34px;padding:0 8px;border:1px solid rgba(255,255,255,.32);border-radius:17px;background:rgba(0,0,0,.90);box-shadow:0 8px 24px rgba(0,0,0,.28);backdrop-filter:blur(18px);transform:translateZ(0);transition:width 210ms cubic-bezier(.2,.82,.2,1),border-color 180ms ease,background-color 180ms ease}
.target{position:absolute;top:50%;left:8px;display:flex;align-items:center;justify-content:center;width:18px;height:18px;opacity:0;transform:translate(-7px,-50%) scale(.72);transform-origin:center;transition:opacity 130ms ease,transform 210ms cubic-bezier(.2,.82,.2,1)}
.target img,.target-fallback{display:block;width:18px;height:18px;flex:0 0 18px;border-radius:4px}.target img{object-fit:contain;filter:drop-shadow(0 1px 2px rgba(0,0,0,.35))}.target-fallback{display:grid;place-items:center;background:rgba(255,255,255,.14);color:rgba(255,255,255,.85);font:700 9px/1 -apple-system,BlinkMacSystemFont,sans-serif}.target img[src]{display:block}.target img:not([src]){display:none}.target img[src]+.target-fallback{display:none}
.target-background .target,.target-rebinding .target,.target-invalid .target,.correcting .target,.post-timeout .target,.post-failed .target,.post-success .target{opacity:1;transform:translate(0,-50%) scale(1)}
.target-rebinding .target{animation:targetPulse .7s ease-in-out infinite}.target-invalid{width:154px;border-color:rgba(255,118,105,.58);background:rgba(24,6,5,.94)}
.status{max-width:0;overflow:hidden;white-space:nowrap;opacity:0;color:#ffaaa1;font:600 11px/1 -apple-system,BlinkMacSystemFont,sans-serif;letter-spacing:-.01em;transition:max-width 210ms cubic-bezier(.2,.82,.2,1),opacity 130ms ease,margin-left 210ms ease}.target-invalid .status{max-width:78px;opacity:1;margin-left:8px}.target-invalid .wave{width:0;opacity:0;overflow:hidden}
.wave{display:flex;width:38px;height:18px;flex:0 0 auto;align-items:center;justify-content:flex-start;gap:2px;opacity:1;transform:translateX(0);transition:width 210ms cubic-bezier(.2,.82,.2,1),opacity 130ms ease,transform 210ms cubic-bezier(.2,.82,.2,1)}.target-background .wave,.target-rebinding .wave{transform:translateX(9px)}.bar{width:2px;height:2px;flex:0 0 2px;border-radius:999px;background:rgba(255,255,255,.82);opacity:.58;transition:height 50ms linear,opacity 80ms linear,background-color 160ms ease}
.correcting,.post-timeout,.post-failed,.post-success{width:150px;justify-content:flex-start;padding-right:8px;padding-left:36px}.correcting{border-color:rgba(242,209,139,.54);background:rgba(20,16,7,.94)}.correcting .wave,.post-timeout .wave,.post-failed .wave,.post-success .wave{width:0;opacity:0;overflow:hidden}.correcting .status,.post-timeout .status,.post-failed .status,.post-success .status{max-width:106px;opacity:1;margin-left:0;font-size:8px;font-weight:700;letter-spacing:.08em}.correcting .status{color:#f2d18b}.post-timeout,.post-failed{border-color:rgba(255,118,105,.58);background:rgba(24,6,5,.94)}.post-timeout .status,.post-failed .status{color:#ffaaa1}.post-success{width:104px;border-color:rgba(157,226,176,.48);background:rgba(6,22,11,.94)}.post-success .status{color:#9de2b0}
.continuous .bar{background:#8fc7ff}.processing .bar{height:4px!important;background:#f2d18b;animation:process .75s ease-in-out infinite}.processing .bar:nth-child(2n){animation-delay:.12s}.processing .bar:nth-child(3n){animation-delay:.24s}.done .bar{height:4px!important;background:#9de2b0;animation:none}.error .bar{height:4px!important;background:#ff8f86;animation:none}
@keyframes process{0%,100%{opacity:.3;transform:translateY(0)}50%{opacity:1;transform:translateY(-2px)}}
@keyframes targetPulse{0%,100%{opacity:.58;transform:translate(0,-50%) scale(.88)}50%{opacity:1;transform:translate(0,-50%) scale(1)}}
</style></head><body><div id="pill" class="pill listening target-none" role="status" aria-label="listening"><div class="target" aria-hidden="true"><img id="target-icon" alt=""><span id="target-fallback" class="target-fallback">•</span></div><div class="wave" aria-hidden="true"><i class="bar"></i><i class="bar"></i><i class="bar"></i><i class="bar"></i><i class="bar"></i><i class="bar"></i><i class="bar"></i><i class="bar"></i><i class="bar"></i><i class="bar"></i></div><span id="status" class="status">연결 끊김</span></div>
<script>(function(){var pill=document.getElementById('pill');var icon=document.getElementById('target-icon');var fallback=document.getElementById('target-fallback');var status=document.getElementById('status');var bars=Array.from(document.querySelectorAll('.bar'));var history=new Array(bars.length).fill(0);var mode='listening';var binding='none';var noiseFloor=.015;var correctionStartedAt=0;var correctionTimer=0;var staticStatus='연결 끊김';function reset(){history.fill(0);bars.forEach(function(bar){bar.style.height='2px';bar.style.opacity='.58'})}function stopCorrectionClock(){if(correctionTimer)clearInterval(correctionTimer);correctionTimer=0;correctionStartedAt=0}function updateStatus(){if(mode==='correcting'&&correctionStartedAt>0){var elapsed=Math.max(0,Date.now()-correctionStartedAt)/1000;status.textContent='CORRECTING '+elapsed.toFixed(1)+'S'}else{status.textContent=staticStatus}}window.setOverlayState=function(value){var previous=mode;mode=value.mode;binding=value.binding||'none';pill.className='pill '+mode+' target-'+binding;var name=typeof value.displayName==='string'&&value.displayName?value.displayName:'대상 앱';var image=typeof value.iconDataUrl==='string'&&value.iconDataUrl.indexOf('data:image/png;base64,')===0?value.iconDataUrl:'';if(image)icon.setAttribute('src',image);else icon.removeAttribute('src');fallback.textContent=Array.from(name)[0]||'•';staticStatus=value.statusText||'연결 끊김';var startedAt=Number(value.startedAt)||0;if(mode==='correcting'&&startedAt>0){if(correctionStartedAt!==startedAt){stopCorrectionClock();correctionStartedAt=startedAt;correctionTimer=setInterval(updateStatus,100)}updateStatus()}else{stopCorrectionClock();updateStatus()}pill.setAttribute('aria-label',binding==='invalid'?name+' 연결 끊김':mode);var wasLive=previous==='listening'||previous==='continuous';var isLive=(mode==='listening'||mode==='continuous')&&binding!=='invalid';if(isLive&&!wasLive)reset();if(!isLive)bars.forEach(function(bar){bar.style.height='';bar.style.opacity=''})};window.setOverlayLevel=function(input){if((mode!=='listening'&&mode!=='continuous')||binding==='invalid')return;var value=Math.max(0,Math.min(1,Number(input)||0));var follow=value<=noiseFloor+.025?.08:.003;noiseFloor=noiseFloor*(1-follow)+value*follow;noiseFloor=Math.max(0,Math.min(.32,noiseFloor));var voice=Math.max(0,value-noiseFloor-.012)/Math.max(.01,1-noiseFloor);voice=Math.min(1,Math.pow(voice*1.9,.65));var prior=history[history.length-1];var shaped=voice>prior?prior*.22+voice*.78:prior*.7+voice*.3;history.shift();history.push(shaped);bars.forEach(function(bar,index){var sample=history[index];bar.style.height=(2+Math.round(16*sample))+'px';bar.style.opacity=String(.58+.42*sample)})};reset()})();</script></body></html>`;

function updateEscapeCancellationShortcut(snapshot: VoiceSnapshot): void {
  if (snapshot.postProcessing) {
    if (!globalShortcut.isRegistered(ESCAPE_ACCELERATOR)) {
      globalShortcut.register(ESCAPE_ACCELERATOR, () => {
        if (!controller?.getSnapshot().postProcessing) return;
        captureCoordinator.request("stop");
      });
    }
    return;
  }
  if (globalShortcut.isRegistered(ESCAPE_ACCELERATOR)) {
    globalShortcut.unregister(ESCAPE_ACCELERATOR);
  }
}

function getHelperAppPath(): string {
  const bundle = "Codex Voice Control.app";
  return app.isPackaged
    ? path.join(process.resourcesPath, "native", bundle)
    : path.join(app.getAppPath(), "native", "build", bundle);
}

function getPackagedAppPath(): string {
  return path.resolve(path.dirname(process.execPath), "../..");
}

function getMicrophonePermission(): MicrophonePermissionState {
  if (process.platform !== "darwin") return "unknown";
  const state = systemPreferences.getMediaAccessStatus("microphone");
  return state === "not-determined" || state === "denied" || state === "restricted" || state === "granted"
    ? state
    : "unknown";
}

function broadcast(snapshot: VoiceSnapshot): void {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send("voice:event", { type: "snapshot", snapshot });
  }
  if (snapshot.phase === "error") {
    captureCoordinator.fail(snapshot.error ?? "Voice capture failed.");
  }
  updateEscapeCancellationShortcut(snapshot);
  const capture = captureCoordinator.getState();
  if (
    snapshot.postProcessingState !== "idle" &&
    (capture.phase === "starting" || capture.phase === "active") &&
    capture.targetBinding !== "invalid"
  ) {
    if (snapshot.postProcessingState === "cancelled") {
      clearOverlayHideTimer();
      pushToTalkOverlay?.hide();
      updateTray(snapshot, capture);
      return;
    }
    const presentation = snapshot.postProcessingState === "correcting"
      ? { mode: "correcting" as const, statusText: "CORRECTING" }
      : snapshot.postProcessingState === "timed-out"
        ? { mode: "post-timeout" as const, statusText: "RAW / TIMEOUT" }
        : snapshot.postProcessingState === "failed"
          ? { mode: "post-failed" as const, statusText: "RAW / FAILED" }
          : { mode: "post-success" as const, statusText: "REFINED" };
    clearOverlayHideTimer();
    renderPushToTalkOverlay({
      mode: presentation.mode,
      binding: capture.targetBinding,
      displayName: capture.targetDisplayName,
      iconDataUrl: capture.targetIconDataUrl,
      statusText: presentation.statusText,
      startedAt: snapshot.postProcessingStartedAt,
    }, capture);
  } else {
    updateCaptureOverlay(capture);
  }
  updateTray(snapshot, capture);
}

function createPushToTalkOverlay(): void {
  pushToTalkOverlay = new BrowserWindow({
    width: 214,
    height: 50,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    focusable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    type: "panel",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  pushToTalkOverlay.setIgnoreMouseEvents(true);
  pushToTalkOverlay.setAlwaysOnTop(true, "status");
  pushToTalkOverlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  void pushToTalkOverlay.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent(OVERLAY_HTML)}`,
  ).then(() => updateCaptureOverlay(captureCoordinator.getState()));
}

function positionPushToTalkOverlay(): void {
  if (!pushToTalkOverlay) return;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const [width, height] = pushToTalkOverlay.getSize();
  const x = Math.round(display.workArea.x + (display.workArea.width - width) / 2);
  const y = Math.round(display.workArea.y + 10);
  pushToTalkOverlay.setPosition(x, y, false);
}

function renderPushToTalkOverlay(value: {
  mode: "listening" | "continuous" | "correcting" | "post-timeout" | "post-failed" | "post-success" | "processing" | "done" | "error";
  binding: CaptureState["targetBinding"];
  displayName: string | null;
  iconDataUrl: string | null;
  statusText: string | null;
  startedAt?: number | null;
}, expected: CaptureState): void {
  const overlay = pushToTalkOverlay;
  if (!overlay || overlay.isDestroyed()) return;
  const render = () => {
    if (overlay.isDestroyed()) return;
    const current = captureCoordinator.getState();
    if (
      current.sessionId !== expected.sessionId ||
      current.revision !== expected.revision ||
      current.phase === "idle"
    ) {
      return;
    }
    positionPushToTalkOverlay();
    void overlay.webContents.executeJavaScript(
      `window.setOverlayState(${JSON.stringify(value)})`,
      true,
    );
    overlay.showInactive();
  };
  if (overlay.webContents.isLoadingMainFrame()) {
    overlay.webContents.once("did-finish-load", render);
  } else {
    render();
  }
}

function updatePushToTalkOverlayLevel(value: number): void {
  const capture = captureCoordinator.getState();
  if (capture.phase !== "starting" && capture.phase !== "active") return;
  overlayMicrophoneLevel = Math.max(0, Math.min(1, value));
  const overlay = pushToTalkOverlay;
  if (
    !overlay ||
    overlay.isDestroyed() ||
    !overlay.isVisible() ||
    overlay.webContents.isLoadingMainFrame()
  ) {
    return;
  }
  void overlay.webContents.executeJavaScript(
    `window.setOverlayLevel(${overlayMicrophoneLevel})`,
    true,
  );
}

function clearOverlayHideTimer(): void {
  if (overlayHideTimer) clearTimeout(overlayHideTimer);
  overlayHideTimer = null;
}

function hidePushToTalkOverlayAfter(milliseconds: number, expected: CaptureState): void {
  clearOverlayHideTimer();
  overlayHideTimer = setTimeout(() => {
    const current = captureCoordinator.getState();
    if (
      current.sessionId !== expected.sessionId ||
      current.revision !== expected.revision ||
      current.phase !== expected.phase
    ) {
      overlayHideTimer = null;
      return;
    }
    pushToTalkOverlay?.hide();
    overlayHideTimer = null;
  }, milliseconds);
}

function handlePushToTalk(event: PushToTalkEvent): void {
  if (!controller?.getSnapshot().settings.onboardingComplete) return;
  const state = captureCoordinator.handlePushToTalk(event);
  if (
    event.state === "down" &&
    event.targetContextId &&
    event.targetBundlePath &&
    state.targetContextId === event.targetContextId
  ) {
    void loadTargetIcon(
      event.targetBundlePath,
      event.targetContextId,
      event.targetBundleId,
    );
  }
}

async function resolveTargetIcon(
  bundlePath: string,
  bundleId: string | null,
): Promise<string | null> {
  for (const candidate of getTargetIconCandidates(bundlePath, bundleId)) {
    const customIcon = nativeImage.createFromPath(candidate);
    if (!customIcon.isEmpty()) {
      return customIcon.resize({ width: 64, height: 64, quality: "best" }).toDataURL();
    }
  }

  const appIcon = await app.getFileIcon(bundlePath, { size: "normal" });
  if (appIcon.isEmpty()) return null;
  return appIcon.resize({ width: 64, height: 64, quality: "best" }).toDataURL();
}

async function loadTargetIcon(
  bundlePath: string,
  targetContextId: string,
  bundleId: string | null,
): Promise<void> {
  const cacheKey = getTargetIconCacheKey(bundlePath, bundleId);
  let pending = targetIconCache.get(cacheKey);
  if (!pending) {
    if (targetIconCache.size >= 64) {
      const oldest = targetIconCache.keys().next().value;
      if (typeof oldest === "string") targetIconCache.delete(oldest);
    }
    pending = resolveTargetIcon(bundlePath, bundleId).catch(() => null);
    targetIconCache.set(cacheKey, pending);
  }
  const dataUrl = await pending;
  if (dataUrl) captureCoordinator.setTargetIcon(targetContextId, dataUrl);
}

function handleTargetBinding(event: TargetBindingEvent): void {
  const before = captureCoordinator.getState();
  if (before.targetContextId !== event.targetContextId) return;
  const next = captureCoordinator.acceptTargetBinding(event);
  if (
    event.binding === "invalid" &&
    (next.phase === "starting" || next.phase === "active")
  ) {
    const target = next.targetDisplayName ?? next.targetBundleId ?? "입력 대상";
    const detail = event.reason === "process-terminated"
      ? `${target} 앱이 종료되어 연결이 끊겼습니다.`
      : `${target} 입력창과의 연결이 끊겼습니다.`;
    captureCoordinator.fail(detail);
  }
}

function updateCaptureOverlay(state: CaptureState): void {
  clearOverlayHideTimer();
  if (state.phase === "idle") {
    overlayMicrophoneLevel = 0;
    pushToTalkOverlay?.hide();
    return;
  }

  if (state.phase === "starting" || state.phase === "active") {
    renderPushToTalkOverlay({
      mode: state.mode === "fn-continuous" ? "continuous" : "listening",
      binding: state.targetBinding,
      displayName: state.targetDisplayName,
      iconDataUrl: state.targetIconDataUrl,
      statusText: state.targetBinding === "invalid" ? "연결 끊김" : null,
    }, state);
    return;
  }

  overlayMicrophoneLevel = 0;
  if (state.phase === "stopping") {
    pushToTalkOverlay?.hide();
    return;
  }

  renderPushToTalkOverlay({
    mode: "error",
    binding: state.targetBinding,
    displayName: state.targetDisplayName,
    iconDataUrl: state.targetIconDataUrl,
    statusText: "연결 끊김",
  }, state);
  hidePushToTalkOverlayAfter(3_500, state);
}

function broadcastCaptureState(state: CaptureState): void {
  if (state.phase === "stopping") {
    controller?.cancelPendingAction("Voice capture was stopped.");
  }
  if (state.targetContextId) {
    captureTargetContexts.set(state.sessionId, state.targetContextId);
  }
  mainWindow?.webContents.send("voice:event", { type: "capture-state", state });
  updateCaptureOverlay(state);
  if (controller) updateTray(controller.getSnapshot(), state);
}

async function releaseCaptureTarget(sessionId: number): Promise<void> {
  const targetContextId = captureTargetContexts.get(sessionId);
  if (!targetContextId) return;
  captureTargetContexts.delete(sessionId);
  try {
    await actionBridge?.releaseTarget(targetContextId);
  } catch {
    // The helper is either already gone or will discard the context on disconnect.
  }
}

async function acceptCaptureLifecycle(value: CaptureLifecycleEvent): Promise<void> {
  const current = captureCoordinator.getState();
  if (
    value.status === "stopped" ||
    (value.status === "error" &&
      value.sessionId === current.sessionId &&
      current.phase === "stopping")
  ) {
    await releaseCaptureTarget(value.sessionId);
  }
  captureCoordinator.acceptLifecycle(value);
}

function updateTray(snapshot: VoiceSnapshot, capture: CaptureState): void {
  if (!tray) return;
  const title =
    capture.phase === "active" && snapshot.phase === "speech"
      ? "VOICE •"
      : capture.phase === "starting" || capture.phase === "active" || capture.phase === "stopping"
        ? "VOICE"
        : "V";
  tray.setTitle(title);
  tray.setToolTip(`Codex Voice Control — ${capture.phase}`);
}

function showWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

async function createWindow(showOnReady: boolean): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 980,
    minHeight: 680,
    backgroundColor: "#080907",
    title: "Codex Voice Control",
    show: false,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 18, y: 17 },
    webPreferences: {
      preload: path.join(app.getAppPath(), "dist-electron", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  mainWindow.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  const developmentUrl = process.env.VITE_DEV_SERVER_URL;
  if (developmentUrl) await mainWindow.loadURL(developmentUrl);
  else await mainWindow.loadFile(path.join(app.getAppPath(), "dist", "index.html"));
  if (showOnReady) mainWindow.show();
}

function createTray(): void {
  const icon = nativeImage.createFromNamedImage("NSStatusAvailable");
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open Voice Control", click: showWindow },
      {
        label: "Stop Listening",
        click: () => captureCoordinator.request("stop"),
      },
      { type: "separator" },
      {
        label: "Quit",
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
  tray.on("click", showWindow);
}

function registerIpc(): void {
  ipcMain.handle("voice:get-snapshot", () => controller?.getSnapshot());
  ipcMain.handle("voice:get-capture-state", () => captureCoordinator.getState());
  ipcMain.handle("voice:request-capture", (event, action: CaptureRequest) => {
    assertMainRenderer(event);
    if (action !== "start" && action !== "stop") {
      throw new Error("Invalid capture request.");
    }
    if (action === "start" && !controller?.getSnapshot().settings.onboardingComplete) {
      throw new Error("Complete onboarding before starting voice capture.");
    }
    return captureCoordinator.request(action);
  });
  ipcMain.on("voice:capture-lifecycle", (event, value: CaptureLifecycleEvent) => {
    assertMainRenderer(event);
    const statuses: CaptureLifecycleEvent["status"][] = [
      "starting",
      "active",
      "stopping",
      "stopped",
      "error",
    ];
    if (
      !value ||
      !Number.isSafeInteger(value.sessionId) ||
      value.sessionId <= 0 ||
      !statuses.includes(value.status) ||
      (value.error !== undefined && typeof value.error !== "string")
    ) {
      return;
    }
    void acceptCaptureLifecycle(value);
  });
  ipcMain.handle("voice:prepare-dictation", async (event, request: DictationPrepareRequest) => {
    assertMainRenderer(event);
    if (!controller) throw new Error("Voice Control is not ready.");
    if (
      !request ||
      typeof request.sampleRate !== "number" ||
      typeof request.forceRefresh !== "boolean" ||
      typeof request.rollover !== "boolean" ||
      (request.targetBundleId !== undefined && typeof request.targetBundleId !== "string") ||
      (request.targetContextId !== undefined &&
        (typeof request.targetContextId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
            request.targetContextId,
          )))
    ) {
      throw new Error("Invalid dictation preparation request.");
    }
    return controller.prepareDictation(request);
  });
  ipcMain.handle("voice:dictation-started", (event) => {
    assertMainRenderer(event);
    return controller?.markDictationStarted();
  });
  ipcMain.on("voice:dictation-event", (event, value: unknown) => {
    assertMainRenderer(event);
    void controller?.acceptDictationEvent(value);
  });
  ipcMain.on("voice:microphone-level", (event, value: unknown) => {
    assertMainRenderer(event);
    if (typeof value !== "number" || !Number.isFinite(value)) return;
    updatePushToTalkOverlayLevel(value);
  });
  ipcMain.handle("voice:dictation-failed", (event, code: DictationTransportFailureCode) => {
    assertMainRenderer(event);
    const allowed: DictationTransportFailureCode[] = [
      "connection-failed",
      "connection-closed",
      "session-timeout",
      "protocol-error",
    ];
    if (!allowed.includes(code)) throw new Error("Invalid dictation failure code.");
    return controller?.reportTransportFailure(code);
  });
  ipcMain.handle("voice:stop", (event) => {
    assertMainRenderer(event);
    return controller?.stop();
  });
  ipcMain.handle("voice:update-settings", async (_event, patch: SettingsPatch) => {
    if (typeof patch.launchAtLogin === "boolean") {
      if (!app.isPackaged || !loginLaunchAgent) {
        throw new Error("Launch at login is available only in the packaged app.");
      }
      await loginLaunchAgent.setEnabled(patch.launchAtLogin, getPackagedAppPath());
    }
    return controller?.updateSettings(patch);
  });
  ipcMain.handle("voice:update-command", (_event, command: CommandDefinition) =>
    controller?.updateCommand(command),
  );
  ipcMain.handle("voice:request-accessibility", () => controller?.requestAccessibility());
  ipcMain.handle("voice:refresh-accessibility", () => controller?.refreshAccessibility());
  ipcMain.handle("voice:open-accessibility-settings", async () => {
    await shell.openExternal(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    );
  });
  ipcMain.handle("voice:request-microphone", async () => {
    if (!controller) throw new Error("Voice Control is not ready.");
    if (process.platform === "darwin") await systemPreferences.askForMediaAccess("microphone");
    return controller.setMicrophonePermission(getMicrophonePermission());
  });
  ipcMain.handle("voice:refresh-microphone", () =>
    controller?.setMicrophonePermission(getMicrophonePermission()),
  );
  ipcMain.handle("voice:check-auth", () => controller?.checkCodexAuth());
  ipcMain.handle("voice:show-window", () => showWindow());
}

function assertMainRenderer(
  event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent,
): void {
  if (!mainWindow || event.sender.id !== mainWindow.webContents.id) {
    throw new Error("Dictation IPC is restricted to the main renderer.");
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else {
  app.on("second-instance", showWindow);
  app.whenReady().then(async () => {
    app.setName("Codex Voice Control");
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
      const mediaTypes = "mediaTypes" in details ? details.mediaTypes : [];
      callback(permission === "media" && mediaTypes?.includes("audio") === true);
    });

    const settingsStore = new SettingsStore(path.join(app.getPath("userData"), "settings.json"));
    await settingsStore.load();
    loginLaunchAgent = new LoginLaunchAgent();
    if (app.isPackaged) {
      const actualLoginState = await loginLaunchAgent.isEnabled();
      if (settingsStore.get().launchAtLogin !== actualLoginState) {
        await settingsStore.patch({ launchAtLogin: actualLoginState });
      }
    }
    const authBroker = new CodexAuthBroker();
    actionBridge = new ActionBridge(getHelperAppPath());
    controller = new VoiceController(settingsStore, authBroker, actionBridge);
    controller.on("snapshot", broadcast);
    controller.on("push-to-talk", handlePushToTalk);
    controller.on("target-binding", handleTargetBinding);
    captureCoordinator.on("state", broadcastCaptureState);
    await controller.initialize();
    controller.setMicrophonePermission(getMicrophonePermission());

    registerIpc();
    const openedAtLogin = process.argv.includes("--launched-at-login");
    await createWindow(!openedAtLogin);
    createPushToTalkOverlay();
    createTray();
    broadcast(controller.getSnapshot());
    broadcastCaptureState(captureCoordinator.getState());
  });
}

app.on("activate", showWindow);
app.on("before-quit", () => {
  quitting = true;
  if (globalShortcut.isRegistered(ESCAPE_ACCELERATOR)) {
    globalShortcut.unregister(ESCAPE_ACCELERATOR);
  }
  void controller?.dispose();
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
