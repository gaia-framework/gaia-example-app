#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { defaultProjectName } from '../infra/compose/self-hosted/project-name.ts';

const app = fileURLToPath(new URL('../', import.meta.url));
const host = resolve(process.env.GAIA_HOST_DIR || join(homedir(), '.gaia', 'example-app'));
const recipe = join(app, 'infra', 'compose', 'self-hosted');
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GAIA_HOST_DIR: host,
  // Older private env files predate the saved Compose project name.
  GAIA_DEFAULT_PROJECT_NAME: defaultProjectName(host),
  BASE_IMAGE: process.env.GAIA_BASE_IMAGE ?? process.env.BASE_IMAGE,
  GAIA_PACKAGE_DIR: process.env.GAIA_PACKAGE_DIR && resolve(process.env.GAIA_PACKAGE_DIR),
};

function docker(args: string[]): void {
  execFileSync('docker', args, { cwd: app, env, stdio: 'inherit' });
}

function hasLocalImage(name: string): boolean {
  const result = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', name], { env, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status === 0) return true;
  if (/No such (image|object):/i.test(result.stderr)) return false;
  throw new Error(result.stderr.trim() || 'Docker could not inspect ' + name);
}

function buildBeforeInitialization(): void {
  const project = process.env.COMPOSE_PROJECT_NAME || defaultProjectName(host);
  const image = process.env.GAIA_BACKEND_IMAGE || project + '-backend:local';
  const args = ['build', '--target', 'self-hosted', '-t', image];
  if (env.BASE_IMAGE) args.push('--build-arg', 'BASE_IMAGE=' + env.BASE_IMAGE);
  if (process.env.GAIA_PACKAGE_DIR) args.push('--build-context', 'gaia-packages=' + resolve(process.env.GAIA_PACKAGE_DIR));
  docker([...args, '.']);
}

function composeServices(args: string[]): Record<string, { image: string }> {
  const output = execFileSync('docker', [...args, 'config', '--format', 'json'], { cwd: app, env, encoding: 'utf8' });
  return JSON.parse(output).services;
}

async function ownerEmail(): Promise<string> {
  if (process.env.GAIA_OWNER_EMAIL) return process.env.GAIA_OWNER_EMAIL;
  if (!process.stdin.isTTY) throw new Error('Set GAIA_OWNER_EMAIL for first start.');
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await input.question('Initial owner email: ');
  } finally {
    input.close();
  }
}

async function operate(command: 'up' | 'build' | 'init' | 'ps' | 'stop'): Promise<void> {
  const envFile = join(host, '.env');
  if (!existsSync(envFile)) {
    if (command === 'build') return buildBeforeInitialization();
    if (command !== 'up' && command !== 'init') throw new Error('This installation has not been initialized.');
    execFileSync(process.execPath, [join(recipe, 'init.ts'), await ownerEmail(), host], { stdio: 'inherit' });
  }
  if (command === 'init') return;

  const args = ['compose', '--env-file', envFile, '-f', join(recipe, 'compose.yaml')];
  if (env.GAIA_PACKAGE_DIR) args.push('-f', join(recipe, 'compose.local-packages.yaml'));
  const baseArgs = [...args];
  const override = join(host, 'compose.override.yaml');
  if (existsSync(override)) args.push('-f', override);
  if (command === 'build') return docker([...args, 'build', 'backend']);
  if (command !== 'up') {
    docker([...args, command]);
    return;
  }

  ensureImages(args, baseArgs, override);
  docker([...args, 'up', '-d', '--wait', 'db', 'redis']);
  docker([...args, 'run', '--rm', '--no-deps', '-T', '-e', 'DATABASE_MIGRATIONS_MODE=auto',
    '--entrypoint', 'gaia-backend', 'backend', 'migrate']);
  docker([...args, 'up', '-d', '--wait']);
}

function ensureImages(args: string[], baseArgs: string[], override: string): void {
  const services = composeServices(args);
  const frontend = services.frontend.image;
  if (!hasLocalImage(frontend)) throw new Error('Load the frontend image and set GAIA_FRONTEND_IMAGE to its tag: ' + frontend);
  if (!hasLocalImage(services.backend.image)) {
    if (existsSync(override)) {
      const baseImage = composeServices(baseArgs).backend.image;
      if (services.backend.image !== baseImage) throw new Error('Load the backend image selected by your override: ' + services.backend.image);
    }
    docker([...args, 'build', 'backend']);
  }
}

const command = process.argv[2];
if (command === 'up' || command === 'init' || command === 'build' || command === 'ps' || command === 'stop') await operate(command);
else throw new Error('Usage: node scripts/self-host.ts init|up|build|stop|ps');
