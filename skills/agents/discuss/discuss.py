#!/usr/bin/env python3
"""Edit individual markdown discussion items using UTF-8 answer bundles."""

import argparse
import os
import re
import stat
import sys
import tempfile
from pathlib import Path


HEADER = re.compile(r"^## (A\d+) (.+?)\s*$")
STATUS = re.compile(r"^상태: (💬|✅|⏸)\s*$")
LINK = re.compile(r"\[(A\d+)\]\(#[^)]*\)")


def slug(text):
    """GitHub-style heading anchor: lowercase, drop punctuation, spaces to hyphens."""
    return re.sub(r"[^\w\- ]", "", text.strip().lower()).replace(" ", "-")
BUNDLE = re.compile(r"^=== (A\d+)(?: (💬|⏸)| ✅ 결론: (.+))?\s*$")
START = "<!-- summary:start -->"
END = "<!-- summary:end -->"


class Item:
    def __init__(self, raw, newline):
        self.prefix = getattr(self, "prefix", "")
        self.raw = raw
        self.newline = newline
        self.lines = raw.splitlines()
        match = HEADER.fullmatch(self.lines[0])
        self.id, self.title = match.groups()
        state = STATUS.fullmatch(self.lines[1]) if len(self.lines) > 1 else None
        self.status = state.group(1) if state else "💬"
        start = 2 if state else 1
        self.pencil = next((i for i, line in enumerate(self.lines[start:], start)
                            if line.startswith("✏️")), None)
        self.input = "" if self.pencil is None else "\n".join(
            [self.lines[self.pencil][len("✏️"):]]
            + self.lines[self.pencil + 1:]).strip()
        self.body = self.lines[start:self.pencil]

    @property
    def anchor(self):
        return slug(HEADER.fullmatch(self.lines[0]).group(0)[3:])

    def field(self, prefix):
        return next((line[len(prefix):].strip() for line in self.body
                     if line.startswith(prefix)), None)

    def last_ai(self):
        messages = []
        current = None
        for line in self.body:
            if line.startswith("**AI**") or line.startswith("**나**"):
                if current is not None:
                    messages.append(current)
                current = [line[len("**AI**"):].lstrip()] if line.startswith("**AI**") else None
            elif line.startswith(("추천:", "결론:", "✏️")):
                if current is not None:
                    messages.append(current)
                current = None
            elif current is not None:
                current.append(line)
        if current is not None:
            messages.append(current)
        return "\n".join(messages[-1]).strip() if messages else None

    def ensure_status(self):
        if len(self.lines) < 2 or not STATUS.fullmatch(self.lines[1]):
            first, _, rest = self.raw.partition(self.newline)
            self.raw = first + self.newline + "상태: 💬" + self.newline + rest
            self.__init__(self.raw, self.newline)

    def relink(self, anchors):
        raw = LINK.sub(lambda m: f"[{m.group(1)}](#{anchors[m.group(1)]})"
                       if m.group(1) in anchors else m.group(0), self.raw)
        if raw != self.raw:
            self.__init__(raw, self.newline)

    def ensure_pencil(self):
        if self.pencil is None:
            gap = "" if self.raw.endswith(self.newline * 2) else (
                self.newline if self.raw.endswith(self.newline) else self.newline * 2)
            self.raw += gap + "✏️ " + self.newline

    def update(self, body="", recommendation=None, status="💬", conclusion=None,
               remove_recommendation=False, user_input=None):
        """Keep the introductory body and old thread; rebuild only the trailer."""
        rec = self.field("추천:") if recommendation is None else recommendation
        decision = self.field("결론:") if conclusion is None else conclusion
        if remove_recommendation:
            rec = None
        lines = [line for line in self.body
                 if not line.startswith(("추천:", "결론:"))]
        while lines and not lines[-1].strip():
            lines.pop()
        for speaker, text in (("나", self.input if user_input is None else user_input),
                              ("AI", body)):
            if text:
                if lines and lines[-1].strip():
                    lines.append("")
                lines.extend(("**" + speaker + "** " + text).split("\n"))
        lines.append("")
        if rec is not None:
            lines.append("추천: " + rec)
        if decision is not None:
            lines.append("결론: " + decision)
        if rec is not None or decision is not None:
            lines.append("")
        lines.append("✏️ ")
        self.raw = self.newline.join(
            [f"## {self.id} {self.title}", "상태: " + status] + lines) + self.newline * 2
        self.__init__(self.raw, self.newline)


