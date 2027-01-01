/**
 * @fileoverview Recognize paired bond directions on a SMILES that ChEMBL accepted.
 * @module services/chembl/smiles-bond-directions
 */

/**
 * A direction applies at either endpoint of a single bond. Both atoms of one
 * double bond need a direction, even when a branch or ring closure separates
 * them in the text. Atom positions are enough to track those connections.
 */
export function hasMarkedDoubleBond(smiles: string): boolean {
  if (!smiles.includes('=') || !/[/\\]/.test(smiles)) return false;
  const marked = new Set<number>();
  const doubles: [number, number][] = [];
  const branches: number[] = [];
  const rings = new Map<string, { atom: number; bond: string }>();
  let current: number | undefined;
  let bond = '';

  function connect(left: number, right: number, symbol: string) {
    if (symbol === '=') doubles.push([left, right]);
    if (symbol === '/' || symbol === '\\') {
      marked.add(left);
      marked.add(right);
    }
  }

  // Keep bracket atoms, two-letter elements and extended ring numbers intact.
  const tokens = /\[[^\]]*\]|Br|Cl|%\(\d+\)|%\d{2}|[^\s[]/gy;
  for (const match of smiles.matchAll(tokens)) {
    const token = match[0];
    if (token === '(') {
      if (current === undefined) return false;
      branches.push(current);
    } else if (token === ')') {
      current = branches.pop();
    } else if (token === '.') {
      current = undefined;
    } else if ('-=#:$~/\\'.includes(token)) {
      bond = token;
    } else if (/^[0-9%]/.test(token)) {
      if (current === undefined) return false;
      const start = rings.get(token);
      if (start) {
        connect(start.atom, current, bond || start.bond);
        rings.delete(token);
      } else {
        rings.set(token, { atom: current, bond });
      }
      bond = '';
    } else {
      if (current !== undefined) connect(current, match.index, bond);
      current = match.index;
      bond = '';
    }
  }
  return doubles.some(([left, right]) => marked.has(left) && marked.has(right));
}
