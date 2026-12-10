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

export declare function stopTestScratchTreeSync(
  scratchRoot: string,
  opts?: { graceMs?: number; killWaitMs?: number; rounds?: number },
): Array<{ pid: number; startTime: string | null; via?: "proc" | "ps" }>;
