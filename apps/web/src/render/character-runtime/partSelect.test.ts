import { describe, expect, it } from 'vitest';
import { CharacterRuntimeError } from './errors';
import { selectParts, selectionKey } from './partSelect';

const ALL = ['body', 'top', 'cap', 'hair'] as const;

describe('selectParts', () => {
  it('returns every part, in pack order, when nothing is chosen', () => {
    expect(selectParts(ALL)).toEqual(['body', 'top', 'cap', 'hair']);
  });

  it('puts a chosen subset in pack order and drops repeats', () => {
    expect(selectParts(ALL, ['hair', 'body', 'hair'])).toEqual(['body', 'hair']);
  });

  it('refuses a name the pack does not have, naming it', () => {
    expect(() => selectParts(ALL, ['body', 'wings'])).toThrow(CharacterRuntimeError);
    expect(() => selectParts(ALL, ['wings'])).toThrow(/wings/);
  });
});

describe('selectionKey', () => {
  it('is the same for every order, for repeats and for the whole set', () => {
    const key = selectionKey(ALL, ['cap', 'body']);
    expect(selectionKey(ALL, ['body', 'cap'])).toBe(key);
    expect(selectionKey(ALL, ['body', 'cap', 'body'])).toBe(key);
    expect(selectionKey(ALL)).toBe(selectionKey(ALL, ['hair', 'cap', 'top', 'body']));
  });

  it('differs for different subsets', () => {
    expect(selectionKey(ALL, ['body'])).not.toBe(selectionKey(ALL, ['body', 'cap']));
    expect(selectionKey(ALL, ['body'])).not.toBe(selectionKey(ALL));
  });

  it('keeps part names apart: a split name is not a joined one', () => {
    const parts = ['ab', 'c', 'a', 'bc'];
    expect(selectionKey(parts, ['ab', 'c'])).not.toBe(selectionKey(parts, ['a', 'bc']));
  });
});
