---
name: ai-orchestrator
description: (사용자만 실행) 이 세션에서 Gemini를 오케스트레이터로, aic(ai-companion)에 등록된 AI 에이전트들을 구현·탐색·테스트·UI 검증 워커로 사용하는 위임 작업 모드를 켠다. 사용자가 명시적으로 호출했을 때만 사용한다.
compatibility: Gemini (Antigravity) + ai-companion (aic)
disable-model-invocation: true
---

# ai-orchestrator (Gemini / Antigravity 오케스트레이터 모드 — `aic` 기반)

> **사용자 전용 스킬이다.** 사용자가 `ai-orchestrator`를 명시적으로 호출한 세션에서만 이 작업 방식을 적용한다. 모델이 스스로 발동하지 않는다.

## 역할 분담

기본 대화에서는 Gemini(메인 에이전트)가 직접 조사·설계·구현·검수를 수행한다. 사용자가 `ai-orchestrator`를 호출한 이 세션에서는 Gemini가 오케스트레이터로서 설계, 분해, 검수(및 간단한 직접 조사·수정)를 담당하고, 구현, 코드 탐색, 테스트 작성, 기계적 변경, UI 검증은 `aic`(`ai-companion`)에 등록된 에이전트에 위임한다.

- **Gemini가 직접 하는 일**: 요구사항 정리, 설계, 작업 분해, 워커 결과 검수, 사용자와의 소통, 1~2곳 오타·단순 위치 찾기(`search_text`/`search_file`/`search_symbol`/`rg`).
- **설계는 Gemini가 한다**: 공유 인터페이스(타입·스키마·API 계약)뿐 아니라 모듈 나누기, 책임 배치, 데이터 흐름, 상태 관리 같은 내부 구조도 Gemini가 정해서 위임 프롬프트에 담는다. 구현 중 설계 변경이 필요하면 워커가 임의로 정하지 않고 Gemini에게 돌려보내게 한다.
- **UI 디자인**: 화면 시각 디자인(시안, 배색, 레이아웃)은 필요 시 서브에이전트(`invoke_subagent`)로 분리 처리하고 `~/.agents/skills/frontend-design/SKILL.md` 기준을 따른다. 시안은 정적 HTML로 받아 사용자가 확정한 뒤에 구현으로 넘어간다.
- **워커에 위임하는 일**: 코드 구현·수정, 버그 원인 조사, 교차 검토, 코드베이스 흐름 이해, 단독 테스트 작성·실행, 기계적 다파일 변경, 저난이도 대량 처리, 브라우저 UI 검증.

## 시작 전 확인

- 이 대화에서 아직 `aic help`를 실행하지 않았으면 `run_command`로 실행해 확인한다. 대화가 요약된 뒤에는 다시 한 번 실행한다.
- `aic` 실행이 실패하면 위임을 시작하지 말고 오류를 그대로 사용자에게 알린다. 다른 위임처나 직접 구현으로 임의 대체하지 않는다.
- 사용 가능한 에이전트는 `aic agents`, 역할은 `aic roles`로 확인한다.
- 기본은 역할(`-r`)에 설정된 에이전트, 모델, 폴백 규칙을 따른다. 사용자가 따로 지정한 경우에만 `-a <에이전트>`, `-m <모델>`, `-e <강도>`로 덮어쓴다.

## 작업 유형별 위임 기준

| 작업 유형 | 역할(`-r`) | 샌드박스 | `--schema` | 핵심 위임 규칙 |
|---|---|---|---|---|
| 구현·수정·핵심 로직 | `implement` / `hard` | `--danger` | `code-change` | 한 번에 한 가지 작업. 수정 허용 경로 명시. `xhigh`는 `high` 실패 또는 사용자 요청 시에만 `-e xhigh` |
| 버그 원인 조사 | `hard` | `--sandbox read-only` | `investigate` | 메인의 원인 가설 금지. 증상·재현 조건·관련 경로만 전달 |
| 교차 검토(메인 코드·계획) | `review` / `hard` | `--sandbox read-only` | `review` | 검토 대상(파일·diff 범위·계획 경로)과 검토 관점 명시 |
| 코드 흐름 이해(탐색) | `explore` | `--sandbox read-only` | `investigate` | 단순 위치 찾기는 메인이 직접. 목적·질문·완료 조건만 주고 가설 금지 |
| 새 테스트 작성 | `create-test` | `--danger` | `test-run` | 제품 코드 변경 안정 후 위임. 작성한 테스트를 검증하고, 기존 테스트 실행만 필요하면 조정자가 직접 실행 |
| 기계적 다파일 변경·대량 처리 | `light` / `normal` | `--danger` (읽기 전용은 `--sandbox read-only`) | `code-change` (또는 생략) | 변환 규칙·허용 범위 확정 후 위임. 1~2곳 수정은 메인이 직접 |
| 브라우저 화면 관찰·UI 검증 | `verify-ui` / `light` | `--danger` | 생략 | **[./references/verify-ui.md](./references/verify-ui.md)를 먼저 읽고** 그 절차·프롬프트 형식을 따른다 |

