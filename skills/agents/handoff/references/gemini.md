# handoff · Gemini (Antigravity)

`/handoff`로 호출한다. 선택 인자는 다음 세션에서 할 일이다. 다음 세션에는 `/handon`을 안내한다. `GEMINI.md` 내용도 인계 문서에 복사하지 않는다.

- 세션 블록 제목은 `### <YYYY-MM-DD HH:mm> Gemini 세션`으로 쓴다. 시각은 대화 메타데이터의 현재 시각을 쓰고, 없으면 `run_command`로 `Get-Date -Format 'yyyy-MM-dd HH:mm'`을 실행한다.
- 기록 경로는 현재 세션의 `<appDataDir>\brain\<conversation-id>\.system_generated\logs\transcript.jsonl` (없으면 `알 수 없음`)을 적는다.

- **`/handon`으로 시작한 세션**: 기존 `HANDOFF.md`가 있으면 `read_file`로 읽고(없으면 `# HANDOFF`로 시작), 맨 뒤 `## 다음 세션용 임시 정보` 구획만 잘라낸 뒤 새 세션 블록과 새 `## 다음 세션용 임시 정보` 구획을 붙여 `write_file` 또는 `edit_file`로 저장한다.
- **그 외 세션**: `# HANDOFF` + 이번 세션 블록 + `## 다음 세션용 임시 정보`로 `write_file`(`Overwrite: true`)로 덮어쓴다.
