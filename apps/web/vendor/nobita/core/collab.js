import { placements } from './order.js';
import { textTransferFor } from './block-merge.js';
/** Only index changed sibling lists. Shared subtrees are already identical. */
export function diffDocs(previous, next) {
    const patches = [];
    const transfer = textTransferFor(previous, next);
    if (previous.title !== next.title)
        patches.push({ type: 'setTitle', title: next.title });
    if (previous.icon !== next.icon)
        patches.push({
            type: 'setIcon',
            ...(next.icon !== undefined && { icon: next.icon }),
        });
    const old = new Map(), current = new Map();
    const lists = new Map();
    function scan(a, b, parentId) {
        if (a === b)
            return;
        a.forEach((block, index) => old.set(block.id, { block, parentId, index }));
        b.forEach((block, index) => current.set(block.id, { block, parentId, index }));
        if (b.length)
            lists.set(parentId, b);
        // A reparented subtree is visited once per side with the opposite list
        // empty. Only pair siblings encountered together in this invocation.
        const paired = a.length > 0 && b.length > 0;
        for (const block of a) {
            if (!block.children.length)
                continue;
            const other = paired ? current.get(block.id) : undefined;
            scan(block.children, other?.parentId === parentId ? other.block.children : [], block.id);
        }
        for (const block of b) {
            if (!block.children.length)
                continue;
            const other = paired ? old.get(block.id) : undefined;
            if (other?.parentId !== parentId || !other.block.children.length)
                scan([], block.children, block.id);
        }
    }
    scan(previous.blocks, next.blocks, null);
    for (const id of old.keys())
        if (!current.has(id))
            patches.push({ type: 'deleteBlock', blockId: id });
    // Both sides of a cross-parent move are now indexed, including descendants.
    const moved = new Set();
    for (const [parentId, blocks] of lists) {
        const order = blocks.map(({ id }) => {
            const prev = old.get(id);
            return prev?.parentId === parentId ? prev.index : -1;
        });
        for (const i of placements(order))
            moved.add(blocks[i].id);
    }
    for (const [blockId, { block, parentId, index }] of current) {
        const prev = old.get(blockId);
        if (!prev) {
            patches.push({
                type: 'insertBlock',
                parentId,
                index,
                block: { ...block, children: [] },
                ...(transfer?.into === blockId &&
                    transfer.offset !== undefined && {
                    split: { from: transfer.from, offset: transfer.offset },
                }),
            });
            continue;
        }
        if (moved.has(blockId))
            patches.push({ type: 'moveBlock', blockId, parentId, index });
        const before = prev.block;
        if (before === block)
            continue;
        if (before.text !== block.text)
            patches.push({
                type: 'replaceBlockText',
                blockId,
                ...(transfer?.into === blockId &&
                    transfer.offset === undefined && { mergedFrom: transfer.from }),
                ...(transfer?.from === blockId &&
                    transfer.offset !== undefined && { splitSuffix: true }),
                previous: before.text,
                next: block.text,
            });
        if (before.type !== block.type)
            patches.push({
                type: 'setBlockType',
                blockId,
                blockType: block.type,
                props: block.props,
            });
        else if (before.props !== block.props) {
            const patch = {};
            for (const key of new Set([
                ...Object.keys(before.props),
                ...Object.keys(block.props),
            ])) {
                if (before.props[key] === block.props[key])
                    continue;
                if (key === 'table' || key === 'database') {
                    if (key === 'table')
                        patches.push({
                            type: 'updateTable',
                            blockId,
                            ...(before.props.table && { previous: before.props.table }),
                            ...(block.props.table && { next: block.props.table }),
                        });
                    else
                        patches.push({
                            type: 'updateDatabase',
                            blockId,
                            ...(before.props.database && { previous: before.props.database }),
                            ...(block.props.database && { next: block.props.database }),
                        });
                }
                else
                    patch[key] = block.props[key];
            }
            if (Object.keys(patch).length)
                patches.push({ type: 'updateBlockProps', blockId, patch });
        }
    }
    return patches;
}
