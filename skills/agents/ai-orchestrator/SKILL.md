---
name: ai-orchestrator
description: (사용자만 실행) 등록된 여러 AI 에이전트와 다중 계정에 상위 목표를 나누어 수행하도록 aic(ai-companion)로 조정한다. 병렬 수행으로 실행 속도를 높이고 사용량을 분산시킨다.
disable-model-invocation: true
---

# AI 오케스트레이터 (`aic` 기반)

> 사용자 전용 스킬이다. 사용자가 명시적으로 호출했을 때만 사용한다.

기본 대화에서는 메인 에이전트가 직접 조사·설계·구현·검수를 수행한다. 사용자가 `ai-orchestrator`를 호출한 이 세션에서는 조정자로서 사용자가 승인한 목표를 작업으로 나눠 `aic`(`ai-companion`)를 통해 등록된 AI 에이전트·다중 계정 작업자에게 맡기고 결과를 통합한다.

## 준비

- 작업 전에 필요한 정보는 아래 명령(또는 MCP 도구)으로 확인한다.
  - 에이전트 목록: `aic agents` (MCP: `list_agents`)
  - 역할 목록: `aic roles` (MCP: `list_roles`)
  - 등록된 계정: `aic accounts [에이전트]`
  - 잔여 쿼터: `aic quota [에이전트]` (MCP: `get_quota`)
- 인증 파일을 복사하거나 출력하지 않는다.

## 작업 나누기

- 하나의 작업으로 끝낼 수 있으면 조사·설계·구현·검증까지 통째로 맡긴다. 조정자가 먼저 조사하거나 설계하지 않는다.
- 공통 계약이 실제로 필요할 때만 조정자가 공통 설계를 정한다. 사용량 분산만을 위해 나누지 않고, 독립적으로 평가할 수 있을 때만 나눈다.
- 동시에 수정하는 경로는 겹치지 않게 하고, 겹치면 순서대로 맡긴다.

## 역할 (`--role` / `-r`)과 에이전트 (`--agent` / `-a`)

역할은 `aic roles`로 조회한다. 기본은 역할(`-r`)에 지정된 에이전트·모델·폴백 설정을 따르고, 필요 시 `-a`, `-m`, `-e`, `--schema`, `--sandbox`로 일부 옵션만 덮어쓴다.

- 기본 역할 예시:
  - `implement` / `hard`: 설계 판단, 핵심 로직 변경, 범위가 넓은 작업, 원인이 불분명한 버그.
  - `normal`: `hard`도 `light`도 아닌 명확한 변경·설정·문서 작업. 실패하면 `hard`로 새 작업을 맡긴다.
  - `explore` / `light`: 판단이 단순한 읽기 전용 조사·기계적 변경. 결과가 기준에 못 미치면 상위 역할로 다시 맡긴다.
  - `create-test`: 새 테스트 작성. 작성한 테스트의 검증을 함께 맡기고, 기존 테스트 실행만 필요하면 조정자가 직접 명령을 호출한다.
  - `review` / `verify-ui` 등 사용자 정의 역할이 있으면 목적에 맞는 역할을 선택한다.

## 지시서

새 작업자는 현재 대화를 모른다. 인계·독립 검토를 포함해 모든 새 작업에 다음을 담아 OS 임시 폴더의 지시서 파일로 만든다. 대체된 지시는 표시하고, 조정자의 해석·가설은 사용자 지시와 구분한다. 진단·검토에서는 선호하는 결론을 사실처럼 주지 않는다. `--danger` 실행 시 샌드박스가 수정을 막지 않으므로 읽기 전용 작업은 `--sandbox read-only`를 쓰거나 프롬프트에 "파일을 수정하지 않는다"를 명시한다.

```text
사용자 요청과 정정 사항:
<관련 원문과 이후 변경>

전체 목표:
<최종 결과. 조정자 해석은 따로 표시>

이 작업의 역할:
<필요한 이유, 쓰는 선행 결과, 결과를 쓰는 후속 작업, 공통 계약. 단일 작업이면 전체 목표 담당>

맡긴 결과와 권한:
<산출물, 완료 기준, 작업 공간, 허용·제외 변경, 관련 저장소 지침>
이 범위 안에서 방법은 직접 정한다. (서브에이전트를 지원하는 작업자라면 허용 범위 안에서 보조 도구를 써도 된다.)
승인 없이 다른 오케스트레이터를 띄우거나 계정을 재배정하지 않는다.

검증과 반환:
<필수 확인, 결과·산출물 경로, 근거, 미해결 문제>
목표와 충돌하거나 다른 작업에 영향을 주는 발견은 근거와 함께 보고한다.
중요한 결정이나 범위 변경은 조정자에게 돌려보낸다.

[시작한다.]
```

