---
name: sol-delegate
description: (Antigravity codex-orchestrator 세션 전용) Gemini 사용량을 절약하기 위해, 코드 구현·수정, 버그 원인 조사, 핵심 로직 작업을 aic 경유 Codex(sol)에 위임하고 결과를 검수한다. Gemini가 쓴 코드·계획의 Codex 교차 검토도 포함한다. 설계 전 코드 조사(luna-delegate-explore), 단독 테스트 작성(luna-delegate-create-test), 기계적 다파일 변경(luna-delegate-refactor), 쉬운 대량 처리(luna-delegate), UI 검증(luna-delegate-verify-ui)은 제외한다.
compatibility: Gemini (Antigravity) + ai-companion (aic) + codex CLI
disable-model-invocation: true
---

# sol-delegate

> 사용자가 `codex-orchestrator`를 호출한 세션에서만 사용한다.

## 시작 전 확인

이 스킬은 `aic`(`ai-companion`)와 `codex` CLI가 있어야 시작할 수 있다.

- 이 대화에서 아직 `aic help`를 실행하지 않았으면 `run_command`로 실행해 확인한다. 대화가 요약된 뒤에는 다시 한 번 실행한다.
- `aic` 명령을 찾지 못하거나 실행이 실패하면 위임 준비가 되지 않은 것이다. 위임을 시작하지 말고 오류를 그대로 사용자에게 알린다. 다른 위임처나 직접 구현으로 대신하지 않는다.

## 역할·모델·추론 강도

역할 `-r hard` (또는 `-r implement`)와 작업 유형별 `--schema` 프리셋(구현·수정 `code-change`, 원인 조사 `investigate`, 교차 검토 `review`)을 사용한다. `aic roles`에 커스텀 역할이 정의돼 있으면 해당 역할을 선택할 수 있고, 명시한 `-m`/`--model`·`-e`/`--effort`가 우선한다.

- 새 작업: `aic run -d -a codex -r hard [--pool <대상 계정들>] --danger --schema <code-change|investigate|review> --cwd "<프로젝트 루트>" -f "<프롬프트 파일>" --json`
- 이어가기: `aic resume <taskId> -d -f "<후속 프롬프트 파일>" --json` (`aic`가 기존 계정·모델·추론 강도·`--danger`·`--schema`·`--cwd`·세션을 자동 복원한다.)
- `xhigh` 이상은 `high`로 실패했거나 사용자가 요청한 경우에만 새 작업에 `-e xhigh`로 덮어쓴다.

## 프롬프트

프롬프트는 Markdown 섹션 `## Goal`(목표와 맥락), `## Success Criteria`(확인 가능한 완료 기준), `## Constraints`(범위·금지 사항), `## Verification`(마치기 전 확인할 것)으로 구성하고 다음을 지킨다.

- 한 번에 한 가지 작업만 맡긴다.
- Constraints에 수정 가능한 경로를 명시한다. 읽기 전용 작업은 `--sandbox read-only`를 쓰거나 프롬프트에 "파일을 수정하지 않는다"를 명시한다.
- 출력 형식은 `--schema`가 강제하고, 공통 실행 규율(첫 보고 계획·`[진행 n/N]`·같은 실패 2회 반복 시 중단·띄운 프로세스 종료)은 새 작업 실행 시 `aic`가 자동 주입하므로 프롬프트에 매번 복붙하지 않는다.
- 원인 조사는 메인의 가설을 주지 않고 증상·재현 조건·관련 경로만 준다.
- 프롬프트는 반드시 `[시작하라]`로 끝낸다.
- 같은 작업의 후속 지시는 `aic resume <taskId>`로 이어가고 바뀐 내용만 전달한다.

## 실행과 감시

