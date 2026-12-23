import { type IncomingMessage, type ServerResponse } from 'node:http';
import { NodeHost } from './host.js';
interface WebhookOptions {
    signingKey: string | ((path: string) => string | undefined);
    maxBodyBytes?: number;
}
export declare function createWebhookServer(host: NodeHost, options: WebhookOptions): import("http").Server<typeof IncomingMessage, typeof ServerResponse>;
export {};
//# sourceMappingURL=webhook.d.ts.map