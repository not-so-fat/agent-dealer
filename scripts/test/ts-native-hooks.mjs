// NOT-1085: resolve hook for running the TypeScript suite on Node's native
// type stripping/transform instead of tsx.
//
// The codebase imports siblings with `.js` specifiers (tsc convention:
// `./foo.js` means `./foo.ts` in source). tsx rewrites those at load time;
// Node's native TypeScript support does not, so this hook maps a `.js`
// specifier to the `.ts` (then `.tsx`) sibling when one exists on disk.
// Everything else resolves normally. Pair with
// `--experimental-transform-types`, which (unlike strip-only mode) also
// handles parameter properties and enums used in the server sources.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export async function resolve(specifier, context, nextResolve) {
  if (
    specifier.endsWith(".js") &&
    !specifier.endsWith(".mjs") &&
    !specifier.endsWith(".cjs") &&
    context.parentURL?.startsWith("file:")
  ) {
    const stem = specifier.slice(0, -".js".length);
    for (const ext of [".ts", ".tsx", ".mts"]) {
      const candidate = new URL(stem + ext, context.parentURL);
      try {
        if (existsSync(fileURLToPath(candidate))) {
          return { url: candidate.href, shortCircuit: true };
        }
      } catch {
        // Non-file URL or locked path: fall through to default resolution.
      }
    }
  }
  return nextResolve(specifier, context);
}
