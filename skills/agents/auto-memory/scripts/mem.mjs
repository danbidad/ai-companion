#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const TYPE_PREFIX = {
  user: "u",
  feedback: "f",
  project: "p",
  reference: "r",
};
const PREFIX_TYPE = {
  u: "user",
  f: "feedback",
  p: "project",
  r: "reference",
};
const VALID_TYPES = new Set(Object.keys(TYPE_PREFIX));
const ID_RE = /^[ufpr][1-9]\d*$/;
const GLOBAL_HUB_DIR = process.env.AUTO_MEMORY_HOME
  ? path.resolve(process.env.AUTO_MEMORY_HOME)
  : path.join(os.homedir(), ".agents", ".memory");
const GLOBAL_PROJECT_NAME = "_global";
const LOCAL_MEM_DIR = ".memory";
const ITEMS_SUBDIR = "items";
const INDEX_FILE = "MEMORY.md";
const MAX_INDEX_LINES = 200;
const MAX_DESC_CHARS = 80;

function printUsage() {
  console.log(`Usage: node mem.mjs <command> [options]

Architecture:
  Origin : <project-root>/.memory/
             ├── MEMORY.md       (index only, compact lines: "<id>: <keywords>")
             └── items/<id>.md   (individual memory files, e.g. u1.md, f1.md, p1.md, r1.md)
  Hub    : ${GLOBAL_HUB_DIR}/<project-name>  (junction links for cross-project lookup)
  Global : ${GLOBAL_HUB_DIR}/_global/        (shared user memories)

ID prefixes:
  u = user, f = feedback, p = project, r = reference

Targeting options (defaults to current directory):
  --root <dir>         Target project root directory (default: cwd)
  --project <name>     Target another project registered in the global hub
  --global             Target shared global memory (${GLOBAL_PROJECT_NAME})

Commands:
  projects             List all projects linked in the global hub
  init     [target]    Create <root>/.memory/{MEMORY.md,items/} and link into hub
  save     (create) --type <user|feedback|project|reference> --desc "<keywords>"
                    [--body "<md>" | --body-file <path> | --stdin] [target]
           (update) --id <id> [--desc "<keywords>"] [--body "<md>" | --body-file <path> | --stdin] [target]
                       Save/update a memory file (auto ID + metadata + MEMORY.md sync + hub link)
  remove   --id <id> [target]   (alias: rm; positional <id> also accepted)
                       Delete items/<id>.md and remove its entry from MEMORY.md
  list     [target | --all]     (alias: ls)
                       Show MEMORY.md index entries (use --all for all linked projects)
  search   <query> [target | --all]
                       Search items/*.md by keyword (use --all across ALL projects)
  doctor   [--fix] [target | --all]
                       Check/repair misplaced/non-standard files, orphans, broken IDs, legacy lines,
                       >200 lines, metadata, and dead hub links
`);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function normalizeId(raw) {
  if (!raw) return "";
  return String(raw).trim().toLowerCase().replace(/\.md$/i, "");
}

function isValidId(id) {
  return ID_RE.test(id);
}

function typeFromId(id) {
  return PREFIX_TYPE[id?.[0]] || null;
}

function sanitizeHubName(raw) {
  return String(raw || "project")
    .trim()
    .replace(/[<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "project";
}

function normalizePath(p) {
  const resolved = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function ensureHubLink(rootDir, localMemDir) {
  fs.mkdirSync(GLOBAL_HUB_DIR, { recursive: true });
  const normTarget = normalizePath(localMemDir);

  for (const entry of fs.readdirSync(GLOBAL_HUB_DIR, { withFileTypes: true })) {
    if (entry.name === GLOBAL_PROJECT_NAME) continue;
    const p = path.join(GLOBAL_HUB_DIR, entry.name);
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        const real = fs.realpathSync(p);
        if (normalizePath(real) === normTarget) {
          return { linked: true, status: "already-linked", hubName: entry.name, linkPath: p };
        }
      }
    } catch {
      // broken link — handled by doctor --fix
    }
  }

  const baseName = sanitizeHubName(path.basename(rootDir));
  const parentName = sanitizeHubName(path.basename(path.dirname(rootDir)));
  const candidates = [baseName, `${parentName}-${baseName}`];
  for (let n = 2; n <= 99; n++) candidates.push(`${baseName}-${n}`);

  let chosenName = null;
  for (const cand of candidates) {
    if (cand === GLOBAL_PROJECT_NAME) continue;
    const p = path.join(GLOBAL_HUB_DIR, cand);
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        if (!fs.existsSync(p)) {
          fs.unlinkSync(p);
          chosenName = cand;
          break;
        }
        continue;
      }
    } catch {
      chosenName = cand;
      break;
    }
  }

  if (!chosenName) {
    return { linked: false, status: "no-available-name" };
  }

  const linkPath = path.join(GLOBAL_HUB_DIR, chosenName);
  try {
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(localMemDir, linkPath, linkType);
    return { linked: true, status: "created", hubName: chosenName, linkPath, target: localMemDir };
  } catch (err) {
    return { linked: false, status: "error", error: String(err) };
  }
}

