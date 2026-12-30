import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { addCommand, detectPackageManager, quoteWindowsArg, spawnAwait } from '../src/orchestrate/pm'

const tempDirs: string[] = []

afterAll(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

async function projectWith(lockfiles: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'uni-desktop-pm-'))
  tempDirs.push(dir)
  for (const name of lockfiles) await writeFile(join(dir, name), '')
  return dir
}

describe('detectPackageManager', () => {
  it('detects from lockfiles and defaults to npm', async () => {
    expect(detectPackageManager(await projectWith(['pnpm-lock.yaml']))).toBe('pnpm')
    expect(detectPackageManager(await projectWith(['yarn.lock']))).toBe('yarn')
    expect(detectPackageManager(await projectWith(['bun.lockb']))).toBe('bun')
    expect(detectPackageManager(await projectWith([]))).toBe('npm')
    expect(detectPackageManager(await projectWith(['package-lock.json']))).toBe('npm')
  })

  it('walks up to the nearest lockfile for workspace members', async () => {
    const parent = await projectWith(['pnpm-lock.yaml'])
    const child = join(parent, 'packages', 'app')
    await mkdir(child, { recursive: true })
    expect(detectPackageManager(child)).toBe('pnpm')
  })
})

describe('addCommand', () => {
  it('maps dev-dependency installs to package manager commands', () => {
    expect(addCommand('pnpm', ['electron'])).toEqual({ cmd: 'pnpm', args: ['add', '-D', 'electron'] })
    expect(addCommand('npm', ['electron'])).toEqual({ cmd: 'npm', args: ['install', '--save-dev', 'electron'] })
    expect(addCommand('yarn', ['a', 'b'])).toEqual({ cmd: 'yarn', args: ['add', '-D', 'a', 'b'] })
    expect(addCommand('bun', ['electron'])).toEqual({ cmd: 'bun', args: ['add', '-d', 'electron'] })
  })
})

describe('quoteWindowsArg', () => {
  it.each([
    ['plain', 'plain'],
    ['C:\\Program Files\\nodejs\\node.exe', '"C:\\Program Files\\nodejs\\node.exe"'],
    ['--config', '--config'],
    ['D:\\my app\\dist\\electron-builder.json', '"D:\\my app\\dist\\electron-builder.json"'],
    ['has"quote', '"has""quote"'],
    ['nospace"q x', '"nospace""q x"'],
  ])('quotes %j → %j', (input, expected) => {
    expect(quoteWindowsArg(input)).toBe(expected)
  })
})

describe('spawnAwait', () => {
  it('runs process.execPath directly when shell is false', async () => {
    await expect(
      spawnAwait(process.execPath, ['-e', 'process.exit(0)'], { cwd: process.cwd(), shell: false }),
    ).resolves.toBeUndefined()
  })

  it('quotes cmd and args on win32 only when shell is enabled', async () => {
    const spawnMock = vi.fn(() => {
      const child = new EventEmitter()
      queueMicrotask(() => child.emit('exit', 0))
      return child
    })
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.resetModules()
    vi.doMock('node:child_process', () => ({ spawn: spawnMock }))
    try {
      const { spawnAwait: mockedSpawnAwait } = await import('../src/orchestrate/pm')
      await mockedSpawnAwait('C:\\Program Files\\nodejs\\node.exe', ['--config', 'D:\\my app\\config.json'], { cwd: 'D:\\my app' })
      expect(spawnMock).toHaveBeenLastCalledWith(
        '"C:\\Program Files\\nodejs\\node.exe"',
        ['--config', '"D:\\my app\\config.json"'],
        { cwd: 'D:\\my app', stdio: 'inherit', shell: true },
      )

      await mockedSpawnAwait('C:\\Program Files\\nodejs\\node.exe', ['--config', 'D:\\my app\\config.json'], { cwd: 'D:\\my app', shell: false })
      expect(spawnMock).toHaveBeenLastCalledWith(
        'C:\\Program Files\\nodejs\\node.exe',
        ['--config', 'D:\\my app\\config.json'],
        { cwd: 'D:\\my app', stdio: 'inherit', shell: false },
      )
    }
    finally {
      vi.doUnmock('node:child_process')
      vi.resetModules()
      platformSpy.mockRestore()
    }
  })
})
