export function findTxOutboundViolations(src: string, fileLabel?: string): string[];
export function findDirectDbDriverViolations(pkgJson: Record<string, unknown>, fileLabel?: string): string[];
export function findCodeExecOrBoundaryViolations(src: string, relPath: string): string[];
export function extractMountedEntries(appSrc: string): string[];
export function findMissingProfileEntries(entries: string[], profileMarkdown: string): string[];
