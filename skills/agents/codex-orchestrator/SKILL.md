---
name: codex-orchestrator
description: (사용자만 실행) 각각 별도로 인증된 다수의 Codex 계정과 에이전트들에 상위 목표를 나누어 수행하도록 aic(ai-companion)로 조정한다. 병렬 수행으로 실행 속도를 높이고 사용량을 분산시킨다.
disable-model-invocation: true
---

# Codex 오케스트레이터 (`aic` 기반)

> 사용자 전용 스킬이다. 사용자가 명시적으로 호출했을 때만 사용한다.

조정자는 사용자가 승인한 목표를 작업으로 나눠 `aic`(`ai-companion`)를 통해 여러 계정의 Codex 작업자(또는 설정된 다른 에이전트)에게 맡기고 결과를 통합한다.

## 준비

- 설정과 계정·역할(role)의 정본은 `~/.ai-companion/config.json`이다(`aic init`으로 초기화, `aic ui` 웹 설정 페이지에서도 편집 가능).
  - 등록된 계정 확인: `aic accounts codex`
  - 사용 가능한 역할 확인: `aic roles`
  - 계정별 잔여 쿼터 확인: `aic quota codex`
- 프로젝트 `AGENTS.md`(없으면 `CLAUDE.md`)에 계정 표가 있으면 `사용`이 `O`인 계정(이하 사용 계정)을 `--pool`에 사용한다. 표가 없으면 `--pool`을 생략해 등록된 전체 계정을 사용한다.
- 인증 파일을 복사하거나 출력하지 않는다.
- 사람은 AI를 거치지 않고도 `aic ps`, `aic logs <taskId> -f`, `aic top`, `aic ui`로 언제든 진행 상황을 확인할 수 있다.

## 작업 나누기

- 하나의 작업으로 끝낼 수 있으면 조사·설계·구현·검증까지 통째로 맡긴다. 조정자가 먼저 조사하거나 설계하지 않는다.
- 공통 계약이 실제로 필요할 때만 조정자가 공통 설계를 정한다. 사용량 분산만을 위해 나누지 않고, 독립적으로 평가할 수 있을 때만 나눈다.
- 동시에 수정하는 경로는 겹치지 않게 하고, 겹치면 순서대로 맡긴다.

## 역할 (`--role` / `-r`)

역할은 `aic roles`로 조회할 수 있으며, `~/.ai-companion/config.json` 또는 `aic ui` 설정 페이지에서 자유롭게 추가·수정할 수 있다.

- 기본 제공 역할 예시:
  - `implement` / `hard`: 설계 판단, 핵심 로직 변경, 범위가 넓은 작업, 원인이 불분명한 버그 (`codex`, `gpt-6.2-sol`, `high`, `quotaCost5h: 20`).
  - `normal`: `hard`도 `light`도 아닌 명확한 변경·설정·문서 작업 (`codex`, `gpt-6.1-terra`, `high`, `quotaCost5h: 10`). 실패하면 `hard`로 새 작업을 맡긴다.
  - `explore` / `light` / `test`: 판단이 단순한 조사·테스트 작성·기계적 변경·UI 검증 (`codex`, `gpt-6-luna`, `medium`/`max`, `quotaCost5h: 5`). 결과가 기준에 못 미치면 상위 역할로 다시 맡긴다.
  - 사용자 정의 역할(예: `review`, `verify-ui` 등)이 있으면 목적에 맞는 역할을 선택한다. 필요 시 `-a`, `-m`, `-e`, `--schema`, `--sandbox`로 일부 옵션만 덮어쓸 수 있다.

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
이 범위 안에서 방법은 직접 정한다. 기존 Luna 스킬을 써도 된다.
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

## 계정 모드

사용자가 스킬 호출 시 `account=zjpw,jjba`처럼 계정을 지정하면 **몰아주기**, 지정하지 않으면 **균등 분할**이다. 모드는 오케스트레이션이 끝날 때까지 유지한다.

- **균등 분할**: `--pool <사용 계정들> --exclude-orchestrator`로 조정자 계정을 뺀 사용 계정에서 고른다. 계정 표가 없으면 `--pool`을 생략한다.
- **몰아주기**: `--pool <지정 계정들>`로 고른다(조정자 계정도 지정 가능하므로 `--exclude-orchestrator`는 생략). 이 pool에 고를 계정이 없으면 `--pool <사용 계정들> --exclude-orchestrator`로 다시 실행하고 사용자에게 한 줄로 알린다. 사용 계정에서도 고를 수 없으면 오류를 보고하고 멈춘다.

## 작업자 호출

### 방법 A (권장): 내장 MCP 서버 (`aic mcp`) 사용
현재 세션에 `ai_companion` MCP 서버(`command = "aic"`, `args = ["mcp"]`, `tool_timeout_sec = 3600`)가 연결되어 있으면 **별도 `orchestrator_relay` 서브에이전트 없이** MCP 도구를 직접 호출한다.

1. `list_roles` / `get_quota`로 역할과 계정을 확인한다.
2. `run_task`로 작업을 1개 이상 병렬 기동하고 각 `taskId`를 받는다.
3. **`wait_events(taskIds: [...], any: true, wakeOnAlert: true)`** 한 번으로 모든 활성 작업을 동시에 기다린다. 어느 하나라도 선보고(`initial_report`)·경고·무음·종료가 발생하면 즉시 반환된다.
4. 후속 지시는 `resume_task(taskId, prompt)`, 중단은 `cancel_task(taskId)`, 결과 조회는 `get_result(taskId)`를 사용한다.

