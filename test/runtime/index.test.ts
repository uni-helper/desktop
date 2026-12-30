import type { BakedDesktopConfig } from '../../src/baked'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseDesktopFileUrl, toDesktopFileUrl } from '../../src/shared/protocol'

const state = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (event: unknown, ...args: any[]) => unknown>(),
  protocolHandlers: new Map<string, (request: Request) => Promise<Response>>(),
  windowOptions: undefined as Record<string, any> | undefined,
  window: undefined as any,
  openExternalUrls: [] as string[],
  quit: vi.fn(),
  requestSingleInstanceLock: vi.fn(() => true),
  registerSchemes: vi.fn(),
  trayInstances: [] as any[],
  trayMenus: [] as any[],
  appListeners: new Map<string, ((...args: any[]) => void)[]>(),
  updaterListeners: new Map<string, ((...args: any[]) => void)[]>(),
  updaterCheck: vi.fn<() => Promise<unknown>>(() => Promise.reject(new Error('electron-updater unavailable in tests'))),
}))

function emitAppEvent(event: string, ...args: any[]): void {
  for (const listener of state.appListeners.get(event) ?? [])
    listener(...args)
}

function emitUpdaterEvent(event: string, ...args: any[]): void {
  for (const listener of state.updaterListeners.get(event) ?? [])
    listener(...args)
}

let userDataPath = ''
const tempDirs: string[] = []

vi.mock('electron', async () => {
  // The factory is hoisted above the imports, so `EventEmitter` must be pulled
  // in here instead of referencing the module-level import.
  const { EventEmitter } = await import('node:events')
  class FakeWebContents extends EventEmitter {
    setWindowOpenHandler = vi.fn()
    openDevTools = vi.fn()
    send = vi.fn()
  }
  class FakeBrowserWindow extends EventEmitter {
    webContents = new FakeWebContents()
    loadURL = vi.fn(async () => {})
    loadFile = vi.fn(async () => {})
    focus = vi.fn()
    show = vi.fn()
    restore = vi.fn()
    hide = vi.fn()
    minimize = vi.fn()
    maximize = vi.fn()
    unmaximize = vi.fn()
    isMinimized = vi.fn(() => false)
    isMaximized = vi.fn(() => false)
    isDestroyed = vi.fn(() => false)
    close = vi.fn()
    constructor(options: Record<string, any>) {
      super()
      state.windowOptions = options
      state.window = this
    }
  }
  return {
    app: {
      getPath: vi.fn(() => userDataPath),
      setName: vi.fn(),
      requestSingleInstanceLock: state.requestSingleInstanceLock,
      whenReady: vi.fn(() => Promise.resolve()),
      on: (event: string, listener: (...args: any[]) => void) => {
        const listeners = state.appListeners.get(event) ?? []
        listeners.push(listener)
        state.appListeners.set(event, listeners)
      },
      quit: state.quit,
    },
    BrowserWindow: FakeBrowserWindow,
    ipcMain: { handle: (channel: string, handler: any) => state.ipcHandlers.set(channel, handler) },
    protocol: {
      registerSchemesAsPrivileged: state.registerSchemes,
      handle: (scheme: string, handler: any) => state.protocolHandlers.set(scheme, handler),
    },
    shell: {
      openExternal: vi.fn(async (url: string) => { state.openExternalUrls.push(url) }),
      openPath: vi.fn(async () => ''),
    },
    Menu: {
      buildFromTemplate: vi.fn((t: any) => {
        state.trayMenus.push(t)
        return t
      }),
    },
    Tray: class {
      setContextMenu = vi.fn()
      setToolTip = vi.fn()
      on = vi.fn()
      destroy = vi.fn()
      constructor() {
        state.trayInstances.push(this)
      }
    },
  }
})

// `electron-updater` requires the real `electron` package, whose index.js
// downloads the binary on first require (electron 45 ships no postinstall).
// That download alone outlives the 5s test timeout on CI, so the updater is
// stubbed to reject: the failure path this suite cares about.
vi.mock('electron-updater', () => ({
  autoUpdater: {
    currentVersion: { version: '1.0.0' },
    on: (event: string, listener: (...args: any[]) => void) => {
      const listeners = state.updaterListeners.get(event) ?? []
      listeners.push(listener)
      state.updaterListeners.set(event, listeners)
    },
    checkForUpdates: () => state.updaterCheck(),
  },
}))

