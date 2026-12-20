import type { TestContext } from "node:test";

export declare function canListenOnLoopback(): Promise<boolean>;

export declare function skipIfListenBlocked(t: TestContext): Promise<boolean>;
