---
name: full-orchestrator
description: (사용자만 실행) Claude는 순수 조율자(작업자 기동/감시·문서 경로 전달)만 맡고, 탐색·설계·작업 분해·검수·후속 지시는 architect 롤과의 지속적 보고-지시 루프로 진행하는 풀 오케스트레이터 스킬.
compatibility: Claude Code + ai-companion (aic)
disable-model-invocation: true
---

# full-orchestrator (Claude Code 풀 오케스트레이터 — `aic` + 지속적 `architect` 루프 + 세션 문서 교환)

> 사용자 전용 스킬이다. 사용자가 `/full-orchestrator`를 명시적으로 호출한 세션에서만 사용한다.
> **우선순위**: 같은 세션에 `ai-orchestrator`가 먼저 활성화되어 있더라도 이 스킬이 우선한다.

## 역할 경계

결정권(`architect`)과 조율권(Claude)을 분리하고, 에이전트 간 정보는 `~/.agents/.ai-companion/sessions/<방ID>/` 아래 문서 경로로 주고받는다.

- **Claude (오케스트레이터 — 조율자)**: `aic` 호출(CLI 또는 `ai_companion` MCP), 작업자 기동·감시, 역할/샌드박스/`--doc` 파일명 매핑, 결과 문서 경로 전달, 사용자 소통.
- **`architect` 롤 (설계·판단자)**: 코드베이스 분석, 설계, 순수 할 일 목록(목표·대상 `파일:라인번호`·순서·검증 명령) 작성, 결과 문서 검토·평가, `reportStatus`(`continue` / `needs_input` / `completed` / `blocked`) 판정. `read-only`로 실행하며, 최종 보고서를 반환하면 `aic`가 `--doc` 경로에 자동 저장한다. (`aic` 내부 역할·문서 파일명 규칙을 몰라도 된다.)

## 지속적 `architect` 루프

1. **사용자 확인**: 목표·범위·제약·성공 기준을 확인하고 `aic roles`로 `architect` 롤 존재를 확인한다.
2. **초기 호출**: 요구사항 원문과 저장소 절대 경로를 임시 파일로 작성해 `aic run -d -r architect --doc plan-01.md --cwd "<작업 공간>" -f "<초기 지시서>" --json`으로 기동한다. (`--doc`을 붙이면 세션 폴더와 `keepAlive`가 자동 관리된다.)
3. **`result.reportStatus` 분기**:
   - `needs_input`: 보고서의 질문 사항을 사용자에게 묻고, 답변을 5단계 방식으로 `architect`에 전달한다.
   - `completed`: `reportSummary`, 결과 문서 경로, 변경 파일·검증 결과를 사용자에게 보고하고 종료한다.
   - `blocked`: 막힘 원인과 근거를 사용자에게 보고한다.
   - `continue`: 계획 문서의 할 일 목록을 순서·의존성에 따라 실행한다.
4. **작업자 실행·감시**:
   - 각 할 일에 맞는 `aic` 역할, `read-only` 여부, `--doc report-<id>.md --doc-only`를 오케스트레이터가 직접 결정한다(`--doc-only`로 응답의 `rawOutput`을 생략).
   - 지시서에는 작업 공간 절대 경로, `planDoc` 및 선행 참고 문서 경로, 목표·허용 경로·완료 기준·검증 명령만 간결히 담는다. (공통 규율과 보고서 가이드라인은 `aic`가 작업자에게만 자동 주입한다.)
   - Bash `run_in_background`로 `aic watch <taskId...> --wake-on-alert --json`을 걸어 감시한다(MCP 연결 시 `wait_events`).
5. **경량 완료 인덱스 작성 및 `architect` 재개**:
   - 작업별 `reportStatus`, `result.resultDoc`, `reportSummary`, 오류(있을 때만)와 `git status --short`, `git diff --stat`만 `<sessionDir>/prompts/report-step-<N>.md`로 작성해 `aic resume <architectTaskId> -d --doc plan-<NN>.md -f "<보고서>" --json`으로 재개한다.
   - `completed`까지 3단계로 돌아가 반복한다.

## 계정 선택·감시 규칙

- 조정자와 같은 에이전트에 맡길 때는 `--exclude-orchestrator`를 붙인다.
- `usage_limit`은 같은 계정 선택 옵션과 같은 `--doc`으로 재실행한다. `worker_failed`는 1회 `aic resume` 후 실패하면 결과 문서 경로와 오류 근거를 `architect`에 보고한다.