function getAllHubTargets() {
  if (!fs.existsSync(GLOBAL_HUB_DIR)) return [];
  const targets = [];
  for (const entry of fs.readdirSync(GLOBAL_HUB_DIR, { withFileTypes: true })) {
    const p = path.join(GLOBAL_HUB_DIR, entry.name);
    let isLink = false;
    let alive = true;
    let realPath = p;
    try {
      const st = fs.lstatSync(p);
      isLink = st.isSymbolicLink();
      if (isLink) {
        realPath = fs.realpathSync(p);
      } else if (!st.isDirectory()) {
        continue;
      }
    } catch {
      alive = false;
    }
    const memDir = alive ? realPath : p;
    targets.push({
      name: entry.name,
      hubPath: p,
      memDir,
      itemsDir: path.join(memDir, ITEMS_SUBDIR),
      indexPath: path.join(memDir, INDEX_FILE),
      isLink,
      alive,
      isGlobal: entry.name === GLOBAL_PROJECT_NAME,
    });
  }
  targets.sort((a, b) => (a.isGlobal ? -1 : b.isGlobal ? 1 : a.name.localeCompare(b.name)));
  return targets;
}

function resolveTarget(args, { createIfMissing = false } = {}) {
  if (args.global) {
    const memDir = path.join(GLOBAL_HUB_DIR, GLOBAL_PROJECT_NAME);
    const itemsDir = path.join(memDir, ITEMS_SUBDIR);
    if (createIfMissing) fs.mkdirSync(itemsDir, { recursive: true });
    return {
      name: GLOBAL_PROJECT_NAME,
      memDir,
      itemsDir,
      indexPath: path.join(memDir, INDEX_FILE),
      hubLink: null,
    };
  }

  if (typeof args.project === "string" && args.project.trim()) {
    const q = args.project.trim().toLowerCase();
    const all = getAllHubTargets().filter((t) => t.alive);
    const exact = all.find((t) => t.name.toLowerCase() === q);
    if (exact) {
      return { name: exact.name, memDir: exact.memDir, itemsDir: exact.itemsDir, indexPath: exact.indexPath, hubLink: null };
    }
    const partial = all.filter((t) => t.name.toLowerCase().includes(q));
    if (partial.length === 1) {
      return { name: partial[0].name, memDir: partial[0].memDir, itemsDir: partial[0].itemsDir, indexPath: partial[0].indexPath, hubLink: null };
    }
    if (partial.length > 1) {
      console.error(`Error: ambiguous --project '${args.project}'. Matches: ${partial.map((t) => t.name).join(", ")}`);
      process.exit(1);
    }
    console.error(`Error: project '${args.project}' not found in ${GLOBAL_HUB_DIR}. Run 'mem.mjs projects' to list.`);
    process.exit(1);
  }

  const rootDir = path.resolve(args.root || process.cwd());
  const memDir = path.join(rootDir, LOCAL_MEM_DIR);
  const itemsDir = path.join(memDir, ITEMS_SUBDIR);
  let hubLink = null;
  if (createIfMissing) {
    fs.mkdirSync(itemsDir, { recursive: true });
    hubLink = ensureHubLink(rootDir, memDir);
  }
  return {
    name: path.basename(rootDir),
    rootDir,
    memDir,
    itemsDir,
    indexPath: path.join(memDir, INDEX_FILE),
    hubLink,
  };
}

