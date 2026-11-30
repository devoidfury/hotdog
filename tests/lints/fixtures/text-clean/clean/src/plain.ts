// the escape form yields the same runtime separator with a plain-text file
declare function root(): string;
declare const spec: string;
export const key = `${root()}\u0000${spec}`;
