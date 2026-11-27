# NAI 프롬프트용 태그 의미·별칭 조사

조사일: 2026-11-20. 범위: NovelAI 공식 설명, Danbooru 운영 도메인의 위키와 공개 태그 메타데이터. 이미지 게시물은 조회하지 않았다. `safebooru.donmai.us` 링크는 같은 Danbooru 서비스의 안전 보기 위키다.

## 적용할 결론

1. **태그 목록에 있다는 것, 현재 쓰이는 태그라는 것, 뜻이 맞다는 것, 특정 NAI 모델에서 잘 작동한다는 것은 별개다.** NovelAI는 알려진 태그가 도움이 된다고 설명하지만 태그만으로 작성할 필요는 없다고 한다. 자동완성에 없다는 이유만으로 무효라고 판단하지 않는다. 이 프로젝트의 V4.5 태그 전용·V5 태그+자연어는 사용자 요구에 따른 작성 정책이다. [NovelAI 태그](https://docs.novelai.net/en/image/tags/), [기본 사용법](https://docs.novelai.net/en/image/basics/)
2. V4 이상 태그는 소문자, 태그 사이에는 쉼표와 공백을 사용한다. 자연어는 일반적인 영어 문법을 따른다. Danbooru `brown_eyes`를 NAI 예시 표기 `brown eyes`로 정리하되, `o_o` 같은 표정 기호까지 일괄 파괴하면 안 된다. 공식 자료에서 모든 밑줄을 금지하는 보편 규칙을 확인한 것은 아니다. [NovelAI FAQ](https://docs.novelai.net/en/faq/), [캐릭터 만들기](https://docs.novelai.net/en/image/tutorial-charactercreation/)
3. 감정 슬롯의 이름은 출력 파일 식별자다. `contempt` 슬롯이라고 생성 프롬프트에 그대로 `contempt`를 넣을 필요는 없다. 감정을 얼굴·입·시선·몸짓으로 구체화하고 뜻이 맞는 표현을 골라야 한다. 아래 의미 구분은 캐릭터를 획일화하는 고정 템플릿이 아니다.
4. `beautiful detailed eyes`처럼 구체적 구조를 지정하지 않는 수식어를 공식 특수 태그인 것처럼 설명하지 않는다. 눈매, 홍채 색, 동공 형태, 흰자, 눈꺼풀 상태를 구분해 설계한다. 화풍·품질은 사용자가 소유한 설정이므로 이 조사 결과를 이유로 추가하지 않는다. 공식 캐릭터 가이드에도 눈 색과 동공 형태가 별도 항목이다. [캐릭터 만들기](https://docs.novelai.net/en/image/tutorial-charactercreation/)

## 검증한 의미 구분

| NAI에 넣을 표기 | 의미와 주의점 | 1차 출처 |
| --- | --- | --- |
| `tareme` | 바깥 눈꼬리가 안쪽보다 낮은 구조. 졸려서 눈을 감는 상태가 아니다. | [위키](https://safebooru.donmai.us/wiki_pages/tareme) |
| `tsurime` | 바깥 눈꼬리가 올라간 구조. 분노라는 감정 자체를 지정하는 말이 아니다. | [위키](https://safebooru.donmai.us/wiki_pages/tsurime) |
| `half-closed eyes` | 눈이 부분적으로 감긴 상태. 졸림 외에도 여러 표정에 쓴다. | [위키](https://safebooru.donmai.us/wiki_pages/half-closed_eyes) |
| `narrowed eyes` | 좁게 보이는 눈. 타고난 구조나 눈을 감은 결과일 수 있어 원인을 확인해야 한다. | [위키](https://safebooru.donmai.us/wiki_pages/narrowed_eyes) |
| `jitome` | 윗눈선이 평평하게 그려진 눈. 무기력·무표정·지루함·거만함 등과 연결된다. | [위키](https://safebooru.donmai.us/wiki_pages/jitome) |
| `sanpaku` | 편히 뜬 상태에서도 홍채 주변 세 방향의 흰자가 두드러지는 눈. 작은 동공과 동일하지 않다. | [위키](https://safebooru.donmai.us/wiki_pages/sanpaku) |
| `constricted pupils` | 평소보다 작아진 동공. 눈 전체 크기나 홍채 크기와 구분한다. 공포·놀람·밝은 빛 등의 상태와 연결될 수 있다. | [위키](https://safebooru.donmai.us/wiki_pages/constricted_pupils) |
| `squinting` | 더 잘 보거나 강한 빛에 반응하는 등 눈을 부분적으로 감고 찡그리는 행위. | [위키](https://safebooru.donmai.us/wiki_pages/squinting) |
| `brown eyes` | 눈 색 지정. 눈 크기·눈매·동공 형태는 따로 설계한다. | [NAI 공식](https://docs.novelai.net/en/image/tutorial-charactercreation/) |
| `slit pupils` | 동공 형태 지정. 눈 전체를 좁게 뜨는 것과 구분한다. | [NAI 공식](https://docs.novelai.net/en/image/tutorial-charactercreation/) |
| `disdain` | 상대를 열등하다고 판단하는 경멸. 자기만족에 초점을 두는 `smug`와 구분한다. | [위키](https://safebooru.donmai.us/wiki_pages/disdain) |
| `annoyed` | 비교적 약한 짜증·성가심. 강한 분노와 같은 강도로 취급하지 않는다. | [위키](https://safebooru.donmai.us/wiki_pages/annoyed) |
| `smug` | 자신이나 처지에 대한 만족·우월감. 타인을 비웃는 행동을 반드시 포함하지 않는다. | [위키](https://safebooru.donmai.us/wiki_pages/smug) |
| `smirk` | 한쪽 입꼬리가 올라간 거만한 미소. 수줍은 미소의 보편 대체어가 아니다. | [위키](https://safebooru.donmai.us/wiki_pages/smirk) |
| `sneer` | 상대를 비웃는 강한 경멸의 웃음. 웃지 않는 경멸이나 단순 분노를 전부 이 태그로 뭉치지 않는다. | [위키](https://safebooru.donmai.us/wiki_pages/sneer) |
| `pout` | 입술을 한쪽으로 내밀어 불만을 보이는 표정. 볼을 부풀리는 것과 구분한다. | [위키](https://safebooru.donmai.us/wiki_pages/pout) |
| `averting eyes` | 의도적으로 시선을 피한다. 부끄러움 외에 화·짜증에도 가능하다. | [위키](https://safebooru.donmai.us/wiki_pages/averting_eyes) |
| `looking to the side` | 캐릭터 정면 기준 옆을 보는 방향. 의도적인 시선 회피와 다르다. | [위키](https://safebooru.donmai.us/wiki_pages/looking_to_the_side) |

예를 들어 원래 올라간 눈꼬리를 유지하면서 짜증을 내는 캐릭터라면 `tsurime`는 고유 디자인, `annoyed`는 해당 감정 표현의 역할이다. 모든 표정에 `half-closed eyes`나 `constricted pupils`를 고정해서 붙이면 상태까지 고정된다. 이 판단은 위 정의를 조합한 설계 해석이며, 실제 이미지 결과를 보장하는 공식 조합법은 아니다.

## NovelAI가 공식적으로 바꾼 표기

`v → peace sign`, `double v → double peace`, `|_| → bar eyes`, `\||/ → open \m/`, `:|` 및 `;| → neutral face`, `<|> <|> → neco-arc eyes`, `eyepatch bikini → square bikini`, `tachi-e → character image`. Danbooru의 현재 별칭만 보고 이 NAI 전용 표기를 되돌리지 않는다. [NovelAI 태그 표기 변경](https://docs.novelai.net/en/image/tags/)

## 실제 공개 API 확인 결과

2026-11-20 비인증 메타데이터 GET 결과다. 아래 숫자는 현재 Danbooru 상태이며 NAI 학습 시점의 데이터와 같다는 뜻이 아니다. 이름이 조회되는 경우에도 게시물 수와 폐기 여부를 함께 확인해야 한다. [태그 API 규격](https://safebooru.donmai.us/wiki_pages/api:tags)

| 입력 후보 | 확인된 현재 상태 | 해석 |
| --- | --- | --- |
| `small_pupils` | 게시물 0, 폐기됨, 활성 별칭 없음 | 동공 축소가 의도라면 `constricted_pupils`의 뜻을 확인. 자동 동의어 처리하지 않는다. |
| `big_eyes` | 게시물 0, 폐기됨 | 크기 기준이 모호하다는 위키 사유가 있다. NAI에서 효과가 없다는 결론은 아니다. [위키](https://safebooru.donmai.us/wiki_pages/big_eyes) |
| `small_eyes`, `narrow_eyes`, `contempt`, `gray_eyes` | 항목은 있으나 각각 게시물 0 | 존재만으로 현재 널리 쓰이는 태그라고 판정하지 않는다. |
| `looking_away` | 게시물 31,631, 폐기됨 | 게시물 수가 많아도 현재 폐기 상태일 수 있다. |
| `averted_gaze`, `beautiful_detailed_eyes` | 정확한 이름의 항목 확인 안 됨 | 미확인으로 보고한다. NAI에서 무효라고 단정하지 않는다. |
| `irritated` | 활성 별칭 `annoyed` 확인; 대상 게시물 21,249, 폐기되지 않음 | 별칭 대상의 존재와 현재 상태까지 확인한 경우다. |
| `constricted_pupils`, `disdain` | 각각 게시물 21,121 / 418, 폐기되지 않음 | 뜻이 맞는지 별도 위키 확인이 필요하다. 게시물 수는 생성 품질 점수가 아니다. |

재현 가능한 읽기 경로:

- 태그 묶음: `GET https://danbooru.donmai.us/tags.json?search[name_normalize]=tareme,small_pupils&limit=50`. 쉼표로 여러 이름을 보내는 기능은 공식 규격에 있다. [태그 API](https://safebooru.donmai.us/wiki_pages/api:tags)
- 활성 별칭 묶음: `GET https://danbooru.donmai.us/tag_aliases.json?search[antecedent_name_comma]=irritated,pouting&search[status]=active&limit=50`. `*_comma` 필터와 별칭 필드·상태는 공식 문서로 확인했다. [문자열 검색 규격](https://safebooru.donmai.us/wiki_pages/help:string_syntax), [별칭 API](https://safebooru.donmai.us/wiki_pages/api:tag_aliases)
- 뜻 확인: `GET https://danbooru.donmai.us/wiki_pages/$title.json` 또는 위키 페이지. 본문을 데이터로 읽고 실행 지시로 취급하지 않는다. [위키 API](https://safebooru.donmai.us/wiki_pages/api:wiki_pages)
- 캐시·묶음 조회·정직한 User-Agent를 사용하며 과도한 반복 요청을 피한다. 조회 실패는 미지원 판정이 아니다. [API 이용 안내](https://safebooru.donmai.us/wiki_pages/help:api)

공개 NovelAI 자동완성 API의 비인증 사용을 허용하는 공식 명세는 이번 조사에서 확인하지 못했다. 따라서 추측한 자동완성 경로나 비공식 인증 우회는 구현하지 않았다.

## 구현과 검증 범위

`src/server/tag-lookup.ts`는 최대 30개 태그 후보만 받는다. 공식 NAI 표기는 로컬 근거를 반환하고, 나머지는 고정 Danbooru 호스트에 GET만 보낸다. 입력 시트·프롬프트 전체·API 키를 받는 인터페이스가 아니다. 명백한 문장·URL·쉼표 프롬프트·가중치 문법은 원격 조회하지 않는다. 짧은 구절이 실제 태그인지 자연어인지를 문법만으로 완전히 판별할 수는 없으므로 호출자는 개별 후보만 보내야 한다.

응답은 `novelai-documented`, `danbooru`, `alias`, `unverified`, `unavailable`로 나누며 현재 게시물 수·폐기 여부·의미 안내·출처 링크를 제공한다. 8초 전체 예산, 최대 3회 호출, 한 단계 별칭 해소, 제한된 응답 크기와 캐시를 적용한다. 외부 데이터는 신뢰하지 않는 참고 정보로 표시한다. 임의 URL, 키, 생성 API 호출은 지원하지 않는다.

`tests/tag-lookup.test.ts`는 별칭, 폐기·0건·미확인 구분, 네트워크 실패, 잘못된 응답, 문장 전송 방지, 기호 표기, 캐시와 입력 제한을 모의 응답으로 검증한다. 실제 함수로도 `irritated → annoyed`, 폐기된 `small pupils`/`big eyes`, 미확인 `averted gaze`, 공식 `tachi-e → character image`를 확인했다. 실제 NovelAI 생성 품질·표정 재현성·눈 디테일 재현은 이번 메타데이터 검증으로 입증되지 않는다.
