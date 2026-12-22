import { el } from './dom.js';
const outlineAttributes = {
    viewBox: '0 0 20 20', width: '20', height: '20', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': 'true', focusable: 'false',
};
const filledAttributes = {
    viewBox: '0 0 24 24', width: '20', height: '20', fill: 'none',
    'aria-hidden': 'true', focusable: 'false',
};
const outline = (...shapes) => ({ attributes: outlineAttributes, shapes });
const filled = (...shapes) => ({ attributes: filledAttributes, shapes });
const path = (d) => ['path', { d }];
const outlinePath = (d) => outline(path(d));
// Use centerlines for the 24-unit toolbar glyphs to avoid storing both edges.
const stroke = (d) => filled(['path', {
        d, stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }]);
const dot = (cx, cy, r) => ['circle', { cx, cy, r, fill: 'currentColor', stroke: 'none' }];
const rect = (x, y, width, height, rx) => ['rect', { x, y, width, height, rx }];
const numeral = (text, y) => ['text', { x: '1.5', y, 'font-size': '6', fill: 'currentColor', stroke: 'none', 'font-weight': '600' }, text];
const glyph = (text) => outline(['text', {
        x: '3', y: '14.5', 'font-size': '10.5', 'font-weight': '700', fill: 'currentColor',
        stroke: 'none', 'font-family': 'Inter, ui-sans-serif, system-ui, sans-serif', 'letter-spacing': '-0.3',
    }, text]);
