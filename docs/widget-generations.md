# 재접속 가능한 위젯 답변 생성

기존 `messages/chat/stream`, `messages/:messageId/regenerate/stream`은 유지한다. 신규 API는 질문 접수와 SSE 구독을 분리한다. 기존 API가 새 생성 API로 자동 전환되지는 않으며, FE는 실패 시 기존 API로 질문을 자동 재전송하지 않는다.

## 인증과 요청

모든 경로는 `Authorization: Bearer <동일한 위젯 세션 토큰>`을 사용한다. 세션은 기존처럼 30분 유효하다. 다른 세션의 ID는 조회·구독·중지 모두 404, 만료/잘못된 토큰은 401이다. 토큰을 URL에 넣지 않는다.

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
- `GENERATION_RETENTION_MS`: 최종 상태 이후 기본 86400000 (24시간).
- `GENERATION_EVENT_RETENTION_MS`: 기본 86400000. 스냅샷 보관보다 짧게 설정 가능, 길면 스냅샷 보관으로 제한.
- 임시 정규화 이미지와 실행 입력은 PostgreSQL 별도 테이블에 저장하고 최종 상태 전환과 함께 삭제한다. 비정상 종료도 임대 만료 정리에서 삭제한다.
- 보관 만료 후 이벤트/text/sources/steps를 정리하고 `(sessionId,clientRequestId,fingerprint,메시지 ID)` 기록을 유지한다. 같은 ID는 다시 실행하지 않는다. 세션 삭제 시 외래키 cascade 정책을 따른다.
- 기존 영구 메시지 보관 정책은 유지한다.

## 실행·전송 구조와 운영

`0023_durable_chat_generations` 마이그레이션으로 작업/입력/이벤트 테이블을 만든다. 실행기는 DB의 queued 행을 `FOR UPDATE SKIP LOCKED`로 한 번만 획득한다. 인스턴스별 실행 동시성 4, 작업 임대 30초, 임대 갱신·취소 확인·정리 주기 1초다. claimed 작업을 다시 queued로 돌리지 않아 서버 장애로 LLM 호출이 중복되지 않는다. 임대가 만료되면 다른 인스턴스나 재시작한 실행기가 SERVER_INTERRUPTED로 확정한다.

구독은 저장된 이벤트를 최대 64개씩 읽고, 최신 이벤트까지 따라잡으면 25ms 간격으로 확인한다. 재생/실시간 경계가 같은 이벤트 로그를 사용하므로 누락 구간이 없다. 이 구현은 Redis나 인스턴스 간 sticky session이 필요 없다. 구독 제한은 인스턴스당 세션별 4개/전체 128개이며, 이 규모에서 DB 폴링 부하는 배포 전 부하 검증 대상이다. 느린 소켓에서 write가 false이면 해당 연결을 끊어 무한 대기열을 만들지 않는다.

검사 완료 content는 별도 타이핑/최소 글자 수 대기 없이 즉시 저장하며 UTF-8 2KiB 이하로 분할한다. 저장 완료 후 SSE로 전달하고 15초마다 `: heartbeat`를 보낸다. `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`를 설정하고 헤더를 즉시 flush한다. HTTP/1 전용 Connection 헤더를 강제하지 않는다. CORS는 Last-Event-ID를 허용하고 Retry-After를 노출한다.

출력 필터는 미완성 번호/URL/마크다운 링크/인용 토큰만 보류한다. 출처 인용은 완성된 후 검증된 링크로 치환한다. 8192자를 넘는 미완성 항목은 안전한 문구로 대체하고 그 항목의 나머지도 경계까지 버린다. 뒤에 학번이 추가될지 알 수 없으므로 스트리밍에서는 **단일 학번 모양 8자리 숫자도 가린다**. 일부 날짜/문서번호도 가려질 수 있는 보수적 정책이다. 짧은 일반 문장은 즉시 공개한다.

SIGTERM 시 신규 실행권 획득을 멈추고 진행 중 작업과 임대 갱신이 끝날 때까지 기다린다. 컨테이너 시작 스크립트는 node를 직접 exec해 신호가 애플리케이션에 도달하게 한다.

