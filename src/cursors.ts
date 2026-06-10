// CM6 decorations for other users' carets in the active editor.
// main.ts registers `remoteCursorField` once and dispatches
// `setRemoteCursors` effects whenever collab awareness changes.

import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, WidgetType } from "@codemirror/view";

export interface RemoteCursorSpec {
  clientId: number;
  name: string;
  color: string;
  offset: number;
}

export const setRemoteCursors = StateEffect.define<RemoteCursorSpec[]>();

class CursorWidget extends WidgetType {
  constructor(private name: string, private color: string) {
    super();
  }
  eq(other: CursorWidget): boolean {
    return other.name === this.name && other.color === this.color;
  }
  toDOM(): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "docmost-remote-cursor";
    wrap.style.position = "relative";
    wrap.style.borderLeft = `2px solid ${this.color}`;
    wrap.style.marginLeft = "-1px";
    wrap.style.height = "1.1em";
    wrap.style.display = "inline-block";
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
    return wrap;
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
        deco = Decoration.set(
          e.value
            .filter((c) => c.offset >= 0 && c.offset <= len)
            .sort((a, b) => a.offset - b.offset)
            .map((c) =>
              Decoration.widget({
                widget: new CursorWidget(c.name, c.color),
                side: -1,
              }).range(c.offset),
            ),
          true,
        );
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// Reports the local caret offset so it can be published to awareness.
export function caretNotifier(cb: (offset: number) => void) {
  return EditorView.updateListener.of((u) => {
    if (u.selectionSet || u.docChanged || u.focusChanged) {
      if (u.view.hasFocus) cb(u.state.selection.main.head);
    }
  });
}
