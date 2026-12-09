# AI Companion

Codex, Claude Code, Antigravity CLI 및 ACP 에이전트에 작업을 맡기고, 실행 상태와 결과를 CLI·터미널 모니터·웹 대시보드·MCP에서 조회할 수 있습니다.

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
aic run -a codex "이 저장소의 진입점과 실행 흐름을 정리해 줘"
aic run -d -r explore "설정 파일을 읽는 경로를 찾아 줘"
aic ps --running
aic logs -f TASK_ID
aic result TASK_ID
aic resume TASK_ID "설정 우선순위도 정리해 줘"
aic top
aic ui
```

`TASK_ID`를 `run -d` 또는 `ps`에 표시된 ID로 바꿉니다. `top`에서 `j`·`k`로 이동하고, Enter로 상세를 열고, `q`로 종료합니다. `ui`는 접속 주소를 표시합니다. 브라우저를 직접 열려면 `aic ui --no-open`으로 실행하고 표시된 주소로 접속하세요.

- 프롬프트는 위치 인자, `--prompt-file` (`-f`), 파이프 입력 순으로 선택합니다. `aic run -- --로 시작하는 프롬프트`처럼 `--` 뒤에는 옵션 형태의 텍스트도 전달할 수 있습니다.
- `aic run --dry-run --json ...`으로 역할과 옵션을 적용한 실행 계획을 확인할 수 있습니다. `--write`는 `workspace-write`, `--danger`는 `danger`를 지정합니다. 실행마다 `--sandbox`, `--write`, `--danger` 중 하나를 사용합니다.
- `--schema code-change`처럼 출력 스키마를 적용할 수 있습니다. 기본 스키마는 `code-change`, `investigate`, `test-run`, `review`입니다. 파일 경로도 받을 수 있습니다. 첫 결과가 스키마 검증에 실패하면 세션을 이어갈 수 있는 어댑터에서 한 번 교정합니다.
- `resume`은 이전 에이전트, 계정, 모델, 실행 옵션, 작업 디렉터리, 스키마, 세션을 사용합니다. `--model`, `--cwd` 같은 명시 옵션으로 값을 바꿀 수 있습니다. 에이전트나 계정을 바꾸면 새 세션으로 시작합니다.
- `ps`는 최근 20개 작업을 표시합니다. `--all`로 기본 개수 제한을 해제하고 `--limit`로 개수를 지정합니다. `show`에서 작업 메타데이터와 최근 이벤트를, `logs --raw`에서 어댑터 로그를, `result --raw`에서 어댑터의 최종 텍스트를 확인합니다.
- `aic cancel TASK_ID --reason "작업 중단"`으로 활성 작업을 취소할 수 있습니다. `aic gc`는 사라진 워커의 작업을 `lost`로 기록합니다. `aic help run`처럼 명령별 옵션을 확인하세요.

기본 데이터 디렉터리는 `~/.ai-companion`입니다. `AI_COMPANION_HOME`으로 변경합니다. `aic init --no-import-codex`는 기존 오케스트레이터 계정 가져오기를 끕니다. 설정 파일이 이미 있으면 `--force`를 지정했을 때 덮어씁니다.

## 역할과 계정 설정

`~/.ai-companion/config.json`의 `roles`에 이름과 기본 실행 옵션을 설정합니다. 아래 예시의 역할과 에이전트는 설치 환경에 맞게 수정하세요. 실행할 때 `-r`로 역할을 고르고 `-a`, `-m`, `-e` 등으로 원하는 값을 지정합니다.

```json
{
  "defaultAgent": "codex",
  "defaultSandbox": "read-only",
  "roles": {
    "explore": {
      "description": "기존 코드 흐름 조사",
      "agent": "codex",
      "sandbox": "read-only",
      "schema": "investigate",
      "instructions": "진입점과 호출 관계를 파일 경로와 함께 정리하세요."
    },
    "implement": {
      "description": "코드 구현 및 확인",
      "agent": "codex",
      "effort": "high",
      "sandbox": "workspace-write",
      "schema": "code-change"
    },
    "review": {
      "description": "회귀 및 오류 검토",
      "agent": "claude",
      "sandbox": "read-only",
      "schema": "review"
    },
    "verify-ui": {
      "description": "화면과 사용자 흐름 점검",
      "agent": "agy",
      "sandbox": "workspace-write"
    }
  },
  "agents": {
    "codex": {
      "accounts": {
        "worker-a": { "home": "C:/agent-profiles/codex-a" },
        "worker-b": { "home": "C:/agent-profiles/codex-b" }
      }
    }
  }
}
```

기본 설정 위에 사용자 설정이 병합됩니다. 위 예시에서 지정하지 않은 기존 역할 필드에는 기본값이 적용됩니다. `accounts codex`와 `quota codex`에서 등록한 계정과 사용량을 확인합니다. 계정을 직접 지정하려면 `--account worker-a`, 후보를 제한하려면 `--pool worker-a,worker-b`를 사용합니다.

## 어댑터 추가

파일을 `~/.ai-companion/adapters/`에 저장하고 `aic agents`로 등록 여부를 확인합니다. `AI_COMPANION_HOME`을 설정했다면 그 경로 아래 `adapters/`를 사용합니다.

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

Claude Code, Gemini(Antigravity), Codex/공용 에이전트에서 `aic`를 오케스트레이터로 쓰는 스킬을 [`skills/`](skills/README.md)에 함께 배포합니다. 포함 목록과 설치 위치는 [`skills/README.md`](skills/README.md)를 참고하세요.

## AI 오케스트레이터 연동

### Codex CLI에서 MCP 사용

`~/.codex/config.toml`에 아래 서버를 추가하고 `args`의 경로를 실제 `bin/ai-companion.mjs` 절대 경로로 바꿉니다.

```toml
[mcp_servers.ai_companion]
command = "node"
args = ["C:/Users/pocketoy/.agents/tools/ai-companion/bin/ai-companion.mjs", "mcp"]
tool_timeout_sec = 3600
```

Codex에서 `list_roles`로 역할을 조회한 뒤 독립 작업마다 `run_task`를 직접 병렬 호출합니다. 서브에이전트 릴레이 없이 각 호출에서 `taskId`를 받고 `wait_events`의 `taskIds` 배열에 모아 전달합니다. 첫 진행 보고나 경고로 깨어나면 `wait_events`를 다시 호출합니다. 완료 후에는 `get_result`로 결과를 가져옵니다. `any: false`로 모든 작업의 완료를 기다릴 수 있습니다.

### CLI에서 분리 실행과 다중 작업 감시

```sh
aic run -d --json -r explore "설정 로딩 흐름 조사"
aic run -d --json -r review "최근 변경 사항 검토"
aic watch ID1 ID2 --wake-on-alert --json
```

`ID1`, `ID2`에는 각 실행에서 받은 `taskId`를 넣습니다. `watch`는 기본적으로 먼저 종료된 작업에 응답합니다. `--wake-on-alert`를 사용하면 `initial_report`나 경고에서도 `status: "alert"`로 응답합니다. 같은 명령을 다시 실행하면 저장한 이벤트 위치부터 감시합니다. 작업 하나가 종료된 뒤 나머지를 기다리려면 종료한 ID를 인자에서 빼세요. 전체 작업의 종료를 한 번에 기다리려면 `--all`을 사용합니다. 복수 감시자가 같은 작업을 볼 경우 `--watcher-key`로 각자의 위치를 저장할 수 있습니다.

## 테스트

```sh
npm test
```

CLI E2E 테스트는 임시 `AI_COMPANION_HOME`과 로컬 모의 어댑터로 실행합니다.