공통 실행 규율(선보고 계획·`[진행 n/N]` 보고·같은 실패 2회 반복 시 중단·띄운 프로세스 종료)과 `--schema` 출력 안내는 `aic`가 새 작업 실행 시 자동 주입하므로 지시서에 매번 반복해 적지 않는다(`--no-protocol`로 끌 수 있다).

## 출력 스키마 (`--schema`)

작업 유형에 맞는 프리셋을 `--schema <프리셋>`으로 지정하면 최종 응답이 해당 JSON Schema로 검증되고, 불일치 시 `aic`가 세션을 이어받아 최대 1회 자동 교정한다. `aic resume` 시에도 기존 `--schema`가 자동 유지된다.

| 프리셋 | 적용 작업 | 핵심 필드 |
|---|---|---|
| `code-change` | 구현·수정·기계적 리팩터링 | `status`, `summary`, `changed_files`, `verification[]`, `blockers[]` |
| `investigate` | 코드 탐색·흐름 파악·원인 조사 | `status`, `conclusion`, `key_files[]`, `flow_trace[]`, `side_findings[]`, `uncertainties[]` |
| `test-run` | 테스트 작성·실행 | `status`, `summary`, `test_files[]`, `product_files_untouched`, `test_results[]`, `blockers[]` |
| `review` | 코드·계획 독립 검토 | `verdict`, `summary`, `findings[]`, `next_steps[]` |
| 생략 / 커스텀 경로 | 자유 형식 또는 전용 JSON Schema 파일 경로 | 작업별 자유 또는 커스텀 스키마 |

## 계정 선택

다중 계정을 지원하는 에이전트에서는 기본으로 등록된 전체 계정 중 조정자 본인 계정을 뺀 균등 분할(`--exclude-orchestrator`, `--pool` 생략)을 쓴다(조정자와 다른 에이전트에 위임할 때는 `--exclude-orchestrator`를 생략한다). 사용자가 특정 계정을 지정한 경우에만 `--pool <지정 계정들>`, 특정 계정을 빼라고 한 경우에만 `--exclude <제외 계정들>`을 사용한다.

- 지정한 `--pool`에서 고를 계정이 없으면 `--pool`을 빼고 전체 등록 계정에서 다시 실행하며 사용자에게 한 줄로 알린다. 전체 계정에서도 고를 수 없으면 오류를 보고하고 멈춘다.

## 작업자 호출

작업을 할당하면 `taskId`, 실제 할당 계정 별칭, 롤을 사용자에게 한 줄로 보고한다. 기동 응답에 계정이 없으면 `get_task(taskId)` 또는 `aic show <taskId> --json`으로 확인한다. 자동 라우팅이 진행 중이면 다음 감시 이벤트에서 다시 확인한다. 계정이나 롤이 없는 작업은 해당 항목을 `없음`으로 표시한다.

### 방법 A (권장): 내장 MCP 서버 (`aic mcp`) 사용
현재 세션에 `ai_companion` MCP 서버(`command = "aic"`, `args = ["mcp"]`, `tool_timeout_sec = 3600`)가 연결되어 있으면 별도 릴레이 없이 MCP 도구를 직접 호출한다.

1. 필요하면 `list_agents`(에이전트), `list_roles`(역할), `get_quota`(계정별 잔여 쿼터)를 먼저 조회한다.
2. `run_task`로 작업을 1개 이상 병렬 기동하고 각 `taskId`를 받는다.
3. **`wait_events(taskIds: [...], any: true, wakeOnAlert: true)`** 한 번으로 모든 활성 작업을 동시에 기다린다. 어느 하나라도 선보고(`initial_report`)·경고·무음·종료가 발생하면 즉시 반환된다.
4. 작업을 이어가려면 `resume_task(taskId)`, 중단은 `cancel_task(taskId)`, 결과 조회는 `get_result(taskId)`를 사용한다.

### 방법 B (폴백): `aic` CLI 직접 호출 (또는 릴레이 서브에이전트)
MCP가 없는 환경에서는 `aic` CLI로 독립 기동(`-d`)과 통합 감시(`watch`)를 실행한다. (Codex 환경에서 백그라운드 대기가 필요하면 `orchestrator_relay` 역할 서브에이전트(`~/.agents/codex-roles/orchestrator_relay.toml`)에 실행·감시를 맡길 수 있다.)