function listItemFiles(itemsDir) {
  if (!fs.existsSync(itemsDir)) return [];
  return fs
    .readdirSync(itemsDir)
    .filter((f) => f.endsWith(".md"))
    .sort((a, b) => compareIds(a.replace(/\.md$/i, ""), b.replace(/\.md$/i, "")));
}

function compareIds(a, b) {
  const order = { u: 0, f: 1, p: 2, r: 3 };
  const va = isValidId(a);
  const vb = isValidId(b);
  if (va && vb) {
    if (a[0] !== b[0]) return order[a[0]] - order[b[0]];
    return Number(a.slice(1)) - Number(b.slice(1));
  }
  if (va !== vb) return va ? -1 : 1;
  return a.localeCompare(b);
}

function allocateNextId(type, itemsDir, indexPath) {
  const prefix = TYPE_PREFIX[type];
  let maxNum = 0;
  const check = (id) => {
    if (isValidId(id) && id[0] === prefix) {
      const n = Number(id.slice(1));
      if (n > maxNum) maxNum = n;
    }
  };
  for (const f of listItemFiles(itemsDir)) {
    check(normalizeId(f));
  }
  if (fs.existsSync(indexPath)) {
    const { entries } = parseIndexEntries(fs.readFileSync(indexPath, "utf8"));
    for (const e of entries) check(e.id);
  }
  return `${prefix}${maxNum + 1}`;
}

function parseFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { hasFrontmatter: false, meta: {}, body: text };
  const rawYaml = match[1];
  const body = match[2];
  const meta = { metadata: {} };
  let inMetadata = false;
  for (const line of rawYaml.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (/^metadata:\s*$/.test(line)) {
      inMetadata = true;
      continue;
    }
    if (inMetadata && /^\s{2,}/.test(line)) {
      const m = line.trim().match(/^([A-Za-z0-9_]+):\s*(.*)$/);
      if (m) meta.metadata[m[1]] = unquote(m[2]);
      continue;
    }
    inMetadata = false;
    const m = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (m) meta[m[1]] = unquote(m[2]);
  }
  return { hasFrontmatter: true, meta, body };
}

function unquote(val) {
  const s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return s;
}

function yamlEscape(val) {
  const s = String(val ?? "").replace(/\r?\n/g, " ").trim();
  if (/[:#[\]{}&*!|>'"%@`]/.test(s) || /^\s|\s$/.test(s)) {
    return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return s;
}

function formatMemoryFile({ name, description, type, created, modified, body }) {
  const cleanBody = body.replace(/^\r?\n+/, "").replace(/\s+$/, "");
  return [
    "---",
    `name: ${yamlEscape(name)}`,
    `description: ${yamlEscape(description)}`,
    "metadata:",
    "  node_type: memory",
    `  type: ${type}`,
    `  created: ${created}`,
    `  modified: ${modified}`,
    "---",
    "",
    cleanBody,
    "",
  ].join("\n");
}

function parseIndexEntries(indexText) {
  const lines = indexText.split(/\r?\n/);
  const entries = [];
  const legacyEntries = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const m = line.match(/^\s*([ufpr][1-9]\d*)(?:\.md)?\s*:\s*(.*)$/i);
    if (m) {
      entries.push({ lineIndex: i, id: m[1].toLowerCase(), hook: m[2].trim(), raw: line });
      continue;
    }
    const leg = line.match(/^\s*-\s+\[([^\]]+)\]\(([^)]+)\)\s*(?:—|--|-|:)?\s*(.*)$/);
    if (leg) {
      legacyEntries.push({
        lineIndex: i,
        title: leg[1].trim(),
        file: path.basename(leg[2].trim()),
        hook: leg[3].trim(),
        raw: line,
      });
    }
  }
  return { lines, entries, legacyEntries };
}

