// Offline step after restoring a ledger from a backup (ADR 0004 §7). Stop every host on
// the ledger, restore it, run this once, then start the hosts and reconcile the runs it
// put in review against the receivers' records.
import { pathToFileURL } from 'node:url';
import { ExecutionLedger } from './sqlite.js';
export function markRestored(path, organization, shared) {
    const ledger = new ExecutionLedger(path, 4 * 1024 * 1024, 8, shared, organization);
    try {
        return ledger.markRestored();
    }
    finally {
        ledger.close();
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const url = process.env.DRAFLOW_POSTGRES_URL;
    const path = process.argv[2] ?? (url ? ':memory:' : undefined);
    if (!path)
        throw Error('Usage: node dist/mark-restored.js DATABASE');
    const organization = process.env.DRAFLOW_ORGANIZATION;
    console.log(JSON.stringify(markRestored(path, organization, url ? { connectionString: url, organization: organization ?? '' } : undefined)));
}
//# sourceMappingURL=mark-restored.js.map