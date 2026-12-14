import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { defaultProjectName } from './project-name.ts';

function createAuthSecrets() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const kid = randomUUID();
  return {
    AUTH_ACCESS_TOKEN_ACTIVE_KID: kid,
    AUTH_ACCESS_TOKEN_PRIVATE_KEY_PEM_BASE64: Buffer.from(privateKey).toString('base64'),
    AUTH_ACCESS_TOKEN_PUBLIC_KEYS_JSON: JSON.stringify({ [kid]: Buffer.from(publicKey).toString('base64') }),
    AUTH_REFRESH_TOKEN_HMAC_KEY: randomBytes(48).toString('base64url'),
    AUTH_CSRF_HMAC_KEY: randomBytes(48).toString('base64url'),
  };
}

const resume = process.argv[2] === '--resume';
if (resume && process.argv.length !== 4) throw new Error('Usage: init.ts --resume <interrupted-host-directory>');
const email = resume ? undefined : process.argv[2];
const directory = process.argv[3] ?? join(homedir(), '.gaia', 'example-app');
const domain = email?.slice(email.indexOf('@') + 1) ?? '';
if (!resume && (!email || !/^[^\s@'"\\#$]+@[^\s@'"\\#$]+$/.test(email) || !domain.slice(1, -1).includes('.'))) {
  throw new Error('Usage: node init.ts <initial-owner-email> [new-host-directory] or init.ts --resume <interrupted-host-directory>');
}

// Resolve existing directory aliases before checking the destination. Parents
// that do not exist yet are appended to their nearest existing ancestor.
async function canonicalDirectory(directory: string): Promise<string> {
  try {
    return await realpath(directory);
  } catch (error) {
    const parent = dirname(directory);
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT') || parent === directory) throw error;
    return join(await canonicalDirectory(parent), basename(directory));
  }
}

function requireDedicatedDirectory(target: string, protectedDirectories: string[]): void {
  const containsProtectedDirectory = protectedDirectories.some(path => {
    const child = relative(target, path);
    return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
  });
  if (target === parse(target).root || containsProtectedDirectory) {
    throw new Error('Choose a dedicated host directory outside the ancestry of your home and working directory.');
  }
}

const requested = resolve(directory);
if (/[\r\n]/.test(requested)) throw new Error('Use a host directory without line breaks.');
const protectedDirectories = [homedir(), process.cwd()];
requireDedicatedDirectory(requested, protectedDirectories);
// Keep the final component unresolved so lstat still rejects a symlink at the host itself.
const parent = await canonicalDirectory(dirname(requested));
const target = join(parent, basename(requested));
requireDedicatedDirectory(target, await Promise.all(protectedDirectories.map(canonicalDirectory)));
const existing = await lstat(target).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
if (existing) {
  if (!existing.isDirectory()) throw new Error(`Host path already exists: ${target}`);
  const envFile = await lstat(join(target, '.env')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (envFile) {
    throw new Error(`Host directory already exists: ${target}. Use its existing .env to start GAIA.`);
  }
  if (!resume) {
    throw new Error('Incomplete host directory. Restore .env from backup for an existing deployment. ' +
      'For an interrupted first install with backend.env and no initialized volumes, rerun init.ts with --resume.');
  }
  if (process.getuid && (existing.uid !== process.getuid() || (existing.mode & 0o022) !== 0)) {
    throw new Error('Recovery requires an operator-owned directory with no group or other write access.');
  }
  const files = await readdir(target, { withFileTypes: true });
  const legacyInstall = files.some(file => file.name === 'backend.env') &&
    files.every(file => file.isFile() && ['backend.env', 'config.production.local.yaml'].includes(file.name));
  if (!legacyInstall) throw new Error('Unrecognized host directory. Choose a new directory or restore a complete backup.');
  const settings = parseEnv(await readFile(join(target, 'backend.env'), 'utf8'));
  if (!settings.AUTH_ACCESS_TOKEN_ACTIVE_KID || !settings.AUTH_ACCESS_TOKEN_PRIVATE_KEY_PEM_BASE64) {
    throw new Error('Recovery requires the original GAIA backend.env from the interrupted installation.');
  }
} else if (resume) {
  throw new Error('Use --resume only for an interrupted first installation with an existing backend.env.');
}
await mkdir(parent, { recursive: true, mode: 0o700 });
const staging = await mkdtemp(join(parent, '.gaia-init-'));
const privateFile = { flag: 'wx', mode: 0o600 };

try {
  const secret = () => randomBytes(32).toString('hex');

  const template = await readFile(new URL('.env.example', import.meta.url), 'utf8');
  const path = requested.split(sep).join('/').replaceAll("'", String.raw`\'`);
  const project = process.env.COMPOSE_PROJECT_NAME || defaultProjectName(requested);
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw new Error('Invalid COMPOSE_PROJECT_NAME.');
  const host = template
    .replace(/^COMPOSE_PROJECT_NAME=$/m, () => `COMPOSE_PROJECT_NAME=${project}`)
    .replace(/^GAIA_HOST_DIR=$/m, () => `GAIA_HOST_DIR='${path}'`)
    .replace(/^GAIA_DB_ADMIN_PASSWORD=$/m, () => `GAIA_DB_ADMIN_PASSWORD=${secret()}`)
    .replace(/^GAIA_DB_PASSWORD=$/m, () => `GAIA_DB_PASSWORD=${secret()}`);
  await writeFile(join(staging, '.env'), host, privateFile);

  if (!resume) {
    const backend = {
      ...createAuthSecrets(),
      OPENAI_API_KEY: '',
      PASSWORD_RESET_TOKEN_HMAC_KEY: secret(),
      EMAIL_CONFIRMATION_TOKEN_HMAC_KEY: secret(),
      IDENTITY_LINK_TOKEN_HMAC_KEY: secret(),
      INTEGRATION_OAUTH_TOKEN_ENCRYPTION_KEY: secret(),
      TOOL_APPROVALS_PROVIDER_CONTINUATION_ENCRYPTION_KEY: secret(),
      BLOB_STORAGE_DELIVERY_SIGNING_KEY: secret(),
      GAIA_AUTH_EMAIL_ENABLED: 'true',
      INITIAL_OWNER_EMAIL: email,
      INITIAL_OWNER_PASSWORD: `Aa1!${secret()}`,
      BLOB_STORAGE_ENABLED: 'true',
      BLOB_STORAGE_PROVIDER: 'filesystem',
      BLOB_STORAGE_FILESYSTEM_ROOT: '/app/data/blobs',
      BLOB_STORAGE_BUCKET_NAME: 'private',
    };
    const entries = Object.entries(backend).map(([name, value]) => `${name}='${value}'`);
    await writeFile(join(staging, 'backend.env'), entries.join('\n') + '\n', privateFile);
  }
  // A restrictive umask can strip read access for the container's UID.
  // Only the newly generated, empty overlay is shared with that user.
  const configOverride = join(staging, 'config.production.local.yaml');
  await writeFile(configOverride, '{}\n', privateFile);
  await chmod(configOverride, 0o644);

  if (resume) {
    // Legacy installers could stop after saving backend.env. Publish only missing files.
    await link(configOverride, join(target, 'config.production.local.yaml')).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    await link(join(staging, '.env'), join(target, '.env'));
  } else {
    // One same-filesystem rename makes the complete installation visible at once.
    await rename(staging, target);
  }
  console.log(`Initialized ${target}. Find your generated initial owner password in backend.env.`);
  if (!resume) {
    console.log('For chat, set OPENAI_API_KEY in backend.env. For the key-free demo, set OPENAI_LLM_PROVIDER_ENABLED=false and DEFAULT_MODEL=example-provider/approval-demo.');
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}