function buildIndexLine(id, desc) {
  let cleanDesc = String(desc || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleanDesc.length > MAX_DESC_CHARS) {
    cleanDesc = `${cleanDesc.slice(0, MAX_DESC_CHARS - 1).trimEnd()}…`;
  }
  return `${id}: ${cleanDesc}`;
}

function writeIndexEntries(indexPath, mapEntries) {
  const sorted = [...mapEntries.entries()].sort((a, b) => compareIds(a[0], b[0]));
  const outLines = sorted.map(([id, desc]) => buildIndexLine(id, desc));
  const outText = outLines.length > 0 ? outLines.join("\n") + "\n" : "";
  fs.writeFileSync(indexPath, outText, "utf8");
  return { lineCount: outLines.length, overLimit: outLines.length > MAX_INDEX_LINES, lines: outLines };
}

function upsertIndex(indexPath, id, desc) {
  const text = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, "utf8") : "";
  const { entries } = parseIndexEntries(text);
  const map = new Map(entries.map((e) => [e.id, e.hook]));
  map.set(id, desc);
  const res = writeIndexEntries(indexPath, map);
  return { ...res, line: buildIndexLine(id, desc) };
}

function removeFromIndex(indexPath, id) {
  if (!fs.existsSync(indexPath)) return false;
  const text = fs.readFileSync(indexPath, "utf8");
  const { entries } = parseIndexEntries(text);
  const map = new Map(entries.map((e) => [e.id, e.hook]));
  if (!map.delete(id)) return false;
  writeIndexEntries(indexPath, map);
  return true;
}

