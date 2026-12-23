# AI Companion

Codex, Claude Code, Antigravity CLI(`agy`) 및 ACP 에이전트(`opencode`, `copilot`, `command-code`)에 작업을 맡기고, 실행 상태와 결과를 CLI·터미널 모니터·웹 대시보드·MCP에서 조회할 수 있습니다.

## 설치

Node.js 22 이상에서 프로젝트 디렉터리로 이동해 실행합니다.

```sh
npm link
aic --version
ai-companion agents
```

`aic`와 `ai-companion`은 같은 명령입니다. `aic agents`에서 연결할 에이전트의 실행 파일이 검색되는지 확인하세요. 에이전트 설치와 로그인은 각 에이전트 CLI에서 진행합니다.

## 빠른 시작

```sh
aic init
aic roles
aic run -r explore --sandbox read-only --prompt "이 저장소의 진입점과 실행 흐름을 정리해 줘"
aic run -d -r explore --sandbox read-only -p "설정 파일을 읽는 경로를 찾아 줘"
aic ps --running
aic logs -f TASK_ID
aic result TASK_ID
aic resume TASK_ID
aic top
aic ui
```

`TASK_ID`를 `run -d` 또는 `ps`에 표시된 ID로 바꿉니다. `top`에서 `j`·`k`로 이동하고, Enter로 상세를 열고, `q`로 종료합니다. `ui`는 실시간 작업 타임라인·결과·메타데이터, 계정 쿼터 조회, 설정 편집기(General & Watchdog, Roles, Agents & Accounts, Custom Adapters, Raw JSON)와 모델 카탈로그 새로고침을 제공하는 로컬 웹 대시보드를 띄웁니다. 브라우저를 자동으로 열지 않으려면 `aic ui --no-open`으로 실행하고 표시된 주소로 접속하세요.

- `run`과 `resume`에서 `--prompt` (`-p`) 뒤에 따옴표로 감싼 문자열 하나를 전달합니다. `-`로 시작하는 문자열은 `--prompt="--로 시작하는 프롬프트"`처럼 `=`로 붙여 전달합니다. 긴 본문은 UTF-8 파일로 저장해 `--prompt-file` (`-f`)로 전달할 수 있습니다. 기존 위치 인자와 `run`의 표준 입력도 지원합니다.
- `aic run --dry-run --json ...`으로 역할·에이전트·모델·권한·계정 선택 계획을 실행 전에 확인할 수 있습니다. `--write`는 `workspace-write`, `--danger`는 `danger`를 지정합니다. 실행마다 `--sandbox`, `--write`, `--danger` 중 하나를 사용합니다.
- 작업자 프롬프트에는 보고서 작성 가이드라인(`assets/protocols/report-guide.md`)이 자동 주입됩니다. 모든 최종 응답은 YAML frontmatter(`status: completed|continue|needs_input|blocked`, `summary`)로 시작하며, `--doc`를 붙이면 `aic`가 결과 문서 파일로 자동 저장합니다.
- `resume`은 원래 작업을 이어가며 이전 에이전트, 계정, 모델, 실행 옵션, 작업 디렉터리, 세션을 이어받습니다. `--model`, `--cwd` 같은 명시 옵션으로 값을 바꿀 수 있으며, 에이전트나 계정을 바꾸면 새 세션으로 시작합니다.
- `ps`는 최근 20개 작업을 표시합니다. `--all`로 기본 개수 제한을 해제하고 `--limit`으로 개수를 지정합니다. `show`에서 작업 메타데이터와 최근 이벤트를, `logs --raw`에서 어댑터 원문 로그를, `result --raw`에서 어댑터의 최종 텍스트를 확인합니다.
- `aic cancel TASK_ID --reason "작업 중단"`으로 활성 작업을 취소할 수 있습니다. `aic gc`는 사라진 워커의 작업을 `lost`로 기록합니다.
- `aic help`로 명령 목록과 주제별 가이드를 확인합니다. `aic help <명령>`, `aic help <주제>`, `aic help <키워드...>`(한국어/영어 검색), `aic help all`, `aic help --json`을 지원합니다.

