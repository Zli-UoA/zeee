import type { EditorState } from '@codemirror/state';

export type MarkdownInsertion = {
  changes: { from: number; to: number; insert: string };
  selection: { anchor: number };
};

/**
 * Insert at the cursor (selection head) without replacing selected text. An
 * upload can finish after the user moved or selected something else; wiping
 * that selection would silently delete content.
 */
export function markdownInsertion(state: EditorState, value: string): MarkdownInsertion {
  const position = state.selection.main.head;
  return {
    changes: { from: position, to: position, insert: value },
    selection: { anchor: position + value.length },
  };
}
