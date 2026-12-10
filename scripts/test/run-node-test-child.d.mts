export declare function runNodeTestChild(
  argv: string[],
  opts?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    killGraceMs?: number;
    killWaitMs?: number;
  },
): Promise<{ status: number; signal: string | null }>;
