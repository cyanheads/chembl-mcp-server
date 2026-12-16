/**
 * @fileoverview `n` with its noun for the notices a tool writes.
 * @module mcp-server/count-noun
 */

/** `n` with its noun, plural unless 1: "1 ID", "3 IDs". */
export const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