let runtime: typeof import('../../src/runtime/index')

beforeEach(async () => {
  vi.resetModules()
  // Disconnect listeners live on the real process and would pile up across
  // tests (the runtime registers one per boot); keep the count per-test exact.
  process.removeAllListeners('disconnect')
  state.ipcHandlers.clear()
  state.protocolHandlers.clear()
  state.windowOptions = undefined
  state.window = undefined
  state.openExternalUrls = []
  state.quit.mockClear()
  state.registerSchemes.mockClear()
  state.trayInstances.length = 0
  state.trayMenus.length = 0
  state.appListeners.clear()
  state.updaterListeners.clear()
  state.updaterCheck.mockImplementation(() => Promise.reject(new Error('electron-updater unavailable in tests')))
  state.requestSingleInstanceLock.mockReturnValue(true)
  userDataPath = await mkdtemp(join(tmpdir(), 'uni-desktop-runtime-'))
  tempDirs.push(userDataPath)
  runtime = await import('../../src/runtime/index')
})

afterAll(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

function bakedFixture(): BakedDesktopConfig {
  return {
    appName: 'runtime-test-app',
    window: {
      title: 'Runtime Test',
      width: 420,
      height: 760,
      center: true,
      resizable: true,
      fullscreen: false,
      frame: true,
      autoHideMenuBar: true,
      show: true,
      alwaysOnTop: false,
      kiosk: false,
    },
    dev: { openDevtools: false },
    tray: false,
    updater: false,
    icon: 'icon.png',
  }
}

function savedRoot(): string {
  return join(userDataPath, 'uni-desktop-files')
}

/** Boot the app and wait for the whenReady work (protocol + window) to land. */
async function boot(): Promise<void> {
  runtime.createDesktopApp(bakedFixture())
  await vi.waitFor(() => expect(state.protocolHandlers.has('desktop-file')).toBe(true))
}

describe('saved-file ipc handlers', () => {
  it('saveFile writes bytes into the managed directory', async () => {
    await boot()
    const handler = state.ipcHandlers.get('desktop:uni:saveFile')!

    const result = await handler({}, { bytes: new TextEncoder().encode('png-bytes'), mime: 'image/png' }) as { savedFilePath: string }

    expect(result.savedFilePath.startsWith('desktop-file://f/')).toBe(true)
    const names = (await readdir(savedRoot())).filter(name => name.endsWith('.png'))
    expect(names).toHaveLength(1)
    const savedPath = parseDesktopFileUrl(result.savedFilePath)
    expect(savedPath.startsWith(savedRoot())).toBe(true)
    expect(await readFile(savedPath, 'utf8')).toBe('png-bytes')
  })

  it('saveFile rejects non-bytes payloads', async () => {
    await boot()
    const handler = state.ipcHandlers.get('desktop:uni:saveFile')!

    await expect(handler({}, { bytes: 'nope' })).rejects.toThrow()
    await expect(handler({}, null)).rejects.toThrow()
  })

  it('saveFile derives docx from the OOXML mime', async () => {
    await boot()
    const handler = state.ipcHandlers.get('desktop:uni:saveFile')!

    const result = await handler({}, {
      bytes: new TextEncoder().encode('docx-bytes'),
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    }) as { savedFilePath: string }

    const savedPath = parseDesktopFileUrl(result.savedFilePath)
    expect(savedPath.endsWith('.docx')).toBe(true)
  })

  it('saveFile prefers an explicit fileName extension', async () => {
    await boot()
    const handler = state.ipcHandlers.get('desktop:uni:saveFile')!

    const named = await handler({}, {
      bytes: new TextEncoder().encode('docx-bytes'),
      mime: 'application/octet-stream',
      fileName: '报告最终版.docx',
    }) as { savedFilePath: string }
    expect(parseDesktopFileUrl(named.savedFilePath).endsWith('.docx')).toBe(true)

    const nameless = await handler({}, {
      bytes: new TextEncoder().encode('raw-bytes'),
      fileName: 'noext',
    }) as { savedFilePath: string }
    const savedPath = parseDesktopFileUrl(nameless.savedFilePath)
    expect(extname(savedPath)).toBe('')
  })

  it('getSavedFileInfo and removeSavedFile reject paths outside the managed directory', async () => {
    await boot()
    const outsidePath = join(userDataPath, 'outside.txt')
    await writeFile(outsidePath, 'x')

    const infoHandler = state.ipcHandlers.get('desktop:uni:getSavedFileInfo')!
    const removeHandler = state.ipcHandlers.get('desktop:uni:removeSavedFile')!
    await expect(infoHandler({}, { filePath: outsidePath })).rejects.toThrow('outside the managed directories')
    await expect(removeHandler({}, { filePath: outsidePath })).rejects.toThrow('outside the managed directories')
  })

  it('removeSavedFile rejects traversal via a desktop-file url', async () => {
    await boot()
    const handler = state.ipcHandlers.get('desktop:uni:removeSavedFile')!

    await expect(handler({}, { filePath: `desktop-file://f/${encodeURIComponent('../../etc')}` }))
      .rejects
      .toThrow()
  })

  it('removeSavedFile rejects a symlink escaping the root', async () => {
    await boot()
    const outsidePath = join(userDataPath, 'outside.txt')
    await writeFile(outsidePath, 'x')
    await mkdir(savedRoot(), { recursive: true })
    await symlink(outsidePath, join(savedRoot(), 'link.txt'))

    const handler = state.ipcHandlers.get('desktop:uni:removeSavedFile')!
    await expect(handler({}, { filePath: join(savedRoot(), 'link.txt') })).rejects.toThrow('outside the managed directories')
  })

  it('openDocument opens a contained file', async () => {
    await boot()
    const electron = await import('electron')
    await mkdir(savedRoot(), { recursive: true })
    const docPath = join(savedRoot(), 'doc.txt')
    await writeFile(docPath, 'doc')
    const handler = state.ipcHandlers.get('desktop:uni:openDocument')!

    vi.mocked(electron.shell.openPath).mockResolvedValueOnce('')
    await expect(handler({}, { filePath: docPath })).resolves.toEqual({})

    vi.mocked(electron.shell.openPath).mockResolvedValueOnce('access denied')
    await expect(handler({}, { filePath: docPath })).rejects.toThrow('access denied')
  })

  it('handlers reject non-object payloads', async () => {
    await boot()
    const handler = state.ipcHandlers.get('desktop:uni:getSavedFileInfo')!

    await expect(handler({}, 'str')).rejects.toThrow()
    await expect(handler({}, [1])).rejects.toThrow()
  })

  it('saveFile rejects oversized payloads', async () => {
    await boot()
    const handler = state.ipcHandlers.get('desktop:uni:saveFile')!

    await expect(handler({}, { bytes: new Uint8Array(runtime.MAX_SAVE_BYTES + 1), mime: 'image/png' }))
      .rejects
      .toThrow('exceeds')
  })

  it('saveFile enforces the file count cap', async () => {
    await boot()
    await mkdir(savedRoot(), { recursive: true })
    for (let index = 0; index < runtime.MAX_SAVED_FILES; index++)
      await writeFile(join(savedRoot(), `f${index}.txt`), 'x')
    const handler = state.ipcHandlers.get('desktop:uni:saveFile')!

    await expect(handler({}, { bytes: new Uint8Array(1), mime: 'image/png' }))
      .rejects
      .toThrow('full')
  })

  it('getSavedFileList and getSavedFileInfo report createTime in Unix seconds', async () => {
    await boot()
    const saveHandler = state.ipcHandlers.get('desktop:uni:saveFile')!
    const listHandler = state.ipcHandlers.get('desktop:uni:getSavedFileList')!
    const infoHandler = state.ipcHandlers.get('desktop:uni:getSavedFileInfo')!

    const { savedFilePath } = await saveHandler({}, { bytes: new Uint8Array([1, 2, 3]), mime: 'image/png' }) as { savedFilePath: string }
    const nowSeconds = Math.floor(Date.now() / 1000)

    const { fileList } = await listHandler({}, undefined) as { fileList: Array<{ filePath: string, size: number, createTime: number }> }
    expect(fileList).toHaveLength(1)
    expect(Math.abs(fileList[0]!.createTime - nowSeconds)).toBeLessThan(60)

    const info = await infoHandler({}, { filePath: savedFilePath }) as { size: number, createTime: number }
    expect(info.size).toBe(3)
    expect(Math.abs(info.createTime - nowSeconds)).toBeLessThan(60)
  })

  it('saveFile still succeeds under the caps', async () => {
    await boot()
    const handler = state.ipcHandlers.get('desktop:uni:saveFile')!

    await expect(handler({}, { bytes: new TextEncoder().encode('png-bytes'), mime: 'image/png' }))
      .resolves
      .toMatchObject({ savedFilePath: expect.stringMatching(/^desktop-file:\/\/f\//) })
  })
})

describe('desktop-file protocol', () => {
  it('serves a file inside the root with its content type', async () => {
    await boot()
    await mkdir(savedRoot(), { recursive: true })
    const filePath = join(savedRoot(), 'pic.png')
    const content = new TextEncoder().encode('png-bytes')
    await writeFile(filePath, content)
    const handler = state.protocolHandlers.get('desktop-file')!

    const response = await handler(new Request(toDesktopFileUrl(filePath)))

    expect(response.status).toBe(200)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(content)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(response.headers.get('content-length')).toBe(String(content.byteLength))
  })

  it('serves HTTP Range requests with 206 and rejects unsatisfiable ranges with 416', async () => {
    await boot()
    await mkdir(savedRoot(), { recursive: true })
    const filePath = join(savedRoot(), 'clip.mp4')
    await writeFile(filePath, '0123456789')
    const handler = state.protocolHandlers.get('desktop-file')!
    const url = toDesktopFileUrl(filePath)

    const slice = await handler(new Request(url, { headers: { range: 'bytes=0-3' } }))
    expect(slice.status).toBe(206)
    expect(slice.headers.get('content-range')).toBe('bytes 0-3/10')
    expect(slice.headers.get('content-length')).toBe('4')
    expect(slice.headers.get('accept-ranges')).toBe('bytes')
    expect(await slice.text()).toBe('0123')

    const fromStart = await handler(new Request(url, { headers: { range: 'bytes=4-' } }))
    expect(fromStart.status).toBe(206)
    expect(fromStart.headers.get('content-range')).toBe('bytes 4-9/10')
    expect(await fromStart.text()).toBe('456789')

    const suffix = await handler(new Request(url, { headers: { range: 'bytes=-5' } }))
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get('content-range')).toBe('bytes 5-9/10')
    expect(await suffix.text()).toBe('56789')

    const invalid = await handler(new Request(url, { headers: { range: 'bytes=100-200' } }))
    expect(invalid.status).toBe(416)
    expect(invalid.headers.get('content-range')).toBe('bytes */10')
  })

  it('404 for a missing file', async () => {
    await boot()
    const handler = state.protocolHandlers.get('desktop-file')!

    const response = await handler(new Request(toDesktopFileUrl(join(savedRoot(), 'missing.png'))))

    expect(response.status).toBe(404)
  })

  it('403 for a file outside the root', async () => {
    await boot()
    await mkdir(savedRoot(), { recursive: true })
    const outsidePath = join(userDataPath, 'outside.png')
    await writeFile(outsidePath, 'x')
    const handler = state.protocolHandlers.get('desktop-file')!

    const response = await handler(new Request(toDesktopFileUrl(outsidePath)))

    expect(response.status).toBe(403)
  })

  it('404 for a malformed url', async () => {
    await boot()
    const handler = state.protocolHandlers.get('desktop-file')!

    // The runtime only reads `request.url`, so a plain object stands in for a
    // Request when the scheme cannot be constructed in this environment.
    const response = await handler({ url: 'desktop-file://f/' } as Request)

    expect(response.status).toBe(404)
  })
})

describe('navigation hardening', () => {
  function navigate(url: string): { preventDefault: ReturnType<typeof vi.fn> } {
    const event = { preventDefault: vi.fn() }
    state.window.webContents.emit('will-navigate', event, url)
    return event
  }

  it('packaged mode blocks file navigation outside the app web dir', async () => {
    await boot()

    const event = navigate('file:///etc/index.html')

    expect(event.preventDefault).toHaveBeenCalled()
    expect(state.openExternalUrls).toEqual([])
  })

  it('packaged mode navigates within the app web dir', async () => {
    await boot()

    // The containment check compares parsed paths only, so the target file
    // does not need to exist.
    const webDir = join(fileURLToPath(new URL('../../src', import.meta.url)), 'web')
    const event = navigate(pathToFileURL(join(webDir, 'index.html')).href)

    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('prefix lookalikes are blocked', async () => {
    vi.stubEnv('DESKTOP_DEV_URL', 'http://localhost:5173')
    await boot()

    const evilHost = navigate('http://localhost:5173.evil.com/')
    const evilUserInfo = navigate('http://localhost:5173@evil.com/')

    expect(evilHost.preventDefault).toHaveBeenCalled()
    expect(evilUserInfo.preventDefault).toHaveBeenCalled()
    vi.unstubAllEnvs()
  })

  it('openExternal only receives web schemes', async () => {
    vi.stubEnv('DESKTOP_DEV_URL', 'http://localhost:5173')
    await boot()

    const onOpen = state.window.webContents.setWindowOpenHandler.mock.calls[0]?.[0] as (details: { url: string }) => { action: string }
    const result = onOpen({ url: 'file:///etc/passwd' })

    expect(result).toEqual({ action: 'deny' })
    expect(state.openExternalUrls).toEqual([])
    vi.unstubAllEnvs()
  })

  it('dev mode navigates within the dev url', async () => {
    vi.stubEnv('DESKTOP_DEV_URL', 'http://localhost:5173')
    await boot()

    const event = navigate('http://localhost:5173/page')

    expect(event.preventDefault).not.toHaveBeenCalled()
    vi.unstubAllEnvs()
  })

  it('dev mode blocks and opens other urls', async () => {
    vi.stubEnv('DESKTOP_DEV_URL', 'http://localhost:5173')
    await boot()

    const event = navigate('https://example.com')

    expect(event.preventDefault).toHaveBeenCalled()
    expect(state.openExternalUrls).toContain('https://example.com')
    vi.unstubAllEnvs()
  })

  it('window open handler denies external urls', async () => {
    vi.stubEnv('DESKTOP_DEV_URL', 'http://localhost:5173')
    await boot()

    const onOpen = state.window.webContents.setWindowOpenHandler.mock.calls[0]?.[0] as (details: { url: string }) => { action: string }
    const result = onOpen({ url: 'https://example.com' })

    expect(result).toEqual({ action: 'deny' })
    expect(state.openExternalUrls).toContain('https://example.com')
    vi.unstubAllEnvs()
  })

  it('creates the window with the safe webPreferences and packaged web entry', async () => {
    await boot()

    // vite-node gives the module a real `__dirname` (its own source directory),
    // so the pins anchor on that directory instead of a packaged-app path: the
    // layout contract is `preload` next to the main bundle and `web/` one level up.
    const runtimeDir = fileURLToPath(new URL('../../src/runtime', import.meta.url))
    expect(state.windowOptions!.webPreferences).toEqual({
      preload: join(runtimeDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    })
    expect(state.window.loadFile).toHaveBeenCalledWith(join(runtimeDir, '..', 'web', 'index.html'))
  })
})

describe('window control handlers', () => {
  it('minimize, toggleMaximize and close drive the main window', async () => {
    await boot()

    await state.ipcHandlers.get('desktop:window:minimize')!({})
    expect(state.window.minimize).toHaveBeenCalled()

    const toggle = state.ipcHandlers.get('desktop:window:toggleMaximize')!
    await toggle({})
    expect(state.window.maximize).toHaveBeenCalled()

    state.window.isMaximized.mockReturnValue(true)
    await toggle({})
    expect(state.window.unmaximize).toHaveBeenCalled()

    await state.ipcHandlers.get('desktop:window:close')!({})
    expect(state.window.close).toHaveBeenCalled()
  })

  it('window control handlers no-op without a window', async () => {
    await boot()
    state.window.emit('closed')
    state.window = undefined

    // The handlers are synchronous no-ops; ipcMain wraps their return value.
    expect(() => state.ipcHandlers.get('desktop:window:minimize')!({})).not.toThrow()
    expect(() => state.ipcHandlers.get('desktop:window:toggleMaximize')!({})).not.toThrow()
    expect(() => state.ipcHandlers.get('desktop:window:close')!({})).not.toThrow()
  })
})

describe('app lifecycle', () => {
  it('quits when another instance holds the lock', async () => {
    state.requestSingleInstanceLock.mockReturnValue(false)

    runtime.createDesktopApp(bakedFixture())

    expect(state.quit).toHaveBeenCalled()
    expect(state.windowOptions).toBeUndefined()
  })

  it('registers the privileged scheme before ready', async () => {
    await boot()

    expect(state.registerSchemes).toHaveBeenCalledWith([
      { scheme: 'desktop-file', privileges: { secure: true, supportFetchAPI: true, stream: true } },
    ])
  })

  it('quits when the dev ipc channel disconnects', async () => {
    boot()
    await vi.waitFor(() => expect(state.protocolHandlers.has('desktop-file')).toBe(true))

    process.emit('disconnect')
    process.emit('disconnect')

    // Electron ignores repeat quits, so both emissions must reach the guard.
    expect(state.quit).toHaveBeenCalledTimes(2)
  })

  it('getUpdateManager state handler returns no event without an updater', async () => {
    await boot()
    const handler = state.ipcHandlers.get('desktop:uni:getUpdateManager')!

    await expect(handler({}, undefined)).resolves.toEqual({ event: null })
  })

  it('applyUpdate fails without a downloaded update', async () => {
    await boot()
    const handler = state.ipcHandlers.get('desktop:uni:applyUpdate')!

    await expect(handler({}, undefined)).rejects.toThrow('no downloaded update')
  })

  it('forwards updater events and reports the downloaded version', async () => {
    state.updaterCheck.mockResolvedValueOnce(undefined)
    runtime.createDesktopApp({ ...bakedFixture(), updater: { autoDownload: true } })
    await vi.waitFor(() => expect(state.updaterListeners.has('update-downloaded')).toBe(true))

    emitUpdaterEvent('update-available')
    expect(state.window.webContents.send).toHaveBeenLastCalledWith('desktop:updater:event', { type: 'updateAvailable' })

    emitUpdaterEvent('update-not-available')
    expect(state.window.webContents.send).toHaveBeenLastCalledWith('desktop:updater:event', { type: 'updateNotAvailable' })

    emitUpdaterEvent('update-downloaded', { version: '2.0.0' })
    expect(state.window.webContents.send).toHaveBeenLastCalledWith('desktop:updater:event', { type: 'updateReady', version: '2.0.0' })

    const getState = state.ipcHandlers.get('desktop:uni:getUpdateManager')!
    await expect(getState({}, undefined)).resolves.toEqual({ event: { type: 'updateReady', version: '2.0.0' } })
  })
})

describe('fs manager prototype', () => {
  it('readFile returns bytes for a file inside the root', async () => {
    await boot()
    await mkdir(savedRoot(), { recursive: true })
    const filePath = join(savedRoot(), 'doc.txt')
    await writeFile(filePath, 'managed-content')
    const handler = state.ipcHandlers.get('desktop:uni:fs:readFile')!

    const res = await handler({}, { filePath }) as { data: ArrayBuffer }

    expect(new TextDecoder().decode(new Uint8Array(res.data))).toBe('managed-content')
  })

  it('writeFile overwrites an existing file inside the root', async () => {
    await boot()
    await mkdir(savedRoot(), { recursive: true })
    const filePath = join(savedRoot(), 'doc.txt')
    await writeFile(filePath, 'old')
    const handler = state.ipcHandlers.get('desktop:uni:fs:writeFile')!

    await expect(handler({}, { filePath, data: new TextEncoder().encode('new') })).resolves.toEqual({})
    expect(await readFile(filePath, 'utf8')).toBe('new')
  })

  it('fs handlers reject paths outside the root and traversal urls', async () => {
    await boot()
    await mkdir(savedRoot(), { recursive: true })
    const outsidePath = join(userDataPath, 'outside.txt')
    await writeFile(outsidePath, 'x')
    const read = state.ipcHandlers.get('desktop:uni:fs:readFile')!
    const write = state.ipcHandlers.get('desktop:uni:fs:writeFile')!

    await expect(read({}, { filePath: outsidePath })).rejects.toThrow('outside the managed directories')
    await expect(write({}, { filePath: `desktop-file://f/${encodeURIComponent('../../etc')}`, data: new Uint8Array(1) }))
      .rejects
      .toThrow()
    await expect(write({}, { filePath: join(savedRoot(), 'missing.txt'), data: new Uint8Array(1) }))
      .rejects
      .toThrow()
  })
})

describe('tray actions', () => {
  async function bootWithTray(): Promise<any[]> {
    runtime.createDesktopApp({
      ...bakedFixture(),
      tray: {
        icon: 'tray-icon.png',
        menu: [
          { label: 'Show', action: 'show' },
          { label: 'Quit', action: 'quit' },
          { role: 'quit' },
        ],
      },
    })
    await vi.waitFor(() => expect(state.trayInstances).toHaveLength(1))
    return state.trayMenus.at(-1) ?? []
  }

  it('tray menu actions dispatch', async () => {
    const template = await bootWithTray()

    expect(template[0]).toMatchObject({ label: 'Show' })
    template[0].click()
    expect(state.window.show).toHaveBeenCalled()
    expect(state.window.focus).toHaveBeenCalled()

    template[1].click()
    expect(state.quit).toHaveBeenCalled()

    // A role item keeps Electron's built-in behavior: no click handler.
    expect(template[2]).toMatchObject({ role: 'quit' })
    expect(template[2].click).toBeUndefined()
  })

  it('check-for-updates warns instead of throwing without electron-updater availability', async () => {
    runtime.createDesktopApp({
      ...bakedFixture(),
      tray: { icon: 'tray-icon.png', menu: [{ label: 'Update', action: 'check-for-updates' }] },
    })
    await vi.waitFor(() => expect(state.trayInstances).toHaveLength(1))

    // The action is fire-and-forget: it must not reject into the menu click.
    expect(() => state.trayMenus.at(-1)![0].click()).not.toThrow()
  })

  it('recreates the main window from tray show after close', async () => {
    runtime.createDesktopApp({
      ...bakedFixture(),
      tray: { icon: 'tray-icon.png', menu: [{ label: 'Show', action: 'show' }] },
    })
    await vi.waitFor(() => expect(state.trayInstances).toHaveLength(1))
    const firstWindow = state.window

    firstWindow.emit('closed')
    state.trayMenus.at(-1)![0].click()

    expect(state.window).not.toBe(firstWindow)
    expect(state.window.loadFile).toHaveBeenCalled()
  })
})

describe('close to tray', () => {
  function closeEvent() {
    return { preventDefault: vi.fn() }
  }

  it('closeToTray hides instead of closing until a real quit', async () => {
    runtime.createDesktopApp({
      ...bakedFixture(),
      tray: { icon: 'tray-icon.png' },
      window: { ...bakedFixture().window, closeToTray: true },
    })
    await vi.waitFor(() => expect(state.windowOptions).toBeDefined())

    let event = closeEvent()
    state.window.emit('close', event)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(state.window.hide).toHaveBeenCalled()

    emitAppEvent('before-quit')
    event = closeEvent()
    state.window.emit('close', event)
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('closeToTray restores hidden windows on activate and second-instance', async () => {
    runtime.createDesktopApp({
      ...bakedFixture(),
      tray: { icon: 'tray-icon.png' },
      window: { ...bakedFixture().window, closeToTray: true },
    })
    await vi.waitFor(() => expect(state.windowOptions).toBeDefined())

    state.window.emit('close', closeEvent())
    state.window.isMinimized.mockReturnValue(true)

    emitAppEvent('activate')
    expect(state.window.restore).toHaveBeenCalledTimes(1)
    expect(state.window.show).toHaveBeenCalledTimes(1)
    expect(state.window.focus).toHaveBeenCalledTimes(1)

    emitAppEvent('second-instance')
    expect(state.window.show).toHaveBeenCalledTimes(2)
    expect(state.window.focus).toHaveBeenCalledTimes(2)
  })

  it('closeToTray without a tray keeps default close', async () => {
    runtime.createDesktopApp({
      ...bakedFixture(),
      tray: false,
      window: { ...bakedFixture().window, closeToTray: true },
    })
    await vi.waitFor(() => expect(state.windowOptions).toBeDefined())

    const event = closeEvent()
    state.window.emit('close', event)
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('closeToTray absent keeps default close', async () => {
    await boot()

    const event = closeEvent()
    state.window.emit('close', event)
    expect(event.preventDefault).not.toHaveBeenCalled()
  })
})
