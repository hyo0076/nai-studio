export interface ReleaseChangeItem {
  title: string;
  summary: string;
  howToUse: string;
  whereToFind: string;
  aiSupport: string;
  manualControl: string;
  cautions?: string;
}

export interface ReleaseEntry {
  version: string;
  date: string;
  headline: string;
  items: ReleaseChangeItem[];
}

export const RELEASE_CHANGELOG: ReleaseEntry[] = [
  {
    version: '0.3.16',
    date: '2026-12-25',
    headline: '도트 그림(Pixel Art) 무손실 내보내기 & 실시간 비교 미리보기, 0토큰 프리셋 복제·크기 동기화(clone_presets_from_character)로 AI 비용 대폭 절감 & Windows 실행기 안정화',
    items: [
      {
        title: '도트 그림으로 변환 내보내기 (Pixel Art · 무손실 WebP/PNG · 실시간 비교 미리보기)',
        summary: '고화질 원본 일러스트는 그대로 보존한 채, 내보낼 때 모든 에셋을 일관된 픽셀 격자의 도트 그림으로 일괄 변환해 저장할 수 있어요. 4종 추천 프리셋(GBA 초상화 / 고화질 도트 / RPG 스프라이트 / 게임보이 4색 휘도 매핑), 자동 최적화·파스텔·NES·PICO-8·게임보이 팔레트, Bayer 4×4 격자·Floyd-Steinberg·셀(없음) 디더링, 1×~8× 최근접 이웃(Nearest-Neighbor) 확대, 하드 알파 컷, 투명 배경용 1px 어두운 도트 외곽선 추가까지 모두 지원하며, 도트 경계가 뭉개지지 않도록 무손실 WebP/PNG로 저장돼요.',
        howToUse: '하단 [내보내기] 또는 상단 [폴더 에셋 내보내기]에서 [도트 그림으로 변환] 스위치를 켜세요. 원본 vs 도트 변환 실시간 비교 미리보기(◀/▶로 다른 감정 슬롯 확인 가능)를 보면서 격자 크기·색상 수·디더링을 고른 뒤 바로 일괄 변환해 ZIP 또는 [폴더 열기]로 받아 쓰세요.',
        whereToFind: '하단 고정 바 [내보내기] / 상단 [폴더 에셋 내보내기] → [도트 그림으로 변환 (Pixel Art · 무손실 저장)]',
        aiSupport: '외부 MCP와 내장 AI 에이전트의 export_assets 호출에서도 pixelArt 옵션을 전달해 도트 일괄 내보내기가 가능해요.',
        manualControl: '프리셋 4종 원클릭 적용 후 격자 크기(32~256px), 색상 수(4~64색), 선명도 보정, 배율(1×~8×), 무손실 WebP/PNG, 하드 알파 및 1px 외곽선을 실시간 미리보기를 보며 자유롭게 조절할 수 있어요.',
      },
      {
        title: '0토큰 프리셋 복제·크기 동기화 (clone_presets_from_character) & AI·보조 모델 비용 추가 절감',
        summary: '다른 캐릭터의 대량 프리셋(키·라벨·크기·구도·프롬프트·V5 자연어·네거티브)을 AI가 처음부터 다시 타이핑하지 않고 서버에서 0출력토큰·0.01초 만에 즉시 통복사(의상 태그·자연어 일괄 치환 옵션 포함)하거나 이미지 크기(width/height)만 1:1 동기화할 수 있는 clone_presets_from_character 도구를 추가했어요. 또한 read_character와 get_design_brief에 각 프리셋의 width·height·naturalLanguage·negativePrompt를 포함해 크기 확인용 중복 조회를 없앴고, 보조 하위 에이전트의 턴 상한을 12→20으로 높여 대형 캐릭터 작업 시 콜드 재시작으로 인한 캐시 손실을 방지했어요.',
        howToUse: '"A 캐릭터(176프리셋)를 기반으로 메이드 복장 새 캐릭터 만들고 크기·구도도 똑같이 맞춰줘" 또는 "B 캐릭터 이미지 크기를 A 캐릭터와 똑같이 맞춰줘"처럼 자연어로 지시하면 AI가 clone_presets_from_character로 즉시 복제·동기화한 뒤 필요한 슬롯만 patch_presets로 최소 토큰 수정해요.',
        whereToFind: '내장 [AI 에이전트] (메인 & 보조 모델) 및 외부 MCP(Codex·Antigravity·RisuAI)의 clone_presets_from_character 도구',
        aiSupport: '내장 AI 에이전트와 외부 MCP(29개 도구) 모두 지원해요. 실행 전 자동 롤백 스냅샷이 저장되며, 이미지·시드·레퍼런스는 복사하지 않고 화풍/배경 보호 규칙도 동일하게 적용돼요.',
        manualControl: '복제·동기화 후 마음에 들지 않으면 캐릭터 [롤백] 버튼으로 작업 직전 상태로 즉시 되돌릴 수 있어요.',
      },
      {
        title: 'Windows .cmd 실행기 CRLF 정규화 및 릴리즈 패키저 자동 검증',
        summary: 'Nyoru-Studio.cmd / NAI-Studio.cmd / Stop-Nyoru-Studio.cmd / Stop-NAI-Studio.cmd 실행 파일이 LF 줄바꿈으로 저장되어 한국어 Windows(CP949) cmd.exe에서 chcp 65001 실행 시 명령어 줄이 깨지던 문제를 해결했어요. 4개 실행기를 엄격한 CRLF(무BOM) + goto 라벨 구조로 정비하고 릴리즈 패키징 시 자동 정규화하도록 보강했어요.',
        howToUse: 'ZIP 압축을 푼 뒤 Nyoru-Studio.cmd를 더블클릭하면 별도 설정 없이 바로 안정적으로 실행돼요.',
        whereToFind: '앱 루트 폴더의 Nyoru-Studio.cmd / Stop-Nyoru-Studio.cmd',
        aiSupport: '자동 테스트로 모든 .cmd 실행기의 CRLF 및 무BOM 상태를 상시 검증해요.',
        manualControl: '기존 data 폴더와 설정은 100% 그대로 유지돼요.',
      },
    ],
  },
  {
    version: '0.3.15',
    date: '2026-12-24',
    headline: '보조(경량) 하위 에이전트 위임, 내장 AI 프롬프트 캐싱·부분 패치·충돌 감지기, 공식 GitHub Copilot SDK 로그인, WebP 프리셋·폴더 열기 & 대형 DB 초고속 경량화',
    items: [
      {
        title: '보조(경량) 하위 에이전트 위임 (delegate_subagent) — 메인 컨텍스트 폭발·비용 절감',
        summary: '메인 AI 에이전트가 여러 캐릭터 전수 조회·프롬프트 감사(읽기 전용)나 반복적 의상 치환·문구 다듬기를 사용자가 지정한 경량 보조 모델(예: Gemini Flash·GPT-4.1 mini 등)에게 독립 컨텍스트로 위임하고 간결한 요약만 돌려받을 수 있어요. 메인 대화 컨텍스트가 수십만 토큰으로 급증하는 현상을 방지해요.',
        howToUse: '[설정 → 내장 AI API]에 저렴하고 빠른 보조 프로필을 하나 추가한 뒤 [보조(경량) 하위 에이전트 모델] 드롭다운에서 선택해 두세요. 이후 메인 에이전트와 평소처럼 대화하면 대량 조회·감사·반복 작업을 자동으로 위임할 수 있어요.',
        whereToFind: '상단 [설정] → [내장 AI API] 탭 → [보조(경량) 하위 에이전트 모델 (선택 · 비용 절감)]',
        aiSupport: '내장 AI 에이전트(자유 대화 · 단일/폴더 설계) 전용 도구예요. 외부 MCP에는 노출되지 않으며, 보조 에이전트는 이미지 생성 예약(Anlas 소모)과 재귀 호출이 자동으로 차단돼요.',
        manualControl: '드롭다운에서 [사용 안 함]으로 바꾸면 즉시 꺼지고, 보조 모델로 지정된 프로필을 삭제하면 설정도 안전하게 초기화돼요. 로그에서 ↳ [보조] 도구 호출 내역과 보조 모델 토큰 사용량을 확인할 수 있어요.',
      },
      {
        title: '내장 AI 에이전트 비용·속도 대폭 최적화 (프롬프트 캐싱 · patch_presets · 슬림 설계 · 충돌 감지기)',
        summary: '시스템 프롬프트를 100% 정적으로 분리하고 Anthropic/OpenRouter 캐시 제어와 프로바이더별 캐시 적중 토큰(캐시 %) 배지를 도입해 반복 턴 입력 비용을 크게 줄였어요. 기존 프리셋 수정 시 전체를 다시 쓰지 않고 바뀐 태그·필드만 전달하는 patch_presets, 공통 설정을 한 번만 적는 presetDefaults·슬림 설계, 그리고 실제 NAI 전송 직전 충돌(구도 밖 하의/신발 누출·누드+의상 충돌·중복 태그·중복 네거티브)을 사전 점검하는 preview_compiled_prompts(토큰 폭증 방지 상한 적용)를 추가했어요.',
        howToUse: '별도 설정 없이 자동으로 적용돼요. 수정 요청 시 AI가 patch_presets로 빠르게 부분 수정하며, "생성 전에 충돌 없는지 검사해 줘"라고 하면 preview_compiled_prompts로 경고 항목만 간결하게 진단해요.',
        whereToFind: '상단 [AI 에이전트] 로그의 토큰·캐시 적중률(%) 표시 / 내장 에이전트 & 외부 MCP(patch_presets · preview_compiled_prompts)',
        aiSupport: '내장 AI 에이전트와 외부 MCP 모두 patch_presets, 슬림 apply_character_plan(presetDefaults 포함), preview_compiled_prompts를 지원해요. 배경 모드가 [AI 지정]이 아닐 때는 불필요한 background 필드가 스키마에서 자동 숨김 처리돼요.',
        manualControl: '기존 apply_character_plan 호환성은 그대로 유지되며, patch_presets 실행 전에도 자동 롤백 스냅샷이 저장돼 언제든 되돌릴 수 있어요.',
      },
      {
        title: '공식 GitHub Copilot SDK 로그인 & 실시간 모델 카탈로그 (구형 프록시 제거)',
        summary: '불안정한 구형 프록시 방식을 완전히 제거하고, 공식 @microsoft/copilot-sdk 기반 OAuth 디바이스 로그인과 실시간 Copilot 모델 목록 조회를 내장했어요. GitHub 계정으로 안전하게 로그인하거나 gho_ / github_pat_ 토큰을 연결해 Copilot 구독 모델을 바로 사용할 수 있어요.',
        howToUse: '[설정 → 내장 AI API]에서 빠른 프리셋 [GitHub Copilot (공식)]을 누르고 [GitHub 로그인]으로 표시된 인증 코드를 입력한 뒤 [모델 목록 불러오기]로 원하는 모델을 선택하세요.',
        whereToFind: '상단 [설정] → [내장 AI API] 탭 → [새 AI API 프로필 추가] → [GitHub Copilot (공식)]',
        aiSupport: '내장 AI 에이전트의 자유 대화, 단일/폴더 일괄 설계, 보조 하위 에이전트 모델까지 모두 GitHub Copilot 공식 런타임으로 동작해요.',
        manualControl: '계정 상태 확인, 로그아웃, 모델 새로고침, 추론 강도·서비스 티어 설정을 UI에서 바로 조작할 수 있어요.',
        cautions: '구형 클래식 PAT(ghp_)는 GitHub Copilot에서 지원되지 않으므로 공식 [GitHub 로그인] 또는 gho_ / github_pat_ 토큰을 사용해 주세요.',
      },
      {
        title: 'WebP 내보내기 프리셋 3종 (고출력 / 최적화 추천 / 쾌적화) · 병렬 가속 · [폴더 열기]',
        summary: '내보내기 창에서 자주 쓰는 WebP 설정을 클릭 한 번으로 고를 수 있는 프리셋 3종(고출력: 품질 80·원본 / 최적화(추천): 품질 70·1024px / 쾌적화: 품질 50·768px)을 추가했고, 병렬 인코딩으로 대량 내보내기 속도를 끌어올렸어요. 내보내기 직후 [폴더 열기] 버튼으로 추출 폴더를 탐색기에서 바로 열 수 있어요.',
        howToUse: '하단 [내보내기] 또는 상단 [폴더 에셋 내보내기]에서 원하는 프리셋 카드를 선택해 내보낸 뒤, 완료 영역의 [ZIP 다운로드] 또는 [폴더 열기] 버튼을 누르세요.',
        whereToFind: '하단 고정 바 [내보내기] / 상단 [폴더 에셋 내보내기] 대화상자',
        aiSupport: '외부 MCP와 내장 에이전트의 export_assets 호출에도 병렬 WebP 가속과 저장된 기본 내보내기 설정이 적용돼요.',
        manualControl: '프리셋 선택 후에도 품질(1~100)과 최대 변 길이(px)를 직접 미세 조정할 수 있어요.',
      },
      {
        title: '초고속 로딩(/api/state gzip 경량화) · 스냅샷 정리 · 프리셋 독립 1~6명 자유 전환 · 포즈 중복 70% 완화',
        summary: '캐릭터 수백 명·이미지 수만 장 규모의 대형 DB에서도 /api/state 응답을 gzip + 경량 요약 구조로 축소(~92% 절감)하고 이미지 상세 정보를 지연 로딩해 초기 로딩과 갱신 속도를 대폭 개선했어요. 또한 [저장공간] 탭에 오래된 롤백 스냅샷 정리를 추가했고, 프리셋 독립(detachCharacterDesign) 시 기본 동반 캐릭터와 무관하게 1~6명 인원을 자유롭게 구성할 수 있으며, 폴더 복장별 포즈 중복 금지 기준을 30%에서 70% 일치 시 차단으로 완화해 불필요한 반려를 줄였어요.',
        howToUse: '대형 DB 로딩 최적화와 UI 코드 분할은 자동 적용돼요. 오래된 롤백 스냅샷 정리는 [설정 → 저장공간]에서, 프리셋 독립 1~6명 인원 전환은 우측 [감정 프리셋 → 캐릭터 디자인 독립]에서 바로 쓰세요.',
        whereToFind: '스냅샷 정리: [설정 → 저장공간] / 독립 인원 전환: 우측 [감정 프리셋] / 포즈 중복 금지: [설정 → 생성 설정]',
        aiSupport: '내장 AI 에이전트와 외부 MCP 모두 프리셋 독립 상태의 1~6명 멀티 캐릭터 편집과 70% 완화 포즈 중복 기준을 동일하게 지원해요. 내장 가이드 모듈도 버전 변경 시 사용자가 수정하지 않은 기본 모듈은 자동 최신화돼요.',
        manualControl: '오래된 롤백 스냅샷 정리 시 캐릭터별 최신 스냅샷은 안전하게 유지되며, 폴더 포즈 중복 금지는 언제든 ON/OFF할 수 있어요.',
      },
    ],
  },
  {
    version: '0.3.14',
    date: '2026-12-20',
    headline: '배치 인페인팅 & 공용 마스크 보관함(초정밀 1칸 편집기·8×8 격자 정렬·파츠 분리), 내장 AI 에이전트 깔끔 UI 개편, 휴지통 복구, 대기열 1순위 & WebP 고속 압축',
    items: [
      {
        title: '배치 인페인팅 & 공용 마스크 보관함 · 초정밀 마스크 편집기 · 파츠 분리 출력',
        summary: '한 번 칠해 저장한 마스크를 어느 캐릭터·폴더에서도 꺼내 여러 프리셋에 일괄 적용할 수 있어요. 8×8 잠재 격자 자동 정렬로 마스크 경계 초록 테두리(올리브 윤곽선) 문제를 원천 해결했고, 1칸(8px) 초정밀 브러시·400% 확대/이동·8×8 격자 가이드·우클릭 즉시 지우개·Shift 직선·40단계 되돌리기/다시 실행을 지원해요. 또한 마스크 안쪽만 남기고 바깥을 투명 PNG 또는 흰 배경으로 잘라 파츠로 저장(전체 합성본은 히스토리에 자동 보관)할 수 있어요.',
        howToUse: '에셋 다중 선택 → [인페인트 마스크] 또는 우측 편집 패널 [일괄 생성에 포함] 아래 [마스크 붙이기]에서 원본 이미지·마스크·출력 방식(전체 합성 / 바깥 투명 / 바깥 흰 배경)을 고른 뒤 평소처럼 생성하세요.',
        whereToFind: '에셋 다중 선택 바 [인페인트 마스크] / 카드 우클릭 [인페인트 마스크 적용] / 우측 편집 패널 [일괄 생성에 포함] 체크박스 바로 아래',
        aiSupport: '내장 AI 에이전트와 외부 MCP의 get_design_brief에 공용 마스크 목록(availableMasks)과 프리셋별 활성 마스크·출력 모드(inpaint)가 전달돼요. 생략 시 기존 마스크는 안전하게 유지돼요.',
        manualControl: '편집기에서 [ / ] 키로 1칸(8px) 단위 크기 조절, Ctrl+휠 확대, Space+드래그 이동, 우클릭 즉시 지우개, G 키 격자 표시, 투명도 조절, 영역 반전·좌우 반전을 지원하며 [마스크 끄기]를 누르기 전까지 생성 후에도 마스크가 유지돼요.',
        cautions: 'V5 Full 투명 배경 모드에서는 투명 PNG 원본의 알파가 유지돼요. NAI V5 서버 제약상 V5 인페인팅 시 레퍼런스는 자동 제외되며 V5 Curated는 투명 배경 인페인팅을 지원하지 않아요(V5 Full 사용 권장).',
      },
      {
        title: '내장 AI 에이전트 화면 깔끔하게 개편 & OpenAI 호환 선택 통합 ID 헤더',
        summary: '상단 헤더·모드 바·하단 푸터 높이를 대폭 줄이고, 좌측 채팅방 목록을 메인 화면처럼 플랫하게 정리했어요. 불필요한 상단 상태바·입력 라벨·완료 기록 비우기 버튼을 걷어내고, [응답 완료] 도구 로그와 토큰 상세는 기본 접힘(클릭 시 펼치기)으로 바꿔 대화창이 훨씬 넓고 쾌적해졌어요. OpenAI 호환 프로필에 선택적 Copilot-Integration-Id 입력란과 GitHub 프리셋 주소도 반영되었어요.',
        howToUse: '상단 [AI 에이전트]를 열면 넓은 대화창으로 바로 대화할 수 있고, 세부 설정·프리셋·최상단 프롬프트는 상단 플랫 버튼을 눌러 필요할 때만 펼쳐 쓰세요.',
        whereToFind: '상단 [AI 에이전트] 창 / [설정 → 내장 AI API]',
        aiSupport: '자유 대화·폴더 일괄 실행 모두에 접기/펼치기 로그와 깔끔한 레이아웃이 적용돼요.',
        manualControl: '응답 완료 줄을 클릭해 도구 호출 내역과 입력/출력/합계 토큰을 언제든 펼쳐 볼 수 있고, [세부 설정]에 마우스를 올리면 현재 설정 요약이 표시돼요.',
      },
      {
        title: '캐릭터 삭제 안전장치 (하단 삭제 제거 · 2단계 확인) & 휴지통 실행 취소 복구',
        summary: '에셋 생성을 누르다 실수로 캐릭터를 지우는 사고를 막기 위해 하단 생성 바의 원클릭 [캐릭터 삭제] 버튼을 완전히 제거했어요. 이제 좌측 사이드바 캐릭터 우클릭 → 2단계 확인창으로만 삭제되며, 삭제된 캐릭터는 이미지·프리셋·레퍼런스·롤백 기록까지 그대로 [휴지통]에 보관돼 즉시 [실행 취소]하거나 언제든 복구할 수 있어요. 우측 [프리셋 삭제]에도 2단계 확인이 추가됐어요.',
        howToUse: '실수로 캐릭터를 지웠을 때 화면 하단에 뜨는 [실행 취소 (복구)] 버튼을 바로 누르거나, 좌측 [휴지통 (복구)] 버튼 · [롤백 → 휴지통] 탭에서 클릭 한 번으로 원상 복구하세요.',
        whereToFind: '삭제: 좌측 캐릭터 목록 우클릭 → [캐릭터 삭제] / 복구: 삭제 직후 [실행 취소] 배너, 좌측 사이드바 [휴지통 (복구)], [롤백 → 휴지통] 탭',
        aiSupport: '사용자 전용 UI 안전장치예요. [설정 → 저장공간] 정리 시에도 휴지통에 보관 중인 캐릭터의 이미지는 자동으로 보호돼요.',
        manualControl: '휴지통에서 [복구]로 원래 폴더에 되살리거나, 디스크 용량을 비우고 싶을 때만 2단계 확인 후 [영구 삭제] · [휴지통 비우기]를 실행할 수 있어요.',
      },
      {
        title: '대기열 개선 (대기 작업만 정확히 집계) & 1순위 올리기 (이미지·캐릭터)',
        summary: '대기열 삭제 버튼이 이미 끝난 과거 완료 기록까지 합쳐 표시하던 문제를 해결해, 이제 실제 대기·진행 중인 작업만 정확히 집계·삭제해요(완료 기록은 자동 정리 + 별도 버튼). 또한 [이 이미지 1순위] / [이 캐릭터 1순위] 버튼으로 먼저 보고 싶은 이미지나 캐릭터를 대기열 맨 앞으로 즉시 끌어올릴 수 있어요.',
        howToUse: '대기열 창에서 진행·대기 목록이 실제 실행 순서(#1 다음, #2...)대로 표시돼요. 먼저 뽑고 싶은 항목의 [1순위] 또는 [캐릭터 1순위] 버튼을 누르거나, 우측 편집 패널의 [1순위로 올리기]를 누르면 현재 생성 중인 1장 직후 바로 생성돼요.',
        whereToFind: '하단 [대기열] 창 (상단 캐릭터 1순위·대기 삭제 바 / 각 대기 행의 [1순위]·[캐릭터 1순위]) 및 우측 편집 패널의 [1순위로 올리기]',
        aiSupport: 'AI가 queue_generation으로 올려둔 대량 대기열에서도 사용자가 원하는 이미지·캐릭터를 실시간으로 1순위로 끌어올려 먼저 확인할 수 있어요.',
        manualControl: '여러 번 1순위로 올리면 가장 최근에 올린 항목이 최우선(#1)이 되며, 캐릭터 단위로 올리면 해당 캐릭터 프리셋들의 원래 순서는 그대로 유지된 채 맨 앞으로 이동해요.',
      },
      {
        title: '기존 이미지 WebP 제자리 고속 압축 교체 (~11배 가속)',
        summary: '저장된 PNG/JPG 이미지를 제자리에서 WebP(품질 50~100 또는 무손실)로 일괄 압축 교체해 디스크 용량을 80~90% 절감할 수 있으며, 전체 CPU 코어 병렬 처리와 배치 WAL 커밋으로 변환 속도를 약 11배(초당 150장 이상) 끌어올렸어요.',
        howToUse: '상단 [설정 → 저장공간] 탭에서 대상 범위(채택 이미지 / 히스토리 / 레퍼런스)와 품질을 고르고 압축 교체를 실행하면 실시간 속도와 남은 시간(ETA)이 표시돼요.',
        whereToFind: '상단 [설정] → [저장공간] 탭 → [기존 이미지 WebP 압축 교체]',
        aiSupport: '사용자 전용 로컬 스토리지 최적화 기능이에요. 변환 후에도 기존 URL·프리셋 연결과 투명 알파 채널이 무손실로 유지돼요.',
        manualControl: '레퍼런스 제외 옵션과 품질(또는 무손실) 설정을 직접 선택할 수 있어요.',
      },
    ],
  },
  {
    version: '0.3.13',
    date: '2026-12-13',
    headline: 'NAI 멀티 캐릭터(캐릭터 1~6) 하이브리드 지원, 내장 AI 스트리밍 ON/OFF, AI 레퍼런스 관리, 폴더 복장별 포즈 중복 금지, 이미지 전체 삭제 & MCP 빈 프리셋 생성',
    items: [
      {
        title: 'AI 검수·문제해결·프롬프트 디버깅 가이드 모듈 & 프리셋 묶음 카탈로그(영문)',
        summary: 'AI가 갈피를 못 잡거나 결과물이 자꾸 이상할 때 참고하는 [AI 검수·문제해결·프롬프트 디버깅 가이드] 모듈(기본 ON)과, 빈 슬롯 묶음을 추가하는 [프리셋 묶음 카탈로그·구도 가이드] 모듈(기본 OFF · 영문 본문)이 내장되었어요.',
        howToUse: '[모듈] 버튼에서 켜고 끌 수 있으며, AI가 대량 작업 전 검수·원인 진단·구도 밖 오브젝트(예: upper body에 신발) 제거·비대 프롬프트 정리가 필요할 때 read_module로 바로 참고해요.',
        whereToFind: '상단 [모듈] 버튼 → 내장 가이드 모듈 목록',
        aiSupport: '내장 AI 에이전트와 외부 MCP 모두 list_modules로 확인하고 필요 시 read_module로 본문을 읽어 적용해요. 카탈로그 모듈을 ON하면 add_preset_pack 도구로 빈 프리셋 묶음도 추가할 수 있어요.',
        manualControl: '[모듈] 창에서 언제든 ON/OFF하거나 본문을 직접 수정하고 기본값으로 복원할 수 있어요.',
      },
      {
        title: '편집 패널 드래그 크기 조절 · 상단 화면 정리 · AI 완성/미생성/알림 상태 조회',
        summary: '오른쪽 편집 패널(감정 프리셋·캐릭터 디자인·캐릭터 시트) 왼쪽 경계를 드래그해 원하는 너비로 자유롭게 조절할 수 있어요. 불필요한 디자인 보기 버튼과 설정 요약 바를 제거해 화면을 넓히고, 롤백 버튼을 전체·완성·미생성·알림 탭 옆으로 옮겼어요. 또한 알림(미확인 새 이미지) 상태가 서버와 동기화되어 AI가 완성/미생성/알림 프리셋을 직접 조회할 수 있어요.',
        howToUse: '편집 패널 왼쪽 경계선을 좌우로 끌어 크기를 조절(더블클릭 시 기본 크기)하세요. AI에게 "알림 부분 전부다 수정해줘", "미생성 프리셋만 다시 짜줘"처럼 자연어로 바로 지시할 수 있어요.',
        whereToFind: '우측 편집 패널 왼쪽 경계 드래그 핸들 / 에셋 탭 바(전체·완성·미생성·알림) 오른쪽의 [롤백] 버튼',
        aiSupport: '내장 AI 에이전트와 외부 MCP 모두 list_characters·read_character·get_design_brief에서 completed/uncreated/hasAlert·alertKeys를 조회할 수 있어요.',
        manualControl: '패널 너비는 브라우저에 자동 저장되며, 알림 확인 및 [알림 모두 끄기] 시 서버에도 즉시 동기화돼요.',
      },
      {
        title: '설정 → 저장공간 정리 & 기존 이미지 WebP 압축 교체',
        summary: 'data 폴더에 쌓이는 이전 이미지 기록(히스토리), 과거 내보내기 폴더(data/exports), 잔여 에셋·백업 용량을 정리할 수 있고, 저장된 기존 PNG/JPG 이미지를 제자리에서 WebP(품질 50~100 또는 무손실)로 일괄 압축 교체해 디스크 용량을 80~90%까지 절감할 수 있어요.',
        howToUse: '설정 → [저장공간] 탭을 열면 채택된 이미지·레퍼런스(자동 보호)와 정리 가능한 항목별 용량이 바로 계산돼요. 필요한 항목의 삭제 버튼을 두 번 눌러(안전 확인) 비우면 돼요.',
        whereToFind: '상단 [설정] → [저장공간] 탭',
        aiSupport: '사용자 전용 로컬 파일 정리 기능이에요. 현재 채택된 프리셋 이미지와 레퍼런스는 이중 검사로 절대 삭제되지 않도록 보호돼요.',
        manualControl: '이전 이미지 기록 삭제 / 과거 내보내기 폴더 삭제 / 잔여 에셋·백업 삭제(+ SQLite VACUUM 최적화)를 개별 또는 안전 일괄 정리로 실행할 수 있어요.',
        cautions: '이전 이미지 기록을 삭제하면 현재 채택된 이미지는 그대로 유지되지만, 더블클릭 [이전 기록으로 되돌리기] 목록은 비워져요.',
      },
      {
        title: '내장 AI 에이전트 SSE 스트리밍 응답 (ON / OFF 토글)',
        summary: 'OpenRouter·OpenAI·Google Gemini·Vertex AI·Anthropic Claude 전 프로바이더에서 SSE 스트리밍으로 응답을 받을 수 있어요. 긴 추론 모델·Flex 모드에서도 keep-alive로 연결을 유지하고, OpenRouter reasoning_details 멀티턴 보존·실시간 진행 상태 표시(추론 중/도구 작성 중 글자 수)·대량 프리셋 20~25개 자동 분할 저장 지침으로 타임아웃을 방지해요.',
        howToUse: '기본으로 ON 상태예요. 평소처럼 AI 에이전트를 쓰시면 되고, 스트리밍을 지원하지 않는 특수 프록시나 구형 로컬 서버를 쓸 때만 OFF(일반)로 전환하세요.',
        whereToFind: '프로필 기본값: [설정 → 내장 AI API → 프로필 추가/수정 → 스트리밍 응답 사용] / 즉시 전환: [AI 에이전트 → 세부 설정 → 스트리밍 ON/OFF]',
        aiSupport: '내장 AI 에이전트(자유 대화·폴더 일괄 실행)에서 OpenAI 호환·Gemini·Vertex·Anthropic 모두 자동 지원하며, 응답이 일반 JSON으로 와도 자동으로 호환 처리해요.',
        manualControl: '채팅 중에도 [세부 설정] 바에서 [ON (추천)] / [OFF (일반)] 버튼으로 턴마다 즉시 바꿀 수 있고, 프로필별 기본값도 저장할 수 있어요.',
        cautions: '스트리밍이 켜져 있어도 서버에서 5분(300초) 동안 아무 데이터·keep-alive도 오지 않으면 안전하게 중단 후 자동 재시도해요.',
      },
      {
        title: 'NAI 멀티 캐릭터 (캐릭터 1~6 · 하이브리드 Base + 캐릭터별 프롬프트)',
        summary: 'NovelAI V4.5/V5의 공식 다중 캐릭터(v4_prompt.caption.char_captions) 기능을 하이브리드 방식으로 지원해요. 커플·단체 팩은 [캐릭터 시트]의 기본 동반 캐릭터로, 특정 컷 투샷은 [감정 프리셋]에서 개별 추가해 최대 6명까지 색·외형 섞임 없이 분리 생성할 수 있어요.',
        howToUse: '기존 1인 캐릭터에 투샷 몇 장만 넣고 싶으면 해당 프리셋에서 [+ 캐릭터 추가]를, 아예 커플·단체 팩 전체를 짤 때는 [캐릭터 시트 → 기본 동반 캐릭터]에 스튜디오의 다른 캐릭터를 연결하거나 직접 추가하세요. AI 자동 배치와 통합 5×5 수동 좌표 배치 모두 지원해요.',
        whereToFind: '오른쪽 상세 편집 → [감정 프리셋]의 [+ 캐릭터 추가 (투샷·단체)] / [캐릭터 시트]의 [기본 동반 캐릭터 (0 / 5)]',
        aiSupport: '내장 AI 에이전트와 외부 MCP 모두 apply_character_plan의 companionCharacters, presets[].basePrompt, presets[].characters[](linkedProjectId/companionId/직접 입력)로 Base와 캐릭터 1~6 프롬프트 및 source#/target#/mutual# 상호작용 태그를 자동 분리 작성할 수 있어요.',
        manualControl: '프리셋에서 [+ 캐릭터 추가]를 누르면 공통 장면(Base), 캐릭터 1, 캐릭터 2~6 입력칸과 [AI 자동 배치 / 수동 좌표 배치] 전환 버튼이 나타나요. 기본 동반 캐릭터는 프리셋별로 [이 프리셋에 포함] 체크를 꺼서 단독 컷으로 뺄 수도 있어요.',
        cautions: '스튜디오의 다른 캐릭터를 연결(linkedProjectId)하면 외형 프롬프트·자연어·네거티브만 상속되며, 레퍼런스 이미지는 사용자가 명시적으로 지시하지 않는 한 자동 복사·이동되지 않아요.',
      },
      {
        title: 'AI 레퍼런스 관리 도구 (manage_references)',
        summary: '내장 AI 에이전트와 외부 MCP가 사용자 지시에 따라 다른 캐릭터의 레퍼런스를 복사하거나 프리셋 이미지·로컬 파일을 레퍼런스로 등록·설정 변경·삭제할 수 있어요.',
        howToUse: '"A 캐릭터 레퍼런스를 이 폴더 전체에 그대로 넣어줘", "각 캐릭터 neutral 이미지를 본인 레퍼런스로 등록해 줘"처럼 자연어로 지시하면 한 번에 처리해요.',
        whereToFind: '내장 [AI 에이전트] 대화창 및 외부 MCP(Codex·Antigravity·RisuAI)의 manage_references 도구',
        aiSupport: '내장 AI 에이전트와 외부 MCP 모두 지원해요. 사용자가 명시적으로 요청하지 않으면 AI가 임의로 레퍼런스를 건드리지 않도록 보호되어 있어요.',
        manualControl: '수동으로 관리할 때는 상단 [레퍼런스] 버튼에서 기존과 동일하게 추가·조절·삭제할 수 있고, AI 변경 전 자동 롤백 스냅샷도 남아요.',
        cautions: '외부 MCP(Codex·Antigravity)에서 새로 추가된 도구가 안 보일 때는 앱 재시작 또는 MCP 새로고침 후 새 대화에서 사용해 주세요.',
      },
      {
        title: '폴더 내 복장별 같은 프리셋 포즈 중복 금지 (30% 일치 제한 · 3개마다 리셋)',
        summary: '한 폴더 안에서 같은 캐릭터의 복장별 항목을 만들 때, 동일 프리셋 키(예: happy끼리)의 프롬프트·자연어 지침이 30% 이상 일치하면 반려해 다양한 포즈를 유도해요. 3개 복장이 지나면 4번째부터 비교 기록이 자동 리셋되어 복장이 많아도 포즈가 막히지 않아요.',
        howToUse: '설정에서 토글을 켜 두면 1~3번째 복장끼리 서로 30% 미만으로 다르게 짜이고, 4번째 복장부터는 리셋되어 새 3개 묶음으로 자유롭게 설계할 수 있어요.',
        whereToFind: '[설정 → 생성 설정 → 폴더 내 복장별 같은 프리셋 포즈 중복 금지 (30% 제한 · 3개마다 리셋)]',
        aiSupport: '내장 AI 에이전트(폴더 일괄 설계 시 자동 1명씩 순차 실행)와 외부 MCP 모두 get_design_brief의 siblingPresetPoses에 현재 3개 사이클의 기존 포즈만 공유되며, 30% 이상 겹치면 apply_character_plan이 400 오류로 재작성을 요구해요.',
        manualControl: '[설정 → 생성 설정]에서 토글을 켜거나 끄고 [설정 저장]을 누르세요. 미분류 캐릭터에는 적용되지 않아요.',
      },
      {
        title: '이미지 전체 삭제 버튼 & MCP 캐릭터 생성 시 빈 프리셋 기본화',
        summary: '에셋 툴바의 [프리셋 전체 삭제] 옆에 프리셋과 레퍼런스를 유지한 채 이미지만 전부 지우는 [이미지 전체 삭제] 버튼이 추가됐어요. 또한 AI(MCP)가 create_character로 새 캐릭터를 만들 때 불필요한 기본 16개 감정 슬롯이 자동 생성되지 않고 빈 목록으로 깔끔하게 생성돼요.',
        howToUse: '프롬프트는 그대로 두고 이미지만 싹 비운 뒤 다시 뽑고 싶을 때 [이미지 전체 삭제]를 쓰세요. AI로 커스텀 프리셋 캐릭터를 만들 때도 더 이상 기본 16개를 지울 필요가 없어요.',
        whereToFind: '에셋 보드 상단 툴바의 [이미지 전체 삭제] 버튼 (프리셋 전체 삭제 바로 오른쪽)',
        aiSupport: 'create_character는 기본적으로 빈 프리셋 목록(presets: [])으로 생성하며, 기본 16개 감정 슬롯이 필요할 때만 includeDefaultPresets: true를 전달하면 돼요.',
        manualControl: '[이미지 전체 삭제] 클릭 → [정말 이미지 N장 전체 삭제] 확인으로 안전하게 삭제되며, 삭제 후 바로 [작성된 프리셋 생성]으로 재생성할 수 있어요.',
      },
    ],
  },
  {
    version: '0.3.12',
    date: '2026-12-06',
    headline: 'GPT·Gemini 이미지 생성 & MCP 빈 슬롯 연결, NAI 인물 위치 위임, Vertex AI 공식 지원, 상세 설정 자동 저장, AI 채팅 Undo',
    items: [
      {
        title: 'GPT / Gemini(·Vertex) 직접 이미지 생성 & MCP 빈 슬롯 이미지 연결',
        summary: 'NovelAI 외에도 OpenAI GPT 이미지(gpt-image-1 / 1.5)와 Google Gemini · Vertex 이미지(gemini-2.5-flash-image / gemini-3-pro-image-preview)로 스튜디오 안에서 바로 생성할 수 있어요. 또한 외부 MCP(Codex·Antigravity)가 만든 이미지를 빈 프리셋에 바로 꽂아 넣는 import_preset_image 도구가 추가됐어요.',
        howToUse: 'NAI로 표현하기 까다로운 소품·텍스트·특수 구도만 골라서 GPT나 Gemini로 생성하고, "원본 보관 + 목표 해상도 자동 적용"을 켜 두면 832×1216 같은 기존 NAI 규격에 맞춰 깔끔하게 섞어 쓸 수 있어요.',
        whereToFind: '오른쪽 상세 편집의 [GPT / Gemini 생성] 버튼, 에셋 보드 다중 선택 상단 바 또는 우클릭 메뉴의 [GPT / Gemini로 생성]',
        aiSupport: '외부 AI(Codex·Antigravity MCP)는 import_preset_image 도구(fitTargetSize: true 지원)로 빈 슬롯과 기존 슬롯 모두에 이미지를 연결할 수 있어요. 스튜디오 내장 생성은 [설정 → 내장 AI API]에 등록한 OpenAI/Gemini/Vertex 키를 그대로 재사용해요.',
        manualControl: '프리셋 1개 또는 여러 개를 선택한 뒤 [GPT / Gemini 생성]을 눌러 엔진·프로필·모델·품질/해상도·참고 이미지 전달 여부를 골라 생성하세요.',
        cautions: 'GPT·Gemini 직접 생성은 등록한 OpenAI/Google 계정의 API 크레딧을 사용해요. 외부 MCP(Antigravity·Codex)에서 import_preset_image를 쓰려면 MCP 서버를 한 번 새로고침해 주세요.',
      },
      {
        title: 'NAI 인물 위치 조절 (AI 위임 토글 + 5×5 그리드)',
        summary: 'NovelAI V4.5/V5의 공식 캐릭터 좌표 기능(v4_prompt.caption.char_captions + centers + use_coords)을 지원해요. 설정 토글로 AI에게 위치 조절을 위임할지 켜고 끌 수 있어요.',
        howToUse: '대화 씬이나 풍경·연출 구도에서 캐릭터를 좌측·우측·하단 등으로 자연스럽게 배치하고 싶을 때 토글을 켜 두면 AI가 프리셋별 좌표를 함께 설계해 줘요.',
        whereToFind: 'AI 위임 토글: [설정 → 생성 설정 → AI에게 인물 위치 조절 위임] / 수동 위치 조절: 오른쪽 상세 편집의 [인물 위치 (NAI 좌표)] 5×5 그리드',
        aiSupport: '설정 토글을 ON으로 켜면 내장 AI 에이전트와 외부 MCP 모두 apply_character_plan의 presets[].characterPosition({ x, y }: 0~1)으로 인물 좌표를 지정할 수 있어요. OFF면 AI 지정이 자동 차단돼요.',
        manualControl: '상세 편집의 A1~E5 5×5 그리드 칸을 클릭하거나 X/Y(0.00~1.00) 숫자를 입력하면 즉시 자동 저장돼요. [미지정으로 해제]를 누르면 기본 구도로 돌아가요.',
        cautions: 'V4.5는 내부적으로 5×5 그리드 중심으로 맞춰지며 V5는 연속 좌표를 더 세밀하게 반영해요. 설정 토글을 바꾼 뒤에는 [설정 저장]을 꼭 눌러 주세요.',
      },
      {
        title: 'Google Vertex AI 공식 지원 (API 키 · 서비스 계정 JSON) 및 400 오류 해결',
        summary: '내장 AI API에 Google Vertex AI가 정식 추가되어 API 키(Vertex Express)와 GCP 서비스 계정 JSON(.json 파일 불러오기 포함) 둘 다 쓸 수 있어요. 또한 25개 MCP 툴 스키마와 내장 Gemini/Vertex 호출에서 400 INVALID_ARGUMENT를 유발하던 원인들을 전부 제거했어요.',
        howToUse: 'GCP 크레딧이나 Vertex Express 키가 있다면 [Vertex AI (API 키)] 또는 [Vertex AI (JSON)] 빠른 프리셋 칩을 눌러 바로 연결하세요. Gemini 2.5/3 모델은 리전을 global로 두는 걸 추천해요.',
        whereToFind: '[설정 → 내장 AI API → 새 AI API 프로필 추가]의 빠른 프리셋 칩 및 API 형식 드롭다운',
        aiSupport: '내장 AI 에이전트(자유 대화·폴더 일괄)와 내장 Gemini 이미지 생성에서 바로 사용할 수 있고, RisuAI 등 외부 MCP 브릿지가 Vertex AI를 호출할 때 발생하던 스키마 400 오류도 함께 해결됐어요.',
        manualControl: '인증 방식에서 [API 키 방식] 또는 [서비스 계정 JSON 방식]을 고른 뒤 키를 붙여넣거나 [.json 파일 불러오기]를 누르면 project_id와 이메일이 자동 인식돼요. 저장 후 [연결 테스트]로 확인하세요.',
        cautions: '서비스 계정 JSON 키는 로컬 PC에 DPAPI + AES-256-GCM으로 암호화 저장되지만, 원본 .json 파일 자체를 외부에 공유하지 않도록 주의해 주세요.',
      },
      {
        title: '상세 설정(감정 프리셋 · 캐릭터 시트) 자동 저장',
        summary: '오른쪽 상세 편집 패널에서 수동으로 수정할 때 더 이상 [프리셋 저장]이나 [캐릭터 저장] 버튼을 누르지 않아도 바로 자동 적용돼요.',
        howToUse: '구도·해상도 칩이나 토글을 누르면서 빠르게 여러 프리셋을 손볼 때 클릭 한 번마다 즉시 반영되어 작업 속도가 훨씬 빨라져요.',
        whereToFind: '오른쪽 상세 편집 패널의 [감정 프리셋] 탭과 [캐릭터 시트] 탭 전체',
        aiSupport: '수동 편집 전용 편의 기능이에요. 자동 저장된 최신 내용은 AI가 다음 조회 시 바로 읽어 가요.',
        manualControl: '토글·퀵칩·그리드는 클릭 즉시, 텍스트·숫자 입력은 입력을 멈춘 뒤 약 0.45초 또는 다른 칸/프리셋으로 이동할 때 자동 저장돼요. 상단에 "✓ 자동 적용" 표시가 떠요.',
        cautions: '파일명 키가 비어 있거나 다른 프리셋과 중복되면 오류 안내가 뜨고 저장이 보류돼요. 올바른 키로 고치면 즉시 다시 자동 저장돼요.',
      },
      {
        title: '프리셋 키(key) 변경 시 이미지 보존 & AI 전용 rename_presets 도구',
        summary: '이미지가 이미 생성된 프리셋의 파일명 키(key)를 도중에 바꿔도 기존 이미지와 히스토리가 사라지지 않아요. 롤백 시에도 프리셋 ID 기준으로 이미지를 안전하게 유지해요.',
        howToUse: '내보내기 파일명 규칙을 나중에 통일하고 싶을 때 이미지 재생성 없이 키 이름만 깔끔하게 일괄 정리할 수 있어요.',
        whereToFind: '수동: 상세 편집의 [파일명 키] 입력란 / AI: 내장 AI 에이전트 또는 외부 MCP의 rename_presets 도구',
        aiSupport: '내장 AI와 외부 MCP 모두 rename_presets 도구(키 맞바꾸기 포함) 또는 apply_character_plan의 presetId/previousKey로 이미지를 100% 보존한 채 키를 바꿀 수 있어요.',
        manualControl: '상세 편집에서 [파일명 키]를 원하는 영문 소문자 키로 바꾸면 자동 저장되며 기존 이미지는 그대로 유지돼요.',
        cautions: '외부 MCP에서 rename_presets를 쓰려면 MCP 연결을 한 번 새로고침해 주세요.',
      },
      {
        title: '내장 AI 에이전트 이전 응답 되돌리기(Undo) & 특정 프리셋만 ZIP 내보내기',
        summary: 'AI 에이전트 자유 대화에서 직전 응답으로 되돌리는 Undo 버튼과 이전 AI 말풍선으로 바로 점프하는 기능이 추가됐어요. 또 AI가 export_assets로 특정 프리셋 키(예: eating, drinking)만 골라 ZIP으로 묶어 내보낼 수 있어요.',
        howToUse: 'AI가 의도와 다르게 답했을 때 새 채팅방을 파지 않고 [이전 응답으로 (Undo)]를 눌러 질문을 살짝 고쳐 바로 다시 보낼 수 있어요.',
        whereToFind: 'Undo: [AI 에이전트] 창 하단 [이전 응답으로 (Undo)] 버튼 및 이전 AI 말풍선 우측 상단 [이 응답으로 돌아가기]',
        aiSupport: 'AI에게 "미노리 폴더에서 eating이랑 drinking 프리셋만 ZIP으로 내보내 줘"처럼 말하면 export_assets(presetKeys)로 한 번에 추출해 줘요.',
        manualControl: '하단 [이전 응답으로 (Undo)]를 누르면 마지막 질문·응답이 취소되고 내 질문이 입력창에 다시 채워져요. 여러 턴 전으로 가려면 해당 AI 말풍선의 [이 응답으로 돌아가기]를 누르세요.',
        cautions: '대화 Undo는 채팅 기록과 AI 컨텍스트만 되돌려요. AI가 이미 수정한 캐릭터·프리셋 데이터 자체를 되돌리려면 바로 옆의 [결과 롤백] 버튼을 함께 사용해 주세요.',
      },
    ],
  },
  {
    version: '0.3.11',
    date: '2026-12-05',
    headline: '와이드 다중 채팅 AI 에이전트, 내장 Nyoru Studio 프리셋, 공통 디자인 분리 토글, 새 이미지 알림 탭 & 검수 월드컵 뒤로가기',
    items: [
      {
        title: '프리셋별 공통 캐릭터 디자인 분리 토글 (detachCharacterDesign)',
        summary: '특정 프리셋에서 공통 외형 태그·자연어·캐릭터 네거티브를 빼고 단독 프롬프트로만 생성할 수 있어요.',
        howToUse: '평소 의상과 완전히 다른 복장, 특수 장면, 2인 이상 구도처럼 공통 외형 태그와 충돌하는 프리셋에 켜 두면 깔끔하게 생성돼요.',
        whereToFind: '오른쪽 상세 편집 → [공통 캐릭터 디자인에서 분리 (독립 프롬프트)] 토글',
        aiSupport: '내장 AI와 외부 MCP 모두 apply_character_plan의 presets[].detachCharacterDesign: true로 자동 설정할 수 있어요.',
        manualControl: '상세 편집에서 토글을 켜고 해당 프리셋의 태그 칸에 인물과 장면 태그를 직접 적어 주세요.',
        cautions: '스튜디오 공통 화풍·퀄리티·배경 설정은 분리 상태에서도 그대로 유지돼요.',
      },
      {
        title: '새 이미지 알림 점 · 알림 탭 · 검수 월드컵 뒤로가기',
        summary: '새로 생성된 이미지에 알림 점이 표시되고, [알림] 탭에서 아직 확인하지 않은 새 이미지만 모아 볼 수 있어요. 검수 월드컵에서도 실수 시 뒤로가기(Z)가 가능해졌어요.',
        howToUse: '대량 생성 후 [알림] 탭에서 새 결과물을 하나씩 확인하거나 [검수 월드컵]을 돌리면 알림 점이 자동으로 정리돼요.',
        whereToFind: '에셋 보드 상단의 [알림] 탭, [알림 모두 끄기] 버튼, [검수 월드컵] 창 하단 뒤로가기 버튼',
        aiSupport: 'UI 확인·검수 전용 기능이에요.',
        manualControl: '[알림] 탭에서 이미지를 눌러 확인해도 탭이나 캐릭터를 바꿀 때까지 목록이 바로 사라지지 않으며, 한 번에 지우려면 [알림 모두 끄기]를 누르세요.',
      },
    ],
  },
];

export function formatReleaseNotesMarkdown(entry: ReleaseEntry): string {
  const lines: string[] = [
    `## Nyoru Studio v${entry.version} (${entry.date})`,
    '',
    `> ${entry.headline}`,
    '',
  ];
  for (const item of entry.items) {
    lines.push(`### ✨ ${item.title}`);
    lines.push(`- **업데이트 내용**: ${item.summary}`);
    lines.push(`- **어떻게 쓰면 좋아요**: ${item.howToUse}`);
    lines.push(`- **어디에 있어요**: ${item.whereToFind}`);
    lines.push(`- **AI 사용 가능 여부**: ${item.aiSupport}`);
    lines.push(`- **수동 설정 방법**: ${item.manualControl}`);
    if (item.cautions) lines.push(`- **⚠️ 주의할 점**: ${item.cautions}`);
    lines.push('');
  }
  return lines.join('\n').trim();
}
