> Historical verification of a superseded implementation. Refine now runs once on the complete focused field after recording ends; see `whole-field-refine-2026-09-07.md`.

# 녹음 종료 후 입력 차단 수정 검증

## 원인

문장 보정이 켜진 상태에서 서버가 종료되면 RendererDictationTransport가 VoiceController.stop을 호출했다. 이 메서드는 최종 문장 보정을 취소하므로, 음성 인식 기록은 남지만 입력 결과가 Blocked가 됐다. 녹음 상태를 종료할 때도 같은 취소가 실행됐다.

## 수정

- 정상적인 fn 종료는 마이크를 즉시 닫고 서버의 최종 결과를 기다린다.
- VoiceController.finishDictation은 접수된 최종 결과의 보정과 입력을 마친 뒤 세션을 닫는다.
- Escape 및 입력 대상 소실 등 오류는 VoiceController.stop으로 취소한다.
- 취소된 세션에 대기 중이던 이벤트와 늦게 도착한 결과는 입력이나 명령을 실행하지 않는다.
- 입력 대상은 최종 문장 전달이 끝난 뒤 해제한다.

## 검증

- 실제 RendererDictationTransport와 VoiceController를 연결한 통합 테스트에서 수정 전 보정 취소를 재현했다.
- 서버가 보정 응답보다 먼저 닫히는 경우에도 최종 문장이 한 번 입력됨을 검증했다.
- fn 종료 후 최종 결과가 도착하는 경우, 보정 성공·실패·시간 초과 각각에 대해 보정 문장 또는 원문이 한 번 입력됨을 검증했다.
- 정상 종료 중 Escape 취소와 보정 뒤에 대기 중이던 명령 취소를 검증했다.
- pnpm dist:mac에서 전체 테스트 76개, 타입 검사, 앱 빌드 및 서명 검증 통과.
- 명령 취소 회귀 테스트 추가 후 해당 테스트 파일 및 타입 검사를 다시 실행했다.
- 설치 앱의 app.asar와 실행 파일 해시가 검증한 빌드와 일치한다.
- 기존 앱과 설치 기록: `/Users/minkyu/Library/Application Support/Cursay Backups/20260907-040330-delivery`

통합 테스트는 네트워크와 입력 도우미를 모의 구현으로 대체했다. 실제 마이크를 통한 입력 필드 검증은 사용자 확인을 기다리고 있다.
