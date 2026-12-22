/** Short, collision-resistant ids without a dependency. */
export declare function createId(prefix?: string): string;
export declare const createDocId: () => string;
/** Document IDs are opaque. Even inherited property names are valid keys. */
export declare function idRecord<T>(source?: Record<string, T>): Record<string, T>;