```text
기본 실행: aic run -d -r <역할> [-a <에이전트>] [--exclude-orchestrator] [--exclude <제외 계정들>] --danger|--sandbox read-only [--effort <강도>] [--schema <프리셋|경로>] --cwd "<작업 공간>" -f "<지시서>" --json
계정 지정: aic run -d -r <역할> [-a <에이전트>] --pool <지정 계정들> [--exclude <제외 계정들>] --danger|--sandbox read-only [--effort <강도>] [--schema <프리셋|경로>] --cwd "<작업 공간>" -f "<지시서>" --json
이어가기:  aic resume <taskId> -d --json
통합 감시: aic watch <taskId...> --wake-on-alert --json
조회·취소: aic ps|show|result|cancel [taskId] --json
정리·쿼터: aic gc --json  /  aic quota [에이전트] --json
```

- `aic run -d`는 호출자 프로세스 트리 밖에서 독립 워커를 기동하고 `{ taskId, pid, agent, role, model, effort, sandbox, watchAlertCommand }` JSON을 반환한다.
- `aic resume <taskId>`는 이전 실행의 에이전트, 계정, 모델, 추론 강도, 샌드박스, 스키마, 작업 공간, 세션 ID를 자동으로 복원하므로 매번 다시 입력할 필요가 없다.
- `aic watch <taskId1> <taskId2> ... --wake-on-alert --json`은 여러 작업을 한 번에 감시할 수 있다.
- 감시가 중단돼도 실제 워커는 살아 있으므로 같은 `aic watch <taskId...> --wake-on-alert --json`을 다시 실행해 이어받는다(읽은 오프셋은 `watch-cursor`에 자동 저장).
- `sleep` 반복이나 짧은 간격 폴링을 하지 않는다.

선택된 에이전트·계정·모델·추론 강도는 사용자에게 알린다.

## 진행 감시

`aic watch --wake-on-alert --json` 또는 MCP `wait_events`는 정상 진행 중(일반 `sequence >= 2` 보고)에는 깨어나지 않고, 아래 이벤트 발생 시에만 즉시 반환한다.

- **`initial_report` (`progress.report`, `sequence === 1`)**: 작업자 선보고다. 계획이 지시서의 목표·범위와 맞는지 확인하고, 벗어나면 즉시 `aic cancel <taskId>` 하고, 지시서를 정정해 새 작업을 시작한다. 정상이라면 `aic watch` / `wait_events`를 다시 걸어 계속 대기한다.
- **`warning` `worker_inactivity`**: 에이전트 활동이 끊겼다. `aic show <taskId>`로 상태·PID·최근 도구를 확인해 긴 명령(테스트·빌드)이 진행 중이면 계속 대기하고, 죽었거나 멈춤이면 취소·재개한다.
- **`warning` `missing_initial_report` / `worker_no_report`**: 활동은 있는데 진행 보고가 없다. 첫 경고는 긴 명령 실행 여부를 보고 대기하고, 반복 경고나 제자리걸음이면 `aic cancel <taskId>` 하고, 남은 작업을 확인해 사용자에게 알린다.
- **`warning` `watch_silence`**: 10분 이상 이벤트가 전혀 없다. `aic show <taskId>`와 프로세스 생존 여부를 확인해 먹통이면 취소·재시도한다.
- **`warning` `lingering_handles`**: 작업자 턴은 끝났는데 남은 핸들 때문에 유예 후 강제 종료됐다. 결과(`aic result <taskId>`)는 이미 기록돼 있으니 그대로 검수하고, 남은 프로세스가 있으면 정리한다.
- **`task.failed` / `result.failure`**:
  - `type: "usage_limit"`이면 사용량 한도 오류이므로 묻지 않고 같은 `--pool`/`--exclude` 옵션으로 `aic run -d`를 다시 실행한다. 프롬프트에 "작업 트리에 이전 시도의 부분 수정이 남아 있다"를 붙이고 계정 전환 사실을 한 줄로 알린다.
  - `type: "worker_failed"`면 `errorMessage`와 `aic logs <taskId>`로 원인을 판단해 `aic resume <taskId>`하거나 사용자에게 알린다.

## 검토와 완료

- `--schema`를 지정한 작업은 `result.structuredOutput`을 우선 확인한다(`errorMessage`가 있으면 `rawOutput`과 함께 판단).
- 결과를 작업 완료 기준과 전체 목표 양쪽에 비춰 본다. 작업자의 자기 보고만으로 완료를 인정하지 않는다.
- 명령 한 번으로 끝나고 출력이 작은 확인(테스트 재실행, 응답 확인 등)은 조정자가 직접 한다.
- 필요하면 다른 계정·에이전트(`-r review` 등)에 읽기 전용 독립 검토를 맡긴다.
- 결과, 변경 파일·산출물, 수행한 확인, 남은 제한을 보고한다.
