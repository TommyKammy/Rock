/** Target positions requiring placement. Keep a longest increasing subsequence
 * of previous indices in place. Negative indices are insertions or reparenting. */
export function placements(order) {
    const result = new Set();
    let last = -1;
    let sorted = true;
    for (let i = 0; i < order.length; i++) {
        const value = order[i];
        if (value < 0)
            result.add(i);
        else {
            if (value < last)
                sorted = false;
            last = value;
        }
    }
    if (sorted)
        return result;
    // tails[k] ends the sequence of length k+1 with the smallest last value.
    const tails = [];
    const link = [];
    for (let i = 0; i < order.length; i++) {
        const value = order[i];
        if (value < 0)
            continue;
        result.add(i);
        let lo = 0, hi = tails.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (order[tails[mid]] < value)
                lo = mid + 1;
            else
                hi = mid;
        }
        link[i] = tails[lo - 1] ?? -1;
        tails[lo] = i;
    }
    for (let i = tails[tails.length - 1]; i >= 0; i = link[i])
        result.delete(i);
    return result;
}
