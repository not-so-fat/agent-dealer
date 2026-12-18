export declare const PRODUCTION_SENTINEL_LOG_ENV: "AGENT_DEALER_PRODUCTION_SENTINEL_LOG";
export declare const PRODUCTION_SENTINEL_BLOCKED_ENV: "AGENT_DEALER_PRODUCTION_PORT_SENTINEL_BLOCKED";

export declare function attachToActiveProductionSentinel(): {
  owner: number;
  file: string;
  connections: () => number;
} | null;

export declare function isProductionPortIsolationBlocked(): boolean;
export declare function startProductionPortSentinel(): Promise<void>;
export declare function getProductionPortSentinelConnectionCount(): number;
export declare function stopProductionPortSentinel(): Promise<void>;
export declare function assertProductionPortSentinelQuiet(): void;
