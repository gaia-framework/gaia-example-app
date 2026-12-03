import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("the installed Pi runtime archive contains native helpers and installer targets", async () => {
  const entryPath = fileURLToPath(import.meta.resolve("@gaia-framework/raspberry-pi-runtime"));
  const distributionDirectory = path.dirname(entryPath);
  const requiredAssets = [
    "camera/rpicamWhipPublisherHelper.py",
    "hardware/pi-gpiod-helper.py",
    "installation/install-systemd.sh",
    "installation/install-whip.sh",
    "installation/install-whip-compat.sh",
  ];

  for (const asset of requiredAssets) {
    const stats = await fs.stat(path.join(distributionDirectory, asset));
    assert.equal(stats.isFile(), true, `${asset} must be packaged as a file`);
    assert.ok(stats.size > 0, `${asset} must not be empty`);
  }
});

test("app compatibility scripts forward to the installed Pi runtime", async () => {
  const appRoot = fileURLToPath(new URL("../../", import.meta.url));
  const forwarders = [
    "install-pi-systemd.sh",
    "install-pi-whip.sh",
    "install-pi-whip-compat.sh",
  ];

  for (const forwarder of forwarders) {
    const contents = await fs.readFile(path.join(appRoot, "scripts", forwarder), "utf8");
    assert.match(contents, /@gaia-framework\/raspberry-pi-runtime\/dist\/installation/);
  }

  const hostLauncher = await fs.readFile(path.join(appRoot, "scripts", "gaia-device-app.sh"), "utf8");
  assert.match(hostLauncher, /build\/device-runtimes\/bin\/gaia-device\.js/);
  assert.match(hostLauncher, /exec node/);
});

for (const overridden of [false, true]) {
  test(`Pi service installer selects the ${overridden ? "overridden" : "wrapper"} deployment consistently`, {
    skip: process.platform === "win32" && "Bash deployment paths are exercised in Linux validation",
  }, async context => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gaia-pi-service-"));

    context.after(async () => {
      assert.equal(path.dirname(root), os.tmpdir());
      assert.ok(path.basename(root).startsWith("gaia-pi-service-"));
      await fs.rm(root, { recursive: true, force: true });
    });

    const original = path.join(root, "original app");
    const selected = overridden ? path.join(root, "selected app") : original;
    const wrapper = path.join(original, "scripts/install-pi-systemd.sh");
    const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

    await fs.mkdir(path.dirname(wrapper), { recursive: true });
    await fs.copyFile(path.join(repositoryRoot, "scripts/install-pi-systemd.sh"), wrapper);

    for (const directory of new Set([original, selected])) {
      const installer = path.join(directory, "node_modules/@gaia-framework/raspberry-pi-runtime/dist/installation/install-systemd.sh");

      await fs.mkdir(path.dirname(installer), { recursive: true });
      await fs.writeFile(installer, `#!/usr/bin/env bash
set -eu
printf 'installer=%s\\nhost=%s\\nworking=%s\\nargument=%s\\n' \\
  "$0" "$GAIA_DEVICE_HOST_BIN" "$GAIA_DEVICE_RUNTIME_WORKING_DIRECTORY" "$1"
`);
    }

    const environment = { ...process.env };

    delete environment.GAIA_DEVICE_RUNTIME_APP_DIR;

    if (overridden) {
      environment.GAIA_DEVICE_RUNTIME_APP_DIR = selected;
    }

    const output = execFileSync("bash", [wrapper, "--example"], { env: environment, encoding: "utf8" });

    assert.equal(output, [
      `installer=${selected}/node_modules/@gaia-framework/raspberry-pi-runtime/dist/installation/install-systemd.sh`,
      `host=${selected}/scripts/gaia-device-app.sh`,
      `working=${selected}`,
      "argument=--example",
      "",
    ].join("\n"));
  });
}
