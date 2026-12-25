// YAML frontmatter handling for the "canonical body" invariant.
//
// Files on disk are <pageId>.md, and we add an Obsidian `aliases:` block so
// a user can link a page by its title ([[My Page]]) and have it resolve to
// the uuid file. The server never sees the frontmatter: it is stripped on
// the way out and re-attached on the way in. Everything the plugin hashes,
// bases, merges and converts is the BODY ONLY, so adding or refreshing an
// alias never looks like a content change and never churns a merge.

// Matches a leading YAML frontmatter block the same way Obsidian does: a
// "---" line at the very start, up to the next "---" line. A lone "---"
// (a horizontal rule) with no closing fence is NOT frontmatter.
const FM_RE = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export interface FmSplit {
  fm: string; // the frontmatter block including the fences and trailing newline ("" if none)
  body: string; // everything after it
  fmLen: number; // fm.length — the offset where the body starts in the raw string
}

// A body that starts with a horizontal rule ("---\n\nIntro\n\n---\n...", e.g.
// an untitled page) also matches FM_RE. Only a block that reads as YAML is
// frontmatter: every non-blank line is a `key:` line, a `- item`, an
// indented continuation or a comment, and at least one key is present.
const YAML_KEY_RE = /^(?:"[^"\n]*"|'[^'\n]*'|[^\s#:"'\-[\]{},|>][^:\n]*?)[ \t]*:(?:[ \t]|$)/;

function looksLikeYaml(inner: string): boolean {
  let keys = 0;
  for (const line of inner.split(/\r?\n/)) {
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    if (YAML_KEY_RE.test(line)) keys++;
    else if (!/^\s*-(?:\s|$)/.test(line) && !/^\s+\S/.test(line)) return false;
  }
  return keys > 0;
}

export function splitFrontmatter(raw: string): FmSplit {
  const m = FM_RE.exec(raw);
  if (!m || !looksLikeYaml(m[1])) return { fm: "", body: raw, fmLen: 0 };
  return { fm: m[0], body: raw.slice(m[0].length), fmLen: m[0].length };
}

export function bodyOf(raw: string): string {
  return splitFrontmatter(raw).body;
}

function escapeYaml(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

// Remove any existing top-level `aliases:` key (inline form `aliases: [..]`
// or a block list that follows on indented `- ` lines), keeping every other
// line of the frontmatter body verbatim.
function stripAliases(fmBody: string): string {
  const lines = fmBody.split(/\r?\n/);
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (skipping) {
      // block list items are indented, or a blank line; stop at the next key
      if (/^\s*-\s/.test(line) || /^\s*$/.test(line)) continue;
      skipping = false;
    }
    if (/^aliases\s*:/.test(line)) {
      // inline list on the same line → drop just this line; block list → also
      // drop the following indented items
      skipping = !/^aliases\s*:\s*\[.*\]\s*$/.test(line) && !/^aliases\s*:\s*\S/.test(line);
      continue;
    }
    out.push(line);
  }
  return out.join("\n").replace(/^\n+|\n+$/g, "");
}

// Produce a frontmatter block for `title`, preserving any non-alias keys in
// `existingFm`. Returns "" when there is no title and no other frontmatter.
export function aliasFrontmatter(existingFm: string, title: string | undefined): string {
  const clean = (title ?? "").trim();
  const inner = splitFrontmatter(existingFm).fm ? existingFm : existingFm ? `---\n${existingFm}\n---\n` : "";
  const body = inner ? inner.replace(FM_RE, "$1") : "";
  const kept = stripAliases(body);
  const parts: string[] = [];
  if (clean) parts.push(`aliases:\n  - ${escapeYaml(clean)}`);
  if (kept) parts.push(kept);
  if (!parts.length) return "";
  return `---\n${parts.join("\n")}\n---\n`;
}

// raw file text with its alias refreshed for `title`, body preserved.
export function withAlias(raw: string, title: string | undefined): string {
  const { fm, body } = splitFrontmatter(raw);
  return aliasFrontmatter(fm, title) + body;
}

// Compose file text from a body (no frontmatter) and a title, optionally
// preserving non-alias keys from a prior raw file.
export function fileWithAlias(body: string, title: string | undefined, priorRaw = ""): string {
  const fm = splitFrontmatter(priorRaw).fm;
  return aliasFrontmatter(fm, title) + body;
}