function readStdinSync() {
  if (process.stdin.isTTY) return "";
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function inferType(meta, filename) {
  const mt = String(meta?.metadata?.type || "").toLowerCase();
  if (VALID_TYPES.has(mt)) return mt;
  const lower = filename.toLowerCase();
  for (const tp of VALID_TYPES) {
    if (lower.startsWith(`${tp}_`) || lower.startsWith(`${tp}-`)) return tp;
  }
  const stem = normalizeId(filename);
  if (isValidId(stem)) return typeFromId(stem);
  return "project";
}

function cmdProjects() {
  const targets = getAllHubTargets();
  const projects = targets.map((t) => {
    const files = t.alive ? listItemFiles(t.itemsDir) : [];
    return {
      name: t.name,
      alive: t.alive,
      isGlobal: t.isGlobal,
      memoryCount: files.length,
      target: t.memDir,
      hubPath: t.hubPath,
    };
  });
  console.log(JSON.stringify({ hubDir: GLOBAL_HUB_DIR, count: projects.length, projects }, null, 2));
}

function cmdInit(args) {
  const t = resolveTarget(args, { createIfMissing: true });
  if (!fs.existsSync(t.indexPath)) {
    fs.writeFileSync(t.indexPath, "", "utf8");
  }
  console.log(
    JSON.stringify(
      { ok: true, name: t.name, memDir: t.memDir, itemsDir: t.itemsDir, indexPath: t.indexPath, hubLink: t.hubLink },
      null,
      2
    )
  );
}

function cmdSave(args) {
  const requestedId = normalizeId(args.id);
  const hasId = Boolean(requestedId);
  if (hasId && !isValidId(requestedId)) {
    console.error(`Error: --id must match [u|f|p|r]<number> (e.g. p1, f2). Got '${args.id}'.`);
    process.exit(1);
  }

  let bodyArg = null;
  if (typeof args.body === "string") {
    bodyArg = args.body.replace(/\\n/g, "\n");
  } else if (typeof args["body-file"] === "string") {
    bodyArg = fs.readFileSync(path.resolve(args["body-file"]), "utf8");
  } else if (args.stdin) {
    bodyArg = readStdinSync();
  }

  const descArg = typeof args.desc === "string" ? args.desc.trim() : null;
  const typeArg = typeof args.type === "string" ? args.type.trim().toLowerCase() : null;
  if (typeArg && !VALID_TYPES.has(typeArg)) {
    console.error(`Error: --type must be one of: ${[...VALID_TYPES].join(", ")}`);
    process.exit(1);
  }

  const t = resolveTarget(args, { createIfMissing: true });
  const now = new Date().toISOString();

  let id;
  let type;
  let desc;
  let body;
  let created = now;
  let existed = false;

  if (hasId) {
    id = requestedId;
    const filePath = path.join(t.itemsDir, `${id}.md`);
    if (fs.existsSync(filePath)) {
      existed = true;
      const prev = parseFrontmatter(fs.readFileSync(filePath, "utf8"));
      type = typeFromId(id) || prev.meta?.metadata?.type || typeArg;
      desc = descArg !== null && descArg !== "" ? descArg : String(prev.meta?.description || "").trim();
      body = bodyArg !== null && bodyArg.trim() !== "" ? bodyArg : prev.body;
      if (prev.meta?.metadata?.created) created = prev.meta.metadata.created;
      if ((descArg === null || descArg === "") && (bodyArg === null || bodyArg.trim() === "")) {
        console.error("Error: when updating with --id, provide --desc and/or --body (or --body-file / stdin).");
        process.exit(1);
      }
    } else {
      type = typeFromId(id);
      if (typeArg && typeArg !== type) {
        console.error(`Error: --id '${id}' implies type '${type}', which conflicts with --type '${typeArg}'.`);
        process.exit(1);
      }
      desc = descArg || "";
      body = bodyArg || "";
    }
  } else {
    if (!typeArg) {
      console.error(`Error: --type is required for new memories (${[...VALID_TYPES].join(", ")}).`);
      process.exit(1);
    }
    type = typeArg;
    id = allocateNextId(type, t.itemsDir, t.indexPath);
    desc = descArg || "";
    body = bodyArg || "";
  }

  if (!desc) {
    console.error("Error: --desc is required (concise trigger keywords, <=80 chars).");
    process.exit(1);
  }
  if (!body || !body.trim()) {
    console.error("Error: memory body is required via --body, --body-file, or --stdin.");
    process.exit(1);
  }

  const filename = `${id}.md`;
  const filePath = path.join(t.itemsDir, filename);
  const content = formatMemoryFile({
    name: id,
    description: desc,
    type,
    created,
    modified: now,
    body,
  });
  fs.writeFileSync(filePath, content, "utf8");

  const idxResult = upsertIndex(t.indexPath, id, desc);
  console.log(
    JSON.stringify(
      {
        ok: true,
        project: t.name,
        action: existed ? "updated" : "created",
        id,
        file: `${ITEMS_SUBDIR}/${filename}`,
        path: filePath,
        indexLine: idxResult.line,
        indexLineCount: idxResult.lineCount,
        hubLink: t.hubLink,
        warning: idxResult.overLimit
          ? `MEMORY.md has ${idxResult.lineCount} lines (limit: ${MAX_INDEX_LINES}). Consider consolidating old entries.`
          : null,
      },
      null,
      2
    )
  );
}

function cmdRemove(args) {
  const t = resolveTarget(args, { createIfMissing: false });
  if (!fs.existsSync(t.memDir)) {
    console.error(`Error: ${t.memDir} does not exist.`);
    process.exit(1);
  }
  const rawId = args.id || (typeof args.file === "string" ? path.basename(args.file) : null) || args._[1];
  const id = normalizeId(rawId);
  if (!isValidId(id)) {
    console.error("Error: specify a valid --id <u|f|p|r><n> (e.g. --id p1).");
    process.exit(1);
  }
  const filePath = path.join(t.itemsDir, `${id}.md`);
  let fileDeleted = false;
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
    fileDeleted = true;
  }
  const indexRemoved = removeFromIndex(t.indexPath, id);
  if (!fileDeleted && !indexRemoved) {
    console.error(`Error: '${id}' not found in ${t.itemsDir} or ${INDEX_FILE}.`);
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, project: t.name, id, fileDeleted, indexRemoved }, null, 2));
}

