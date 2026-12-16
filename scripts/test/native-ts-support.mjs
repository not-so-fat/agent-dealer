// Capability probe for Node's native TypeScript transform-types support.
// `--experimental-transform-types` exists only on Node 22.6+ (and later
// majors); this repo supports Node >=20 (package `engines`), where passing
// the flag makes node exit with "bad option" before any test runs. Probe
// the real capability once instead of guessing from the version string:
// spawn the same node binary with the flag and an empty program, and treat
// a zero exit as supported. Any spawn failure or non-zero exit means the
// caller must fall back to tsx.
import { spawnSync } from "node:child_process";

export function supportsNativeTransformTypes(nodePath = process.execPath) {
  try {
    const result = spawnSync(
      nodePath,
      [
        "--experimental-transform-types",
        "--disable-warning=ExperimentalWarning",
        "-e",
        "",
      ],
      { timeout: 10_000, stdio: "ignore" },
    );
    return result.status === 0;
  } catch {
    return false;
  }
}