const listLines = path('M7.5 5h9M7.5 10h9M7.5 15h6');
const textIcon = stroke('M4 6V4h16v2M12 4v16M8 20h8');
const definitions = {
    text: textIcon,
    h1: glyph('H1'),
    h2: glyph('H2'),
    h3: glyph('H3'),
    h4: glyph('H4'),
    h5: glyph('H5'),
    h6: glyph('H6'),
    bulleted: outline(dot('3', '5', '1'), dot('3', '10', '1'), dot('3', '15', '1'), listLines),
    numbered: outline(listLines, numeral('1', '7'), numeral('2', '12'), numeral('3', '17')),
    todo: outline(rect('2.5', '2.5', '15', '15', '4'), path('m6 10.2 2.4 2.4L14 7.2')),
    quote: outlinePath('M7.5 5.5H4.8A1.8 1.8 0 0 0 3 7.3v2.2a1.8 1.8 0 0 0 1.8 1.8h1.4c0 2-1 3.2-2.7 3.7M16.5 5.5h-2.7a1.8 1.8 0 0 0-1.8 1.8v2.2a1.8 1.8 0 0 0 1.8 1.8h1.4c0 2-1 3.2-2.7 3.7'),
    code: outlinePath('M7.5 6 3.5 10l4 4M12.5 6l4 4-4 4'),
    divider: outlinePath('M3 10h14'),
    callout: outline(rect('2.5', '3.5', '15', '13', '3.5'), path('M10 8.6v4'), ['circle', { cx: '10', cy: '6.2', r: '0.4', fill: 'currentColor' }]),
    page: outline(path('M5.5 3.5h6L15 7v9.5h-9.5z'), path('M11.5 3.5V7H15')),
    plus: outlinePath('M10 4.5v11M4.5 10h11'),
    drag: outline(dot('7', '5', '1.1'), dot('13', '5', '1.1'), dot('7', '10', '1.1'), dot('13', '10', '1.1'), dot('7', '15', '1.1'), dot('13', '15', '1.1')),
    copy: outline(rect('7', '7', '10', '10', '2.5'), path('M13 4.5A2.5 2.5 0 0 0 10.5 3H6a3 3 0 0 0-3 3v4.5A2.5 2.5 0 0 0 5.5 13')),
    trash: outlinePath('M3.5 5.5h13M8 3.5h4M5.5 5.5l.7 10a2 2 0 0 0 2 1.9h3.6a2 2 0 0 0 2-1.9l.7-10M8.4 9v5M11.6 9v5'),
    duplicate: outline(rect('6.5', '6.5', '10', '10', '2.5'), path('M13.5 6V5A2 2 0 0 0 11.5 3H5A2 2 0 0 0 3 5v6.5A2 2 0 0 0 5 13.5h1')),
    indent: outlinePath('M3 5h14M9 10h8M9 15h8M3 8.5 5.5 11 3 13.5'),
    outdent: outlinePath('M3 5h14M9 10h8M9 15h8M6 8.5 3.5 11 6 13.5'),
    bold: stroke('M7 4h6a4 4 0 0 1 0 8H7zm0 8h7a4 4 0 0 1 0 8H7z'),
    italic: stroke('M10 4h9m-4.5 0-5 16M5 20h9'),
    underline: stroke('M7 4v7a5 5 0 0 0 10 0V4M4.5 20h15'),
    strike: stroke('M15.7 5.6A4.2 4.2 0 0 0 8 9m7 5a4.2 4.2 0 0 1-7.4 3.8M4 11.7h16'),
    inlineCode: stroke('M14 5l-4 14M6.6 8.6 3 12.2l3.6 3.6m10.8-7.2 3.6 3.6-3.6 3.6'),
    link: stroke('M13 6l1-1a3.55 3.55 0 0 1 5 5l-3.5 3.5a3.55 3.55 0 0 1-5 0M11 18l-1 1a3.55 3.55 0 0 1-5-5l3.5-3.5a3.55 3.55 0 0 1 5 0'),
    check: outlinePath('m4 10.5 4 4L16 5.5'),
    chevron: outlinePath('m6 8 4 4 4-4'),
    more: outline(dot('4.5', '10', '1.2'), dot('10', '10', '1.2'), dot('15.5', '10', '1.2')),
    arrowLeft: outlinePath('M16 10H4M8.5 5.5 4 10l4.5 4.5'),
    arrowRight: outlinePath('M4 10h12M11.5 5.5 16 10l-4.5 4.5'),
    arrowUp: outlinePath('M10 16V4M5.5 8.5 10 4l4.5 4.5'),
    arrowDown: outlinePath('M10 4v12M5.5 11.5 10 16l4.5-4.5'),
    x: outlinePath('m5 5 10 10M15 5 5 15'),
    table: outline(rect('2.5', '3.5', '15', '13', '2.5'), path('M2.5 8h15M8 3.5v13M13 3.5v13M2.5 12.5h15')),
    database: outline(['ellipse', { cx: '10', cy: '5.2', rx: '6.5', ry: '2.7' }], path('M3.5 5.2v9.6c0 1.5 2.9 2.7 6.5 2.7s6.5-1.2 6.5-2.7V5.2M3.5 10c0 1.5 2.9 2.7 6.5 2.7s6.5-1.2 6.5-2.7')),
    hash: outlinePath('M7.5 3.5 6 16.5M13 3.5l-1.5 13M3.5 7.5h13M3 12.5h13'),
    calendar: outline(rect('3', '4.5', '14', '12.5', '2.5'), path('M3 8.5h14M6.5 3v3M13.5 3v3')),
    tag: outline(path('M3.5 9.2V4.2a1 1 0 0 1 1-1h5l7.1 7.1a1.5 1.5 0 0 1 0 2.1l-4.9 4.9a1.5 1.5 0 0 1-2.1 0L3.5 9.2Z'), ['circle', { cx: '7', cy: '6.9', r: '1' }]),
    file: outline(path('M5 3.5h6.5L15.5 7v9.5a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5v-11A1.5 1.5 0 0 1 5 3.5Z'), path('M11 3.5V7h4')),
    user: outline(['circle', { cx: '10', cy: '6.5', r: '3' }], path('M4.5 16.5c.6-3 2.8-4.8 5.5-4.8s4.9 1.8 5.5 4.8')),
    checkboxSquare: outline(rect('3', '3', '14', '14', '3.5'), path('m6.3 10.2 2.4 2.4 5-5')),
    sortAsc: outlinePath('M6 15V5M3 8l3-3 3 3M11 7h6M11 10.5h4M11 14h2'),
    sortDesc: outlinePath('M6 5v10M3 12l3 3 3-3M11 7h2M11 10.5h4M11 14h6'),
    trashSmall: outlinePath('M4 6h12M8 3.5h4M6 6l.6 9.5a1.5 1.5 0 0 0 1.5 1.4h3.8a1.5 1.5 0 0 0 1.5-1.4L14 6'),
    alignLeft: stroke('M5 6h15M5 12h8M5 18h11'),
    alignCenter: stroke('M4.5 6h15M8 12h8M6 18h12'),
    alignRight: stroke('M5 6h15M12 12h8M9 18h11'),
    clock: outline(['circle', { cx: '10', cy: '10', r: '7' }], path('M10 6v4.3l2.8 1.7')),
    highlight: filled(['path', { fill: '#7C3AED', d: 'M6 16.5 8 18.5 6.5 20 3 19.5Z' }], ['path', { stroke: '#7A7A7A', 'stroke-width': '1.5', 'stroke-linejoin': 'round',
            d: 'M6 15.5 7.5 14Q6 12 8 10.5L16 4a2 2 0 0 1 2.5 0l2 2a2 2 0 0 1 0 2.5l-6.5 8q-1.5 2-3.5.5L9 18.5ZM9 10l5.5 5.5' }]),
    turnInto: textIcon,
    filter: outlinePath('M3.5 5.5h13M6 10h8M8.5 14.5h3'),
    search: outline(['circle', { cx: '8.8', cy: '8.8', r: '5.3' }], path('m12.8 12.8 4.2 4.2')),
    expand: outlinePath('M3.5 7V3.5H7M13 3.5h3.5V7M16.5 13v3.5H13M7 16.5H3.5V13'),
    progress: outline(rect('2.5', '7', '15', '6', '3'), ['rect', { x: '4', y: '8.5', width: '7.5', height: '3', rx: '1.5', fill: 'currentColor', stroke: 'none' }]),
    image: outline(rect('2.5', '4', '15', '12', '2'), dot('7.2', '8.2', '1.2'), path('m4.5 14 3.5-3.5 2.5 2.5 2.2-2.2 2.8 3.2')),
};
function renderIcon(definition, render) {
    const children = definition.shapes.map(shape => render(...shape));
    return render('svg', definition.attributes, children);
}
export const icon = Object.fromEntries(Object.entries(definitions).map(([name, definition]) => [
    name, renderIcon(definition, (tag, attributes, content) => {
        let open = `<${tag}`;
        for (const [key, value] of Object.entries(attributes))
            open += ` ${key}="${value}"`;
        if (content === undefined)
            return `${open}/>`;
        return `${open}>${typeof content === 'string' ? content : content.join('')}</${tag}>`;
    }),
]));
export function createIcon(name) {
    const definition = definitions[name];
    definition.template ??= renderIcon(definition, (tag, attributes, content) => {
        const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [key, value] of Object.entries(attributes))
            element.setAttribute(key, value);
        if (typeof content === 'string')
            element.textContent = content;
        else if (content)
            element.append(...content);
        return element;
    });
    return definition.template.cloneNode(true);
}
export function iconSpan(name, className) {
    const span = el('span', className);
    span.append(createIcon(name));
    return span;
}
export function blockIcon(type, level) {
    switch (type) {
        case 'heading':
            return `h${level ?? 1}`;
        case 'bulleted':
        case 'numbered':
        case 'todo':
        case 'quote':
        case 'callout':
        case 'code':
        case 'divider':
        case 'page':
        case 'table':
            return type;
        default:
            return 'text';
    }
}
