# 재접속 가능한 위젯 답변 생성

기존 `messages/chat/stream`, `messages/:messageId/regenerate/stream`은 유지한다. 신규 API는 질문 접수와 SSE 구독을 분리한다. 기존 API가 새 생성 API로 자동 전환되지는 않으며, FE는 실패 시 기존 API로 질문을 자동 재전송하지 않는다.

## 인증과 요청

모든 경로는 `Authorization: Bearer <동일한 위젯 세션 토큰>`을 사용한다. 다른 세션의 ID는 조회·구독·중지 모두 404, 만료/잘못된 토큰은 401이다. 토큰을 URL에 넣지 않는다.

- 새 위젯 세션은 발급 시점부터 24시간 유효하다. `POST /api/v1/widget/auth/session` 응답은 `{sessionToken, expiresIn: 86400}`이다. 위젯 JWT는 세션 식별에 쓰고 만료는 서버의 세션 레코드로 관리한다. 배포 전 발급된 토큰은 기존 만료 시각까지만 사용한다.
- 위젯 가드가 인증한 요청마다 같은 토큰과 세션 ID를 유지하면서 만료 시각을 요청 시점부터 24시간 뒤로 갱신한다. 추천 질문, 히스토리, PDF 조회, SSE 연결 및 재연결도 포함한다. SSE 이벤트와 heartbeat 수신만으로는 연장되지 않는다.
- 응답의 `X-Widget-Session-Expires-At`은 UTC ISO 8601 시각이다. 예를 들어 `2026-12-31T03:00:00.000Z`처럼 전달한다. 요청에 사용한 토큰이 현재 토큰과 같을 때만 적용한다. 응답 순서가 바뀌어도 저장된 만료 시각을 앞당기지 않는다.
- 이전 답변의 참고 자료는 현재 유효한 위젯 세션으로 열 수 있다. 토큰이 없으면 먼저 발급한다. 자료 GET에서 401을 받으면 유효한 세션을 다시 확보한 후 한 번만 재시도한다. 이 동작을 질문 전송, 답변 재연결, 피드백, 재생성에 적용하지 않는다. [프론트엔드 작업 요청](./widget-session-frontend-prompt.md)

| 메서드 | 경로 (`/api/v1/widget/generations` 기준) | 응답                                               |
| ------ | ---------------------------------------- | -------------------------------------------------- |
| POST   | `/`                                      | 최초 202, 동일 입력 재접수 200, 스냅샷             |
| GET    | `/:generationId`                         | 스냅샷                                             |
| GET    | `/by-request/:clientRequestId`           | 접수 응답을 잃은 요청의 스냅샷                     |
| GET    | `/:generationId/events?after=N`          | `N`보다 큰 이벤트, 이후 실시간 SSE                 |
| POST   | `/:generationId/cancel`                  | 200, 현재 스냅샷; running이면 cancelling일 수 있음 |

```json
{
  "clientRequestId": "UUID",
  "kind": "chat",
  "question": "수강신청 기간을 알려줘"
}
```

```json
{
  "clientRequestId": "UUID",
  "kind": "regenerate",
  "originalAnswerMessageId": "UUID"
}
```

이미지는 multipart의 문자열 필드 `payload`에 위 JSON과 `images:[{"id":"IMAGE_UUID"}]`를 넣고, `image_<IMAGE_UUID>` 파일을 보낸다. 정적 JPEG/PNG/WebP, 장당 10MiB, 최대 3장, 최대 40MP 제한을 유지한다. 이미지가 있으면 질문은 생략할 수 있다. 서버 히스토리만 사용하며 클라이언트의 history/localConversationId/messageId 지정은 받지 않는다.

이미지 재생성은 원본 질문의 첨부 ID와 같은 파일 필드를 다시 보내야 한다. 원본 첨부 바이트는 작업 종료 시 삭제하므로 **새 재생성 접수**에는 재첨부가 필요하다. **이미 접수한 작업의 복구·구독**에는 재업로드가 필요 없다. 업로드가 중단됐다면 by-request로 먼저 확인하고, 404일 때만 같은 요청 ID와 원본 파일로 재시도한다.

의미 있는 입력(질문 trim, 작업 종류, 대상 ID, 소문자로 정규화한 첨부 UUID, 파일 SHA-256)을 비교한다. JSON 키 순서/공백, multipart boundary/파일 전송 순서는 비교하지 않는다. 같은 요청 ID에 다른 입력은 409 `IDEMPOTENCY_CONFLICT`다. 중복 조회는 질문 한도보다 먼저 처리한다. 접수와 질문 저장·한도 검사·재생성 사용권이 하나의 DB 트랜잭션이며, 세션별 활성 작업은 하나다. 업로드 자원 제한과 SSE 연결 수 제한은 별도다.

## 서비스 내 여러 대화창의 context 분리 (2026-12-01)

서비스 FE도 이 생성 API를 사용한다. 서비스의 각 대화창은 고정 `conversationId` UUID를 생성하여 로컬 대화와 함께 저장하고, 해당 창의 모든 새 질문에 전달한다. JSON과 이미지 multipart payload 모두 동일하다.

```json
{
  "clientRequestId": "매 질문마다 새 UUID; 네트워크 재시도는 같은 값",
  "conversationId": "대화창마다 고정 UUID",
  "kind": "chat",
  "question": "아까 안내한 내용에서 추가로 알려줘"
}
```