기본 데이터 디렉터리는 `~/.agents/.ai-companion`이며 `AI_COMPANION_HOME`으로 변경할 수 있습니다. `config.json`, `roles.json`, `accounts.json`, `models.json`, `adapters/`, `tasks/`가 이 디렉터리에 저장됩니다. 설정 파일이 이미 있으면 `--force`를 지정했을 때 덮어씁니다.

등록된 계정의 CLI를 직접 사용하려면 `aic accounts <에이전트>`로 별칭을 확인한 뒤 `aic shell <에이전트> <계정>`을 실행합니다. 예를 들어 `aic shell codex worker-a`로 연 셸에서 `codex`를 실행하면 `worker-a` 프로필의 실행 옵션이나 로그인 상태를 확인하고 다시 로그인할 수 있습니다. `exit`로 원래 셸에 돌아갑니다. Codex와 Claude Code, 그리고 계정용 환경변수를 정의하는 어댑터를 지원합니다.

## 역할과 계정 설정

기본 설정은 `~/.agents/.ai-companion/config.json`에, 역할 목록은 `~/.agents/.ai-companion/roles.json`에 별도 파일로 저장합니다. 아래 예시의 역할과 에이전트는 설치 환경에 맞게 수정하세요. 실행할 때 `-r`로 역할을 고르고 `-a`, `-m`, `-e` 등으로 원하는 값을 덮어쓸 수 있습니다. 기본 내장 역할은 `explore`, `implement`, `create-test`, `verify-ui`, `hard`, `normal`, `light`이며 `aic roles`로 현재 구성을 확인합니다.

새 테스트를 작성할 때는 `create-test`(`gpt-6-luna`, `max`)를 사용합니다. 기존 테스트를 실행할 때는 프로젝트의 테스트 명령을 직접 호출합니다.

```json
{
  "explore": {
    "description": "기존 코드 흐름 조사",
    "agent": "codex",
    "model": "gpt-6-luna",
    "effort": "xhigh",
    "sandbox": "read-only",
    "noDelegation": true,
    "instructions": "진입점과 호출 관계를 파일 경로와 함께 정리하세요."
  },
  "implement": {
    "description": "코드 구현 및 확인",
    "agent": "codex",
    "model": "gpt-6.2-sol",
    "effort": "high",
    "sandbox": "workspace-write"
  },
  "verify-ui": {
    "description": "화면과 사용자 흐름 점검",
    "agent": "codex",
    "model": "gpt-6-luna",
    "effort": "high",
    "sandbox": "workspace-write",
    "noDelegation": true
  }
}
```

`agent`, `model`, `effort`, `sandbox` 4개는 모두 필수이며, 역할이나 CLI 옵션에서 하나라도 빠지면 즉시 에러가 납니다. 주 에이전트 대체가 필요하면 역할 내부의 `candidates`를 사용합니다.

계정 목록은 `~/.agents/.ai-companion/accounts.json`에 별도 파일로 저장합니다.

```json
{
  "codex": {
    "worker-a": "C:/agent-profiles/codex-a",
    "worker-b": "C:/agent-profiles/codex-b"
  }
}
```

`roles.json`이 존재하면 내장 역할 대신 해당 파일이 그대로 사용됩니다. `codex`, `claude` 같은 다중 계정 지원 에이전트는 기본 홈(`CODEX_HOME`/`~/.codex`, `CLAUDE_CONFIG_DIR`/`~/.claude` 등)이 존재하고 목록에 없으면 `default` 계정으로 자동 포함됩니다. `aic accounts [에이전트]`와 `aic quota [에이전트]`에서 등록한 계정과 5시간·주간 잔여 사용량을 확인합니다. 계정을 직접 지정하려면 `--account worker-a`, 후보를 제한하려면 `--pool worker-a,worker-b`, 특정 계정을 제외하려면 `--exclude worker-a`(또는 `--exclude worker-a,worker-b`), 호출한 오케스트레이터 계정을 빼려면 `--exclude-orchestrator`를 사용합니다(`--account`는 나머지 세 옵션과 함께 쓸 수 없습니다).

