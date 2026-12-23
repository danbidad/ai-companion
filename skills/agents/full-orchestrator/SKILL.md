---
name: full-orchestrator
description: (사용자만 실행) 메인 에이전트는 순수 조율자(작업자 기동/감시·문서 경로 전달)만 맡고, 탐색·설계·작업 분해·검수·후속 지시는 architect 롤과의 지속적 보고-지시 루프로 진행하는 풀 오케스트레이터 스킬.
disable-model-invocation: true
---

# 풀 오케스트레이터 (`aic` + 지속적 `architect` 루프 + 자동 세션 문서 교환)

> 사용자 전용 스킬이다. 사용자가 명시적으로 호출했을 때만 사용한다.
> **우선순위**: 같은 세션에 `ai-orchestrator`가 먼저 활성화되어 있더라도 이 스킬이 우선한다. 역할 분담·설계·작업 분해·검수는 이 스킬의 `architect` 루프를 따른다.

현재 실행 환경의 도구 호출 방법은 `ai-orchestrator`의 환경 문서를 따른다. Codex는 [../ai-orchestrator/references/codex.md](../ai-orchestrator/references/codex.md), Gemini(Antigravity)는 [../ai-orchestrator/references/gemini.md](../ai-orchestrator/references/gemini.md), Claude Code는 [../ai-orchestrator/references/claude.md](../ai-orchestrator/references/claude.md)를 먼저 읽는다.

## 역할 경계

이 모드에서는 결정권(`architect`)과 조율권(오케스트레이터)을 분리하고, 여러 작업자 사이에서 재활용되는 계획·보고 문서는 `~/.agents/.ai-companion/sessions/<방ID>/` 아래 경로로 주고받는다. 중간 요약·복사로 인한 토큰 낭비와 정보 손실을 없애고 프로젝트 폴더를 깨끗하게 유지하기 위해서다.

- **오케스트레이터(메인 에이전트 — 조율자)**:
  - 하는 일: `aic` 호출, 작업자 기동·감시, 결과 문서 경로(`result.resultDoc`)와 짧은 상태 메타데이터 전달, 사용자 소통.
  - 하지 않는 일: 직접 설계, 작업 분해, 제품 코드 수정, 품질 합격 판정, 작업자 보고서나 설계서 본문을 길게 요약·재작성해 복사하는 일.
  - 예외 처리: `usage_limit`, `worker_inactivity`, `watch_silence` 같은 실행·인프라 장애만 자체 복구한다. 설계 충돌·요구사항 모호·원인 불명 작업 실패는 결과 문서 경로와 오류 근거를 모아 `architect`에 보고한다.
- **`architect` 롤 (설계·판단자)**:
  - 하는 일: 요구사항·코드베이스 분석, 아키텍처 설계, 할 일 목록 작성, 작업 결과 문서 검토·평가, `reportStatus`(`continue` / `needs_input` / `completed` / `blocked`) 판정.
  - 내부 탐색 처리: 코드베이스 탐색·흐름 조사·현황 파악이 필요하면 직접 수행하거나 `ai-subagent` 스킬을 활용해 내부적으로 끝낸 뒤 설계를 확정한다.
  - 제한: 제품 소스 코드를 직접 수정하지 않는다(`read-only`). 상세 설계·계획은 최종 보고서 마크다운으로 반환하면 `aic`가 `--doc` 경로에 자동 저장한다.

## 자동 세션 문서 공간과 캐시 유지

- 별도로 세션을 만들거나 `--session`을 수동 관리할 필요가 없다. `aic run` / `aic resume`에 `--doc <파일명>`만 붙이면 `aic`가 현재 대화방 ID(Antigravity·Codex·Claude Code·OpenCode·MCP 세션)를 자동 감지해 `~/.agents/.ai-companion/sessions/<방ID>/` 폴더를 자동 생성·재사용하고, 모든 결과 문서 경로를 `result.resultDoc`으로 반환한다.
- `architect` 역할에는 세션 연동 캐시 자동 유지(`keepAlive`)가 켜져 있으므로, `--doc`으로 실행하면 같은 방에 작업이 진행 중인 동안 `aic`가 45분 간격으로 프롬프트 캐시를 자동 연장하고, `status: "done"` 이후에도 1시간(60분) 이상 유휴 상태가 될 때만 자동 종료한다. 중단된 뒤 나중에 `architect`를 다시 `resume`하면 완료 시점에 keep-alive가 자동으로 다시 시작된다(오케스트레이터가 별도 ping 타이머를 관리하지 않는다).

