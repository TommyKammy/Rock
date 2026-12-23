/** Node type of the trigger a host event starts. */
export const HOST_EVENT_NODE_TYPE = 'draflow.hostEvent';
/**
 * The trigger of a workflow the host starts: its one item is the event's payload, such as
 * a requested operation. The worker starts it; nothing else does.
 */
export const hostEventTrigger = {
    type: HOST_EVENT_NODE_TYPE,
    version: 1,
    determinism: { kind: 'input', implementationId: 'draflow/v1' },
    meta: { label: 'Host event', category: 'trigger', description: 'Starts on an event the host delivers' },
    ports: { inputs: [], outputs: [{ type: 'main' }] },
    parameters: [],
    execute: (ctx) => [...ctx.items],
};
//# sourceMappingURL=host-event.js.map