에이전트별 사용 가능 모델 목록은 `~/.agents/.ai-companion/models.json`에 캐시되며 웹 대시보드(`aic ui`)의 설정 편집기에서 조회하거나 새로고침할 수 있습니다.

### AGY 보조 계정

기본 계정은 기존 통합 로그인을 사용합니다. 보조 계정에는 각각 다른 홈 경로를 지정합니다. 웹 설정에서 홈 경로를 입력하거나 `accounts.json`의 `agy` 항목에 아래처럼 등록합니다.

```json
{
  "agy": {
    "worker-a": { "authMode": "file", "home": "C:/agent-profiles/agy-a" },
    "worker-b": { "authMode": "file", "home": "C:/agent-profiles/agy-b" }
  }
}
```

각 보조 계정은 지정한 경로를 Windows의 `USERPROFILE`로 사용하고 파일에 로그인 토큰을 저장합니다. 처음 사용하기 전에 `aic shell agy worker-a`로 셸을 열어 `agy login`을 실행합니다. 기존 보조 계정도 홈 경로를 지정한 뒤 새 홈에서 로그인합니다.

보조 계정의 셸을 열 때마다 원래 홈 바로 아래의 파일과 폴더를 동기화합니다. `.gemini`는 보조 계정마다 독립적으로 유지합니다. 끊어진 링크는 지우고 빠진 항목은 심볼릭 링크로 연결합니다. 같은 이름의 파일이나 폴더가 보조 홈에 있으면 보존하고, 연결에 실패한 항목은 셸을 연 뒤 표시합니다. Windows에서 일반 권한으로 심볼릭 링크를 만들 수 없으면 링크 생성용 관리자 승인 창이 한 번 뜹니다. 로그인 셸은 일반 권한으로 열립니다.

## 어댑터 추가

파일을 `~/.agents/.ai-companion/adapters/`에 저장하거나 `config.json`의 `customAdapters`에 정의한 뒤 `aic agents`로 등록 여부를 확인합니다. `AI_COMPANION_HOME`을 설정했다면 그 경로 아래 `adapters/`를 사용합니다.

### 선언적 CLI 어댑터

`echo-local.json` 예시는 Node.js를 호출해 전달된 프롬프트를 그대로 출력합니다. 실제 에이전트를 연결하려면 `command`와 `args`를 해당 실행 파일에 맞게 바꿉니다.

```json
{
  "id": "echo-local",
  "displayName": "Local echo",
  "type": "cli",
  "command": "node",
  "args": ["-e", "process.stdout.write(process.argv[1])", "--", "{{prompt}}"],
  "outputFormat": "text",
  "sandboxModes": ["read-only"]
}
```

`aic run -a echo-local --no-protocol "연결 확인"`으로 실행합니다. `promptViaStdin: true`를 설정하면 프롬프트를 stdin으로 전달할 수 있습니다. `outputFormat`은 `text`, `json`, `ndjson`을 지원합니다. JSON 출력을 쓰는 CLI는 `outputField`와 `sessionIdField`로 필요한 필드를 고를 수 있습니다. `resumeArgs`에 `{{sessionId}}`를 사용하면 기존 세션이 있을 때 해당 인자를 덧붙입니다.

### ACP 어댑터

ACP stdio 명령을 등록하려면 `type`을 `acp`로 지정합니다. 다음 파일은 설치된 `opencode`의 ACP 모드를 별도 ID로 연결합니다.

```json
{
  "id": "local-acp",
  "displayName": "Local ACP",
  "type": "acp",
  "command": "opencode",
  "args": ["acp"],
  "resume": true
}
```