## 준비

1. 이 대화에서 아직 `aic help ai`를 실행하지 않았으면 실행해 확인한다. 대화가 요약된 뒤에는 다시 실행한다.
2. `aic` 실행이 실패하면 위임을 시작하지 말고 오류를 그대로 사용자에게 알린다. 직접 구현으로 대체하지 않는다.
3. `aic roles`(또는 MCP `list_roles`)으로 현재 등록된 역할 목록·설명·기본 설정을 조회하고 `architect` 롤이 등록되어 있는지 확인한다. 없으면 사용자에게 알리고 멈춘다.
4. 인증 파일을 복사하거나 출력하지 않는다.

## 지속적 `architect` 루프

`architect`는 1회성 설계자가 아니다. 최종 완료(`status: "done"`)가 나올 때까지 보고 → 계획 문서 수령 → 실행 사이클을 반복한다.

### 0단계: 사용자 의도·목표 확인
- `architect`를 처음 호출하기 전에 사용자와 충분히 대화해 의도, 목표, 범위, 제약 조건, 성공 기준을 정리하고 진행 확인을 받는다.

### 1단계: `architect` 초기 호출
사용자와 확인된 요구사항 원문·세부 목표, 저장소 절대 경로를 임시 지시서 파일로 작성해 `architect`를 기동한다. (`architect`는 `aic` 역할·문서 파일명 같은 내부 배관을 몰라도 되며, 설계와 순수 할 일 목록만 반환한다.)

```text
aic run -d -r architect --doc plan-01.md [--exclude-orchestrator] --cwd "<작업 공간>" -f "<초기 지시서>" --json
```

- 반환된 `taskId`를 `architectTaskId`로, `sessionDir`와 `resultDoc`을 기록한다(이후 지시서 파일은 `<sessionDir>/prompts/`에 두면 깔끔하다).
- `architect` 롤에 고정 계정(`account`)이 설정돼 있으면 `aic`가 해당 계정으로 고정 실행한다(전용 계정이면 일반 작업자 자동 배정에서도 제외된다). 고정 계정이 없는 경우에만 실제 할당된 계정(`architectAccount`)과 에이전트(`architectAgent`)를 기록해 두고, 3단계에서 같은 에이전트의 일반 작업자에 `--exclude <architectAccount>`를 붙여 보호한다.
- `architect`의 결과는 `aic result <architectTaskId> --json`으로 읽으며, 분기 판단은 `result.reportStatus`를, 상세 계획 문서는 `result.resultDoc`(또는 `rawOutput`)을 사용한다.

### 2단계: `reportStatus`에 따른 분기
`result.reportStatus` 값에 따라 분기한다.
또한 Antigravity 등 아티팩트 패널을 지원하는 환경에서는 `architect`로부터 계획 문서를 받을 때마다 `result.resultDoc` 내용을 바탕으로 아티팩트(artifact) 마크다운 문서(예: `architect_plan.md`)를 갱신해 사용자 옆 화면에 함께 띄워 둔다.

- **`"needs_input"`**:
  - 보고서의 질문 사항을 사용자에게 전달하고 답변을 받는다.
  - 사용자 답변을 `<sessionDir>/prompts/user-reply-<N>.md`로 작성해 `architect` 세션을 이어서 전달한다(4단계 참조).
- **`"completed"`**:
  - `reportSummary`, 주요 결과 문서 경로(`resultDoc`), 실제 변경 파일·검증 결과를 정리해 사용자에게 최종 보고하고 루프를 종료한다.
- **`"blocked"`**:
  - 막힘 원인과 근거를 사용자에게 보고한다.
- **`"continue"`**:
  - 계획 문서의 할 일 목록을 순서·의존성에 따라 실행한다(3단계 참조).

