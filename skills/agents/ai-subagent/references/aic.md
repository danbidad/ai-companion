# ai-subagent · aic (Codex 외 에이전트)

Codex가 아닌 에이전트(Antigravity, Claude Code 등)는 Luna 서브에이전트를 직접 띄울 수 없으므로 `aic`(ai-companion) CLI로 Codex Luna 작업자를 띄운다. 위임 판단, 전달 항목, 작업자 절차는 [../SKILL.md](../SKILL.md)를 따르고, 여기에는 `aic` 실행 방법만 둔다.

이 스킬은 Luna 작업자 하나에 작은 작업 하나를 맡기는 위임이다. 설계·작업 분해·다중 계정 조정을 하는 `ai-orchestrator`의 조정자 절차는 적용하지 않는다.

## 역할 선택

역할(`-r`)에 설정된 에이전트·모델·추론 강도·후보 라우팅을 그대로 따르고 `-a`/`-m`/`-e`로 덮어쓰지 않는다. 현재 역할 설정은 `aic roles`로 확인할 수 있다.

| 유형 | 역할 | 샌드박스 |
|---|---|---|
| 다파일 흐름 탐색 | `explore` | `--sandbox read-only` |
| 새 테스트 작성·실행 | `create-test` | `--danger` |
| 기계적 다파일 변경 | `light` | `--danger` |
| 브라우저 UI 검증 | `verify-ui` | `--danger` (브라우저 데몬 실행에 필요) |
| 저난이도 대량 처리 | `light` | `--danger`, 읽기 전용이면 `--sandbox read-only` |

`aic` 실행이 실패하거나 역할이 없으면 위임하지 말고 오류를 그대로 사용자에게 알린다. 다른 역할·모델이나 직접 처리로 조용히 대체하지 않는다. 옵션이 헷갈리면 `aic help <명령|키워드>`로 찾는다.

## 지시서

[../SKILL.md](../SKILL.md)의 `위임 실행` 항목을 담아 짧은 지시서는 `--prompt` (`-p`)로 문자열 하나를 넘긴다. 길거나 셸에서 따옴표 처리가 까다로운 지시서는 OS 임시 폴더(`$env:TEMP`)에 UTF-8 파일로 만들고 `-f`로 넘긴다. `ai-subagent`는 호출자 1명이 결과를 바로 받아 쓰는 보조 위임이므로 세션 문서(`--doc`/`--session`)를 따로 만들지 않고 결과를 직접 반환받는다. UI 검증은 `verify-ui.md`의 지시서 양식을 쓴다. 선보고·진행 보고 같은 공통 실행 규율과 최종 보고서 가이드라인은 `aic`가 자동 주입하므로 지시서에 옮기지 않는다.

## 실행과 감시

`ai_companion` MCP 서버(`aic mcp`)가 세션에 연결되어 있으면 해당 MCP 도구를 우선 사용한다(기동·이벤트 대기·결과 조회·재개·취소). 연결이 없거나 불확실하면 아래 CLI를 쓴다.

```text
기동:      aic run -d -r <역할> --danger|--sandbox read-only --cwd "<저장소 절대 경로>" --prompt "<지시 내용>" --json
감시:      aic watch <taskId...> --wake-on-alert --json
결과:      aic result <taskId> --json
이어가기:  aic resume <taskId> -d --json
상태·취소: aic show|logs|cancel <taskId> --json
```

- `--cwd`는 항상 명시한다. 셸의 현재 폴더가 저장소라고 가정하지 않는다.
- 기동하면 `taskId`, 역할, 모델을 사용자에게 한 줄로 알린다.
- `watch`는 정상 진행 중에는 반환하지 않고 알림이나 종료 때만 반환한다. 감시가 끊겨도 작업자는 계속 돌므로 같은 `watch` 명령을 다시 실행해 이어받는다(커서가 저장되어 이벤트가 중복되지 않는다). `sleep` 반복이나 짧은 간격 폴링은 하지 않는다.
- **Antigravity**: `aic` 명령은 `run_command`(`WaitMsBeforeAsync: 10000`)로 실행한다. `watch`가 백그라운드로 넘어가면 턴을 끝내고 완료 알림을 기다린다(폴링·`schedule` 확인 금지). 사용자 입력으로 감시가 취소되면 응답한 뒤 같은 `watch`로 다시 연결한다.

## 알림 처리

- **`initial_report`**: 작업자의 선보고다. 계획이 지시서의 목표·범위와 맞는지 보고, 벗어나면 `aic cancel` 후 지시서를 고쳐 새로 띄운다.
- **`worker_inactivity` / `missing_initial_report` / `worker_no_report` / `watch_silence`**: `aic show <taskId>`로 상태·PID·최근 도구를 확인한다. 테스트·빌드 같은 긴 명령이 진행 중이면 기다리고, 죽었거나 제자리걸음이면 취소하고 사용자에게 알린다.
- **`lingering_handles`**: 결과는 이미 기록됐으니 그대로 검수하고, 남은 프로세스가 있으면 정리한다.
- **`task.failed`**:
  - `type: "usage_limit"`: 같은 옵션으로 새 `aic run`을 실행한다. 지시서에 "작업 트리에 이전 시도의 부분 수정이 남아 있을 수 있다"를 붙이고, 계정 전환을 사용자에게 한 줄로 알린다.
  - `type: "worker_failed"`: `errorMessage`와 `aic logs <taskId>`로 원인을 판단해 `aic resume` 하거나 사용자에게 알린다.
- **완료**: `aic result <taskId> --json`으로 읽는다(`reportStatus`, `reportSummary`, `rawOutput`). 그다음 [../SKILL.md](../SKILL.md)의 `위임자의 마무리`를 따른다. 후속 작업은 `aic resume <taskId>`로 같은 작업자에게 이어 맡긴다.
