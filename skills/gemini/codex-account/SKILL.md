---
name: codex-account
description: (사용자만 실행, codex-orchestrator 세션 전용) 이 대화에서 aic Codex 위임에 쓸 계정 모드를 바꾼다.
compatibility: Gemini (Antigravity) + ai-companion (aic)
disable-model-invocation: true
---

# codex-account

> 사용자가 `codex-orchestrator`를 호출한 Gemini(Antigravity) 세션에서 계정 모드를 바꿀 때 사용한다.

위임 방법과 한도 오류 처리는 `codex-orchestrator` 스킬의 '`aic` 실행·감시·계정 규칙' 절, 쓸 수 있는 계정(사용 계정)은 프로젝트 `AGENTS.md`(없으면 `CLAUDE.md`)의 계정 표 및 `aic accounts codex`가 정본이다. 이 스킬은 계정 모드(몰아주기 대상 또는 Codex 끄기)만 바꾼다.

## 인자

- **계정 이름 1개 이상** (예: `/codex-account zjpw` 또는 `/codex-account zjpw fac31`): 몰아주기 모드. 이후 새 위임에 `--pool <지정 계정들>`을 준다. 이 pool에서 사용 가능한 계정이 없으면 메인이 `--pool <사용 계정들>`로 다시 실행하고 사용자에게 한 줄로 알린다. 사용 계정 표가 없으면 `--pool`을 생략한다. 사용 계정에서도 고를 수 없으면 오류를 보고하고 멈춘다.
- **`off`** (`/codex-account off`): Codex 끄기 모드. Codex를 한 번도 호출하지 않는다.
  - `sol-*` 스킬은 쓰지 않고, 그 일(구현·수정·원인 조사·교차 검토)은 Gemini(메인)가 직접 한다.
  - `luna-*` 스킬은 언제 쓸지 판단과 작업 범위·제약·반환 형식은 스킬 그대로 따르되, `aic` 호출 대신 `invoke_subagent`(`TypeName: "self"`, `Model: "flash"`)로 맡긴다. 결과 검수도 스킬대로 한다.
  - `off`는 계정 이름과 함께 쓰지 않는다.
- **인자 없음** (`/codex-account`): 몰아주기·Codex 끄기 어느 모드에서든 균등 분할 모드로 돌아간다. 새 위임에 `--account`를 붙이지 않고 `--pool <사용 계정들>`로 사용 계정 안에서 고르게 한다. 사용 계정 표가 없으면 `--pool`을 생략한다.

모르는 계정 이름이나 사용 계정이 아닌 계정이 섞여 있으면 바꾸지 말고 `aic accounts codex`의 사용 가능한 이름을 알려 준다. 사용자가 직접 지정한 것이므로 지정한 계정이 지금 기준 미달이어도 모드는 그대로 바꾸되, 그 사실을 함께 알린다.

## 할 일

1. Codex 끄기 모드가 아니면 `aic quota codex`로 사용량을 한 번 확인한다.
2. 새 모드와 대상 계정, 각 대상 계정의 남은 비율(5시간·주간)을 사용자에게 짧게 알린다. Codex 끄기 모드면 모드만 알린다.

진행 중인 작업은 건드리지 않는다(Codex 끄기 모드에서도 결과는 받아 검수한다). 새 모드는 이후 새로 시작하는 위임부터 적용된다. 이어가기(`aic resume <taskId>`)·조회·취소는 모드와 관계없이 `aic`가 기존 계정을 자동 유지한다.

`/handoff` 할 때는 현재 모드와 대상 계정을 인계 문서의 임시 구획에 남긴다.
