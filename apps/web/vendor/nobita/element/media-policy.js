import { safeHref, safeImageSrc } from "../core/index.js";
export function mediaUrl(raw, kind, sanitize, blocked) {
    if (typeof raw !== 'string' || !raw.trim())
        return null;
    const validate = kind === 'file' ? safeHref : safeImageSrc;
    let url = validate(raw);
    if (url && sanitize)
        url = validate(sanitize(url, kind) ?? undefined);
    if (!url)
        blocked?.(raw, kind);
    return url;
}
function databaseCell(cell, type, check) {
    if (type === 'image' && cell.text) {
        const text = check(cell.text, 'image');
        if (text === cell.text)
            return cell;
        const next = { ...cell };
        delete next.runs;
        if (text)
            next.text = text;
        else
            delete next.text;
        return next;
    }
    if (type === 'files' && cell.files?.length) {
        const files = cell.files.flatMap(file => {
            const url = check(file.url, 'file');
            return url ? [url === file.url ? file : { ...file, url }] : [];
        });
        if (files.length !== cell.files.length || files.some((file, i) => file !== cell.files[i])) {
            return { ...cell, files };
        }
    }
    if (type === 'people' && cell.people?.length) {
        const people = cell.people.map(person => {
            if (!person.avatarUrl)
                return person;
            const avatarUrl = check(person.avatarUrl, 'avatar');
            if (avatarUrl === person.avatarUrl)
                return person;
            const next = { ...person };
            if (avatarUrl)
                next.avatarUrl = avatarUrl;
            else
                delete next.avatarUrl;
            return next;
        });
        if (people.some((person, i) => person !== cell.people[i]))
            return { ...cell, people };
    }
    return cell;
}
export function sanitizeDatabaseMedia(data, check, previous) {
    const columns = data.columns.filter(col => col.type === 'image' || col.type === 'files' || col.type === 'people');
    if (!columns.length)
        return data;
    const oldRows = new Map(previous?.rows.map(row => [row.id, row]));
    const oldTypes = new Map(previous?.columns.map(col => [col.id, col.type]));
    let changed = false;
    const rows = data.rows.map(row => {
        const old = oldRows.get(row.id);
        if (row === old && data.columns === previous?.columns)
            return row;
        let cells = row.cells;
        for (const { id, type } of columns) {
            const cell = row.cells[id];
            if (!cell || (cell === old?.cells[id] && oldTypes.get(id) === type))
                continue;
            const next = databaseCell(cell, type, check);
            if (next !== cell) {
                if (cells === row.cells)
                    cells = Object.assign(Object.create(null), cells);
                cells[id] = next;
            }
        }
        if (cells === row.cells)
            return row;
        changed = true;
        return { ...row, cells };
    });
    return changed ? { ...data, rows } : data;
}
export function sanitizeBlocksMedia(blocks, check) {
    return blocks.flatMap(block => {
        const children = sanitizeBlocksMedia(block.children, check);
        let props = block.props;
        if (block.type === 'image' && props.src) {
            const src = check(props.src, 'image');
            if (!src && !children.length)
                return [];
            props = { ...props };
            if (src)
                props.src = src;
            else
                delete props.src;
        }
        else if (block.type === 'database' && props.database) {
            props = { ...props, database: sanitizeDatabaseMedia(props.database, check) };
        }
        return [{ ...block, props, children }];
    });
}
