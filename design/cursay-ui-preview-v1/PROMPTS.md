# Image generation brief

생성 방식: OpenAI 내장 이미지 생성 도구의 참조 이미지 기반 편집 모드.

참조 이미지:

- `../cursay-ui-concepts/02-menu-bar-first.png`: 메뉴 막대 중심 구조와 짧은 일상 동선
- `../cursay-ui-concepts/04-editorial-canvas.png`: 아이보리, 차콜, 버밀리언 색상과 편집 디자인

## 공통 프롬프트

Create a polished macOS desktop product UI concept for a voice-to-text utility named Cursay. Merge the compact menu-bar-first structure of reference 02 with the restrained editorial visual language of reference 04. Use a warm ivory canvas, charcoal typography, vermilion waveform and caret accents, hairline taupe dividers, and sparse green status dots. Use serif typography only for a page or state headline and clean sans-serif typography for controls. Keep the design quiet, spacious, precise, and feasible to implement in Electron and React. Avoid dashboards, decorative analytics, gradients, excessive cards, microphone clichés, fake glass effects, and persistent mode selection. Use the waveform flowing into a text caret as the product mark.

Product behavior must be accurate: plain Fn starts Follow mode and delivers each result to the keyboard focus current at delivery time. Control + Fn starts Pin mode and retains the editable macOS Accessibility field captured at session start. A tap starts or stops continuous input; a hold is push-to-talk. Neither mode is selected while idle, and neither mode is a settings radio choice.

## 화면별 프롬프트

### Daily popover

Show a compact menu-bar popover in an idle Ready state. Present two equal, neutral shortcut rows: Follow with “Current cursor” and keycap Fn; Pin with “Pinned field” and keycap Control + Fn. Neither row is selected. Include one latest transcript row and quiet History and Settings links.

### Pinned capture

Show a text editor in the background and a very small non-activating charcoal capture capsule near the top of the active display. The capsule contains a live vermilion waveform, “Pin · Pinned field,” and the Control + Fn keycap. It must not obscure the editor, connect to it with a line, show a transcript, or resemble a modal.

### History

Show a full management window with History, Commands, and Settings navigation. History is active. Use the headline “What you said.”, a quiet search field, and a sparse chronological list with time, shortcut mode, and copy action. One row may expand to show its complete text.

### Commands

Show the Commands section of the same window. Use the headline “Say this. Do that.” Show one expanded command named “Press return”: spoken phrases “enter / send it,” action Return, and “Exact phrases only.” Show one collapsed disabled command named “Insert new line.”

### Settings

Show a native-feeling settings window with a narrow sidebar. Shortcuts is active. Follow and Pin are informational shortcut rows, not selectable modes. Show static behavior mappings “Tap — Start or stop” and “Hold — Push to talk.” Show separate status rows for Microphone Allowed, Accessibility Allowed, and Codex Connected.

### Onboarding

Show a calm first-run window with the headline “Say it. It lands.” Explain Follow as moving with the current cursor and Pin as staying in one field. Show Fn and Control + Fn keycaps. Keep permission requests explicit and user-triggered; represent microphone, Accessibility helper, and Codex connection as separate setup stages.
