# ai-orchestrator · Gemini (Antigravity)

`/ai-orchestrator`로 호출한다. 공통 규칙은 [../SKILL.md](../SKILL.md)를 따르고, 여기에는 Antigravity에서 도구를 부르는 방법만 둔다.

## 도구

- 단순 위치 찾기는 `run_command`로 `Select-String`(설치돼 있으면 `rg`)을 실행하거나 `read_file`로 직접 연다. 검수할 `파일:행`도 `read_file`로 연다.
- UI 시안을 분리할 때는 `invoke_subagent`로 맡긴다.
- `aic` 명령은 모두 `run_command`로 실행한다. 셸은 Windows PowerShell 5.1이므로 `&&`·`||`를 쓰지 않는다.

## CLI 실행과 감시

Antigravity에서는 셸의 기본 폴더가 프로젝트 루트가 아닐 수 있고, 기다리는 동안 사용자가 메시지를 입력하면 백그라운드 `run_command`가 취소된다. 그래서 작업은 반드시 `-d`로 독립 기동하고 감시는 따로 건다.

1. `aic run -d ... --cwd "<프로젝트 루트>" -f "<지시서>" --json`을 `run_command`(`WaitMsBeforeAsync: 10000`, `IsDaemon: false`)로 실행해 `{ taskId, pid, agent, role, model, watchAlertCommand }`를 받는다. 지시서는 `write_file`로 `$env:TEMP` 아래에 만든다.
2. 활성 작업 전체를 `aic watch <taskId...> --wake-on-alert --json` 하나로 감시한다. 같은 `run_command` 옵션으로 실행하고, 10초 안에 끝나지 않아 백그라운드로 넘어가면 턴을 끝내고 완료 알림을 기다린다(폴링하거나 `schedule`로 확인하지 않는다).
3. 알림이 오면 공통 문서의 진행 감시 규칙대로 처리하고, 끝난 작업은 `aic result <taskId> --json`으로 읽은 뒤, 남은 활성 작업으로 2번을 다시 건다.
4. 사용자 입력으로 감시가 취소되면 사용자에게 응답한 뒤 같은 `aic watch` 명령으로 다시 연결한다. 작업자는 계속 돌고 있다.
5. 강제 중단: `aic cancel <taskId>` 후 필요하면 남은 감시 태스크를 `manage_task`(`Action: "kill"`)로 정리한다.

## MCP

Antigravity에 `ai_companion` MCP 서버(`aic mcp`)가 연결되어 있으면 공통 문서의 MCP 도구를 써도 된다. 연결 여부가 불확실하면 CLI 방식을 쓴다.
