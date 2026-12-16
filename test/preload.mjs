// NOT-1059 (repair): the frozen exit predicate runs
// `node --import ../../test/preload.mjs --import tsx --test ...` from
// packages/server, so this root-level entrypoint must exist for that exact
// command to start. Delegate to the canonical suite preload so Dealer test
// isolation applies identically through both entrypoints — there is no
// second guard.
import "../scripts/test/preload.mjs";
