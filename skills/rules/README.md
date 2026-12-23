# 전역 지침 관리 안내 (`~/.agents/rules`)

이 폴더는 Codex, Antigravity(`agy`), Claude Code가 공통으로 쓰는 전역 지침의 **단일 원본 보관소**다.
세 도구 모두 `~/.agents/rules/`를 자동으로 읽지 않으므로, 지침 파일은 각 도구의 전역 경로에 **링크(하드링크/심볼릭 링크)**로 연결해야 적용된다.

## 링크 구조

기준 파일: `~/.agents/rules/AGENTS.md`

- **Antigravity (`agy`)**: `~/.gemini/GEMINI.md` (`user_global` 전역 지침으로 자동 로드됨)
- **Claude Code**: `~/.claude/CLAUDE.md` (전역 지침으로 자동 로드됨)
- **Codex (프로필별 `$CODEX_HOME/AGENTS.md`)**: `~/.codex/AGENTS.md` 또는 `~/.codex-*/AGENTS.md`

> 프로젝트 폴더의 `AGENTS.md`/`CLAUDE.md`는 링크하지 않는다. 전역 지침과 프로젝트 지침은 각 도구가 자동으로 합쳐서 읽는다.

## 프로젝트별 `.memory/` 및 `MEMORY.md` 관리 (`Git` 보호)

- 프로젝트에 민감한 서버 로그인 정보·계정·운영 환경 등이 기록될 수 있다면, 공개 저장소 등에서는 `.gitignore`에 `.memory/`(또는 구버전 `MEMORY.md`)를 등록해 커밋·푸시되지 않도록 관리한다.

## 유지보수 주의사항

- **편집 시 링크 확인 (Windows)**: 임시 파일로 교체 저장하는 에디터로 편집하면 하드링크가 끊길 수 있으므로, 수정 후 아래 명령으로 링크 상태를 확인한다.
  ```powershell
  fsutil hardlink list "$env:USERPROFILE\.agents\rules\AGENTS.md"
  Get-Item "$env:USERPROFILE\.gemini\GEMINI.md" -Force -ErrorAction SilentlyContinue | Select-Object FullName, LinkType, Target
  ```
- **새 프로필 추가 또는 링크 복구 (Windows PowerShell)**:
  ```powershell
  $src = "$env:USERPROFILE\.agents\rules\AGENTS.md"
  New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini", "$env:USERPROFILE\.claude" | Out-Null
  $targets = @(
    "$env:USERPROFILE\.gemini\GEMINI.md",
    "$env:USERPROFILE\.claude\CLAUDE.md"
  ) + (Get-ChildItem "$env:USERPROFILE\.codex*" -Directory -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName "AGENTS.md" })

  foreach ($t in $targets) {
    if (Test-Path $t) { Remove-Item -Force $t }
    New-Item -ItemType HardLink -Path $t -Target $src | Out-Null
  }
  ```
- **새 프로필 추가 또는 링크 복구 (macOS / Linux)**:
  ```sh
  mkdir -p ~/.gemini ~/.claude
  ln -sf "$HOME/.agents/rules/AGENTS.md" "$HOME/.gemini/GEMINI.md"
  ln -sf "$HOME/.agents/rules/AGENTS.md" "$HOME/.claude/CLAUDE.md"
  for d in "$HOME"/.codex "$HOME"/.codex-*; do
    [ -d "$d" ] && ln -sf "$HOME/.agents/rules/AGENTS.md" "$d/AGENTS.md"
  done
  ```
- **새 전역 지침 추가 시**: 별도 `.md` 파일을 만들면 Codex가 읽지 못하므로, 공통 전역 지침은 `AGENTS.md` 안에 통합해 관리한다.