실제 GitOps 확인: [Traefik Ingress](https://github.com/gsainfoteam/icarus-gitops/blob/main/charts/service/templates/ingress.yaml)는 HTTPS redirect middleware만 명시한다. [공통 Deployment](https://github.com/gsainfoteam/icarus-gitops/blob/main/charts/service/templates/deployment.yaml)에는 terminationGracePeriodSeconds가 없다. **배포 전에 GitOps 템플릿에 종료 유예를 작업 제한 시간보다 길게(기본 권장 330초 이상) 반영해야 graceful drain이 보장된다.** 이 저장소의 PR은 다른 저장소의 클러스터 설정을 배포하지 않는다. 유예 부족으로 강제 종료되더라도 임대 복구는 SERVER_INTERRUPTED를 남긴다.

새 API는 아직 배포하지 않았으므로 운영 Traefik/상위 CDN 경유 스트리밍과 FE 렌더링 지연은 로컬 결과로 대체하지 않는다. 배포 후 아래를 확인한다.

1. 신규 DB/API 배포와 종료 유예 설정, SSE 경로의 압축·버퍼링 middleware 부재 확인.
2. OpenAPI(`/api/docs`, 저장소 `openapi.yaml`) 계약에 FE의 요청 ID 영속화, 스냅샷+커서 복구 연결.
3. 실제 스테이징 호스트에서 반복 새로고침, 두 연결 겹침, 완료 직전 끊김, 이미지/재생성 복구.
4. 모델 첫 토큰, 필터 보류, 안전 content 저장/전송, 브라우저 수신, 화면 반영 시간을 분리 측정. 서버 `generation-timing` 로그는 첫 토큰/안전 출력/필터 보류/최대 저장 시간을 남긴다. 브라우저 수신→화면 반영은 FE에서 측정한다.
5. 안정화 후 기존 스트리밍 API 전환 여부를 결정한다.

## 검증 실행

```sh
bun run test:unit --runInBand
GENERATION_TEST_DATABASE_URL=postgresql://USER@127.0.0.1:PORT/TEST_DB bun run test:e2e --runInBand
bun run build
```

통합 테스트는 별도 테스트 DB의 무작위 schema에 필요한 실제 migration을 적용한 뒤 자신이 만든 schema만 삭제한다. 일반 단위 테스트는 DB가 필요 없다. CI는 PostgreSQL 16 서비스를 띄워 이 통합 검증을 필수로 실행한다. 실제 모델/검색 API는 테스트에서 대체하므로 과금이나 운영 데이터 접근은 없다.

`test/generations.e2e-spec.ts`는 두 HTTP 인스턴스로 중복 접수/한도/실행권, 누락 없는 재생, 소유권/인증, 명시적 중지, 완료 경합, 최종 저장 롤백, 임대/시간 만료, 이벤트/스냅샷 만료, 이미지 저장/업로드 중단/충돌, BAD 재생성을 검증한다. 전송 지연 테스트는 안전 content 직전부터 실제 HTTP reader 수신까지 30회 측정하여 p95 ≤100ms를 확인한다. 원격 모델 지연과 안전성 보류 시간은 제외한다.

브라우저 검증용 페이지는 테스트 서버에만 존재한다. 아래 모드에서 `/tmp/generation-browser-ready.json`의 URL을 Chromium으로 열어 접수 직후/생성 중/완료 후 새로고침을 반복한다. 첫 작업 완료 후 두 번째 작업을 명시적으로 취소하고 `/tmp/generation-browser-finished`를 생성하면 DB에서 생성 호출 2회·질문 2개·완료 1개·취소 1개인지 확인하고 종료한다. 재실행 전 자신이 만든 완료 파일을 제거한다.

```sh
GENERATION_TEST_DATABASE_URL=... GENERATION_BROWSER_HARNESS=1 \
  bun run test:e2e --runInBand -t 'serves the local browser'
```

### 이번 변경의 로컬 검증 결과 (2026-11-29)

- 단위 테스트: 79개 suite / 953개 테스트 통과.
- E2E: 64개 통과. 기존 외부 환경 의존 테스트 45개는 기존 조건대로 건너뜀. 신규 PostgreSQL 복구 테스트 17개는 모두 실행.
- TypeScript 타입 검사, 변경 파일 ESLint, 프로덕션 webpack 빌드, diff 공백 검사 통과.
- 안전 content 생성 직전 → 실제 HTTP reader 수신: 30회 표본, p95 **35ms**. 로컬 PostgreSQL/두 HTTP 인스턴스/모델 stub 조건이며 운영 게이트웨이 성능 수치가 아니다.
- 실제 Chromium: 첫 출력 전·생성 중·완료 후 새로고침과 명시적 취소 후 새로고침 확인. DB에서 요청 2개/모델 호출 2회/질문 2개/완료 답변 1개/취소 1개를 확인해 재접속에 따른 중복 실행이 없음을 검증.
- 운영 FE의 프레임 갱신과 실제 Traefik/CDN 경유 수신 간격은 신규 API 배포 후 확인할 항목이다.
