/** Code unit order, the one `Array#sort` uses without a compare function. */
export const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b);