function listOneTarget(t) {
  if (!fs.existsSync(t.memDir)) {
    return { project: t.name, exists: false, memDir: t.memDir, entries: [], files: [] };
  }
  const indexText = fs.existsSync(t.indexPath) ? fs.readFileSync(t.indexPath, "utf8") : "";
  const { lines, entries } = parseIndexEntries(indexText);
  const nonEmptyLines = lines.filter((l) => l.trim() !== "").length;
  const files = listItemFiles(t.itemsDir);
  return {
    project: t.name,
    exists: true,
    memDir: t.memDir,
    itemsDir: t.itemsDir,
    indexLineCount: nonEmptyLines,
    maxIndexLines: MAX_INDEX_LINES,
    entries: entries.map(({ id, hook }) => ({ id, file: `${ITEMS_SUBDIR}/${id}.md`, hook })),
    files,
  };
}

function cmdList(args) {
  if (args.all) {
    const results = getAllHubTargets().filter((t) => t.alive).map(listOneTarget);
    console.log(JSON.stringify({ hubDir: GLOBAL_HUB_DIR, projects: results }, null, 2));
    return;
  }
  const t = resolveTarget(args, { createIfMissing: false });
  console.log(JSON.stringify(listOneTarget(t), null, 2));
}

function searchTarget(t, terms) {
  if (!fs.existsSync(t.itemsDir)) return [];
  const indexText = fs.existsSync(t.indexPath) ? fs.readFileSync(t.indexPath, "utf8") : "";
  const indexedSet = new Set(parseIndexEntries(indexText).entries.map((e) => e.id));
  const files = listItemFiles(t.itemsDir);
  const matches = [];

  for (const file of files) {
    const id = normalizeId(file);
    const filePath = path.join(t.itemsDir, file);
    const raw = fs.readFileSync(filePath, "utf8");
    const lower = raw.toLowerCase();
    const matchedTerms = terms.filter((term) => lower.includes(term) || id.includes(term));
    if (matchedTerms.length === 0) continue;

    const parsed = parseFrontmatter(raw);
    const snippetLines = raw
      .split(/\r?\n/)
      .filter((l) => terms.some((term) => l.toLowerCase().includes(term)))
      .slice(0, 3);

    matches.push({
      project: t.name,
      id,
      file: `${ITEMS_SUBDIR}/${file}`,
      path: filePath,
      indexed: indexedSet.has(id),
      score: matchedTerms.length / terms.length,
      type: parsed.meta?.metadata?.type || typeFromId(id),
      description: parsed.meta?.description || null,
      modified: parsed.meta?.metadata?.modified || null,
      snippets: snippetLines,
    });
  }
  return matches;
}

function cmdSearch(args) {
  const query = args._.slice(1).join(" ").trim();
  if (!query) {
    console.error("Error: search query is required.");
    process.exit(1);
  }
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const targets = args.all
    ? getAllHubTargets().filter((t) => t.alive)
    : [resolveTarget(args, { createIfMissing: false })];
  const matches = targets.flatMap((t) => searchTarget(t, terms));
  matches.sort((a, b) => b.score - a.score);
  console.log(JSON.stringify({ query, scope: args.all ? "all" : targets[0].name, count: matches.length, matches }, null, 2));
}

