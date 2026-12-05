import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { base } = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const os = require('node:os') as typeof import('node:os')
  const p = require('node:path') as typeof import('node:path')
  return { base: fs.mkdtempSync(p.join(os.tmpdir(), 'mc-docs-')) }
})
vi.mock('@/lib/config', () => ({ config: { memoryDir: base, memoryAllowedPrefixes: [] } }))

import { isDocsPathAllowed, readDocsContent } from '@/lib/docs-knowledge'

beforeAll(() => {
  mkdirSync(join(base, 'docs'), { recursive: true })
  writeFileSync(join(base, 'docs', 'guide.md'), 'public guide')
  writeFileSync(join(base, 'private-notes.md'), 'must not be readable through the docs API')
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

describe('docs path allow-list', () => {
  it('allows files inside an allowed root', async () => {
    expect(isDocsPathAllowed('docs/guide.md')).toBe(true)
    expect((await readDocsContent('docs/guide.md')).content).toBe('public guide')
  })

  it.each([
    'docs/../private-notes.md',
    'docs/./../private-notes.md',
    'docs/sub/../../private-notes.md',
    'docs\\..\\private-notes.md',
    '/docs/../private-notes.md',
    'docs/..',
    'docs/guide.md\0.txt',
  ])('rejects %j', async (p) => {
    expect(isDocsPathAllowed(p)).toBe(false)
    await expect(readDocsContent(p)).rejects.toThrow('Path not allowed')
  })

  it('rejects paths outside every allowed root', () => {
    expect(isDocsPathAllowed('private-notes.md')).toBe(false)
  })
})
