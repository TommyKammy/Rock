import { idRecord } from './id.js';
import { documentDatabases } from './database-eval.js';
import { updateBlock } from './doc.js';
function rowLinks(row, columnId) {
    return row?.cells[columnId]?.relations ?? [];
}
export function compatibleReverse(config, sourceId, columnId, pageId) {
    return (!config ||
        (config.databaseId === sourceId &&
            (!config.pageId || config.pageId === pageId) &&
            (!config.syncedColumnId || config.syncedColumnId === columnId)));
}
function sameBinding(a, b) {
    return (a?.databaseId === b.databaseId &&
        a.pageId === b.pageId &&
        a.syncedColumnId === b.syncedColumnId);
}
/** Include both old and new bindings when a paired column is removed or retargeted. */
export function relationChanges(sourceId, before, after) {
    const changes = [];
    const compare = (from, to, linked) => {
        if (!from)
            return;
        const pairs = from.columns.filter((c) => c.type === 'relation' && c.relation?.syncedColumnId);
        if (!pairs.length)
            return;
        const others = new Map(to?.rows.map((r) => [r.id, r]));
        for (const col of pairs) {
            const target = col.relation;
            const other = to?.columns.find((c) => c.id === col.id)?.relation;
            const same = sameBinding(other, target);
            for (const row of from.rows) {
                const refs = rowLinks(row, col.id);
                if (!refs.length)
                    continue;
                const previous = same
                    ? rowLinks(others.get(row.id), col.id)
                    : undefined;
                if (previous === refs)
                    continue;
                const ids = new Set(previous?.map((r) => r.rowId));
                for (const ref of refs)
                    if (!ids.has(ref.rowId))
                        changes.push({
                            sourceId,
                            sourceRowId: row.id,
                            columnId: col.id,
                            target,
                            targetRowId: ref.rowId,
                            linked,
                        });
            }
        }
    };
    compare(before, after, false);
    compare(after, before, true);
    return changes;
}
export function clearDatabaseColumnCells(rows, columnId) {
    return rows.map(row => {
        if (!row.cells[columnId])
            return row;
        const cells = idRecord(row.cells);
        delete cells[columnId];
        return { ...row, cells };
    });
}
/** Omit the replacement when the source block was removed from the document. */
export function updateDatabaseRelations(doc, sourceId, before, after) {
    const updates = new Map();
    if (after)
        updates.set(sourceId, after);
    const changes = after
        ? relationChanges(sourceId, before, after).filter(c => !c.target.pageId)
        : [];
    const schemaChanged = before.columns !== after?.columns;
    if (changes.length || schemaChanged) {
        const local = documentDatabases(doc.blocks);
        // Only arrays copied by this transaction may be updated in place.
        const owned = new WeakSet();
        const indices = new WeakMap();
        const rowIndex = (rows, id) => {
            let index = indices.get(rows);
            // A single lookup is common during editing. Build the index on reuse.
            if (index === undefined) {
                indices.set(rows, null);
                return rows.findIndex(row => row.id === id);
            }
            if (index === null) {
                index = new Map();
                for (let i = 0; i < rows.length; i++)
                    index.set(rows[i].id, i);
                indices.set(rows, index);
            }
            return index.get(id) ?? -1;
        };
        const write = (id, rowId, columnId, ref, add) => {
            const data = updates.get(id) ?? local.get(id);
            if (!data)
                return;
            const column = data.columns.find((c) => c.id === columnId);
            if (column?.type !== 'relation')
                return;
            let rows = data.rows;
            if (!owned.has(rows)) {
                rows = rows.slice();
                owned.add(rows);
                updates.set(id, { ...data, rows });
            }
            const position = rowIndex(rows, rowId);
            if (position < 0)
                return;
            const row = rows[position];
            const refs = rowLinks(row, columnId);
            const next = add && column.relation?.limit === 1
                ? []
                : refs.filter(r => r.rowId !== ref);
            if (add)
                next.push({ rowId: ref });
            const cells = idRecord(row.cells);
            if (next.length)
                cells[columnId] = { relations: next };
            else
                delete cells[columnId];
            rows[position] = { ...row, cells };
        };
        const bind = (rel, columnId, attach) => {
            const target = updates.get(rel.databaseId) ?? local.get(rel.databaseId);
            const reverse = target?.columns.find((c) => c.id === rel.syncedColumnId);
            if (!target || reverse?.type !== 'relation')
                return;
            const config = reverse.relation;
            if (!compatibleReverse(config, sourceId, columnId))
                return;
            if (!after || (attach !== undefined && Boolean(config?.syncedColumnId) !== attach)) {
                const { syncedColumnId: _old, ...rest } = config ?? {
                    databaseId: sourceId,
                };
                const relation = attach ? { ...rest, syncedColumnId: columnId } : rest;
                updates.set(rel.databaseId, {
                    ...target,
                    rows: after ? target.rows : clearDatabaseColumnCells(target.rows, reverse.id),
                    columns: target.columns.map((c) => c === reverse ? { ...c, relation } : c),
                });
            }
            return { target, reverse };
        };
        const apply = ({ target: relation, sourceRowId, columnId, targetRowId, linked }) => {
            const { databaseId, syncedColumnId } = relation;
            const binding = bind(relation, columnId, linked || undefined);
            if (!binding || !syncedColumnId)
                return;
            if (linked && binding.reverse.relation?.limit === 1) {
                const links = (db, id, key) => rowLinks(db.rows[rowIndex(db.rows, id)], key);
                // An earlier displacement may have deleted this queued forward edge.
                if (!links(updates.get(sourceId), sourceRowId, columnId).some(ref => ref.rowId === targetRowId))
                    return;
                for (const old of links(binding.target, targetRowId, syncedColumnId))
                    if (old.rowId !== sourceRowId)
                        write(sourceId, old.rowId, columnId, targetRowId, false);
            }
            write(databaseId, targetRowId, syncedColumnId, sourceRowId, linked);
        };
        for (const change of changes)
            if (!change.linked)
                apply(change);
        if (schemaChanged) {
            const configure = (from, to, attach) => {
                for (const col of from.columns) {
                    const rel = col.relation;
                    if (rel?.syncedColumnId &&
                        !rel.pageId &&
                        !sameBinding(to?.columns.find((c) => c.id === col.id)?.relation, rel)) {
                        const binding = bind(rel, col.id, attach);
                        if (!attach || !binding)
                            continue;
                        // Preserve forward choices for a single-value property. Otherwise import
                        // reverse-only edges in target row order before applying forward deltas.
                        const links = new Map(from.rows.map((row) => [
                            row.id,
                            new Set(rowLinks(row, col.id).map((ref) => ref.rowId)),
                        ]));
                        // Self-relations can update a later row while importing reverse edges.
                        const targetRows = binding.target.rows;
                        for (const row of owned.has(targetRows) ? targetRows.slice() : targetRows) {
                            for (const ref of rowLinks(row, rel.syncedColumnId)) {
                                const existing = links.get(ref.rowId);
                                if (!existing || existing.has(row.id))
                                    continue;
                                if (rel.limit && existing.size) {
                                    write(rel.databaseId, row.id, rel.syncedColumnId, ref.rowId, false);
                                }
                                else {
                                    write(sourceId, ref.rowId, col.id, row.id, true);
                                    existing.add(row.id);
                                }
                            }
                        }
                    }
                }
            };
            configure(before, after, false);
            if (after)
                configure(after, before, true);
        }
        for (const change of changes)
            if (change.linked)
                apply(change);
    }
    for (const [id, database] of updates)
        doc = updateBlock(doc, id, (b) => ({
            ...b,
            props: { ...b.props, database },
        }));
    return doc;
}
