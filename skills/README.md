# Skills

`ai-companion`(`aic`)과 함께 쓰는 공용 스킬, Codex 서브에이전트 역할 정의, 전역 지침 원본입니다.
모든 스킬의 단일 원본은 이 저장소의 `skills/` 폴더이며, `~/.agents/`에 설치한 뒤 Claude Code에는 필요한 스킬만 링크해 사용합니다.

## 구성

| 폴더 | 대상 | 설치 위치 |
| --- | --- | --- |
| `agents/` | Codex, Gemini CLI, Antigravity 앱·CLI, Claude Code (단일 공용 원본) | `~/.agents/skills/` (Claude는 선택 스킬만 `~/.claude/skills/`에 링크) |
| `codex-roles/` | Codex 서브에이전트 역할 정의 | `~/.agents/codex-roles/` |
| `rules/` | Codex, Antigravity(Gemini), Claude Code 공용 전역 지침 | `~/.agents/rules/` (각 도구 전역 지침 파일로 링크) |

- `agents/` 주요 스킬:
  - `ai-orchestrator`: `aic` CLI / MCP 서버를 호출하는 멀티 에이전트 오케스트레이션 스킬입니다(조정자가 설계·분해·검수 담당). 환경별 호출 문서는 `references/codex.md`, `references/gemini.md`, `references/claude.md`로 분리되어 있습니다.
  - `full-orchestrator`: 메인 에이전트는 순수 조율자만 맡고, `architect` 롤과의 지속적 보고-지시 루프(`aic resume` + `reportStatus` 분기)로 전체 작업을 진행하는 풀 오케스트레이터 스킬입니다.
  - `ai-subagent`: Codex에서는 기본 서브에이전트(`luna_worker`), 그 밖의 에이전트에서는 `aic`를 사용하는 위임 스킬입니다(탐색·테스트 작성·기계적 변경·UI 검증·대량 반복 처리 통합, 세부 런북은 `references/create-test.md`·`../ai-orchestrator/references/verify-ui.md`).
  - 그 외 워크플로 스킬: `auto-memory`, `brainstorm`, `brainstorm-next`, `chrome-devtools-cli`, `discuss`, `frontend-design`, `handoff`, `handon`, `harness-audit`, `playground`, `prompt-audit`, `prompt-writing`, `skill-creator`.
- `codex-roles/`:
  - `luna_worker.toml`: `agents/ai-subagent` 스킬이 호출하는 Codex 서브에이전트 역할 정의입니다.
  - `orchestrator_relay.toml`: MCP 없이 Codex에서 `agents/ai-orchestrator`를 CLI 폴백으로 쓸 때 사용하는 역할 정의입니다.
  - 설치 후 파일 안의 `<HOME>`을 본인 홈 디렉터리 절대 경로로 바꾸고, 각 Codex 계정의 `config.toml`에 `[agents.luna_worker]`·`[agents.orchestrator_relay]`를 등록합니다.
- `rules/`:
  - `AGENTS.md`: Antigravity(Gemini), Claude Code, Codex가 공통으로 사용하는 전역 지침 원본입니다. 자세한 링크 관리 방법은 [rules/README.md](rules/README.md)를 참고하세요.

## 1단계: 공용 스킬·역할·전역 지침 설치 (`~/.agents/`)

저장소 루트(`ai-companion/`)에서 실행합니다.

### Windows (PowerShell)

```powershell
New-Item -ItemType Directory -Force "$HOME\.agents\skills", "$HOME\.agents\codex-roles", "$HOME\.agents\rules" | Out-Null
Copy-Item "skills\agents\*" "$HOME\.agents\skills\" -Recurse -Force
Copy-Item "skills\codex-roles\*" "$HOME\.agents\codex-roles\" -Recurse -Force
Copy-Item "skills\rules\*" "$HOME\.agents\rules\" -Force
```

> 기존 `~/.agents/rules/AGENTS.md`에 이미 하드링크가 걸려 있는 환경에서 내용을 업데이트할 때는 `Copy-Item` 대신 파일 내용을 덮어쓰거나([rules/README.md](rules/README.md) 참고), 복사 후 3단계 전역 지침 링크를 다시 실행해 링크가 끊어지지 않았는지 확인하세요.

### macOS / Linux

```sh
mkdir -p ~/.agents/skills ~/.agents/codex-roles ~/.agents/rules
cp -R skills/agents/* ~/.agents/skills/
cp -R skills/codex-roles/* ~/.agents/codex-roles/
cp skills/rules/* ~/.agents/rules/
```

## 2단계: Claude Code용 선택 스킬 링크 (`~/.claude/skills/`)

Claude Code는 `~/.agents/skills/`를 자동으로 인식하지 않으므로, `~/.agents/skills/`에 설치된 스킬 중 **Claude에 필요한 스킬만 골라 `~/.claude/skills/`에 링크**합니다.

### 링크 대상 스킬 (8개)

- `ai-orchestrator`
- `full-orchestrator`
- `brainstorm`
- `brainstorm-next`
- `discuss`
- `handoff`
- `handon`
- `prompt-writing`

> **제외하는 스킬 이유**
> - `auto-memory`: Claude Code는 자체 내장 자동 메모리 기능을 사용합니다.
> - `ai-subagent`: Codex용 위임 스킬입니다(Claude는 Antigravity와 동일하게 `ai-orchestrator` 포지션).
> - `frontend-design`, `skill-creator`: Claude Code 공식 플러그인(`enabledPlugins`)으로 사용합니다.
> - `~/.claude/skills/synced/`: Claude Code 자체 동기화 폴더이므로 건드리지 않습니다.

### Windows (PowerShell — 관리자 권한 불필요, Junction 사용)