- 인증과 질문 한도는 기존 `sessionId` 기준을 유지한다. `conversationId`는 인증 수단이 아니며 다른 인증 세션의 기록에 접근하지 못한다. 세션별 동시 생성 1개 제한도 유지한다.
- context는 `(sessionId, conversationId)`로 먼저 필터링한 뒤 최근 5개 메시지를 선택한다. 텍스트와 이미지 경로에 동일하게 적용한다. 요청 입력에는 history를 받지 않는다.
- 일반 위젯은 `conversationId`를 생략한다. 생략한 요청은 ID가 없는 기존 기록만 context로 사용하고, 명시한 대화의 기록은 섞지 않는다.
- `conversationId`도 멱등 입력에 포함한다. 같은 `clientRequestId`에 다른 대화 ID를 보내면 409다. 기존 ID 없는 요청의 fingerprint는 바뀌지 않아 진행 중 요청도 복구할 수 있다.
- 재생성은 **원본 요청의** `conversationId`를 전달한다. 다른 대화 ID나 ID 생략으로 원본 대화를 변경하면 400이며 재생성 사용권을 소비하지 않는다. 이전 ID 없는 답변의 재생성은 ID 없이 요청한다.
- 대화 ID는 사용자·답변 메시지의 `metadata.conversationId`와 작업 입력 JSON에 저장한다. 별도의 DB 마이그레이션은 필요 없다. 공개 스냅샷은 기존 계약을 유지한다.
- 기존 스트리밍 재생성 API는 대화 ID가 있는 답변을 거부하며 재생성 사용권을 소비하지 않는다. 명시적 대화의 재생성은 생성 작업 API를 사용한다.
- 배포는 **모든 BE API/worker 교체 완료 후 FE** 순서다. 구 BE는 새 필드를 거부하며, 구 worker는 새 대화 범위를 해석하지 못한다.
- 이전 서버 기록은 어느 로컬 대화창에 속했는지 판단할 수 없어 자동 재분류하지 않는다. FE의 기존 기록 열람은 유지되지만, 업그레이드 후 첫 새 질문부터 새 context 범위를 사용한다. 이미 접수한 요청의 payload를 바꾸지 않는다. 인증 세션 갱신 시 context가 새로 시작하는 기존 동작도 유지한다.

## GPT-6.1 Sol reasoning 설정과 속도 확인

`CHAT_REASONING_EFFORT=low`가 코드 기본값이다. Letsur의 `gpt-6.1-sol`과 OpenRouter의 `openai/gpt-6.1-sol`에만 적용하며, 일반 호출·스트리밍·이미지 분석 모두 같다. `medium`, `high`로 조절하거나 `provider-default`로 필드를 생략해 기존 동작으로 복원한다. 다른 모델의 설정은 바꾸지 않는다. 환경 변수 변경은 서버 재시작이 필요하다.

`node scripts/benchmark-reasoning.cjs 3 simple` 또는 `node scripts/benchmark-reasoning.cjs 3 complex`로 기본/low를 번갈아 비교할 수 있다. 스크립트는 `.env`의 Letsur 인증 정보를 사용하며 새로 만든 가상 도서관 규정만 전송한다. 운영 DB와 내부 시스템 프롬프트는 사용하지 않는다. 첫 content 시간, 완료 시간, 종료 사유, 사용량 및 가상 답변을 JSONL로 출력한다. 실제 서비스의 검색·조사·필터링·SSE 지연은 포함하지 않는다.

실제 요청에서는 기존 `generation-timing` 로그의 `modelFirstTokenMs`, `firstSafeContentMs`, `maxPersistenceMs`, `totalMs`와 답변 `metadata.evaluation`의 `scopeMs`, `researchMs`, `rounds`, `toolCalls`, `stopReason`을 함께 확인한다. `modelFirstTokenMs`도 worker 시작 기준이므로 검색 시간까지 포함한다. 토큰 생성 시간만으로 오해하지 않는다. 조사 횟수와 웹 검색 시간이 크면 `AGENT_MAX_ROUNDS`, `AGENT_ENFORCE_TIME_BUDGET`, `AGENT_WEB_TIME_BUDGET_MS`의 품질/지연 비교가 다음 조정 대상이다.

2026-12-01 Letsur 실제 호출 12회 결과(각 시나리오·설정 3회, 중앙값):

| 질문 | 설정 | 첫 content | 완료 | 완료 시간 범위 |
| --- | --- | --- | --- | --- |
| 단순 규정 | 기본값 | 1.420초 | 2.778초 | 2.748–3.160초 |
| 단순 규정 | low | 1.518초 | 2.785초 | 2.077–6.295초 |
| 복합 규정 | 기본값 | 4.383초 | 17.494초 | 15.619–22.871초 |
| 복합 규정 | low | 1.915초 | 9.112초 | 7.961–18.338초 |

복합 질문에서는 중앙값 기준 첫 content 약 56%, 완료 약 48% 감소가 관측됐지만 단순 질문에서는 개선되지 않았다. 12회 모두 stop으로 정상 종료했다. 가상 규정의 주요 제한과 추가 확인 조건은 양쪽 답변에서 유지됐으나, 이것은 실제 학교 문서/이미지/검색의 품질 평가를 대신하지 않는다. 단순 질문은 양쪽 reasoning 토큰 0, 복합 질문은 low에서 0이고 기본값은 해당 상세치가 제공되지 않았다. 따라서 기본값의 추론 토큰 수를 추정하지 않는다. 캐시 적중과 출력 길이, 네트워크 변동이 있어 인과 효과를 확정할 수 없다.

확인한 로컬 `.env`는 `AGENT_MAX_ROUNDS=6`, `AGENT_ENFORCE_TIME_BUDGET=false`, `WEB_SEARCH_ENABLED=true`, `WEB_SEARCH_TIMEOUT_MS=30000`이었다. 이는 운영 배포 설정을 확인한 결과가 아니다. 이번 변경은 이 설정을 변경하지 않는다. 조사 품질을 유지하면서 실제 지연의 어느 부분이 검색/조사인지 관측한 뒤 별도로 조정한다.

## 스냅샷과 SSE

```json
{
  "generationId": "UUID",
  "clientRequestId": "UUID",
  "kind": "chat",
  "originalAnswerMessageId": null,
  "status": "running",
  "userMessageId": "UUID",
  "answerMessageId": null,
  "text": "수강신청 일정은",
  "sources": [],
  "steps": [],
  "lastEventId": 3,
  "error": null,
  "createdAt": "2026-11-29T00:00:00.000Z",
  "updatedAt": "2026-11-29T00:00:01.000Z",
  "finishedAt": null,
  "expiresAt": null
}
```

스냅샷의 모든 공개 필드는 `lastEventId`까지 반영한 같은 시점이다. 스냅샷을 적용한 다음 `after=lastEventId`로 구독한다. after 생략은 0, `Last-Event-ID` 헤더도 지원하며 둘이 다르면 400이다. 음수/소수/안전한 정수 범위를 벗어난 값과 서버보다 앞선 커서도 400이다.

```text
id: 4
event: content
data: {"generationId":"UUID","delta":" 다음과 같습니다."}

id: 5
event: sources
data: {"generationId":"UUID","sources":[{"id":"42","kind":"notice","title":"수강신청","url":"https://ziggle.gistory.me/notice/42"}]}

id: 6
event: completed
data: {"generationId":"UUID","answerMessageId":"UUID"}
```

