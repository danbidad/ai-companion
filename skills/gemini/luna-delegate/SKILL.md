---
name: luna-delegate
description: >-
  (Antigravity codex-orchestrator 세션 전용) Gemini 사용량을 절약하기 위해, 전용 스킬(luna-delegate-explore, luna-delegate-create-test, luna-delegate-refactor, luna-delegate-verify-ui)에 해당하지 않는 독립 작업 중 난이도가 낮고 입력 처리량이나 작업량이 많은 것을 aic 경유 Codex(Luna)에 위임한다. 예: 이미지 생성, 3D 모델 생성, 긴 로그에서 정해진 패턴 추출·정리, 확정된 기준을 많은 항목에 적용. 난이도가 높거나 불확실한 작업, 구현·버그 원인 조사(sol-delegate), 목표·범위가 불명확한 요청, 즉답·짧은 단일 조회·수정은 제외한다.
compatibility: Gemini (Antigravity) + ai-companion (aic) + codex CLI
disable-model-invocation: true
---

# luna-delegate

> 사용자가 `codex-orchestrator`를 호출한 세션에서만 사용한다.

## 위임 판단

현재 정보만으로 판단한다. 위임 여부를 정하려고 소스·로그를 읽거나, 검색·명령 실행·규모 측정을 하지 않는다.

1. **전용 스킬 우선**: `luna-delegate-explore`, `luna-delegate-create-test`, `luna-delegate-refactor`, `luna-delegate-verify-ui` 중 하나에 명확히 해당하면 그 스킬을 쓴다.
2. **전달 가능성**: 목표, 허용 범위, 반환할 결과를 지금 정보로 정해 줄 수 있어야 한다. 요구사항을 새로 정하거나 설계·최종 결정을 맡기지 않는다.
3. **난이도**: 기준이 확정된 분류·추출·대조·반복 처리처럼 쉽다고 지금 판단할 수 있어야 한다. 어렵거나 판단 근거가 부족하면 위임하지 않는다. 입력이 많다는 이유로 이 조건을 건너뛰지 않는다.
4. **규모**: 쉬운 작업 중에서도 입력 처리량이나 작업량이 많다고 지금 판단할 수 있을 때만 위임한다. 메인이 이미 충분히 읽고 처리한 일을 다시 시키지 않는다.

어느 조건이든 충족하지 않거나 판단할 수 없으면 위임하지 않고 Gemini(메인)가 직접 처리한다. 작업을 진행하다가 자연스럽게 확보한 정보로 조건 충족이 명확해지면 그때 다시 판단할 수 있다.

## 시작 전 확인

- 이 대화에서 아직 `aic help`를 실행하지 않았으면 `run_command`로 실행해 확인한다. 대화가 요약된 뒤에는 다시 한 번 실행한다.
- `aic` 실행이 실패하면 위임을 시작하지 말고 오류를 그대로 사용자에게 알린다.

## 실행과 감시

- 새 작업: `aic run -d -a codex -r light [--pool <대상 계정들>] --danger [--schema <프리셋|파일>] --cwd "<프로젝트 루트>" -f "<프롬프트 파일>" --json` (프롬프트 파일은 `$env:TEMP`에 쓴다.)
- 이어가기: `aic resume <taskId> -d -f "<후속 프롬프트 파일>" --json` (계정·모델·권한·스키마·cwd 자동 복원)
- 감시: `run_command`(`WaitMsBeforeAsync: 10000`, `IsDaemon: false`)로 `aic watch <taskId...> --wake-on-alert --json`을 실행한다(폴링·주기 `schedule` 타이머 금지). `status: "alert"` 발생 시 이벤트를 확인한 뒤 계속 대기 시 같은 `aic watch`를 다시 건다. 대기 중 사용자 입력으로 `watch`가 취소돼도 워커는 계속 실행되므로 응답 후 같은 `aic watch`를 다시 건다.
- 중단: `aic cancel <taskId>` 후 필요 시 `manage_task`(`Action: "kill"`), 상세 확인: `aic show <taskId>`, 결과 조회: `aic result <taskId>`.
- `failure.type === "usage_limit"`이면 `codex-orchestrator`의 한도 오류 규칙대로 같은 pool로 새 작업을 맡긴다.

## 프롬프트

이미 아는 정보로 채운다. 빈칸을 채우려고 작업 본체를 미리 조사하지 않는다. 진입점이나 명령을 모르면 "미확인"으로 적는다.

```
너는 Luna 작업자다. 맡은 작업을 직접 수행한다. luna-* 스킬을 사용하지 말고, 서브에이전트를 만들거나 재위임하지 마라.
저장소: <저장소 절대 경로>, 지침: <저장소 절대 경로>\AGENTS.md
다른 작업자도 같은 저장소를 쓴다. 기존 변경을 되돌리거나 덮어쓰지 마라.

## Goal
<목표와 확정된 기준>

## Success Criteria
<기대 산출물과 완료 조건>

## 입력
- 입력: <절대 경로 또는 원문>
- 범위: <읽기 허용 범위, 쓰기 허용 범위(읽기 전용이면 "쓰기 없음"), 제외 범위>
- 참고: <알려진 진입점·검증 명령·환경, 다른 작업자 소유 범위. 모르면 "미확인">

## Constraints
- 허용된 범위만 처리하라. 읽기 전용 작업이면 파일을 수정하지 마라.
- 자신의 명백한 기계적·검증 실수는 범위 안에서 고쳐라. 요구사항·권한·범위 변경이나 설계 결정이 필요하거나, 같은 장애가 반복돼 진전이 없으면 반복하지 말고 근거와 필요한 판단을 보고하고 끝내라.

## Output
- 수행 결과, 핵심 근거의 파일:행 또는 증거 경로, 변경 파일과 실제 검증 결과(변경 작업일 때), 남은 불확실성·판단 요청 (`--schema`를 지정한 경우 해당 JSON 스키마에 맞춰 반환)

[시작하라]
```

*(공통 실행 규율은 새 작업 실행 시 `aic`가 자동 주입한다.)*

## 결과 처리

- 반환된 핵심 근거와 필요한 diff를 검토해 최종 작업에 반영한다. 새 문제가 없으면 작업 전체를 다시 탐색하거나 같은 검사를 반복하지 않는다.
- 후속 작업은 `aic resume <taskId>`로 같은 작업에 이어 맡긴다.
- Luna가 막히면 모델을 바꿔 조용히 재시도하지 않고, 확인된 결과와 제약을 사용자에게 알린다.
