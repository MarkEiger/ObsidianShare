// `[[` / `![[` link suggestions by Docmost page title.
//
// In idAsFilename mode synced notes are named {pageId}.md, so Obsidian's
// own link suggester lists UUIDs. This suggester takes over for `[[`: it
// offers every synced page by its title (with its parent pages as a hint),
// plus every other vault file by name, and inserts `[[Title]]` (resolved
// through the note's alias). `[[x#heading` / `[[x|alias` / `[[x^block` are
// left to Obsidian's suggester.
import {
  App,
  Editor,
  EditorPosition,
  EditorSuggest,
  EditorSuggestContext,
  EditorSuggestTriggerInfo,
  TFile,
  prepareFuzzySearch,
} from "obsidian";

export interface LinkTarget {
  file: TFile;
  title: string; // what the user sees and what is inserted
  hint: string; // where it lives
  synced: boolean;
}

export class TitleLinkSuggest extends EditorSuggest<LinkTarget> {
  constructor(
    app: App,
    private targets: (sourcePath: string) => LinkTarget[] | null,
  ) {
    super(app);
    this.limit = 50;
  }

  onTrigger(cursor: EditorPosition, editor: Editor, file: TFile | null): EditorSuggestTriggerInfo | null {
    const line = editor.getLine(cursor.line).slice(0, cursor.ch);
    const open = line.lastIndexOf("[[");
    if (open < 0) return null;
    const query = line.slice(open + 2);
    if (query.includes("]]") || /[|#^]/.test(query)) return null;
    // only when there is something of ours to offer
    if (!this.targets(file?.path ?? "")) return null;
    return { start: { line: cursor.line, ch: open + 2 }, end: cursor, query };
  }

  getSuggestions(ctx: EditorSuggestContext): LinkTarget[] {
    const all = this.targets(ctx.file?.path ?? "") ?? [];
    const q = ctx.query.trim();
    if (!q) return all.filter((t) => t.file.path !== ctx.file?.path).slice(0, this.limit);
    const fuzzy = prepareFuzzySearch(q);
    const scored: Array<{ t: LinkTarget; s: number }> = [];
    for (const t of all) {
      const m = fuzzy(t.title);
      if (m) scored.push({ t, s: m.score + (t.synced ? 0.01 : 0) });
    }
    scored.sort((a, b) => b.s - a.s);
    return scored.slice(0, this.limit).map((x) => x.t);
  }

  renderSuggestion(t: LinkTarget, el: HTMLElement): void {
    el.addClass("mod-complex");
    const content = el.createDiv({ cls: "suggestion-content" });
    content.createDiv({ cls: "suggestion-title", text: t.title });
    if (t.hint) content.createDiv({ cls: "suggestion-note", text: t.hint });
  }

  selectSuggestion(t: LinkTarget): void {
    const ctx = this.context;
    if (!ctx) return;
    const { editor, start } = ctx;
    // the list can be a keystroke behind the text: replace up to where the
    // caret is NOW, not where it was when the list was last updated
    const cur = editor.getCursor();
    let end = cur.line === start.line && cur.ch >= start.ch ? cur : ctx.end;
    const lineText = editor.getLine(end.line);
    // a word still running on after the caret (`[[Chi|ld]]`) is the query too
    const rest = lineText.slice(end.ch).match(/^[^\]\[|#^]*(?=\]\])/);
    if (rest) end = { line: end.line, ch: end.ch + rest[0].length };
    // Obsidian auto-closes `[[` with `]]`: reuse it instead of doubling it
    const closed = lineText.slice(end.ch, end.ch + 2) === "]]";
    editor.replaceRange(t.title + (closed ? "" : "]]"), start, end);
    const ch = start.ch + t.title.length + 2;
    editor.setCursor({ line: start.line, ch });
    this.close();
  }
}