class Discussion:
    def __init__(self, path):
        self.path = Path(path)
        self.original = self.path.read_bytes()
        raw = self.original.decode("utf-8")
        self.newline = "\r\n" if "\r\n" in raw else "\n"
        lines = raw.splitlines(keepends=True)
        starts = [i for i, line in enumerate(lines)
                  if HEADER.fullmatch(line.rstrip("\r\n"))]
        self.preamble = "".join(lines[:starts[0]]) if starts else raw
        self.items = [Item("".join(lines[start:stop]), self.newline)
                      for start, stop in zip(starts, starts[1:] + [len(lines)])]
        ids = [item.id for item in self.items]
        if len(ids) != len(set(ids)):
            raise ValueError("중복 항목 ID")

    def refresh(self, ensure_all=False):
        if ensure_all:
            for item in self.items:
                item.ensure_status()
                item.ensure_pencil()
        def cell(value):
            return value.replace("|", r"\|")
        for item in self.items:
            # Reparse because refresh may have added a missing input marker.
            item.__init__(item.raw, self.newline)
        anchors = {item.id: item.anchor for item in self.items}
        for item in self.items:
            item.relink(anchors)
        rows = ["| ID | 항목 | 상태 | 결론 |", "| --- | --- | --- | --- |"]
        for item in self.items:
            rows.append("| " + " | ".join(map(cell, (
                f"[{item.id}](#{item.anchor})", item.title, item.status, item.field("결론:") or ""))) + " |")
        table = self.newline.join(rows)
        start, end = self.preamble.find(START), self.preamble.find(END)
        if start >= 0 and end >= start + len(START):
            self.preamble = (self.preamble[:start + len(START)] + self.newline
                             + table + self.newline + self.preamble[end:])
        elif start >= 0 or end >= 0:
            raise ValueError("요약표 마커 쌍이 올바르지 않습니다")
        else:
            block = START + self.newline + table + self.newline + END + self.newline
            lines = self.preamble.splitlines(keepends=True)
            title = next((i for i, line in enumerate(lines)
                          if line.startswith("# ")), None)
            if title is None:
                self.preamble = block + self.newline + self.preamble
            else:
                before = "".join(lines[:title + 1])
                if not before.endswith(("\n", "\r")):
                    before += self.newline
                self.preamble = before + self.newline + block + "".join(lines[title + 1:])

    def write(self):
        data = (self.preamble + "".join(item.prefix + item.raw for item in self.items)).encode("utf-8")
        if data == self.original:
            return
        mode = stat.S_IMODE(self.path.stat().st_mode)
        fd, name = tempfile.mkstemp(prefix="." + self.path.name + ".",
                                    suffix=".tmp", dir=self.path.parent)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            os.chmod(name, mode)
            os.replace(name, self.path)
        finally:
            if os.path.exists(name):
                os.unlink(name)


def pending(doc):
    shortcuts = []
    for item in doc.items:
        value = item.input.casefold()
        rec = item.field("추천:")
        if value in ("ㅇㅋ", "ok") and rec is not None:
            item.update(status="✅", conclusion=rec, remove_recommendation=True,
                        user_input="ㅇㅋ")
            shortcuts.append(item.id + " ✅")
        elif value == "보류":
            item.update(status="⏸", user_input="보류")
            shortcuts.append(item.id + " ⏸")
    if shortcuts:
        doc.refresh()
        doc.write()
    count = 0
    for item in doc.items:
        if not item.input:
            continue
        count += 1
        print(f"[{item.id}] {item.title} ({item.status}) — {item.field('> 요약:') or ''}")
        last = item.last_ai()
        if last is not None and len(last) > 400:
            last = last[:399] + "…"
        print("  직전 AI: " + (last if last is not None else "(없음)").replace("\n", "\n    "))
        print("  입력: " + item.input.replace("\n", "\n    "))
    prefix = "단축 처리: " + ", ".join(shortcuts) + " / " if shortcuts else ""
    print(prefix + f"대기 {count}건")


