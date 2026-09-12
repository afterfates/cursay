> Historical verification of a superseded implementation. Refine now runs once on the complete focused field after recording ends; see `whole-field-refine-2026-09-07.md`.

# 녹음 중 실시간 입력 복구

## 동작

- Fn으로 녹음이 시작되면 안정된 인식 조각을 입력 필드에 순서대로 추가한다.
- 보정을 켜도 최종 문장, 무음 구간 또는 Fn 종료를 기다리지 않는다. 각 조각의 아직 입력하지 않은 부분을 보정하고 추가한다.
- 보정 실패와 시간 초과는 해당 조각의 원문 입력으로 처리한다.
- 최종 결과는 새로 인식한 부분이나 문장 구분만 추가하며 이미 입력한 내용을 반복하지 않는다.
- 명령 다음의 후속 문장도 녹음 중 입력한다.
- 종료 중 앱 활성화 이벤트가 발생해도 닫힌 팝오버를 다시 열지 않는다.

## 검증

RendererDictationTransport와 VoiceController를 연결한 통합 테스트에서 speech.started와 transcript.segment 두 개만 전달했다. 최종 결과 및 종료 이벤트가 없는 상태에서 첫 입력과 후속 입력이 발생하고 소켓과 녹음 상태가 계속 활성인 것을 검증했다.

- Follow 및 Pin 각각에 대해 보정 켜짐과 꺼짐을 모두 검증.
- 보정 실패 및 시간 초과 시 녹음 중 원문 입력 검증.
- 최종 결과의 중복 입력 방지, 명령 이후 후속 입력, 입력 도우미의 일시 실패 후 재시도 검증.
- pnpm dist:mac: 전체 테스트 85개, 타입 검사, 웹·Electron·네이티브 빌드와 서명 검증.

자동 테스트는 네트워크와 입력 도우미를 모의 구현으로 대체한다. 이 기록의 입력 검증은 실제 마이크 및 운영 입력 필드 실측 결과가 아니다.

설치 앱은 `/Applications/Cursay.app`이며 실행 후 Ready 상태를 확인했다. 보정 설정은 켜진 상태를 유지했다. 이전 앱과 빌드·서명·파일 해시 기록은 `/Users/minkyu/Library/Application Support/Cursay Backups/20260907-042251-live-input`에 보관했다.
