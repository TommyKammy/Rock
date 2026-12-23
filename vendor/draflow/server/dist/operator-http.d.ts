import type { NodeHost } from './host.js';
import { type Identity } from './operator-store.js';
export interface OperatorAccount extends Identity {
    sha256: string;
}
export declare function createOperatorServer(hosts: NodeHost[], accounts: () => readonly OperatorAccount[], thresholdMs?: number, onAlert?: (event: OperatorAlert) => void): import("http").Server<typeof import("http").IncomingMessage, typeof import("http").ServerResponse>;
export interface OperatorAlert {
    organization: string;
    kind: string;
    run: string | null;
    active: boolean;
}
//# sourceMappingURL=operator-http.d.ts.map