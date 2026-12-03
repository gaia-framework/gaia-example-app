import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

test("dedicated service preserves only the runtime state needed by the process lease", () => {
  const script = fs.readFileSync(path.join(repositoryRoot, "scripts", "linux-agent-service.sh"), "utf8");

  assert.match(script, /ProtectSystem=strict/);
  assert.match(script, /ReadWritePaths="%s"\\n' "\$\{home\}\/\.gaia\/device-runtimes"/);
  assert.doesNotMatch(script, /NOPASSWD:\s*ALL/);
});

test("service preparation reports missing inputs before resolving their paths", () => {
  const script = fs.readFileSync(path.join(repositoryRoot, "scripts", "linux-agent-service.sh"), "utf8");
  const prepareRuntimePaths = script.slice(
    script.indexOf("prepare_runtime_paths()"),
    script.indexOf("require_root_for_system_service()"),
  );

  assert.ok(prepareRuntimePaths.indexOf('[[ -d "${app_dir}" ]]') >= 0);
  assert.ok(prepareRuntimePaths.indexOf('[[ -f "${config_path}" ]]') >= 0);
  assert.ok(
    prepareRuntimePaths.indexOf('[[ -f "${config_path}" ]]')
      < prepareRuntimePaths.indexOf('config_path="$(readlink -f "${config_path}")"'),
  );
});