| 이벤트    | data의 필드 (generationId 공통)                                           |
| --------- | ------------------------------------------------------------------------- |
| status    | `status`: queued / running / cancelling                                   |
| step      | `step`: {id, kind, label, status, thought?, resultCount?}; 같은 id를 교체 |
| content   | `delta`: 검사 완료 문자열 추가                                            |
| sources   | `sources`: 목록 전체 교체                                                 |
| completed | `answerMessageId`: 답변·집계·작업 완료가 함께 저장됨                      |
| failed    | `code`, `message`, `error:{code,message}`                                 |
| cancelled | 추가 필드 없음                                                            |

sources는 스냅샷과 SSE에서 `{id,kind,title,url,official?}`로 동일하다. kind는 document/notice/web/image다. 외부 URL은 검증된 HTTP(S) 주소이며, 문서·쪽 이미지 URL은 `/api/v1/widget/messages/resources/...` 형태의 루트 상대 경로로 반환한다. 기존 리소스 API처럼 세션 인증을 붙여 가져온다. 프런트에서 리소스 센터 주소를 다시 붙이지 않는다. 완료 메시지의 `metadata.generationSources`에도 동일한 목록이 저장된다.

이벤트는 저장된 ID 순서로 읽고 전송한다. FE는 이미 처리한 ID 이하를 무시한다. EOF는 완료가 아니다. `completed` 또는 completed 스냅샷만 성공이며, 부분 text가 있어도 failed/cancelled일 수 있다. 모델의 `[DONE]`가 없거나 length/content_filter 등 비정상 종료이면 failed다.

취소는 queued를 바로 cancelled로, running을 cancelling으로 바꾼다. cancelling 확정 이후 content 저장을 거부하며 실행기가 최대 약 1초 내 취소를 감지해 모델/도구를 중단한다. 완료/취소는 같은 행 잠금으로 직렬화하며 최종 상태는 덮어쓰지 않는다. 원본 재생성 답변은 실패/취소 때도 유지한다.

## 오류와 보관

| 코드/HTTP                | 처리                                                                         |
| ------------------------ | ---------------------------------------------------------------------------- |
| GENERATION_TIMEOUT       | 부분 답변 유지; 접수 후 실행 제한 시간 초과                                  |
| PROVIDER_ERROR           | 부분 답변 유지; 모델·도구·최종 저장 실패                                     |
| SERVER_INTERRUPTED       | 실행 서버 임대 만료/중단; 자동 새 생성 금지                                  |
| 410 EVENTS_EXPIRED       | SSE 시작 전에 반환; 스냅샷 재조회                                            |
| 410 GENERATION_EXPIRED   | 복구 정보 만료; 응답의 userMessageId/answerMessageId와 기존 메시지 기록 사용 |
| 409 IDEMPOTENCY_CONFLICT | 동일 ID의 입력 변경; 요청 상태 확인                                          |
| 401                      | 동일 세션 인증 만료; 재연결 중단                                             |
| 429                      | Retry-After 초 후 같은 요청/커서로 재시도                                    |
| 503 SERVER_DRAINING      | 종료 중인 서버; 같은 요청 ID로 재시도                                        |

- `GENERATION_TIMEOUT_MS`: 기본 300000 (5분). 대기 시간 포함, 업로드·접수 이전은 제외.
- `GENERATION_RETENTION_MS`: 최종 상태 이후 기본 86400000 (24시간), 설정 범위 1000~31536000000 (최대 365일).
- `GENERATION_EVENT_RETENTION_MS`: 기본 86400000, 설정 범위 1000~31536000000. 스냅샷 보관보다 짧게 설정 가능, 길면 스냅샷 보관으로 제한.
- 임시 정규화 이미지와 실행 입력은 PostgreSQL 별도 테이블에 저장하고 최종 상태 전환과 함께 삭제한다. 비정상 종료도 임대 만료 정리에서 삭제한다.
- 보관 만료 후 이벤트/text/sources/steps를 정리하고 `(sessionId,clientRequestId,fingerprint,메시지 ID)` 기록을 유지한다. 같은 ID는 다시 실행하지 않는다. 세션 삭제 시 외래키 cascade 정책을 따른다.
- 기존 영구 메시지 보관 정책은 유지한다.

## 실행·전송 구조와 운영

`0024_durable_chat_generations` 마이그레이션으로 작업/입력/이벤트 테이블을 만든다. 실행기는 DB의 queued 행을 `FOR UPDATE SKIP LOCKED`로 한 번만 획득한다. 인스턴스별 실행 동시성 4, 작업 임대 30초, 임대 갱신·취소 확인·정리 주기 1초다. claimed 작업을 다시 queued로 돌리지 않아 서버 장애로 LLM 호출이 중복되지 않는다. 임대가 만료되면 다른 인스턴스나 재시작한 실행기가 SERVER_INTERRUPTED로 확정한다.

구독은 저장된 이벤트를 최대 64개씩 읽고, 최신 이벤트까지 따라잡으면 25ms 간격으로 확인한다. 재생/실시간 경계가 같은 이벤트 로그를 사용하므로 누락 구간이 없다. 이 구현은 Redis나 인스턴스 간 sticky session이 필요 없다. 구독 제한은 인스턴스당 세션별 4개/전체 128개이며, 이 규모에서 DB 폴링 부하는 배포 전 부하 검증 대상이다. 느린 소켓에서 write가 false이면 해당 연결을 끊어 무한 대기열을 만들지 않는다.

각 폴링은 단일 SELECT와 LEFT JOIN LATERAL로 상태·마지막 이벤트 ID·이벤트 만료 정보 및 필요한 이벤트만 읽는다. 누적 text/sources/steps는 조회하지 않는다. 동일 SQL의 MVCC 스냅샷으로 저장·만료 정리와의 일관성을 유지하며, 읽기 행 잠금으로 생성 작업의 쓰기를 막지 않는다. 연결 슬롯은 첫 이벤트 조회 전에 예약하고, 요청 처리가 끝나는 finally에서 반환한다. 한도는 열린 SSE 연결뿐 아니라 아직 끝나지 않은 초기/후속 이벤트 조회도 포함한다. 조회 중 연결이 끊겨도 해당 조회가 성공하거나 실패할 때까지 슬롯을 유지하므로, 재접속이 일시적으로 429를 받을 수 있다. 이는 반복 재접속으로 진행 중인 DB 조회 수 제한을 우회하지 못하게 한다. 한도 초과 연결은 이벤트 조회 없이 429와 Retry-After: 1을 반환한다(인증 가드의 세션 조회는 수행).

