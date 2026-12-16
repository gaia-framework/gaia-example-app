import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

interface Manifest {
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  resolutions?: Record<string, string>;
}

function gaiaDependencies(...groups: (Record<string, string> | undefined)[]): string[] {
  return groups.flatMap(group => Object.keys(group ?? {})).filter(name => name.startsWith('@gaia-framework/'));
}

function useLocalPackages(files: string[]): void {
  const manifest: Manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const archives: Record<string, string> = {};
  const required = new Set(gaiaDependencies(manifest.dependencies, manifest.optionalDependencies, manifest.devDependencies));

  for (const file of files) {
    if (!/^[a-z][a-z0-9-]*\.tgz$/.test(file)) {
      throw new Error('Supply only GAIA package archives named <package>.tgz.');
    }
    const path = './.gaia-packages/' + file;
    const name = '@gaia-framework/' + file.slice(0, -4);
    // The Debian builder provides tar here, independently of the caller's PATH.
    const metadata: Manifest = JSON.parse(execFileSync('/bin/tar', ['-xOf', path, 'package/package.json'], { encoding: 'utf8' }));
    if (metadata.name !== name) throw new Error('Package name does not match ' + file);

    archives[name] = 'file:' + path;
    for (const dependency of gaiaDependencies(metadata.dependencies, metadata.optionalDependencies)) {
      required.add(dependency);
    }
  }

  const missing = [...required].filter(name => !archives[name]);
  if (missing.length) throw new Error('Missing private package archives: ' + missing.join(', '));
  manifest.resolutions = { ...manifest.resolutions, ...archives };
  writeFileSync('package.json', JSON.stringify(manifest));
}

const files = readdirSync('.gaia-packages');
const args = ['.yarn/releases/yarn-4.12.0.cjs', 'install'];
if (files.length) {
  useLocalPackages(files);
  process.env.YARN_ENABLE_IMMUTABLE_INSTALLS = 'false';
} else {
  args.push('--immutable');
}
execFileSync(process.execPath, args, { stdio: 'inherit' });
