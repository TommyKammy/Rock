import { createElement, forwardRef, useImperativeHandle, useLayoutEffect, useRef, } from 'react';
// Both entry points share the same effects and ref semantics. Only the selected
// custom element constructor is a runtime import in the entry module.
export function createReactEditor(tag, Element) {
    if (typeof customElements !== 'undefined' && !customElements.get(tag)) {
        customElements.define(tag, Element);
    }
    return forwardRef(function NobitaEditor(props, ref) {
        const hostRef = useRef(null);
        const callbacks = useRef(props);
        const emitted = useRef(null);
        // Publish callbacks from committed renders only, before applying a new doc.
        useLayoutEffect(() => { callbacks.current = props; });
        // Apply policy before the document, including the first controlled render.
        useLayoutEffect(() => {
            const element = hostRef.current;
            if (!element)
                return;
            element.onBlockedMediaUrl = props.onBlockedMediaUrl;
            element.sanitizeMediaUrl = props.sanitizeMediaUrl;
        }, [props.onBlockedMediaUrl, props.sanitizeMediaUrl]);
        useLayoutEffect(() => {
            const editor = hostRef.current?.editor;
            if (!editor || !props.extensions)
                return;
            const disposers = [];
            const dispose = () => {
                for (const remove of disposers.reverse())
                    remove();
            };
            try {
                for (const install of props.extensions)
                    disposers.push(install(editor));
            }
            catch (error) {
                dispose();
                throw error;
            }
            return dispose;
        }, [props.extensions]);
        useLayoutEffect(() => {
            const element = hostRef.current;
            const doc = props.doc;
            if (!element || doc === undefined)
                return;
            // A controlled JSON echo would otherwise replace the doc and clear history.
            // Doc values already have the identity fast path in the element setter.
            if (typeof doc === 'string' && emitted.current === element.doc && doc === element.getJSON())
                return;
            element.doc = doc;
        }, [props.doc]);
        useLayoutEffect(() => {
            const element = hostRef.current;
            if (!element)
                return;
            element.collaboration = props.collaboration;
            // Layout cleanups run before the next document prop is applied.
            return () => {
                element.collaboration = null;
            };
        }, [props.collaboration]);
        useLayoutEffect(() => {
            const element = hostRef.current;
            if (!element)
                return;
            element.setTheme(props.theme ?? 'light');
        }, [props.theme]);
        useLayoutEffect(() => {
            const element = hostRef.current;
            if (!element)
                return;
            element.setReadonly(props.readonly ?? false);
        }, [props.readonly]);
        useLayoutEffect(() => {
            const element = hostRef.current;
            if (!element)
                return;
            element.mentionProvider = props.mentionProvider;
        }, [props.mentionProvider]);
        useLayoutEffect(() => {
            const element = hostRef.current;
            if (!element)
                return;
            element.pageProvider = props.pageProvider;
        }, [props.pageProvider]);
        useLayoutEffect(() => {
            const element = hostRef.current;
            if (!element)
                return;
            element.databaseProvider = props.databaseProvider;
            element.onRelationSync = props.onRelationSync;
        }, [props.databaseProvider, props.onRelationSync]);
        useLayoutEffect(() => {
            const element = hostRef.current;
            if (!element || element.resolveDatabase === props.resolveDatabase)
                return;
            element.resolveDatabase = props.resolveDatabase;
            element.editor?.refreshDatabases();
        }, [props.resolveDatabase]);
        useLayoutEffect(() => {
            const element = hostRef.current;
            if (!element)
                return;
            element.uploadImage = props.uploadImage;
        }, [props.uploadImage]);
        useLayoutEffect(() => {
            const element = hostRef.current;
            if (!element)
                return;
            element.onOpenPage = props.onOpenPage;
        }, [props.onOpenPage]);
        useLayoutEffect(() => {
            const element = hostRef.current;
            if (!element)
                return;
            element.resolvePage = props.resolvePage;
        }, [props.resolvePage]);
        useLayoutEffect(() => {
            const element = hostRef.current;
            if (!element)
                return;
            const handleChange = (event) => {
                const detail = event.detail;
                emitted.current = detail.doc;
                callbacks.current.onChange?.(detail.doc, { source: detail.source });
            };
            const handleSelection = (event) => {
                const detail = event.detail;
                callbacks.current.onSelectionChange?.(detail.selection);
            };
            element.addEventListener('nobita-change', handleChange);
            element.addEventListener('nobita-selection', handleSelection);
            return () => {
                element.removeEventListener('nobita-change', handleChange);
                element.removeEventListener('nobita-selection', handleSelection);
            };
        }, []);
        useImperativeHandle(ref, () => ({
            get element() {
                return hostRef.current;
            },
            focus: () => hostRef.current?.focus(),
            getDoc: () => hostRef.current?.doc ?? null,
            getMarkdown: () => hostRef.current?.getMarkdown() ?? '',
            getJSON: () => hostRef.current?.getJSON() ?? '',
            setDoc: (doc) => {
                if (hostRef.current)
                    hostRef.current.doc = doc;
            },
            insertPageLink: (page, options) => hostRef.current?.insertPageLink(page, options) ?? null,
            insertInlinePageLink: (page) => hostRef.current?.insertInlinePageLink(page) ?? false,
            refreshDatabases: () => hostRef.current?.editor?.refreshDatabases(),
            refreshPageLinks: () => hostRef.current?.refreshPageLinks(),
            undo: () => hostRef.current?.undo() ?? false,
            redo: () => hostRef.current?.redo() ?? false,
        }), []);
        const style = {
            display: 'block',
            ...(props.minHeight ? { '--nb-min-height': props.minHeight } : {}),
            ...(props.style ?? {}),
        };
        return createElement(tag, {
            ref: hostRef,
            ...(props.virtualize !== undefined && { virtualize: props.virtualize }),
            ...(props.dictionary && { dictionary: props.dictionary }),
            ...(props.className ? { class: props.className } : {}),
            ...(props.placeholder !== undefined ? { placeholder: props.placeholder } : {}),
            style,
        });
    });
}
