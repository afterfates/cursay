# Cursay UI concepts

선택용 화면 시안이다. 실제 애플리케이션 코드는 아직 변경하지 않았다.

## 공통 설계 원칙

- 평상시 첫 화면에는 상태, 입력 대상 모드, 최근 입력만 표시한다.
- 일반 `Fn`은 현재 커서를 따라가는 `Follow`, `Control + Fn`은 하나의 입력 필드를 고정하는 `Pin`으로 표시한다.
- 권한, 인증, 음성 감지 시간, 시작 프로그램 설정은 별도 설정 화면으로 이동한다.
- 마이크 그림 대신 음성 파형이 텍스트 캐럿으로 이어지는 표식을 사용한다.
- 대문자 문구, 상태 배지 묶음, 통계 격자, 반복 테두리를 사용하지 않는다.
- 기록 화면을 채택하더라도 영구 저장은 별도 결정 사항으로 둔다.

## 레퍼런스에서 가져온 원칙

- [Wispr Flow 데스크톱 구조](https://docs.wisprflow.ai/articles/5096240724-navigating-the-wispr-flow-app-desktop-ios-and-android): 실제 입력 표면과 설정용 허브를 분리한다.
- [Aqua Voice for Mac](https://aquavoice.com/mac): 모든 애플리케이션의 현재 커서에서 동작한다는 효용을 전면에 둔다.
- [Superwhisper](https://superwhisper.com/download): 단축키와 세부 설정은 익숙한 macOS 설정 구조로 정리한다.
- [Apple toolbar guidance](https://developer.apple.com/design/human-interface-guidelines/toolbars): 탐색과 즉시 실행 동작의 위치를 분리한다.
- [Raycast](https://www.raycast.com/): 필요할 때만 나타나는 하나의 집중된 표면을 사용한다.

## 후보

1. **Native Quiet**: 익숙한 macOS 사이드바와 여백이 큰 홈 화면이다. 구현 위험이 가장 낮다.
2. **Menu Bar First**: 일상 조작을 메뉴 막대 팝오버 하나로 끝낸다. 제품 동작과 가장 잘 맞는다.
3. **Command Capsule**: 필요할 때 나타나는 키보드 중심의 어두운 플로팅 창이다.
4. **Editorial Canvas**: 따뜻한 종이색과 편집 디자인을 사용한다. 브랜드 개성이 가장 강하다.
5. **Midnight Acoustic**: 현재 음성과 입력 중인 문장을 집중해서 보여주는 어두운 실시간 화면이다.
6. **Spatial Glass**: 최신 macOS의 반투명 표면과 공간감을 사용한다.
7. **Transcript Timeline**: 최근 입력을 다시 찾고 복사하는 흐름을 첫 화면의 중심으로 둔다.
8. **Mode Deck**: `Follow`와 `Pin`의 차이를 두 개의 큰 선택 영역으로 설명한다.

## 권장 조합

- 일상 화면: **02 Menu Bar First**
- 전체 관리 화면: **01 Native Quiet** 또는 **04 Editorial Canvas**
- 입력 중 오버레이: **05 Midnight Acoustic**의 파형과 현재 문장 표현을 작은 크기로 축소

`Cursay`로 표시 이름을 바꾸더라도 macOS 권한을 유지하기 위해 기존 애플리케이션 식별자와 접근성 도우미 식별자는 변경하지 않는다.