function doctorOneTarget(t, fix) {
  if (!fs.existsSync(t.memDir)) {
    return { project: t.name, ok: true, exists: false, issueCount: 0, issues: [], fixed: [] };
  }
  const issues = [];
  const fixed = [];

  if (!fs.existsSync(t.itemsDir)) {
    issues.push({ kind: "missing_items_dir" });
    if (fix) {
      fs.mkdirSync(t.itemsDir, { recursive: true });
      fixed.push({ kind: "created_items_dir" });
    }
  }

  // 1. Misplaced .md files in .memory/ root (excluding MEMORY.md)
  const rootMdFiles = fs
    .readdirSync(t.memDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".md") && d.name !== INDEX_FILE)
    .map((d) => d.name)
    .sort();

  const indexTextBefore = fs.existsSync(t.indexPath) ? fs.readFileSync(t.indexPath, "utf8") : "";
  const parsedBefore = parseIndexEntries(indexTextBefore);
  const legacyDescByFile = new Map(parsedBefore.legacyEntries.map((e) => [e.file, e.hook]));

  for (const file of rootMdFiles) {
    issues.push({ kind: "misplaced_root_file", file });
    if (fix) {
      fs.mkdirSync(t.itemsDir, { recursive: true });
      const srcPath = path.join(t.memDir, file);
      const raw = fs.readFileSync(srcPath, "utf8");
      const parsed = parseFrontmatter(raw);
      const stem = normalizeId(file);
      const type = inferType(parsed.meta, file);
      const newId =
        isValidId(stem) && !fs.existsSync(path.join(t.itemsDir, `${stem}.md`))
          ? stem
          : allocateNextId(type, t.itemsDir, t.indexPath);
      const desc =
        String(parsed.meta?.description || "").trim() ||
        legacyDescByFile.get(file) ||
        file.replace(/\.md$/i, "");
      const now = new Date().toISOString();
      const updated = formatMemoryFile({
        name: newId,
        description: desc,
        type,
        created: parsed.meta?.metadata?.created || now,
        modified: parsed.meta?.metadata?.modified || now,
        body: parsed.hasFrontmatter ? parsed.body : raw,
      });
      fs.writeFileSync(path.join(t.itemsDir, `${newId}.md`), updated, "utf8");
      fs.unlinkSync(srcPath);
      upsertIndex(t.indexPath, newId, desc);
      fixed.push({ kind: "moved_and_renamed", from: file, to: `${ITEMS_SUBDIR}/${newId}.md`, id: newId });
    }
  }

  // 2. Non-standard filenames inside items/
  for (const file of listItemFiles(t.itemsDir)) {
    const stem = normalizeId(file);
    if (!isValidId(stem)) {
      issues.push({ kind: "non_standard_filename", file: `${ITEMS_SUBDIR}/${file}` });
      if (fix) {
        const srcPath = path.join(t.itemsDir, file);
        const raw = fs.readFileSync(srcPath, "utf8");
        const parsed = parseFrontmatter(raw);
        const type = inferType(parsed.meta, file);
        const newId = allocateNextId(type, t.itemsDir, t.indexPath);
        const desc = String(parsed.meta?.description || "").trim() || file.replace(/\.md$/i, "");
        const now = new Date().toISOString();
        const updated = formatMemoryFile({
          name: newId,
          description: desc,
          type,
          created: parsed.meta?.metadata?.created || now,
          modified: parsed.meta?.metadata?.modified || now,
          body: parsed.hasFrontmatter ? parsed.body : raw,
        });
        fs.writeFileSync(path.join(t.itemsDir, `${newId}.md`), updated, "utf8");
        fs.unlinkSync(srcPath);
        upsertIndex(t.indexPath, newId, desc);
        fixed.push({ kind: "renamed_item", from: `${ITEMS_SUBDIR}/${file}`, to: `${ITEMS_SUBDIR}/${newId}.md`, id: newId });
      }
    }
  }

  // 3. Re-read items and index
  const files = listItemFiles(t.itemsDir);
  const idSet = new Set(files.map((f) => normalizeId(f)).filter(isValidId));
  const indexText = fs.existsSync(t.indexPath) ? fs.readFileSync(t.indexPath, "utf8") : "";
  const { lines, entries, legacyEntries } = parseIndexEntries(indexText);
  const indexedSet = new Set(entries.map((e) => e.id));

  if (legacyEntries.length > 0) {
    issues.push({ kind: "legacy_index_lines", count: legacyEntries.length });
    if (fix) {
      const map = new Map(entries.map((e) => [e.id, e.hook]));
      writeIndexEntries(t.indexPath, map);
      fixed.push({ kind: "rewrote_index_compact", removedLegacy: legacyEntries.length });
    }
  }

  const nonEmptyLines = lines.filter((l) => l.trim() !== "").length;
  if (nonEmptyLines > MAX_INDEX_LINES) {
    issues.push({ kind: "index_over_limit", lineCount: nonEmptyLines, limit: MAX_INDEX_LINES });
  }

  for (const id of idSet) {
    if (!indexedSet.has(id)) {
      issues.push({ kind: "orphan_file", id, file: `${ITEMS_SUBDIR}/${id}.md` });
      if (fix) {
        const parsed = parseFrontmatter(fs.readFileSync(path.join(t.itemsDir, `${id}.md`), "utf8"));
        const desc = String(parsed.meta?.description || "").trim() || id;
        upsertIndex(t.indexPath, id, desc);
        fixed.push({ kind: "indexed_orphan", id });
      }
    }
  }

  for (const entry of entries) {
    if (!idSet.has(entry.id)) {
      issues.push({ kind: "broken_id", id: entry.id, line: entry.raw });
      if (fix) {
        removeFromIndex(t.indexPath, entry.id);
        fixed.push({ kind: "removed_broken_id", id: entry.id });
      }
    } else if (/\.md\s*:/i.test(entry.raw)) {
      issues.push({ kind: "index_has_md_extension", id: entry.id, line: entry.raw });
      if (fix) {
        upsertIndex(t.indexPath, entry.id, entry.hook);
        fixed.push({ kind: "stripped_md_extension", id: entry.id });
      }
    }
  }

  // 4. Metadata checks
  for (const file of listItemFiles(t.itemsDir)) {
    const id = normalizeId(file);
    if (!isValidId(id)) continue;
    const filePath = path.join(t.itemsDir, file);
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = parseFrontmatter(raw);
    const meta = parsed.meta?.metadata || {};
    const expectedType = typeFromId(id);
    const missing = [];
    if (!parsed.hasFrontmatter) missing.push("frontmatter");
    if (parsed.meta?.name !== id) missing.push("name");
    if (meta.node_type !== "memory") missing.push("metadata.node_type");
    if (meta.type !== expectedType) missing.push("metadata.type");
    if (!meta.modified) missing.push("metadata.modified");

    if (missing.length > 0) {
      issues.push({ kind: "invalid_metadata", id, missing });
      if (fix) {
        const now = new Date().toISOString();
        const repaired = formatMemoryFile({
          name: id,
          description: parsed.meta?.description || id,
          type: expectedType,
          created: meta.created || now,
          modified: meta.modified || now,
          body: parsed.hasFrontmatter ? parsed.body : raw,
        });
        fs.writeFileSync(filePath, repaired, "utf8");
        fixed.push({ kind: "repaired_metadata", id });
      }
    }
  }

  return {
    project: t.name,
    ok: issues.length === 0 || (fix && issues.every((i) => i.kind !== "index_over_limit")),
    issueCount: issues.length,
    issues,
    fixed,
  };
}