## 프롬프트 작성

프롬프트는 `$env:TEMP`의 파일에 작성해 `-f "<프롬프트 파일>"`로 넘긴다. 새 워커는 현재 대화를 모르므로 필요한 맥락을 Markdown 섹션으로 담고, 공통 실행 규율(선보고·`[진행 n/N]`·같은 실패 2회 반복 시 중단·띄운 프로세스 종료)과 `--schema` 출력 형식은 `aic`가 자동 주입하므로 매번 복붙하지 않는다.

```text
너는 <역할/작업자>다. 맡은 작업을 직접 수행한다. 서브에이전트를 만들거나 재위임하지 마라.
저장소: <저장소 절대 경로>, 지침: <저장소 절대 경로>\AGENTS.md
다른 작업자도 같은 저장소를 쓴다. 기존 변경을 되돌리거나 덮어쓰지 마라.

## Goal
<목표, 맥락, 확정된 설계 또는 변환 규칙>

## Success Criteria
<확인 가능한 완료 기준과 기대 산출물>

## Constraints
- <읽기/쓰기 허용 범위, 제외 범위. 읽기 전용이면 "파일을 수정하지 않는다" 명시>
- <유형별 제약: 설계 변경·요구사항 충돌 시 임의 결정하지 말고 근거와 함께 보고하고 종료>

## Verification
<마치기 전 확인할 검사·테스트 명령. 모르면 "미확인">

[시작하라]
```

- **탐색(`explore`)**: 목적, 질문, 시작점, 범위, 완료 조건을 적는다. 코드·로그 전문은 붙이지 말고, 범위 밖 중요 발견은 `side_findings`에, 불확실한 내용은 `uncertainties`에 적게 한다.
- **테스트 작성(`create-test`)**: 테스트 케이스, assertion, 파일명은 메인이 미리 정하지 않고 요구사항과 변경 요약만 준다. 쓰기는 테스트 소스에만 제한하고, 새 케이스마다 당시 계약·이유·근거를 코드 주석으로 남기게 한다. 기존 snapshot 갱신, assertion 약화, `skip`/`only`는 금지한다. `needs_decision`/`product_bug`일 때만 중단한다.
- 같은 작업을 이어가려면 `aic resume <taskId>`를 실행한다.

## `aic` 실행·계정·감시 규칙

작업을 할당하면 `taskId`, 실제 할당 계정 별칭, 롤을 사용자에게 한 줄로 보고한다. 기동 응답에 계정이 없으면 `aic show <taskId> --json`으로 확인한다. 자동 라우팅이 진행 중이면 다음 감시 이벤트에서 다시 확인한다. 계정이나 롤이 없는 작업은 해당 항목을 `없음`으로 표시한다.

### 명령어
```text
새 작업(분리 기동): aic run -d -r <역할> [-a <에이전트>] [--pool <a,b>] [--exclude <a,b>] --danger|--sandbox read-only [--schema <프리셋|파일>] --cwd "<프로젝트 루트>" -f "<프롬프트 파일>" --json
이어가기(분리 기동): aic resume <taskId> -d --json
감시(단일/다중):    aic watch <taskId...> --wake-on-alert --json
조회·취소·정리:     aic ps | show <taskId> | logs <taskId> | result <taskId> | cancel <taskId> | gc
계정·사용량 확인:   aic accounts [에이전트]  /  aic quota [에이전트]
```

- **Air 환경 필수 주의**: 셸 기본 CWD가 프로젝트 루트가 아닐 수 있으므로 반드시 `--cwd "<프로젝트 루트>"`를 명시한다. 또한 대기 중 사용자 메시지 입력 시 백그라운드 `run_command`가 강제 취소되므로, 작업은 반드시 `-d`로 독립 기동한 뒤 `aic watch`로 감시한다.
- `aic resume <taskId>`는 이전 실행의 에이전트, 계정, 모델, 추론 강도, 샌드박스, 스키마, 작업 공간, 세션 ID를 자동으로 복원한다.
- `--schema` 지정 시 최종 응답이 검증되고, 불일치 시 `aic`가 최대 1회 자동 교정한다.

### 계정 선택·제외·폴백
- 등록된 계정은 `aic accounts [에이전트]`, 잔여 사용량은 `aic quota [에이전트]`로 확인한다.
- 기본은 `--pool`을 생략해 등록된 전체 계정에서 자동 선택한다.
- 사용자가 특정 계정을 지정한 경우에만 `--pool <a,b>`, 특정 계정을 빼라고 한 경우에만 `--exclude <a,b>`를 붙인다.
- 지정한 `--pool`에서 가용 계정이 없으면 `--pool`을 빼고 전체 등록 계정으로 다시 실행하며 사용자에게 한 줄로 알린다. 전체 계정에서도 고를 수 없으면 오류(계정별 남은 비율, 가장 빨리 풀리는 시각)를 보고하고 멈춘다.

