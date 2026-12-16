// NOT-1085: entry point that registers ts-native-hooks.mjs on this process
// (and, via execArgv inheritance, on every `node --test` file child).
// Imported by scripts/run-test-suite.mjs instead of tsx; see that file and
// docs/TESTING.md. Set AGENT_DEALER_TEST_NO_NATIVE_TS=1 there to fall back
// to tsx (older Node without --experimental-transform-types).
import { register } from "node:module";

register("./ts-native-hooks.mjs", import.meta.url);
