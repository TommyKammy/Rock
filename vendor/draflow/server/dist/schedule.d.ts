import type { WorkflowNode } from '@draflow/core';
type Field = number | number[] | null;
interface Cron {
    timezone: string;
    minute: Field;
    hour: Field;
    day: Field;
    month: Field;
    weekday: Field;
    expression?: string;
}
export type Schedule = Cron | {
    intervalMs: number;
};
export declare function scheduleFor(node: WorkflowNode): Schedule;
export declare function nextTime(schedule: Schedule, after: number): number;
export declare function latestDue(schedule: Schedule, firstDue: number, now: number): number;
export {};
//# sourceMappingURL=schedule.d.ts.map