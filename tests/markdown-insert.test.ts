import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vite-plus/test';
import { markdownInsertion } from '../src/markdown/insert';

function insert(
  doc: string,
  selection: { anchor: number; head: number },
  value: string,
): { doc: string; head: number } {
  const state = EditorState.create({ doc, selection });
  const transaction = state.update(markdownInsertion(state, value));
  return {
    doc: transaction.state.doc.toString(),
    head: transaction.state.selection.main.head,
  };
}

describe('markdownInsertion', () => {
  it('inserts at the selection head without replacing the selected text', () => {
    const forward = insert('abcdef', { anchor: 2, head: 5 }, 'X');
    expect(forward).toEqual({ doc: 'abcdeXf', head: 6 });

    const backward = insert('abcdef', { anchor: 5, head: 2 }, 'X');
    expect(backward).toEqual({ doc: 'abXcdef', head: 3 });
  });

  it('appends at the end cursor and leaves existing links untouched', () => {
    const doc = 'a ![old](/api/attachments/1)';
    const value = ' [new](u)';
    const result = insert(doc, { anchor: doc.length, head: doc.length }, value);
    expect(result.doc).toBe(`${doc}${value}`);
    expect(result.head).toBe(doc.length + value.length);
  });
});