검사 완료 content는 별도 타이핑/최소 글자 수 대기 없이 즉시 저장하며 UTF-8 2KiB 이하로 분할한다. 저장 완료 후 SSE로 전달하고 15초마다 `: heartbeat`를 보낸다. `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`를 설정하고 헤더를 즉시 flush한다. HTTP/1 전용 Connection 헤더를 강제하지 않는다. CORS는 Last-Event-ID를 허용하고 Retry-After를 노출한다.

출력 필터는 미완성 번호/URL/마크다운 링크/인용 토큰만 보류한다. 출처 인용은 완성된 후 검증된 링크로 치환한다. 8192자를 넘는 미완성 항목은 안전한 문구로 대체하고 그 항목의 나머지도 경계까지 버린다. 뒤에 학번이 추가될지 알 수 없으므로 스트리밍에서는 **단일 학번 모양 8자리 숫자도 가린다**. 일부 날짜/문서번호도 가려질 수 있는 보수적 정책이다. 짧은 일반 문장은 즉시 공개한다.

SIGTERM 시 신규 실행권 획득을 멈추고 진행 중 작업을 기다리며 임대를 갱신한다. DB 응답 지연을 포함한 전체 종료 대기는 최대 310초다. 상한에 도달하면 모델 중단 신호를 보내고 임대 갱신을 멈춰, 남은 작업을 임대 만료 복구 경로에 맡긴다. 컨테이너 시작 스크립트는 node를 직접 exec해 신호가 애플리케이션에 도달하게 한다.

