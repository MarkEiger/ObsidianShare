// CM6 decorations for other users' carets in the active editor.
// main.ts registers `remoteCursorField` once and dispatches
// `setRemoteCursors` effects whenever collab awareness changes.

import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, WidgetType } from "@codemirror/view";

export interface RemoteCursorSpec {
  clientId: number;
  name: string;
  color: string;
  anchor: number;
  head: number;
  /** the caret is at a line drawn as a block (a whole-line embed): draw it above / below that block */
  block?: "before" | "after";
  /** draw after whatever ends at the caret (a widget replacing `<br>` / `]]`) */
  after?: boolean;
}

// "#1098ad" → "#1098ad40" (25% alpha) for the selection wash; anything
// non-hex falls back to a neutral translucent highlight.
function selectionColor(color: string): string {
  return /^#[0-9a-f]{6}$/i.test(color) ? color + "40" : "rgba(128,128,128,0.25)";
}

export const setRemoteCursors = StateEffect.define<RemoteCursorSpec[]>();

class CursorWidget extends WidgetType {
  constructor(private name: string, private color: string, private block?: "before" | "after") {
    super();
  }
  eq(other: CursorWidget): boolean {
    return other.name === this.name && other.color === this.color && other.block === this.block;
  }
  toDOM(): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "docmost-remote-cursor";
    wrap.style.position = "relative";
    wrap.style.borderLeft = `2px solid ${this.color}`;
    wrap.style.marginLeft = "-1px";
    wrap.style.height = "1.1em";
    wrap.style.display = "inline-block";
    if (this.block) {
      // a zero-height row above / below an embed, the caret overlapping
      // its top-left / bottom-left corner (no layout shift)
      const row = document.createElement("div");
      row.className = "docmost-remote-cursor-row";
      row.style.height = "0";
      row.style.position = "relative";
      row.style.overflow = "visible";
      wrap.style.position = "absolute";
      wrap.style.left = "0";
      wrap.style.top = this.block === "before" ? "0" : "-1.1em";
      row.appendChild(wrap);
      this.fillLabel(wrap);
      return row;
    }
    this.fillLabel(wrap);
    return wrap;
  }
  private fillLabel(wrap: HTMLElement): void {
    const label = document.createElement("span");
    label.textContent = this.name;
    label.style.position = "absolute";
    label.style.top = "-1.25em";
    label.style.left = "-2px";
    label.style.backgroundColor = this.color;
    label.style.color = "#fff";
    label.style.fontSize = "0.65em";
    label.style.padding = "0 4px";
    label.style.borderRadius = "3px";
    label.style.whiteSpace = "nowrap";
    label.style.pointerEvents = "none";
    label.style.userSelect = "none";
    wrap.appendChild(label);
  }
  ignoreEvent(): boolean {
    return true;
  }
}

export const remoteCursorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setRemoteCursors)) {
        const len = tr.newDoc.length;
        const clamp = (n: number) => Math.max(0, Math.min(len, n));
        const ranges = [];
        for (const c of e.value) {
          const from = clamp(Math.min(c.anchor, c.head));
          const to = clamp(Math.max(c.anchor, c.head));
          if (to > from) {
            ranges.push(
              Decoration.mark({
                attributes: { style: `background-color: ${selectionColor(c.color)};` },
                class: "docmost-remote-selection",
              }).range(from, to),
            );
          }
          if (c.block) {
            const line = tr.newDoc.lineAt(clamp(c.head));
            ranges.push(
              Decoration.widget({
                widget: new CursorWidget(c.name, c.color, c.block),
                block: true,
                side: c.block === "before" ? -1 : 1,
              }).range(c.block === "before" ? line.from : line.to),
            );
            continue;
          }
          ranges.push(
            Decoration.widget({
              widget: new CursorWidget(c.name, c.color),
              side: c.after ? 1 : -1,
            }).range(clamp(c.head)),
          );
        }
        deco = Decoration.set(ranges, true);
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// Reports the local caret/selection so it can be published to awareness.
export function caretNotifier(cb: (anchor: number, head: number) => void) {
  return EditorView.updateListener.of((u) => {
    if (u.selectionSet || u.docChanged || u.focusChanged) {
      if (u.view.hasFocus) {
        const sel = u.state.selection.main;
        cb(sel.anchor, sel.head);
      }
    }
  });
}
