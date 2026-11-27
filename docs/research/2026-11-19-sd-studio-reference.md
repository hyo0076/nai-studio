# SDStudio 참고 조사 — NAI Studio 기획

조사일: 2026-11-19. 공개 저장소의 README·소스만 읽었다. 설치, 빌드, 실행, 이미지 생성, 코드 복사는 하지 않았다. 아래에서 **확인한 기존 기능**과 **NAI Studio 설계 제안**을 구분한다.

## 조사한 프로젝트

- 원본: [sunho/SDStudio](https://github.com/sunho/SDStudio). README는 씬별로 여러 장을 생성 예약하고, 사용자가 이미지 월드컵으로 선택·리터칭하는 작업 흐름을 설명한다. [원본 README](https://github.com/sunho/SDStudio/blob/main/README.md)
- 확장 포크: [Dd154663/SDStudio](https://github.com/Dd154663/SDStudio). README에서 sunho/SDStudio를 원작으로 명시한다. 원본과 추가 기능을 혼동하지 않는다. [포크 README](https://github.com/Dd154663/SDStudio/blob/main/README.md)
- 원본 package.json은 React·TypeScript·Electron 구성과 MIT 라이선스 메타데이터를 선언한다. 이번 조회에서 원본 루트 `LICENSE`는 404였고, 포크에는 sunho와 Dd154663의 저작권 표시가 포함된 MIT LICENSE가 있다. 현재 작업은 기능 조사이며 코드를 가져오지 않았다. [원본 package.json](https://github.com/sunho/SDStudio/blob/main/package.json), [포크 LICENSE](https://github.com/Dd154663/SDStudio/blob/main/LICENSE)

## 소스에서 확인한 기능

### 프로젝트 → 씬 → 이미지 구조

원본 `Session`은 UI에서 프로젝트에 해당하며, 씬·변형 씬·프리셋·프롬프트 조각 라이브러리·공유 설정을 보관한다. `Scene`은 프롬프트 조합 슬롯을 가진다. 씬과 프리셋의 추가·삭제, 씬 정렬 메서드가 있다. [types.ts](https://github.com/sunho/SDStudio/blob/main/src/renderer/models/types.ts#L253), [프로젝트 선택 UI](https://github.com/sunho/SDStudio/blob/main/src/renderer/componenets/SessionSelect.tsx)

### 공통 그림체와 씬별 내용 분리

원본 일반 모드는 다음 입력을 구분한다.

- 상위 프롬프트: 프리셋 소속 `frontPrompt`
- 중간 프롬프트: 해당 씬 전용
- 하위 프롬프트: 프리셋 소속 `backPrompt`
- 네거티브: 프리셋 소속 `uc`

Easy 모드는 그림체 프리셋을 고르고, 공통 캐릭터 태그·씬별 중간 프롬프트·공통 배경 태그·네거티브를 조합한다. 실제 합성 코드도 상위/캐릭터 → 씬 조합 → 배경/하위를 처리한다. 다만 파이프 기호를 이용한 교차 문법이 있어 모든 경우를 단순 문자열 이어붙이기로만 설명하면 부정확하다. [입력 정의 SDWorkFlow.ts](https://github.com/sunho/SDStudio/blob/main/src/renderer/models/workflows/SDWorkFlow.ts#L32), [실제 합성 PromptService.ts](https://github.com/sunho/SDStudio/blob/main/src/renderer/models/PromptService.ts#L167)

포크도 상위·씬별 중간·하위·네거티브 구분을 유지하며, 프로젝트 소속 추가 프롬프트와 캐릭터 프롬프트/레퍼런스 입력을 더한다. 일부 변형 워크플로에는 현재 사전 세팅과 실시간 공유하는 모드와 복사 시점의 값을 고정하는 모드가 있다. 이 고정 모드는 **AI 편집 권한 제한을 뜻하지 않는다**. [포크 SDWorkFlow.ts](https://github.com/Dd154663/SDStudio/blob/main/src/renderer/models/workflows/SDWorkFlow.ts#L84), [comboMode.ts](https://github.com/Dd154663/SDStudio/blob/main/src/renderer/models/comboMode.ts)

### 수동 관리

원본 UI에는 씬 편집 진입, 씬 복제·순서 이동·삭제, 이미지 삭제·복제·다른 씬으로 복사, 그림체 편집·삭제·내보내기가 있다. 이 작업들은 사용자가 선택해 실행하는 기능이다. [SceneQueueControl.tsx](https://github.com/sunho/SDStudio/blob/main/src/renderer/componenets/SceneQueueControl.tsx), [AppContextMenu.tsx](https://github.com/sunho/SDStudio/blob/main/src/renderer/componenets/AppContextMenu.tsx#L213)

### 예약 큐와 여러 프로젝트

원본 `TaskQueueService`는 반복 횟수를 가진 작업을 큐에 넣고, 실행·중단·씬별 예약 제거·진행률·비용 추정을 처리한다. 원본 README도 다회 생성 후 사람의 선별을 전제로 한다. 따라서 이것이 자동 검수 기능이나 프리셋당 한 장 정책의 근거는 아니다. [TaskQueueService.ts](https://github.com/sunho/SDStudio/blob/main/src/renderer/models/TaskQueueService.ts#L536)

포크 `sceneQueueActions.ts`에는 단일 씬, 한 프로젝트의 모든 씬, 폴더 안 여러 프로젝트의 예약 경로가 있다. 일괄 예약은 생성 설정 스냅샷을 공유하고, 여러 프로젝트를 순회해 공통 씬 예약 함수를 호출한다. **코드에서 확인한 구조이며 100개 프로젝트의 실제 성능을 검증한 것은 아니다.** [sceneQueueActions.ts](https://github.com/Dd154663/SDStudio/blob/main/src/renderer/models/sceneQueueActions.ts#L72)

### 내보내기

원본은 즐겨찾기/전체 이미지 선택, 씬 이름과 캐릭터 접두 이름, 원본 PNG 또는 WebP 최적화, `.tar` 패키지 출력을 지원하는 코드가 있다. 포크의 내보내기 설정에는 TAR·ZIP·개별 파일, 파일명 패턴·구분자, 최적화와 화질 설정 등이 추가되어 있다. [원본 AppService.ts](https://github.com/sunho/SDStudio/blob/main/src/renderer/models/AppService.ts#L345), [포크 exportSettings.ts](https://github.com/Dd154663/SDStudio/blob/main/src/renderer/models/exportSettings.ts)

### 모델 설정과 다중 토큰

포크의 v5.1.0 릴리스는 V5 지원, 투명 배경 옵션, V5에서 지원하지 않는 참조 등의 설정 보존·요청 제외, Opus 사용량 표시를 설명한다. v5.2.0은 여러 API 토큰의 등록·이름 변경·수동 전환과 V5 할당량에 따른 자동 전환을, v5.3.0은 여유 할당량을 고려한 순회를 설명한다. 이는 제작자가 공개한 기능 설명이며 직접 실행으로 검증하지 않았다. [포크 릴리스 기록](https://github.com/Dd154663/SDStudio/releases)

NovelAI 공식 계정 문서는 새 Persistent API Token 발급 시 이전 토큰이 무효화된다고 안내하며, 공식 FAQ는 각 identity에 활성 구독 하나로 제한한다고 명시한다. 따라서 포크에 다중 토큰 기능이 있다는 사실을 동일인의 다중 Opus 구독이 허용된다는 근거로 삼지 않는다. [계정 설정](https://docs.novelai.net/en/text/usersettings/account/), [Opus FAQ](https://docs.novelai.net/en/faq/)

## NAI Studio에 적용할 설계 제안

현재 사용자 조건은 다음과 같이 보존한다: 사용자 그림체/품질 프롬프트는 AI가 수정하지 않음, 기본 약 16개 공통 감정 슬롯을 캐릭터별로 다르게 표현, 사용자가 고른 한 가지 구도를 전체에 적용, 프리셋당 결과 1장, 자동 이미지 검수 없음, 배경 제거·Emotion 변형 도구 없음, 참조 기능은 사용자 선택.

후속 답변에서 배경은 기본 `white background` 프롬프트이며 투명 PNG도 설정 체크로 선택한다고 확정했다. 수동 수정은 태그·프리셋·설정 수정 후 재생성, 외부 이미지 가져오기·교체, 이미지에 직접 그리는 편집기까지 포함한다. 자동 이미지 편집·후처리 제외와 사용자 수동 픽셀 편집 포함을 구분한다.

추가 확정 사항: 서로 다른 계정의 API 토큰을 등록해 할당량에 따라 자동 전환하며, 기존 SDStudio 프로젝트·프리셋 가져오기를 지원한다. 최종 에셋은 `Gwak Mijeong_contempt.webp`, `Gwak Mijeong_excited.webp`처럼 `{캐릭터 영문명}_{감정 키}.webp`로 작게 압축해 내보낸다. 이름 내부 공백과 투명 알파는 보존한다.

| SDStudio에서 참고할 개념 | NAI Studio에 적용할 방식 |
| --- | --- |
| 프로젝트 | 캐릭터 1명당 프로젝트 1개. 원문 시트·외형·설정·이미지를 묶음 |
| 씬 | 감정/행동 슬롯 1개에 대응. 기본 16개이고 사용자가 추가·편집·삭제 가능 |
| 공통 그림체와 씬 내용 분리 | 사용자 그림체/품질 원문 + 캐릭터 외형 + 사용자가 선택한 공통 구도 + 해당 슬롯의 표현을 구분해서 저장 |
| 수동 씬·이미지 관리 | 프롬프트 수정·선택 생성·재생성·삭제, 외부 이미지 가져오기·교체, 수동 그리기 편집을 제공 |
| 공통 예약 함수 | UI와 MCP가 같은 생성 서비스에 작업을 등록. 캐릭터 전체/선택 슬롯/전체 캐릭터 호출이 같은 규칙을 사용 |
| 이미지 내보내기 | `{캐릭터 영문명}_{감정 키}.webp` 규칙으로 용량을 줄여 내보내고, 투명 이미지의 알파를 유지. 생성·편집 원본은 따로 보존 |
| 기존 파일 가져오기 | SDStudio 프로젝트·프리셋을 내부 데이터로 변환. 가져온 그림체도 사용자 전용으로 보관하고 활성 공통 설정은 자동 덮어쓰기 금지 |

SDStudio의 분리 입력은 유용한 선례지만 **AI가 사용자 그림체를 수정하지 못하게 하는 경계는 새로 설계해야 한다.** MCP의 AI 쓰기 입력에서 사용자 그림체·품질·공통 구도 필드를 제외하고, 서비스가 저장된 사용자 값을 결합하는 방식이 적합하다. AI에게는 캐릭터 외형과 감정별 내용만 생성·수정하도록 한다. 사용자는 UI에서 자신의 공통 값을 직접 바꿀 수 있다.

기본 감정 이름/슬롯 ID는 여러 캐릭터에 공통으로 사용하고, 표현 태그는 성격에 맞게 개별화한다. 예를 들어 같은 `기쁨`이어도 차분한 인물과 활발한 인물의 표정·몸짓을 다르게 쓴다. 프리셋 개수를 하드코딩하지 않고 목록 길이로 처리한다.

생성은 슬롯당 1장을 요청한다. 재생성의 과거 파일 보존 여부는 별도 결정하되, 내보낼 현재 결과는 슬롯당 1장으로 관리할 수 있다. 생성 후 자동 품질 점수나 자동 후보 경쟁을 넣지 않으며, 사용자가 결과를 보고 필요한 슬롯만 다시 만든다.

참조 이미지·바이브 같은 기능은 선택적 설정으로 남긴다. SDStudio에 있는 기능이라는 이유로 사용자의 필수 생성 흐름에 추가하지 않는다. 또한 기존 프로그램의 최신 API 구현을 참고할 수는 있어도, 그것만으로 NovelAI의 공식 API 계약·지원·사용 제한이 확정되는 것은 아니다.

## 기존 프로젝트와 프리셋 가져오기 형식

공개 소스에서 확인한 포맷이며 실제 사용자 파일을 변환해 검증한 결과는 아니다.

| 유형 | 확인된 내용 | 호환 설계 |
| --- | --- | --- |
| 프로젝트 JSON | 프로젝트·씬·그림체·프롬프트 조각·공유 설정. 일반 내보내기에는 생성 결과 이미지가 빠질 수 있음 | 이미지 없는 정상 프로젝트도 지원 |
| 그림체 프리셋 PNG | PNG `tEXt` 청크의 `json:` 접두 base64 JSON, `type`·`name` 식별 | 캐릭터 카드 PNG와 별도 판별. `SDImageGen`, `SDImageGenEasy`, 구형 `style` 처리 |
| 단일 프로젝트 TAR | 루트 `project.json`, `outs/`, `vibes/`, 인페인트 자료. 포크에는 `references/` 포함 | 프로젝트와 첨부 이미지를 함께 가져오기 |
| 포크 폴더 TAR | `_folder.json`, `sdstudio-folder-backup`, 내부 프로젝트 목록 | 프로젝트별 가져오기 재사용 |
| 포크 전체 TAR | `_backup.json`, `sdstudio-full-backup`, `full/noimg/settings` 모드 | 필요한 프로젝트·프리셋 선택 추출. 현재 앱 전역 설정 전체 복원과 분리 |
| 포크 글로벌 프리셋 TAR | `_manifest.json`, `sdstudio-global-presets`, `global_presets.json` | 그림체 라이브러리 가져오기 |
| 결과 이미지 ZIP/TAR | 결과 이미지 묶음이며 프로젝트 백업과 다른 형식 | 이미지 가져오기로 구분 |

근거: [원본 SessionService](https://github.com/sunho/SDStudio/blob/main/src/renderer/models/SessionService.ts#L85), [포크 SessionService](https://github.com/Dd154663/SDStudio/blob/main/src/renderer/models/SessionService.ts#L2565), [포크 BackupService](https://github.com/Dd154663/SDStudio/blob/main/src/renderer/models/BackupService.ts#L235), [포크 ExportPresetService](https://github.com/Dd154663/SDStudio/blob/main/src/renderer/models/ExportPresetService.ts#L291).

우선 구현 대상은 프로젝트 JSON·그림체 PNG·단일 프로젝트 TAR이며, 폴더/전체/글로벌 프리셋 묶음은 같은 변환기를 재사용해 지원 범위를 넓힌다. 파일명 확장자만으로 유형을 결정하지 않는다.

프로젝트 데이터의 `version: 1`은 앱의 5.x 버전과 다르다. 같은 스키마 번호에 포크의 추가 필드가 있으므로 원본/확장판의 필드 구조를 확인한다. 누락 필드를 임의의 최신 기본값으로 채워 같은 이미지가 나온다고 보장하지 않는다. [포크 types.ts](https://github.com/Dd154663/SDStudio/blob/main/src/renderer/models/types.ts#L484)

가져온 스타일은 사용자 전용 라이브러리에 저장하고 현재 활성 그림체를 자동 변경하지 않는다. 미지원 워크플로·옵션, 누락된 외부 이미지와 보존한 원본 데이터를 보고한다. 기존 다중 결과는 자료로 보존하며 자동으로 한 장을 선정하거나 삭제하지 않는다. 파일을 가져오는 것만으로 생성 작업을 시작하지 않는다.

## 남은 확인 사항

1. 사용자가 말한 SDStudio가 원본인지 확장 포크인지, 특히 익숙한 버전/화면이 무엇인지.
2. 프로젝트·프리셋 가져오기는 확정 요구이며, 구체적인 버전별 변환 범위와 샘플 파일 검증은 구현 단계에서 확정한다.
3. 사용자 그림체/품질 프롬프트가 모든 캐릭터에 공통인지, 프로젝트별로 선택할 수 있어야 하는지.
4. 슬롯 재생성 시 이전 결과의 보관 정책. 최종 파일명과 WebP 형식은 확정되었으며 기본 압축 품질은 기획서에서 제안값으로 구분한다.

이 질문에 답하기 전에도 프로그램의 핵심을 `캐릭터 프로젝트 → 감정 슬롯 → 생성 작업 → 현재 결과`로 나누고, 사용자 공통 설정과 AI 생성 내용을 분리하는 설계는 진행할 수 있다.
