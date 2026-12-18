/**
 * Code-unit order, exactly what Array#sort() without a comparator gives: sorting with it keeps
 * the order the server produced before, independent of the locale.
 */
export function compareOrdinal(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}
