import { createHash } from 'node:crypto';

export function defaultProjectName(hostDirectory: string): string {
  return 'gaia-example-' + createHash('sha256').update(hostDirectory).digest('hex').slice(0, 10);
}
