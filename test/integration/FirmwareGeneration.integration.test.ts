import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { initEmbeddedProject } from '@gaia-framework/device-runtime-cli';

const packageDirectory = path.dirname(fileURLToPath(import.meta.resolve('@gaia-framework/device-runtime-cli')));

const projects = [
  { target: 'uno-r4-wifi', name: 'workbench-uno', template: 'UnoR4WifiLed.ino', hasSdk: true },
  { target: 'uno-r4-serial', name: 'workbench-uno-serial', template: 'UnoR4SerialBridge.ino', hasSdk: false },
];

for (const project of projects) {
  test(`${project.target} generates from the installed CLI without replacing provisioning`, async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gaia-app-firmware-'));
    t.after(() => rm(directory, { recursive: true, force: true }));

    const output = path.join(directory, project.name);
    const options = { target: project.target, name: project.name, out: output };
    await initEmbeddedProject(options);

    const sketch = await readFile(path.join(output, `${project.name}.ino`), 'utf8');
    const template = await readFile(path.join(packageDirectory, 'templates', project.target, project.template), 'utf8');
    assert.equal(sketch, template);

    if (project.hasSdk) {
      const sdkDirectory = path.join(packageDirectory, 'firmware-kit-src');

      for (const filename of await readdir(sdkDirectory)) {
        assert.deepEqual(
          await readFile(path.join(output, 'src', 'gaia', filename)),
          await readFile(path.join(sdkDirectory, filename)),
          `Generated SDK differs from the installed package: ${filename}`,
        );
      }

      const config = path.join(output, 'gaia_config.h');
      const localProvisioning = '// Test-only provisioning sentinel; not a real device key.\n';
      await assert.rejects(access(config), { code: 'ENOENT' });

      await writeFile(config, localProvisioning);
      await initEmbeddedProject(options);

      assert.equal(await readFile(config, 'utf8'), localProvisioning);
    } else {
      await assert.rejects(access(path.join(output, 'src', 'gaia')), { code: 'ENOENT' });
    }
  });
}