### 방법 B (폴백): `aic` CLI + `orchestrator_relay` 서브에이전트
MCP가 없는 Codex 환경에서는 작업자 호출·대기를 `orchestrator_relay` 역할 서브에이전트(`~/.agents/codex-roles/orchestrator_relay.toml`)에 맡긴다.

```text
균등 분할: aic run -d -a codex -r <역할> [--pool <사용 계정들>] --exclude-orchestrator --danger [--effort <강도>] [--schema <프리셋|경로>] --cwd "<작업 공간>" -f "<지시서>" --json
몰아주기:  aic run -d -a codex -r <역할> --pool <지정 계정들> --danger [--effort <강도>] [--schema <프리셋|경로>] --cwd "<작업 공간>" -f "<지시서>" --json
이어가기:  aic resume <taskId> -d -f "<후속 지시>" --json
통합 감시: aic watch <taskId...> --wake-on-alert --json
조회·취소: aic ps|show|result|cancel [taskId] --json
정리·쿼터: aic gc --json  /  aic quota codex --json
```

- `aic run -d`는 호출자 프로세스 트리 밖에서 독립 워커를 기동하고 `{ taskId, pid, agent, role, model, effort, sandbox, watchAlertCommand }` JSON을 반환한다.
- `aic resume <taskId>`는 **기존 에이전트·계정·모델·추론 강도·권한·스키마·작업 공간·세션 ID를 자동 복원**하므로 매번 반복 입력할 필요가 없다.
- `aic watch <taskId1> <taskId2> ... --wake-on-alert --json`은 여러 작업을 한 번에 감시할 수 있다.
- 감시가 중단돼도 실제 워커는 살아 있으므로 같은 `aic watch <taskId...> --wake-on-alert --json`을 다시 실행해 이어받는다(읽은 오프셋은 `watch-cursor`에 자동 저장).
- `sleep` 반복이나 짧은 간격 폴링을 하지 않는다.

선택된 계정·모델·추론 강도는 사용자에게 알린다.

## 진행 감시

`aic watch --wake-on-alert --json` 또는 MCP `wait_events`는 정상 진행 중(일반 `sequence >= 2` 보고)에는 깨어나지 않고, 아래 이벤트 발생 시에만 즉시 반환한다.

- **`initial_report` (`progress.report`, `sequence === 1`)**: 작업자 선보고다. 계획이 지시서의 목표·범위와 맞는지 확인하고, 벗어나면 즉시 `aic cancel <taskId>` 후 정정 지시로 `aic resume <taskId>`한다. 정상이라면 `aic watch` / `wait_events`를 다시 걸어 계속 대기한다.
- **`warning` `worker_inactivity`**: 에이전트 활동이 끊겼다. `aic show <taskId>`로 상태·PID·최근 도구를 확인해 긴 명령(테스트·빌드)이 진행 중이면 계속 대기하고, 죽었거나 멈춤이면 취소·재개한다.
- **`warning` `missing_initial_report` / `worker_no_report`**: 활동은 있는데 진행 보고가 없다. 첫 경고는 긴 명령 실행 여부를 보고 대기하고, 반복 경고나 제자리걸음이면 `aic cancel <taskId>` 후 "지금까지 한 일, 막힌 지점, 남은 일을 보고하고 끝내라"로 `aic resume <taskId>`한다.
- **`warning` `watch_silence`**: 10분 이상 이벤트가 전혀 없다. `aic show <taskId>`와 프로세스 생존 여부를 확인해 먹통이면 취소·재시도한다.
- **`warning` `lingering_handles`**: 작업자 턴은 끝났는데 남은 핸들 때문에 유예 후 강제 종료됐다. 결과(`aic result <taskId>`)는 이미 기록돼 있으니 그대로 검수하고, 남은 프로세스가 있으면 정리한다.
- **`task.failed` / `result.failure`**:
  - `type: "usage_limit"`이면 사용량 한도 오류이므로 묻지 않고 새 작업과 같은 pool 옵션으로 `aic run -d`를 다시 실행한다. 프롬프트에 "작업 트리에 이전 시도의 부분 수정이 남아 있다"를 붙이고 계정 전환 사실을 한 줄로 알린다.
  - `type: "worker_failed"`면 `errorMessage`와 `aic logs <taskId>`로 원인을 판단해 `aic resume <taskId>`하거나 사용자에게 알린다.

## 검토와 완료

- `--schema`를 지정한 작업은 `result.structuredOutput`을 우선 확인한다(`errorMessage`가 있으면 `rawOutput`과 함께 판단).
- 결과를 작업 완료 기준과 전체 목표 양쪽에 비춰 본다. 작업자의 자기 보고만으로 완료를 인정하지 않는다.
- 명령 한 번으로 끝나고 출력이 작은 확인(테스트 재실행, 응답 확인 등)은 조정자가 직접 한다.
- 필요하면 다른 계정·에이전트(`-r review` 등)에 읽기 전용 독립 검토를 맡긴다.
- 결과, 변경 파일·산출물, 수행한 확인, 남은 제한을 보고한다.

## 세션 인계

`handoff` 스킬 규칙을 따른다. 보존 부분에는 작업자 시작·완료와 `taskId`·에이전트·계정·역할·작업 공간을, 임시 부분에는 실행 중인 `taskId`·`aic watch <taskId...> --wake-on-alert --json` 명령·다음 행동·계정 모드를 남긴다.