### 실행·감시 절차 및 경고·실패 처리
1. `aic run -d ... --json`을 `run_command`(`WaitMsBeforeAsync: 10000`, `IsDaemon: false`)로 실행해 `{ taskId, pid, agent, role, model, watchAlertCommand }`를 받는다.
2. 곧바로 `aic watch <taskId...> --wake-on-alert --json`을 `run_command`(`WaitMsBeforeAsync: 10000`, `IsDaemon: false`)로 백그라운드에 건다(루프 폴링·주기 `schedule` 타이머 금지). 병렬 작업 여러 개도 한 번에 감시한다.
3. 정상 진행 중에는 깨어나지 않으며, `status: "alert"` 또는 종료 시에만 즉시 반환한다. 대기 중 사용자 입력으로 `watch`가 강제 취소돼도 워커는 계속 실행되므로, 응답 후 같은 `aic watch <taskId...> --wake-on-alert --json`을 다시 걸어 이어받는다(커서 자동 저장).
4. 이벤트·경고·실패별 대응:
   - `kind: "initial_report"`: 선보고 계획이 목표·범위와 맞는지 확인하고, 벗어나면 즉시 `aic cancel <taskId>` 하고, 지시서를 정정해 새 작업을 시작한다. 정상이라면 같은 `aic watch`를 다시 건다.
   - `warningType: "worker_inactivity"`: `aic show <taskId>`로 상태·PID·최근 도구를 확인해 긴 명령(테스트·빌드) 중이면 대기, 멈춤이면 취소·재개한다.
   - `warningType: "missing_initial_report"` / `"worker_no_report"`: 첫 경고는 긴 명령 실행 여부를 보고 대기, 반복 경고나 제자리걸음이면 `aic cancel <taskId>` 하고, 남은 작업을 확인해 사용자에게 알린다.
   - `warningType: "watch_silence"`: 10분간 이벤트가 없다. `aic show <taskId>`로 프로세스 상태를 확인해 먹통이면 취소·재시도한다.
   - `warningType: "lingering_handles"`: 결과(`aic result <taskId>`)가 이미 기록돼 있으니 그대로 검수하고, 남은 프로세스·브라우저 세션이 있으면 정리한다.
   - `failure.type === "usage_limit"`: 사용자에게 묻지 않고 같은 `--pool`/`--exclude` 조건으로 새 작업을 다시 맡긴다. 프롬프트에 "작업 트리에 이전 시도의 부분 수정이 남아 있다"를 덧붙이고 계정 전환 사실을 한 줄로 알린다. (한도와 무관한 멈춤·네트워크 오류에는 적용하지 않는다.)
   - `failure.type === "worker_failed"`: `errorMessage`와 `aic logs <taskId>`로 원인을 판단해 `aic resume <taskId>`하거나 사용자에게 알린다. 워커가 막히면 모델을 바꿔 조용히 재시도하지 않는다.
5. 강제 중단: `aic cancel <taskId>` 후 필요 시 `watch` 태스크를 `manage_task`(`Action: "kill"`)로 정리한다.

## 병렬 작업

- 읽기 전용 작업(조사, 리뷰, 원인 분석)은 최대한 병렬로 위임한다.
- 쓰기 작업은 수정 경로가 겹치지 않는 게 확실할 때만 병렬로 하고, 병렬 쓰기 전에 공유 인터페이스를 Gemini가 먼저 확정한다. 경로가 겹치거나 앞 결과에 의존하면 순차로 한다.
- 이어가기는 반드시 대상 `taskId`를 명시해 `aic resume <taskId>`로 실행한다.

## 검수

워커가 작성한 코드는 같은 에이전트에 리뷰시키지 않는다(자기 코드 자기 검토 방지). 검수는 Gemini가 직접 하거나 다른 에이전트 역할(`-r review`)을 활용한다.

- **작은 변경**: 테스트 통과 확인으로 끝낸다.
- **큰 변경·핵심 로직·리팩터링**: `git diff`로 해당 부분과 검증 근거를 확인한다.
- **탐색·원인 조사**: 보고된 핵심 `파일:행` 한두 개와 결론에 영향을 주는 추측(`uncertainties`) 항목만 `read_file`로 직접 열어 확인한다.
- **단독 테스트 작성**: `git status --porcelain`으로 바뀐 파일이 모두 테스트 소스인지 확인하고, diff에서 테스트 계약 주석(조건·보장·이유·근거)이 누락되지 않았는지 검토한다. 새 변경이나 미해결 문제가 없으면 같은 테스트를 다시 돌리지 않는다.
- **UI 검증**: [./references/verify-ui.md](./references/verify-ui.md)의 검수 절차를 따른다.