실제 GitOps 확인: [Traefik Ingress](https://github.com/gsainfoteam/icarus-gitops/blob/main/charts/service/templates/ingress.yaml)는 HTTPS redirect middleware만 명시한다. [공통 Deployment](https://github.com/gsainfoteam/icarus-gitops/blob/main/charts/service/templates/deployment.yaml)에는 terminationGracePeriodSeconds가 없다. **종료 유예 연장은 배포 필수 조건이 아닌 선택적인 운영 개선이다.** 현재 요청량에서는 기존 배포 설정을 유지하고, 배포 중 일부 진행 중인 답변이 실패할 수 있음을 허용한다. 서버가 강제 종료되면 공개된 부분 답변을 보존하고, 실행 임대 만료 후 복구 실행기가 `failed / SERVER_INTERRUPTED`로 확정한다. 다른 서버에서 해당 LLM 생성을 이어가거나 자동 재실행하지 않는다.

운영 중 배포와 겹친 `SERVER_INTERRUPTED` 발생 빈도와 사용자 영향을 관찰하고, 중단을 더 줄일 필요가 생기면 종료 유예 연장을 검토한다. 작업 제한이 기본 5분일 때 330초 이상은 선택 가능한 설정 예시다. 이 저장소의 PR은 GitOps 설정을 변경하지 않으며, 해당 설정 없이도 배포할 수 있다.

새 API는 아직 배포하지 않았으므로 운영 Traefik/상위 CDN 경유 스트리밍과 FE 렌더링 지연은 로컬 결과로 대체하지 않는다. 배포 후 아래를 확인한다.

1. 기존 배포 설정으로 신규 DB/API를 배포한다. SSE 경로에서 압축·버퍼링으로 출력이 묶이는지 확인한다. 종료 유예 연장은 필수 단계에 포함하지 않는다.
2. OpenAPI(`/api/docs`, 저장소 `openapi.yaml`) 계약에 FE의 요청 ID 영속화, 스냅샷+커서 복구 연결.
3. 실제 스테이징 호스트에서 반복 새로고침, 두 연결 겹침, 완료 직전 끊김, 이미지/재생성 복구.
4. 모델 첫 토큰, 필터 보류, 안전 content 저장/전송, 브라우저 수신, 화면 반영 시간을 분리 측정. 서버 `generation-timing` 로그는 첫 토큰/안전 출력/필터 보류/최대 저장 시간을 남긴다. 브라우저 수신→화면 반영은 FE에서 측정한다.
5. 안정화 후 기존 스트리밍 API 전환 여부를 결정한다.

## 프론트엔드 전달 사항

배포 중 일부 생성 실패는 허용하는 운영 정책으로 시작한다. FE는 새로고침·일시적인 연결 단절에서 같은 작업을 복구하고, 서버가 확정한 실패는 부분 답변과 함께 표시한다.

1. **접수 전 요청 ID 저장:** `clientRequestId`와 로컬 말풍선 ID를 먼저 저장하고 신규 생성 API에 접수한다. 202와 200 모두 같은 작업 스냅샷으로 처리하고 `generationId`를 저장한다.
2. **같은 말풍선에 복구:** 새로고침 시 generationId로 조회하고, 접수 응답을 잃었다면 by-request로 조회한다. 스냅샷의 text/sources/steps/status와 lastEventId를 함께 적용한 뒤 `events?after=lastEventId`를 구독한다. 이미 처리한 이벤트 ID 이하는 무시한다. 복원·과거 이벤트 재생에는 타이핑 효과를 적용하지 않는다.
3. **연결 종료와 완료를 구분:** EOF만으로 성공/실패를 확정하지 말고 스냅샷을 재조회한다. `queued`, `running`, `cancelling`이면 같은 작업 조회·구독을 이어가고, `completed`, `failed`, `cancelled`이면 로딩을 종료한다. 성공은 completed 상태나 이벤트로만 판단한다.
4. **배포 중단 안내:** `SERVER_INTERRUPTED`가 확정되면 부분 답변을 유지하고 “서버 업데이트 또는 일시적인 중단으로 답변을 끝까지 생성하지 못했습니다. 질문을 다시 보내 주세요.”처럼 안내한다. 강제 종료 감지는 즉시가 아닐 수 있다(실행 임대 30초, 복구 실행기 동작 필요). 연결이 끊겼다는 이유만으로 새 작업을 만들지 않는다.
5. **복구 재시도와 새 질문을 구분:** 접수 응답 유실/503/429 등으로 같은 입력을 다시 접수할 때는 기존 clientRequestId를 유지한다. 이미 failed/cancelled인 작업에 같은 ID를 보내면 기존 상태를 반환할 뿐 재실행하지 않는다. 사용자가 명시적으로 다시 질문하기를 선택하면 새 clientRequestId로 `kind=chat`을 접수하며, 새 질문이므로 한도가 적용된다. BAD 재생성은 실패·취소해도 기존 1회 제한을 사용하므로 같은 원본 답변에 regenerate를 반복하지 않는다.
6. **중지·이미지 처리:** 중지 버튼은 cancel API를 호출한다(SSE 연결 종료는 중지가 아님). 접수된 이미지 작업 복구에는 재업로드가 필요 없다. 새 재생성 접수는 원본 첨부 ID로 이미지를 다시 보낸다. 재질문에도 원본 이미지가 필요하며, 파일이 없으면 재첨부를 안내하고 자동으로 텍스트 질문으로 바꾸지 않는다.
7. **인증·오류 처리:** 동일한 유효 세션의 Authorization 헤더를 사용한다. 401이면 재연결을 중단한다. 429는 Retry-After를 따르고, EVENTS_EXPIRED는 스냅샷을 재조회한다. GENERATION_EXPIRED는 기존 메시지 ID로 기록을 찾거나 복구 만료를 안내한다. ID 충돌(409)은 자동 재전송하지 않는다. 신규 API 오류 때 기존 스트리밍 API로 자동 전환하지 않는다.
8. **스테이징 검증:** 텍스트·이미지·재생성에서 접수 직후/생성 중/완료 직전 새로고침, 명시적 중지, SERVER_INTERRUPTED 안내를 확인한다. 화면 갱신은 프레임 또는 30~50ms 단위로 묶고, 실제 호스트에서 수신 간격과 화면 반영 지연을 확인한다.

## 검증 실행

```sh
bun run test:unit --runInBand
GENERATION_TEST_DATABASE_URL=postgresql://USER@127.0.0.1:PORT/TEST_DB bun run test:e2e --runInBand
bun run build
```

통합 테스트는 별도 테스트 DB의 무작위 schema에 필요한 실제 migration을 적용한 뒤 자신이 만든 schema만 삭제한다. 일반 단위 테스트는 DB가 필요 없다. CI는 PostgreSQL 16 서비스를 띄워 이 통합 검증을 필수로 실행한다. 실제 모델/검색 API는 테스트에서 대체하므로 과금이나 운영 데이터 접근은 없다.

CI DB는 실행마다 생성·폐기하며 호스트 포트를 runner의 `127.0.0.1`에만 바인딩한다. 이 임시 DB에 한해 `trust` 인증을 사용하므로 고정 비밀번호나 별도 GitHub Secret은 필요 없다. 운영 DB의 접속 정보나 인증 설정과는 무관하다.

`test/generations.e2e-spec.ts`는 두 HTTP 인스턴스로 중복 접수/한도/실행권, 누락 없는 재생, 소유권/인증, 명시적 중지, 완료 경합, 최종 저장 롤백, 임대/시간 만료, 이벤트/스냅샷 만료, 이미지 저장/업로드 중단/충돌, BAD 재생성을 검증한다. 전송 테스트는 content 30개의 정확한 순서·누락·중복 여부와 completed 이벤트 수신을 검증한다. 안전 content 저장 호출 직전부터 실제 HTTP reader 수신까지의 지연도 단조 시계로 측정해 p95를 기록한다. 원격 모델 지연과 안전성 보류 시간은 제외한다.

공용 CI runner에서는 CPU·DB 스케줄링 변동으로 고정 100ms 기준을 초과할 수 있으므로, 일반 배포 테스트는 기능 검증과 지연 기록을 수행한다. p95 ≤100ms 성능 기준은 자원이 통제된 환경에서 아래 옵션으로 별도 검증한다. 이 옵션을 켠 실행은 기준을 초과하면 실패한다.

```sh
GENERATION_TEST_DATABASE_URL=postgresql://USER@127.0.0.1:PORT/TEST_DB \
GENERATION_ASSERT_LATENCY=true \
bun run test:e2e --runInBand test/generations.e2e-spec.ts -t 'delivers checked content'
```

재생 최적화 회귀 테스트는 실제 SQL 1회 실행, 빈 배치·잘못된 커서, 저장/정리 트랜잭션 진행 중의 일관된 조회, 64개 배치를 넘는 이벤트의 다른 인스턴스 재연결을 검증한다. 컨트롤러 단위 테스트는 초기 조회가 진행 중인 연결도 한도에 포함되는지, 거절한 연결이 replay를 호출하지 않는지, 초기 조회 오류·연결 종료 후 슬롯이 반환되는지 확인한다.

브라우저 검증용 페이지는 테스트 서버에만 존재한다. 아래 모드가 출력하는 실행별 임시 디렉터리의 `ready.json` URL을 Chromium으로 열어 접수 직후/생성 중/완료 후 새로고침을 반복한다. 첫 작업 완료 후 두 번째 작업을 명시적으로 취소하고 `ready.json`의 `finishedPath`에 완료 파일을 생성하면 DB에서 생성 호출 2회·질문 2개·완료 1개·취소 1개인지 확인하고 종료한다. 브라우저 저장 키와 완료 파일을 실행 ID로 격리하며, 완료 대기는 최대 570초이고 테스트 종료 시 해당 실행의 임시 디렉터리를 삭제한다.

```sh
GENERATION_TEST_DATABASE_URL=... GENERATION_BROWSER_HARNESS=1 \
  bun run test:e2e --runInBand -t 'serves the local browser'
```

### 검색·조사 지연 실측 (2026-12-01)

사용자 승인 후 실제 서비스 구성으로 문서 검색, Ziggle 공지 조회, Letsur AI Gateway와 기존 fallback 경로를 측정했다. 기존 사용자 대화는 사용하지 않았고 DB 연결은 `default_transaction_read_only=on`을 검증했다. 앱 부팅·migration·worker 실행·메시지 저장 없이 orchestration을 직접 호출했다. 따라서 아래 시간에는 운영 요청 대기열, DB 메시지 저장, ingress/CDN, FE 표시 시간이 포함되지 않는다.

측정 스크립트는 `scripts/benchmark-research.cjs`다. `stats`·`live`만 읽기 전용 DB 연결을 열며 `web`·`models`는 DB 없이 실행한다. `BENCHMARK_WIDGET_KEY_ID`로 `live`에서 측정할 위젯을 지정할 수 있으며, 기존 공지·웹 허용 목록은 그대로 적용된다. `node --test scripts/benchmark-research.test.cjs`로 외부 연결 없이 측정 옵션을 검증한다. 최근 7일 답변 통계 조회는 0행이어서 운영 p50/p95를 추정할 수 없었다. 다음 값은 소수의 순차 실행 표본이며, 모델 지연과 캐시 상태의 영향을 받는다.

| 질문/버전 | 조사 시간 | 첫 안전 출력 | 전체 완료 | 관찰 |
| --- | ---: | ---: | ---: | --- |
| 도서관 대출 권수·기간, 수정 전 | 56.3초 | 63.4초 | 63.6초 | 웹 검색 30초 타임아웃, 최종 답변 불가 |
| 체육시설 요금·시간, 수정 전 | 61.0초 | 69.0초 | 71.9초 | 웹 검색 30초 타임아웃, 일부만 확인 |
| 최근 장학생 공지, 수정 전 1 | 28.0초 | 32.6초 | 36.5초 | 종료 판단 반복, 유효한 평가 없이 종료 |
| 최근 장학생 공지, 수정 전 2 | 29.4초 | 42.8초 | 46.3초 | 존재하지 않는 근거 경로로 종료 재시도 |
| 동일 질문, 근거 경로 수정 | 13.5초 | 36.6초 | 39.9초 | 최종 모델 응답 시작에 별도로 12.6초 소요 |
| 동일 질문, 소진 도구 숨김까지 적용 | 22.4초 | 27.3초 | 32.0초 | 5라운드, 검증된 partial 평가로 종료 |
| 특정 세아해암 공지 질문, 최종 수정 | 8.8초 | 13.7초 | 28.2초 | 4라운드, complete; 다른 질문이므로 직접 비교 불가 |

**병목:** 첫 내부 검색에서 vector SQL은 약 7~15ms, 본문 SQL은 2~4ms, 임베딩 API는 약 0.9~1.1초였다. 공지 검색은 대체로 0.5~0.8초, 본문 조회는 약 0.08~0.3초였다. 독립적인 검색어/본문 조회는 이미 병렬 처리된다. 큰 지연은 웹 검색 모델의 30초 타임아웃과, 조사 모델이 종료 조건을 만족시키려고 여러 번 호출되는 데서 발생했다. 단계는 중첩되거나 병렬이므로 수치를 모두 합산하면 안 된다.

**적용한 수정:** 요약이 없는 공지를 존재하지 않는 `/summary` 근거로 표시하던 오류를 수정했다. 실제 확보한 근거와 아직 읽지 않은 후보를 구분하고, 종료 검증 실패 시 정확한 근거/후보 경로를 알려준다. 이미 읽은 공지가 재검색돼도 미확인 후보로 되돌리지 않는다. 본문 조회 안내를 실제 최대 4회와 일치시키고, 횟수를 소진한 도구와 근거 없는 결과로 소진 처리된 웹 검색을 다음 모델 호출에서 제외한다. 기존 근거 검증, 호출 한도와 최대 6라운드는 유지한다. 웹 검색 요청에도 취소 신호를 전달한다. 취소 전달은 중단 후 자원 회수 개선이며 정상 완료 시간 단축으로 계산하지 않는다.

**품질 확인:** 같은 장학금 질문의 수정 전후 답변을 대조해 마감 일시, 6개 지원 자격, 공지 인용, 시작일 미확인 및 이미지 공지의 한계 고지가 유지됨을 확인했다. 최종 실행은 일부 공지를 다 읽지 못했다는 한계도 남겼다. 조사 시간이 줄어든 관측은 있으나 표본이 작고 수정 중간 버전도 섞여 있어 일관된 전체 응답 시간 개선이나 일반적인 품질 동등성을 입증한 것은 아니다.

**채택하지 않은 설정 변경:** 같은 도서관 검색을 분리 측정했을 때 현재 `gemini-3.8-flash`는 약 30초에 타임아웃했다. `gemini-2.5-flash`는 18.1초에 결과를 냈지만 출처 2개가 모두 비공식 YouTube였다. 현재 모델에 low reasoning을 요청하면 16.6초, low와 기본 temperature를 함께 사용하면 19.4초였지만 둘 다 근거 있는 검색 결과가 0건이었다. temperature만 기본값으로 바꾼 경우도 30초 타임아웃이었다. 따라서 웹 모델·reasoning·temperature·timeout 기본값은 변경하지 않았다.

**다음 우선순위:** 웹 검색에서 실제 검색 실행과 grounding metadata가 안정적으로 반환되는지 Gateway/제공자 경로를 먼저 확인한다. 이후 공식 출처가 있는 동일 질문 묶음으로 성공률·첫 출력·전체 시간과 답변 누락을 반복 비교한다. 현재 결과만으로 timeout이나 조사 라운드를 줄이면 자료를 찾을 기회도 줄어든다. 별도 검색 API와 공식 페이지 본문 수집을 분리하는 구조는 그 비교 이후 검토한다.

재실행은 `.env`를 읽으며 실제 모델 과금이 발생한다. `live`/`web` 출력에는 생성 답변과 근거 경로가 포함되므로 원시 로그는 버전 관리 밖에 보관한다. `BENCHMARK_WEB_REASONING_EFFORT`와 `BENCHMARK_WEB_TEMPERATURE=provider-default`는 실험용이며 앱 설정을 바꾸지 않는다.

```sh
node scripts/benchmark-research.cjs stats
node scripts/benchmark-research.cjs live '최근 GIST 장학생 선발 공지의 신청 기간과 지원 자격을 알려줘'
node scripts/benchmark-research.cjs web 'GIST 도서관 학부생 대출 권수 기간'
```

이번 검색·조사 변경은 관련 단위 테스트 202개, TypeScript 타입 검사, 변경 코드 ESLint, 스크립트 구문 및 diff 공백 검사를 통과했다. 변경 사항은 로컬 작업본이며 배포하지 않았다.

### 웹 검색 경로 개선 및 재측정 (2026-12-01)

위 조사에 이어 실제 Gateway 응답 형태와 출처 반환까지 확인했다. `gemini-3.8-flash`는 타임아웃뿐 아니라 19.9~22.6초 후 `검색 결과 없음`과 빈 grounding metadata를 반환했다. 이 표본에서는 BE의 URL 처리 때문에 출처가 사라진 것이 아니다. Gateway 내부 모델 설정까지는 볼 수 없어 제공자 내부 원인을 단정하지 않는다. Gemini 2.5 계열은 검색을 실행했지만 도서관에서 YouTube만 반환하거나, 체육시설에서 예전 웹진과 운영업체 안내를 가져왔다. 다른 모델에서는 타 대학 규정을 GIST 대출 규정으로 잘못 연결한 사례도 있어 단순 모델 교체를 채택하지 않았다.

**구현:** 기존 Gateway의 `/responses` + `web_search` 경로를 추가했다. 검색 모델은 `gpt-5.4-mini`, reasoning은 low, 검색 도구 호출은 최대 3회, 요청 저장은 `store=false`다. 기존 Google grounding 경로는 설정으로 선택할 수 있다. 완료된 실제 검색 호출과 제공자의 `url_citation` annotation이 모두 있는 문단만 근거로 변환한다. 모델이 직접 적은 URL, 잘못된 인용 범위, 미완료 응답은 근거로 승격하지 않는다. 기존 도메인 검증과 최종 답변의 클릭 가능한 인용을 유지한다. 계약은 [OpenAI 웹 검색 문서](https://developers.openai.com/api/docs/guides/tools-web-search)를 참고했으며, 실제 Letsur 경로에서도 확인했다.

추가로 다음 품질 문제를 보완했다.

- 존재 미확인 시설을 기존 시설 정보로 대체하지 않도록 지시한다. 검색 결과에서 미확인 문장을 걸러낼 때 그 한계까지 사라지지 않도록, 조사와 최종 답변 자료에 별도의 미확인 사항으로 전달한다. 해당 문장은 답변 근거로 취급하지 않는다.
- 일부 정보만 확보하고 아직 쓸 수 있는 웹 검색을 건너뛰어 `partial/insufficient`로 끝내던 경우를 막는다. 이미 충분한 `complete` 답은 추가 검색하지 않는다. 기존 조사 라운드 및 도구 한도는 늘리지 않았다.
- 검색 모델 지연과 출처 URL 처리 지연을 분리하고 `no-grounding`, `no-supports`, `unresolved-sources`, `filtered`, `ok` 상태를 기록한다. 빈 metadata를 모델이 검색하지 않았다는 확정 증거로 표현하지 않는다.

**전체 서비스 재측정 — 같은 체육시설 질문:**

| 조건 | 웹 검색 합계 | 조사 시간 | 첫 안전 출력 | 전체 완료 |
| --- | ---: | ---: | ---: | ---: |
| 기존 Google 경로 재측정 | 32.9초(2회) | 58.1초 | 78.9초 | 82.7초 |
| 새 경로 중간 실행, 공식 도메인만 허용 | 5.2초(1회) | 47.3초 | 56.0초 | 60.8초 |
| 새 경로 최종 실행, 공식 도메인만 허용 | 10.8초(2회) | 47.4초 | 65.2초 | 71.9초 |
| 새 경로 최종 실행, **기존 도메인 정책 유지** | 9.7초(1회) | 28.4초 | 35.5초 | 40.5초 |

개별 검색만 바꿔도 전체 응답이 고정 비율로 빨라지는 것은 아니다. 범위 판정, 조사 모델의 순차 판단, 검색 횟수, 최종 답변 시작 지연이 함께 달랐다. 마지막 두 실행은 같은 최종 코드지만 도메인 정책이 다르다. 순차 실행 중 제공자 캐시도 영향을 줄 수 있다. 기존 정책을 유지한 최종 실행은 82.7→40.5초였으나 이를 일반적인 51% 개선으로 해석하지 않는다. 중간의 별도 41.7초 실행은 웹 검색을 아예 건너뛰고 PT 정보만 답했으므로 성공적인 속도 개선으로 집계하지 않았고, 종료 조건 수정의 근거로 사용했다.

**품질 대조:** [GIST 공식 체육시설 안내](https://www.gist.ac.kr/kr/html/sub05/050302.html)에서 체육관 헬스장과 제2학생회관 스포츠센터 헬스장의 구분, 학생 월 27,000원, 동절기 평일 06:30~22:00, 토요일 09:00~18:00 등의 조건을 확인하고 답변과 비교했다. 특정 스포츠센터 질문은 검색 6.8초에 정확한 요금·동절기 시간과 공식 URL을 반환했다. 최종 전체 답변도 공식 요금과 계절 구분을 포함했고, PT 비용과 시설 이용료를 구분했다. 일부 다른 시설 정보는 확인하지 못했다는 범위를 명시했다. 표본 기반의 수동 검토이며 포괄적인 품질 동등성 평가를 대신하지 않는다.

존재 미확인 `2027년 달빛 수영장` 질문은 처음에는 기존 수영장 정보를 대신 반환했다. 위 보완 후 재실행에서는 8.5초에 **사용 가능한 근거 0개**를 반환하고 미확인 상태를 유지했다. 도서관 대출 질문은 전체 58.9초로 여전히 답을 찾지 못했다. 숫자를 추정하지는 않았지만 성공적인 답변 개선으로 집계하지 않는다. 이 경우 공식 문서/PDF의 검색·수집 범위 보완이 남아 있다.

**적용 상태:** 로컬 `.env`의 아래 두 항목과 `.env.example`을 변경했다. 활성화된 위젯, 허용 도메인, 기존 30초 timeout은 변경하지 않았다. 배포하지 않았으며, 운영에서도 새 경로를 사용하려면 코드와 함께 아래 환경 설정을 반영해야 한다. `WEB_SEARCH_BACKEND` 미설정은 기존 Google 경로로 동작한다.

```dotenv
WEB_SEARCH_BACKEND=responses
WEB_SEARCH_MODEL=gpt-5.4-mini
```

되돌릴 때는 두 값을 함께 `google`, `gemini-3.8-flash`로 설정한다. `WEB_SEARCH_ALLOWED_DOMAINS`를 지정하면 Responses의 검색 단계와 BE 결과 검증에 모두 적용한다. 비어 있으면 기존처럼 모든 도메인을 허용하면서 공식 출처를 우선하도록 지시한다. 최종 적용 확인 실행도 이 기존 정책을 유지했다.

관련 테스트 총 284개, 타입 검사, 변경 코드 lint 및 diff 검사를 통과했다. 기존 사용자 대화는 사용하지 않았으며 DB는 읽기 전용이었다.

### 이번 변경의 로컬 검증 결과 (2026-11-29)

- 단위 테스트: 79개 suite / 953개 테스트 통과.
- E2E: 64개 통과. 기존 외부 환경 의존 테스트 45개는 기존 조건대로 건너뜀. 신규 PostgreSQL 복구 테스트 17개는 모두 실행.
- TypeScript 타입 검사, 변경 파일 ESLint, 프로덕션 webpack 빌드, diff 공백 검사 통과.
- 안전 content 생성 직전 → 실제 HTTP reader 수신: 30회 표본, p95 **35ms**. 로컬 PostgreSQL/두 HTTP 인스턴스/모델 stub 조건이며 운영 게이트웨이 성능 수치가 아니다.
- 실제 Chromium: 첫 출력 전·생성 중·완료 후 새로고침과 명시적 취소 후 새로고침 확인. DB에서 요청 2개/모델 호출 2회/질문 2개/완료 답변 1개/취소 1개를 확인해 재접속에 따른 중복 실행이 없음을 검증.
- 운영 FE의 프레임 갱신과 실제 Traefik/CDN 경유 수신 간격은 신규 API 배포 후 확인할 항목이다.

### 종료 평가 이후의 추가 근거

유효한 종료 평가를 보존한 뒤 조사를 계속하면, 그 평가 이후 새로 수집한 문서 경로를 `postAssessmentPaths`로 별도 기록한다. 재평가 전에 라운드 한도·오류·도구 없는 종료에 도달해도 이전에 선택한 근거와 새 문서를 최종 답변 모델에 함께 전달한다. 이전 평가에서 제외한 기존 문서는 다시 포함하지 않는다. 새 유효 평가가 나오면 그 선택을 우선한다.

추가 문서가 있을 때 이전 `unresolvedQuestions`는 확정된 답변 불가 항목이 아닌 재확인 대상으로 전달한다. 추가 자료에서 직접 확인된 사실만 답하고 남은 항목은 확인 불가로 유지하도록 안내한다. 추가 모델 호출은 만들지 않으며, 진단에서도 오래된 평가를 최신 답변 판정의 근거로 쓰지 않는다.

## 조사 모델 30초 제한과 단계별 측정 (2026-12-01)

`AGENT_LLM_TIMEOUT_MS`로 조사 라운드의 제공자별 요청 제한을 설정한다. 기본값과 로컬 설정은 30,000ms이며 1,000~120,000ms의 정수를 허용한다. 기존 15초 하드코딩을 대체한다. 웹 검색의 `WEB_SEARCH_TIMEOUT_MS`, 범위 판정, 최종 답변 모델, 조사 라운드 수·근거 검증은 바꾸지 않는다. `AGENT_ENFORCE_TIME_BUDGET=true`이면 라운드 시작 시 남은 조사 예산과 설정값 중 작은 값을 전달한다.

기존 순차 전환 정책은 유지한다. Letsur 실패 후 OpenRouter에 같은 제한으로 한 번 요청하므로, 둘 다 지연되면 한 라운드에 약 60초가 걸릴 수 있다. 이 값은 라운드 전체의 엄격한 총예산이 아니다. 생성 작업의 별도 마감 시간과 사용자 취소 신호는 계속 우선한다.

추가한 구조화 로그:

- `llm-attempt`: 제공자별 `callId`, `provider`, `model`, `timeoutMs`, `elapsedMs`, `outcome`(ok/timeout/cancelled/error), `fallback`. 같은 호출의 기본·대체 제공자는 `callId`를 공유한다. 조사 호출에는 `runId`, `stage=research-decision`, `round`가 붙는다. `operation=stream-headers`는 스트림 연결까지의 시간이며 전체 답변 완료 시간이 아니다.
- `agent-decision`: `runId`, `round`, 설정 제한, 대체 제공자 대기까지 포함한 판단 소요 시간, 종료 사유, 토큰 합계, 입력 메시지·문자 수, 선택한 도구 이름. `model`은 기본 요청 모델이며 실제 제공자는 `llm-attempt`로 확인한다. 질문·문서 본문·인증 정보는 새 측정 로그에 넣지 않는다.
- `generation-timing`: 기존 첫 출력·전체 완료 시간에 최종 `status`, `failureCode`, `scopeMs`, `researchMs`, `researchRounds`, `researchStop`을 추가한다. 저장 결과를 확인하지 못한 경우 `status=unconfirmed`로 기록한다. 신규 텍스트 생성에서는 `runId`가 `generationId`와 같아 조사 로그를 연결할 수 있다. 그 외 조사 호출은 별도 UUID를 사용한다.

명시적인 취소는 조사 실패로 삼아 후속 답변을 만들지 않고 호출자에게 전파한다. LLM 취소와 MCP 연결 정리 중 예상되는 AbortError는 정상 종료와 실제 API 장애를 구분해 기록한다. 정상 실행 중 발생한 MCP 오류는 숨기지 않는다.

읽기 전용 실측에서 `BENCHMARK_TIMING_LOGS=true node scripts/benchmark-research.cjs live '테스트 질문'`을 사용하면 위 제공자·조사 로그도 JSONL로 수집한다. `AGENT_LLM_TIMEOUT_MS=15000`처럼 프로세스 환경으로 바꿔 비교할 수 있다. 실측은 앱 대기열·DB 저장·FE 렌더링을 제외하므로 운영 전체 응답 시간으로 해석하지 않는다. 기존 사용자 대화는 사용하지 않는다.


### 30초 설정의 첫 실측 결과

새 질문 4건을 순차 실행했다. 아래는 결과 요약이며 원본 실험 산출물은 저장소에 보관하지 않는다.

| 질문 | 조사 | 첫 안전 출력 | 전체 완료 | 결과 |
| --- | ---: | ---: | ---: | --- |
| 스포츠센터 ① | 41.87초 | 60.10초 | 61.11초 | 학생 요금·동절기 시간·공식 출처 확인, complete |
| 세아해암 장학금 | 14.18초 | 31.75초 | 37.19초 | 마감·6개 자격·공지 출처 확인, complete |
| 스포츠센터 ② | 31.02초 | 46.54초 | 48.33초 | 요금·시간·출처 유지, max-rounds로 검증된 종료 평가 없음 |
| 도서관 대출 | 36.30초 | 42.46초 | 42.66초 | 근거 부족으로 답변 보류, 출처 0개, max-rounds |

조사 모델 제공자 호출 22회: timeout 0, fallback 0, 15초 초과 0, 중앙값 2.745초, 최대 14.685초. HTTP 처리 완료와 질문 해결을 구분한다. 도서관은 해결 성공 사례가 아니다. 이 소수 표본에서는 기존 15초 초과 지연이 재현되지 않았으므로 30초로 늘린 효과나 일반적인 속도 개선을 입증하지 못한다. 30초를 유지하고 추가 로그를 모은 후 조정한다. 같은 질문도 조사 경로·라운드 수가 달라 전체 완료 시간이 변한다.

검증: 관련 단위 테스트 196개(9개 suite), 타입 검사, 변경 TypeScript 파일 lint, 스크립트 구문 검사 통과. 로컬에 반영했으며 운영 배포는 하지 않았다.