### 3단계: 할 일 실행 및 감시
- 각 할 일에 맞는 `aic` 역할(`implement`, `create-test`, `verify-ui` 등), `read-only` 여부, `--doc report-<id>.md` 파일명은 `aic roles`를 바탕으로 **오케스트레이터가 직접 결정**한다.
- 수정 경로가 겹치지 않고 의존성이 없는 작업은 병렬 실행한다.
- 각 작업의 지시서 파일(`<sessionDir>/prompts/<id>.md`)에는 설계서 본문을 복붙하지 않고 작업 공간 절대 경로, 최신 계획 문서(`planDoc`) 및 선행 참고 문서 절대 경로, 목표·허용 경로·읽기 전용 여부·완료 기준·검증 명령만 간결히 담는다.
- 실행 시 `-r <역할> --doc report-<id>.md --doc-only`를 붙인다(`aic`가 세션 폴더에 자동 저장하고 응답의 `rawOutput`은 생략해 오케스트레이터 토큰을 아낀다). 읽기 전용 작업이면 `--sandbox read-only`를 명시한다.
- 브라우저 화면 관찰·UI 검증 작업이면 [../ai-orchestrator/references/verify-ui.md](../ai-orchestrator/references/verify-ui.md)의 절차를 따른다.
- 작업을 할당하면 `taskId`, 할당 계정 별칭, 역할, 모델, 추론 강도, 결과 문서 경로를 사용자에게 한 줄로 보고하고, `aic watch <taskId...> --wake-on-alert --json`(또는 MCP `wait_events`)으로 감시한다.

### 4단계: 경량 완료 인덱스 작성 및 `architect` 재개
현재 단계의 작업이 끝나면 작업자 보고서 내용을 오케스트레이터가 길게 요약·복사하지 않는다. 아래 경량 완료 인덱스만 `<sessionDir>/prompts/report-step-<N>.md`로 작성해 `aic resume`으로 기존 `architect` 세션을 재개한다. `architect`가 필요한 결과 문서를 직접 열어 읽는다.

```text
## 단계 완료 보고 (또는 사용자 답변)

### 작업별 결과 문서 인덱스
- [<id>] role=<role> status=<reportStatus>
  - 결과 문서: <result.resultDoc 절대 경로>
  - 한 줄 요약: <result.reportSummary>
  - 오류/충돌(있을 때만): <errorMessage>

### 저장소 변경 요약
- git status --short:
<출력>
- git diff --stat:
<출력>

위 결과 문서들을 확인해 다음 단계 작업계획서(status: continue), 사용자 질문(status: needs_input), 막힘 보고(status: blocked), 또는 최종 완료 판정(status: completed)을 반환하라.
```

- **CLI 재개**: `aic resume <architectTaskId> -d --doc plan-<NN>.md -f "<sessionDir>/prompts/report-step-<N>.md" --json`
- **MCP 재개**: `resume_task({ taskId: architectTaskId, doc: "plan-<NN>.md", prompt: "<보고서 내용>" })`
- `architect` 세션이 쿼터 소진(`usage_limit`) 등으로 기존 계정에서 이어갈 수 없으면, 다른 계정으로 `--doc plan-<NN>.md`를 붙여 새 `architect` 작업을 띄우되 직전 계획 문서 경로(`planDoc`)와 이번 완료 보고서를 함께 전달해 `architectTaskId`를 갱신한다.
- 재개된 `architect`의 응답을 받으면 2단계로 돌아가 반복한다.

## 계정 선택 및 감시·경고 처리

- **계정 선택**:
  - `architect` 전용 계정은 `aic ui`(에이전트 및 계정 탭의 `전용` 체크 + 역할 탭의 `고정 계정` 선택)에서 지정·변경하는 것을 기본으로 한다.
  - 조정자와 같은 에이전트에 맡길 때는 `--exclude-orchestrator`를 붙인다(`architect` 롤에 `account`가 고정돼 있으면 `aic`가 고정 계정을 우선 적용한다). 기본은 `--pool`을 생략하며, 사용자가 명시한 경우에만 `--pool` / `--exclude`를 쓴다.
- **감시 이벤트 처리**:
  - `initial_report`: 선보고 계획이 지시서 범위에서 벗어나면 즉시 `aic cancel <taskId>` 후 지시서를 보완해 재실행한다.
  - `worker_inactivity` / `missing_initial_report` / `worker_no_report` / `watch_silence`: `aic show <taskId>`로 상태·PID·최근 도구를 확인해 긴 명령 실행 중이면 대기, 멈춤이면 취소·재개한다.
  - `lingering_handles`: 결과와 결과 문서는 이미 기록돼 있으므로 그대로 수집하고 남은 프로세스를 정리한다.
  - `task.failed`:
    - `usage_limit`: 같은 계정 선택 옵션과 같은 `--doc`으로 새 작업을 실행하고 계정 전환을 한 줄로 알린다.
    - `worker_failed`: 단순 실행 오류면 1회 `aic resume <taskId>`로 복구를 시도하고, 반복 실패·원인 불명·설계 충돌이면 `architect` 완료 보고서에 결과 문서 경로와 실패 근거(`errorMessage`)를 담아 보고한다.
