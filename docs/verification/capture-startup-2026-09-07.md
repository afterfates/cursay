# Cursay 녹음 시작 지연 수정 검증

- 수정 저장소: `/Users/minkyu/workspace/codex-voice-control-postedit`
- 설치 앱: `/Applications/Cursay.app`
- Fn 이벤트를 화면 렌더링과 독립적으로 처리한다.
- 마이크 접근 없이 AudioContext와 AudioWorklet 모듈을 준비하고 대기 중에는 AudioContext를 일시 중지한다.
- 마이크와 서버 연결을 병렬로 시작하며, 녹음 표시와 파형은 서버 연결 완료를 기다리지 않는다.
- 최초 연결 중 음성은 최대 30초까지 메모리에 순서대로 보관한다. 용량을 초과하면 첫 음성을 삭제하지 않고 오류로 중지한다.
- Fn을 놓으면 마이크를 즉시 닫고 이미 녹음한 음성은 전달을 마친다. 녹음된 음성이 없는 시작 요청은 취소한다.

## 검증 결과

- `pnpm dist:mac`: 타입 검사, 전체 테스트 71개, 웹·Electron·네이티브 빌드, 앱 패키징과 서명 검증 통과.
- `pnpm verify:signing`: 새 앱의 고정 서명 요구사항 검증 통과.
- 설치 앱과 새 빌드의 `app.asar` 및 실행 파일 SHA-256 일치.
- 기존 앱과 새 앱의 Bundle ID, 버전 및 네이티브 도우미 실행 파일 SHA-256 일치.
- 새 앱 실행 후 설정 화면에서 Microphone 및 Accessibility가 모두 `Allowed`임을 확인.
- 기존 앱은 서명과 파일 해시를 검증한 복사본으로 보관.

## Electron 오디오 실행 검증

숨겨진 Electron 창에서 실제 AudioContext와 AudioWorklet을 실행했다. 마이크 요청을 무음 MediaStream으로 대체했으며, 실제 마이크 접근·음성 생성·스피커 출력·키 입력은 수행하지 않았다.

- 대기 상태의 마이크 요청 0회, AudioContext 상태 `suspended`.
- 서버 연결 응답을 보류한 상태에서 녹음 준비 완료 87.1ms, 첫 PCM 프레임 108.3ms.
- 서버 연결이 끝나기 전 중지 시 입력 트랙이 즉시 종료되고 AudioContext가 `suspended`로 전환.

이 수치는 무음 입력을 사용한 실행 검증 결과다. 실제 Fn 키 입력부터 물리적 마이크의 첫 샘플까지의 지연은 실측하지 않았다.

## 복구

이전 앱: `/Users/minkyu/Library/Application Support/Cursay Backups/20260907-034733/Cursay.app`

Cursay를 종료하고 백업 앱의 내용을 `/Applications/Cursay.app`에 복원한 뒤 `bash scripts/verify-release-signing.sh /Applications/Cursay.app`으로 서명을 검증하고 다시 실행한다. 빌드 로그와 업데이트 파일 해시는 같은 백업 폴더에 보관했다.
