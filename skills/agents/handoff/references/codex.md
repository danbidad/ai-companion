# handoff · Codex

`$handoff`로 호출한다. 세션을 시작한 작업 폴더를 프로젝트 루트로 삼고, 다음 세션에는 `$handon`을 안내한다.

Git Bash에서 한 번에 실행한다. 아래 스크립트는 bash 문법이므로 PowerShell로 실행하거나 PowerShell 명령으로 옮겨 쓰지 않는다. `exec_command`에 `shell: "C:/Program Files/Git/bin/bash.exe"`를 주고 스크립트 전체를 `cmd`로 넘긴다. `<블록 나머지>`와 `<임시 구획>`을 이번 세션 내용으로 바꿔 실행한다. 블록 제목과 `기록:` 줄은 스크립트가 쓴다.

```
cd "<프로젝트 루트>"
log=$(ls "${CODEX_HOME:-$HOME/.codex}"/sessions/*/*/*/rollout-*-"$CODEX_THREAD_ID".jsonl 2>/dev/null | head -1)
<기존 파일 처리>
printf '\n### %s Codex 세션\n- 기록: %s\n' "$(date '+%F %H:%M')" "${log:-알 수 없음}" >> HANDOFF.md
cat >> HANDOFF.md <<'EOF'
<블록 나머지>

## 다음 세션용 임시 정보
<임시 구획>
EOF
tail -n 20 HANDOFF.md
```

`<기존 파일 처리>`는 세션 시작 방식에 따라 고른다.

- `$handon`으로 시작한 세션: 이전 임시 구획만 잘라내고 이어 쓴다.
  `[ -f HANDOFF.md ] || echo "# HANDOFF" > HANDOFF.md; sed -i '/^## 다음 세션용 임시 정보$/,$d' HANDOFF.md`
- 그 외 세션: 덮어쓴다.
  `echo "# HANDOFF" > HANDOFF.md`
