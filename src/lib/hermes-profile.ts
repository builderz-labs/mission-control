import path from 'node:path'
import { resolveWithin } from '@/lib/paths'

/**
 * Directory for a Hermes agent profile: always a direct child of
 * <home>/.hermes/profiles. The agent name is user input, so path separators,
 * dot segments and NUL are rejected instead of being resolved.
 */
export function resolveHermesProfileDir(homeDir: string, name: string): string {
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0')
  ) {
    throw new Error('Invalid agent name for a Hermes profile')
  }
  const root = path.join(homeDir, '.hermes', 'profiles')
  const dir = resolveWithin(root, name)
  if (path.dirname(dir) !== path.resolve(root)) {
    throw new Error('Invalid agent name for a Hermes profile')
  }
  return dir
}