### JavaScript 플러그인

`.mjs` 파일은 어댑터 객체 또는 `{ homeDir, config }`를 받는 팩터리를 `default`로 내보냅니다. 아래 `local-plugin.mjs`는 진행 이벤트와 결과를 반환합니다. 플러그인 코드는 CLI 프로세스에서 실행되므로 신뢰하는 파일을 설치하세요.

```js
export default {
  id: 'local-plugin',
  displayName: 'Local plugin',
  kind: 'plugin',
  capabilities: {
    streaming: true,
    resume: false,
    multiAccount: false,
    quotaAware: false,
    structuredOutput: 'prompt-enforced',
    sandboxModes: ['read-only']
  },
  async checkAvailability() {
    return { available: true };
  },
  async execute({ prompt, emit, signal }) {
    signal.throwIfAborted();
    emit({ type: 'progress.report', text: '[진행 1/1] 프롬프트 확인' });
    return { exitCode: 0, rawOutput: prompt };
  }
};
```

## 스킬

Codex, Gemini CLI, Antigravity 앱 및 CLI는 [`skills/agents/`](skills/agents/)의 공용 스킬을 `~/.agents/skills/`에서 함께 사용하며, Claude Code는 필요한 스킬만 `~/.claude/skills/`에 링크해 사용합니다. 전체 설치·링크 절차와 전역 지침(`skills/rules/`), Codex 서브에이전트 역할 정의 안내는 [스킬 설치 안내](skills/README.md)를 참고하세요.

## AI 오케스트레이터 연동

### MCP 서버 등록 및 사용

`~/.codex/config.toml` 등에 아래 서버를 추가하고 `args`의 경로를 실제 `bin/ai-companion.mjs` 절대 경로로 바꿉니다.

```toml
[mcp_servers.ai_companion]
command = "node"
args = ["/path/to/ai-companion/bin/ai-companion.mjs", "mcp"]
tool_timeout_sec = 3600
```

제공 도구: `run_task`, `resume_task`, `wait_events`, `list_tasks`, `get_task`, `get_result`, `cancel_task`, `list_roles`, `list_agents`, `get_quota`.

`list_roles`로 역할을 조회한 뒤 독립 작업마다 `run_task`를 병렬 호출합니다. 각 호출에서 `taskId`를 받고 `wait_events`의 `taskIds` 배열에 모아 전달합니다. 첫 진행 보고나 경고로 깨어나면 `wait_events`를 다시 호출하고, 완료 후에는 `get_result`로 결과를 가져옵니다. `any: false`로 모든 작업의 완료를 한 번에 기다릴 수 있습니다.

### CLI에서 분리 실행과 다중 작업 감시

```sh
aic run -d --json -r explore "설정 로딩 흐름 조사"
aic run -d --json -r hard "최근 변경 사항 검토"
aic watch ID1 ID2 --wake-on-alert --json
```

`ID1`, `ID2`에는 각 실행에서 받은 `taskId`를 넣습니다. `watch`는 기본적으로 먼저 종료된 작업에 응답합니다. `--wake-on-alert`를 사용하면 `initial_report`나 경고, 침묵 타임아웃(`--silence-timeout-ms`)에서도 `status: "alert"`로 응답합니다. 같은 명령을 다시 실행하면 저장한 이벤트 위치부터 감시합니다. 작업 하나가 종료된 뒤 나머지를 기다리려면 종료한 ID를 인자에서 빼세요. 전체 작업의 종료를 한 번에 기다리려면 `--all`을 사용합니다. 복수 감시자가 같은 작업을 볼 경우 `--watcher-key`로 각자의 위치를 저장할 수 있습니다.

## 테스트

```sh
npm test
```

단위 테스트와 함께 임시 `AI_COMPANION_HOME` 및 로컬 모의 어댑터 기반 CLI·MCP E2E 테스트를 실행합니다.