- **분리 기동**: `aic run -d ... --json`을 `run_command`(`WaitMsBeforeAsync: 10000`, `IsDaemon: false`)로 실행해 `{ detached: true, taskId, pid, agent, role, model, watchAlertCommand }` JSON을 받는다.
- **감시 연결**: 기동 직후 `aic watch <taskId...> --wake-on-alert --json`을 `run_command`(`WaitMsBeforeAsync: 10000`, `IsDaemon: false`)로 실행한다(루프 폴링·주기 `schedule` 타이머 금지). 병렬 작업 여러 개도 `aic watch id1 id2 --wake-on-alert --json` 한 번에 감시할 수 있다.
- **이벤트·무음 즉시 깨우기**: 정상 진행 중(일반 `sequence >= 2` 보고)에는 깨어나지 않고, `status: "alert"`(`initial_report`, `warning`, `silence_timeout`) 또는 종료 시에만 즉시 반환한다. `status: "alert"`로 깨어나면 내용을 확인하고, 정상 계속 진행이면 같은 `aic watch <taskId...> --wake-on-alert --json`을 다시 걸어 이어받는다(커서 자동 저장).
- **중간 사용자 입력 대응**: 대기 중 사용자가 새 메시지를 입력해 `watch` 백그라운드 태스크가 강제 취소돼도 실제 워커는 계속 실행된다. 응답 후 같은 `aic watch <taskId...> --wake-on-alert --json`을 다시 걸어 이어받는다(이미 끝났으면 즉시 결과를 반환한다).
- **경고·실패 처리**:
  - `kind: "initial_report"`: 계획이 목표·범위와 맞는지 확인하고 벗어나면 즉시 `aic cancel <taskId>` 후 정정 지시로 `aic resume <taskId>`한다.
  - `warningType: "worker_inactivity"`: `aic show <taskId>`로 상태·PID·최근 도구를 확인해 긴 명령 실행 중이면 대기, 멈춤이면 취소·재개한다.
  - `warningType: "missing_initial_report"` / `"worker_no_report"`: 첫 경고는 긴 명령 실행 여부를 보고 대기, 반복 경고거나 제자리걸음이면 `aic cancel <taskId>` 후 "지금까지 한 일, 막힌 지점, 남은 일을 보고하고 끝내라"로 `aic resume <taskId>`한다.
  - `warningType: "watch_silence"`: 10분간 이벤트가 없다. `aic show <taskId>`로 프로세스 상태를 확인해 먹통이면 취소·재시도한다.
  - `warningType: "lingering_handles"`: 결과(`aic result <taskId>`)가 이미 기록돼 있으니 그대로 검수하고, 남은 프로세스가 있으면 정리한다.
  - `failure.type === "usage_limit"`: 사용량 한도 오류이므로 묻지 않고 `codex-orchestrator`의 한도 오류 규칙대로 같은 pool로 새 작업을 맡긴다.
  - `failure.type === "worker_failed"`: `errorMessage`와 `aic logs <taskId>`로 원인을 판단해 `aic resume <taskId>`하거나 사용자에게 알린다.
- **강제 중단**: `aic cancel <taskId>`를 실행하고 필요 시 `watch` 태스크를 `manage_task`(`Action: "kill"`)로 정리한다.

## 검수

Codex가 쓴 코드는 Codex에 리뷰시키지 않고 Gemini(메인)가 검수한다.

- 작은 변경: 테스트 통과 확인으로 끝낸다.
- 큰 변경이나 핵심 로직: `git diff`로 해당 부분만 확인한다.
- 원인 조사 결과: 보고된 핵심 `파일:행`을 `read_file`로 직접 열어 근거를 확인한다.

## 교차 검토

Gemini가 직접 쓴 코드나 세운 계획은 `aic run -d -a codex -r hard [--pool <대상 계정들>] --sandbox read-only --schema review --cwd "<프로젝트 루트>" -f "<프롬프트 파일>" --json`으로 검토받을 수 있다. 프롬프트에 "파일을 수정하지 않는다", 검토 대상(파일·diff 범위·계획 파일 경로), 원하는 검토 관점을 담는다.
