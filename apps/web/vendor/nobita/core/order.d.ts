/** Target positions requiring placement. Keep a longest increasing subsequence
 * of previous indices in place. Negative indices are insertions or reparenting. */
export declare function placements(order: number[]): Set<number>;