function cmdDoctor(args) {
  const fix = Boolean(args.fix);
  if (args.all) {
    const all = getAllHubTargets();
    const deadLinks = [];
    const aliveTargets = [];
    for (const t of all) {
      if (!t.alive && t.isLink) {
        deadLinks.push({ name: t.name, hubPath: t.hubPath, removed: false });
        if (fix) {
          fs.unlinkSync(t.hubPath);
          deadLinks[deadLinks.length - 1].removed = true;
        }
      } else {
        aliveTargets.push(t);
      }
    }
    const results = aliveTargets.map((t) => doctorOneTarget(t, fix));
    const ok = (deadLinks.length === 0 || fix) && results.every((r) => r.ok);
    console.log(JSON.stringify({ ok, deadHubLinks: deadLinks, projects: results }, null, 2));
    return;
  }
  const t = resolveTarget(args, { createIfMissing: false });
  console.log(JSON.stringify(doctorOneTarget(t, fix), null, 2));
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];

switch (cmd) {
  case "projects":
    cmdProjects();
    break;
  case "init":
    cmdInit(args);
    break;
  case "save":
    cmdSave(args);
    break;
  case "remove":
  case "rm":
    cmdRemove(args);
    break;
  case "list":
  case "ls":
    cmdList(args);
    break;
  case "search":
    cmdSearch(args);
    break;
  case "doctor":
    cmdDoctor(args);
    break;
  default:
    printUsage();
    process.exit(cmd ? 1 : 0);
}
