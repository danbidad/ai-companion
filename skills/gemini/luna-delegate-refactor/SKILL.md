---
name: luna-delegate-refactor
description: (Antigravity codex-orchestrator 세션 전용) Gemini 사용량을 절약하기 위해, 확정된 규칙으로 여러 파일의 이름·참조를 바꾸거나 반복 코드 패턴을 변환하는 기계적 작업을 aic 경유 Codex(Luna)에 위임한다. 1~2곳 수정(메인이 직접), 설계가 미정인 리팩터링, 새 로직·버그 수정(sol-delegate)은 제외한다.
compatibility: Gemini (Antigravity) + ai-companion (aic) + codex CLI
disable-model-invocation: true
---

# luna-delegate-refactor

> 사용자가 `codex-orchestrator`를 호출한 세션에서만 사용한다.

## 시작 전 확인

- 이 대화에서 아직 `aic help`를 실행하지 않았으면 `run_command`로 실행해 확인한다. 대화가 요약된 뒤에는 다시 한 번 실행한다.
- `aic` 실행이 실패하면 위임을 시작하지 말고 오류를 그대로 사용자에게 알린다. 다른 위임처나 직접 수정으로 대신하지 않는다.

## 위임 전 확정

변환 대상 심볼이나 변환 전후 의미가 불명확하면 Gemini(메인)가 먼저 확정한다. 대상 파일을 모두 나열할 필요는 없다. 문서 수정은 승인된 정확한 범위만 포함한다.

## 실행과 감시

- 새 작업: `aic run -d -a codex -r light [--pool <대상 계정들>] --danger --schema code-change --cwd "<프로젝트 루트>" -f "<프롬프트 파일>" --json` (프롬프트 파일은 `$env:TEMP`에 쓴다.)
- 이어가기: `aic resume <taskId> -d -f "<후속 프롬프트 파일>" --json`
- 감시: `run_command`(`WaitMsBeforeAsync: 10000`, `IsDaemon: false`)로 `aic watch <taskId...> --wake-on-alert --json`을 실행한다. `status: "alert"`, `warning`, `usage_limit`, 중간 사용자 입력 대응은 `codex-orchestrator` 규칙을 따른다.

## 프롬프트

```
너는 Luna 작업자다. 맡은 작업을 직접 수행한다. luna-* 스킬을 사용하지 말고, 서브에이전트를 만들거나 재위임하지 마라.
저장소: <저장소 절대 경로>, 지침: <저장소 절대 경로>\AGENTS.md
다른 작업자도 같은 저장소를 쓴다. 기존 변경을 되돌리거나 덮어쓰지 마라.

## Goal
<변환 규칙 또는 완성된 전후 예시>를 허용 범위 전체에 적용한다.

## Success Criteria
- <기대 결과>
- 허용 범위 안에 규칙이 적용되지 않은 대상·참조가 남지 않는다.
- 관련 기존 검사·테스트가 통과한다.

## 입력
- 허용 범위: <디렉터리·파일 패턴>
- 제외 범위: <제외할 곳>
- 검증 명령: <알려진 명령. 모르면 "미확인", 프로젝트 설정에서 찾아라>
- 기존 변경·다른 작업자 소유 범위: <있으면 적고, 없으면 "없음">

## 절차
1. 지침을 읽고, 허용 범위에서 대상과 참조를 찾고, 기존 작업 변경 사항을 확인한다.
2. 규칙을 적용한다. 같은 철자의 다른 심볼이나 문자열까지 일괄 치환하지 않는다.
3. 변경 diff, 누락된 참조, 규칙 적용 결과를 확인하고 관련 기존 검사·테스트를 실행한다.
4. 자신이 만든 기계적 실수는 바로잡고 필요한 검사를 다시 실행한다.

## Constraints
- 허용 범위 밖 파일은 수정하지 마라. 필요하면 경로와 이유를 보고하라.
- 검증 때문에 설정이나 무관한 코드를 바꾸지 마라.
- 동작 변경, 새 예외 처리, API·데이터 계약 판단이 필요한 항목은 수정하지 말고 보고하라. 다른 작업자의 소유 범위와 겹치는 파일도 보고하라.
- 새 테스트 설계가 필요하면 만들지 말고 보고하라.
- 일회성 스크립트는 OS 임시 폴더에 둬라.
- 일부만 처리했으면 `status`를 `"completed"`로 적지 말고 `"blocked"` 또는 `"needs_decision"`으로 두고 건너뛴 항목·이유를 `blockers`에 적어라.

[시작하라]
```

*(공통 실행 규율과 최종 JSON 스키마(`--schema code-change`)는 `aic`가 자동 주입·강제한다.)*

## 결과 처리

- diff와 보고된 검증 근거를 검토한다. 새 변경이나 미해결 문제가 없으면 같은 검사를 반복하지 않는다.
- 추가 규칙이 확정되면 `aic resume <taskId>`로 바뀐 내용만 전달해 같은 작업에 이어 맡긴다.
- Luna가 막히면 모델을 바꿔 조용히 재시도하지 않고 사용자에게 알린다.