```powershell
$claudeSkills = @(
  "ai-orchestrator",
  "full-orchestrator",
  "brainstorm",
  "brainstorm-next",
  "discuss",
  "handoff",
  "handon",
  "prompt-writing"
)

New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null

foreach ($name in $claudeSkills) {
  $src = Join-Path "$HOME\.agents\skills" $name
  $dst = Join-Path "$HOME\.claude\skills" $name
  if (-not (Test-Path $src)) {
    throw "원본 스킬을 찾을 수 없습니다: $src (1단계 설치를 먼저 실행하세요)"
  }
  if (Test-Path $dst) {
    $item = Get-Item $dst -Force
    if ($item.LinkType) { $item.Delete() } else { Remove-Item $dst -Recurse -Force }
  }
  New-Item -ItemType Junction -Path $dst -Target $src | Out-Null
}
```

링크 확인:

```powershell
Get-ChildItem "$HOME\.claude\skills" | Select-Object Name, LinkType, Target | Format-Table -AutoSize
```

### macOS / Linux (심볼릭 링크)

```sh
mkdir -p ~/.claude/skills
for name in ai-orchestrator full-orchestrator brainstorm brainstorm-next discuss handoff handon prompt-writing; do
  rm -rf "$HOME/.claude/skills/$name"
  ln -sfn "$HOME/.agents/skills/$name" "$HOME/.claude/skills/$name"
done
ls -la ~/.claude/skills
```

> 이후 스킬을 업데이트할 때는 1단계(`~/.agents/skills/` 갱신)만 다시 실행하면 Claude에 링크된 8개 스킬에도 자동 반영됩니다.

## 3단계: 전역 지침(`AGENTS.md`) 링크

`~/.agents/rules/AGENTS.md`를 Antigravity(`~/.gemini/GEMINI.md`), Claude Code(`~/.claude/CLAUDE.md`), Codex 프로필(`~/.codex-*/AGENTS.md` 또는 `~/.codex/AGENTS.md`)에 링크합니다. 자세한 복구·확인 명령은 [rules/README.md](rules/README.md)를 참고하세요.

### Windows (PowerShell)

```powershell
$src = "$HOME\.agents\rules\AGENTS.md"
New-Item -ItemType Directory -Force "$HOME\.gemini", "$HOME\.claude" | Out-Null
$targets = @(
  "$HOME\.gemini\GEMINI.md",
  "$HOME\.claude\CLAUDE.md"
) + (Get-ChildItem "$HOME\.codex*" -Directory -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName "AGENTS.md" })

foreach ($t in $targets) {
  if (Test-Path $t) { Remove-Item -Force $t }
  New-Item -ItemType HardLink -Path $t -Target $src | Out-Null
}
```

### macOS / Linux

```sh
mkdir -p ~/.gemini ~/.claude
ln -sf "$HOME/.agents/rules/AGENTS.md" "$HOME/.gemini/GEMINI.md"
ln -sf "$HOME/.agents/rules/AGENTS.md" "$HOME/.claude/CLAUDE.md"
for d in "$HOME"/.codex "$HOME"/.codex-*; do
  [ -d "$d" ] && ln -sf "$HOME/.agents/rules/AGENTS.md" "$d/AGENTS.md"
done
```

## Gemini와 Antigravity 참고

Gemini CLI와 Antigravity 앱 및 CLI에서 공용 스킬은 `~/.agents/skills/`에 한 번만 설치하면 됩니다. 독립형 Antigravity IDE에서는 같은 `skills/agents/`의 스킬을 프로젝트의 `.agents/skills/` 또는 전역 `~/.gemini/config/skills/`에 설치합니다. [Gemini CLI 스킬 검색 경로](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/creating-skills.md), [Antigravity 스킬 검색 경로](https://antigravity.google/docs/skills/)

기존 Antigravity 전용 스킬을 설치한 경우 같은 이름의 복사본이 `~/.agents/skills/`보다 우선할 수 있습니다. 공용 스킬로 전환하려면 `~/.gemini/config/skills/` 등에 남은 `ai-orchestrator`와 `full-orchestrator`의 이전 복사본을 검색 경로 밖으로 옮기고, Antigravity CLI의 `/skills`에서 로드된 스킬을 확인합니다. [Antigravity 검색 우선순위](https://antigravity.google/docs/customization-discovery/)

## 사전 준비

- `aic`(`ai-companion`)가 PATH에 있어야 합니다. 저장소 루트에서 `npm link`로 설치할 수 있습니다.
- `aic init`으로 `~/.agents/.ai-companion/config.json`(기본 설정), `~/.agents/.ai-companion/roles.json`(역할 목록), `~/.agents/.ai-companion/accounts.json`(계정 목록)을 만들고 계정과 역할(`aic roles`)을 설정합니다.
- `full-orchestrator`에는 `disable-model-invocation: true`가 설정되어 있어 사용자가 명시적으로 호출할 때만 실행됩니다. `ai-orchestrator`는 `agents/openai.yaml`에만 `allow_implicit_invocation: false`가 설정되어 있어 Codex에서는 자동 호출되지 않고, Antigravity와 Claude Code에서는 전역 지침(`AGENTS.md`)에 따라 기본 세션에서 자동 활용할 수 있습니다.
- 이전에 옛 이름(`codex-orchestrator`)이나 별도 서브 스킬(`sol-delegate`, `luna-delegate*`, `luna-explore`, `luna-create-test`, `luna-refactor`, `luna-verify-ui`)을 설치해 두었다면 해당 폴더를 삭제하고 `ai-orchestrator` / `ai-subagent`만 두면 됩니다.
- 계정 정보는 `~/.agents/.ai-companion/accounts.json`에서 직접 읽거나 `aic accounts [에이전트]`, `aic quota [에이전트]`로 확인합니다.
