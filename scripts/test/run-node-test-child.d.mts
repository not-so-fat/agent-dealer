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
  opts?: {
    graceMs?: number;
    killWaitMs?: number;
    rounds?: number;
    pollMs?: number;
    known?: Array<{ pid: number; startTime: string | null; via?: "proc" | "ps" }>;
  },
): Array<{ pid: number; startTime: string | null; via?: "proc" | "ps" }>;

export interface ProcessIdentity {
  pid: number;
  startTime: string | null;
  via?: "proc" | "ps";
}
export declare function isSameProcess(pid: number, startTime: string | null, via?: "proc" | "ps"): boolean;
export declare function captureProcessIdentity(pid: number): ProcessIdentity | null;
export declare function listScratchUsers(scratchRoot: string, known?: ProcessIdentity[]): ProcessIdentity[];
