# handoff · Claude Code

`/handoff`로 호출한다(선택 인자: 다음 세션에서 할 일). 프로젝트 루트는 `$CLAUDE_PROJECT_DIR`(비어 있으면 현재 작업 폴더)로 삼고, `CLAUDE.md` 내용도 인계 문서에 복사하지 않는다.

Bash 한 번으로 쓴다. `<블록 나머지>`와 `<임시 구획>`을 이번 세션 내용으로 바꿔 실행한다. 블록 제목과 `기록:` 줄은 스크립트가 쓴다.

```bash
cd "${CLAUDE_PROJECT_DIR:-.}"
log=$(ls "$HOME"/.claude/projects/*/"$CLAUDE_CODE_SESSION_ID".jsonl 2>/dev/null | head -1)
<기존 파일 처리>
printf '\n### %s Claude Code 세션\n- 기록: %s\n' "$(date '+%F %H:%M')" "${log:-알 수 없음}" >> HANDOFF.md
cat >> HANDOFF.md <<'EOF'
<블록 나머지>

## 다음 세션용 임시 정보
<임시 구획>
EOF
tail -n 20 HANDOFF.md
```

`<기존 파일 처리>`는 세션 시작 방식에 따라 고른다.

- `/handon`으로 시작한 세션: 이전 임시 구획만 잘라내고 이어 쓴다.
  `[ -f HANDOFF.md ] || echo "# HANDOFF" > HANDOFF.md; sed -i '/^## 다음 세션용 임시 정보$/,$d' HANDOFF.md`
- 그 외 세션: 덮어쓴다.
  `echo "# HANDOFF" > HANDOFF.md`

마무리할 때는 사용자에게 이번에 남긴 내용을 2~3줄로 보고하고 "이제 `/clear` 후 `/handon` 하시면 됩니다."라고 안내한다.
