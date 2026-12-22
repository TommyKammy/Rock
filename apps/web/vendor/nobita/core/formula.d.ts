type Scalar = number | string | boolean | null;
export type FormulaValue = Scalar | FormulaValue[];
/** Rewrite only parsed property-reference literals, retaining spelling and whitespace elsewhere. */
export declare function mapFormulaReferences(source: string, map: (key: string, relation?: string) => string): string;
export declare function runFormula(source: string, prop: (id: string) => FormulaValue, pluck: (relation: string, column: string) => FormulaValue[], step: () => void, now: (daily?: boolean) => string): FormulaValue;
export {};
