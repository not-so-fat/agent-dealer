export declare const TEST_SCRATCH_PREFIX: string;
export declare const NESTED_TEST_SCRATCH_PREFIX: string;
export declare const TEST_SCRATCH_MARKER: string;
export declare const TEST_SCRATCH_RECOVERY_RECENT_MS: number;
export declare const TEST_SCRATCH_SURVIVORS: string;
export declare function stopScratchUsersBeforeRemoval(root: string): boolean;
export declare function getSuppliedTmpdirParent(): string;
export declare function ensureTestScratchRoot(): string;
export declare function installTestScratchTeardown(): void;
export declare function disarmTestScratchSignalTeardown(): void;
export declare function allocateFixtureDir(prefix?: string): string;
export declare function assertScratchUnderSuppliedTmpdir(): void;
export declare function isTestScratchKept(): boolean;
export declare function removeTestScratchRoot(scratchRoot: string | null | undefined): void;
export declare function recoverAbandonedTestScratch(
  parent: string,
  opts?: {
    now?: number;
    recentMs?: number;
    isPidAlive?: (pid: number) => boolean;
    hasLiveUsers?: (dir: string) => boolean;
    ownRoot?: string;
    keep?: boolean;
  },
): { removed: string[]; skipped: string[] };
