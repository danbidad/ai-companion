# ai-orchestrator · Claude Code

`/ai-orchestrator`로 호출하거나 `CLAUDE.md` 규칙에 따라 메인 세션 시작 시 적용한다. 공통 규칙은 [../SKILL.md](../SKILL.md)를 따르고, 여기에는 Claude Code에서 도구를 부르는 방법만 둔다.

## 도구

- 단순 위치 찾기는 `Grep`·`Glob`으로 직접 한다.
- UI 디자인(시안, 배색, 레이아웃)을 분리할 때는 메인 세션 모델과 무관하게 `Agent` 도구로 Sonnet 서브에이전트(`model: sonnet`, `effort: high`)를 띄워 맡기고 `frontend-design` 스킬(또는 플러그인)을 쓰게 한다.
- `aic` 명령은 모두 `Bash` 도구로 실행한다.

## CLI 실행과 감시

1. `aic run -d ... --cwd "<프로젝트 루트>" -f "<지시서>" --json`을 `Bash`로 실행해 `{ taskId, pid, agent, role, model, watchAlertCommand }`를 받는다. 지시서는 OS 임시 폴더(또는 `--doc` 사용 시 세션 폴더)에 작성한다.
2. 곧바로 `Bash`의 `run_in_background` 옵션(timeout `7200000`)으로 `aic watch <taskId...> --wake-on-alert --json`을 실행해 활성 작업 전체를 한 번에 감시한다.
3. 알림이나 종료 이벤트가 도착하면 공통 문서의 진행 감시 규칙대로 처리하고, 끝난 작업은 `aic result <taskId> --json`으로 읽은 뒤 남은 활성 작업으로 같은 `aic watch`를 다시 건다(커서 자동 저장).
4. 강제 중단: `aic cancel <taskId>`.

## MCP

Claude Code에 `ai_companion` MCP 서버(`aic mcp`)가 연결되어 있으면 공통 문서의 MCP 도구(`run_task`, `resume_task`, `wait_events(taskIds: [...], any: true, wakeOnAlert: true)`, `get_result` 등)를 직접 사용해도 된다. 연결 여부가 불확실하면 CLI 방식을 쓴다.