def parse_bundle(text):
    blocks = []
    header, lines = None, []
    for line in text.splitlines():
        if line.startswith("=== "):
            if header is not None:
                blocks.append((header, "\n".join(lines).strip()))
            elif any(part.strip() for part in lines):
                raise ValueError("답 묶음은 === 머리줄로 시작해야 합니다")
            header, lines = line, []
        else:
            lines.append(line)
    if header is not None:
        blocks.append((header, "\n".join(lines).strip()))
    elif text.strip():
        raise ValueError("답 묶음은 === 머리줄로 시작해야 합니다")
    for header, _ in blocks:
        if not (header.startswith("=== + ") and header[6:].strip()) and not BUNDLE.fullmatch(header):
            raise ValueError("잘못된 답 묶음 머리줄: " + header)
    return blocks


def apply(doc, text):
    blocks = parse_bundle(text)
    reports = {label: [] for label in ("답변", "결정", "보류", "새 항목")}
    errors = False
    next_number = max((int(item.id[1:]) for item in doc.items), default=0) + 1
    for header, body in blocks:
        if header.startswith("=== + "):
            item_id = f"A{next_number}"
            next_number += 1
            raw = f"## {item_id} {header[6:].strip()}\n상태: 💬\n"
            raw += (body + "\n\n" if body else "\n") + "✏️ \n"
            if doc.items:
                # The separator belongs to the new item, preserving the old raw bytes.
                previous = doc.items[-1].raw
            else:
                previous = doc.preamble
            gap = "" if previous.endswith(doc.newline * 2) else (
                doc.newline if previous.endswith(doc.newline) else doc.newline * 2)
            item = Item(raw.replace("\n", doc.newline), doc.newline)
            item.prefix = gap
            doc.items.append(item)
            reports["새 항목"].append(item_id)
            continue
        match = BUNDLE.fullmatch(header)
        item_id, status, conclusion = match.groups()
        item = next((entry for entry in doc.items if entry.id == item_id), None)
        if item is None:
            print("오류: 알 수 없는 ID: " + item_id, file=sys.stderr)
            errors = True
            continue
        recs = [line[len("추천:"):].strip() for line in body.splitlines()
                if line.startswith("추천:")]
        answer = "\n".join(line for line in body.splitlines()
                           if not line.startswith("추천:")).strip()
        status = "✅" if conclusion is not None else status or "💬"
        item.update(answer, recs[-1] if recs else None, status, conclusion,
                    remove_recommendation=status == "✅")
        if answer or recs:
            reports["답변"].append(item_id)
        if status == "✅":
            reports["결정"].append(item_id)
        elif status == "⏸":
            reports["보류"].append(item_id)
    doc.refresh()
    doc.write()
    print(" / ".join(label + ": " + ", ".join(dict.fromkeys(ids))
                     for label, ids in reports.items() if ids))
    return 1 if errors else 0


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("pending", "show", "apply", "refresh"))
    parser.add_argument("file")
    parser.add_argument("id", nargs="?")
    args = parser.parse_args()
    if (args.command == "show") != (args.id is not None):
        parser.error("show 명령에만 ID가 필요합니다")
    try:
        doc = Discussion(args.file)
        if args.command == "refresh":
            doc.refresh(ensure_all=True)
            doc.write()
        elif args.command == "pending":
            pending(doc)
        elif args.command == "apply":
            return apply(doc, sys.stdin.read())
        else:
            item = next((item for item in doc.items if item.id == args.id), None)
            if item is None:
                raise ValueError("항목을 찾을 수 없습니다: " + args.id)
            # Write bytes to avoid Windows translating an existing CRLF twice.
            sys.stdout.flush()
            sys.stdout.buffer.write(item.raw.encode("utf-8"))
    except (OSError, UnicodeError, ValueError) as exc:
        print("오류: " + str(exc), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
