// The command and diff can come from separate bundles. Carry the operation on
// its result without persisting it in JSON or retaining old document snapshots.
const mergeKey = Symbol.for('@nobita/core/blockMerge');
export function recordTextTransfer(previous, next, from, into, offset) {
    Object.defineProperty(next, mergeKey, {
        value: { previous: new WeakRef(previous), from, into, offset },
    });
}
export function textTransferFor(previous, next) {
    const merge = next[mergeKey];
    return merge?.previous.deref() === previous ? merge : undefined;
}
