import type { BuildContext, BuildFailure, Plugin } from 'esbuild'
import type { BakedDesktopConfig } from '../baked'
import { join } from 'node:path'
import { build, context } from 'esbuild'
import { DesktopError } from '../error'
import { logger } from '../log'
import { MAIN_BUNDLE_FILE, PRELOAD_BUNDLE_FILE } from '../shared/paths'

// `electron` must stay a runtime require; electron-updater is bundled only when
// the updater is enabled so the packaged app (which ships no node_modules) can
// still auto-update without forcing default projects to install it.
const ELECTRON_EXTERNALS = ['electron']
const UPDATER_DISABLED_EXTERNALS = ['electron', 'electron-updater']

function isMissingUpdaterError(error: unknown): boolean {
  const errors = (error as Partial<BuildFailure> | undefined)?.errors
  return Array.isArray(errors) && errors.some(item => item.text.includes('Could not resolve "electron-updater"'))
}

export interface BundleEntryOptions {
  /** Absolute path to the main process entry (template or custom) */
  entryPath: string
  /** Directory receiving `main.cjs` */
  outDir: string
  baked: BakedDesktopConfig
  /** esbuild aliases, used by tests to map workspace sources */
  alias?: Record<string, string>
  watch?: boolean
  onRebuild?: () => void
}

export interface BundlePreloadOptions {
  /** Directory containing the `preload.ts` template */
  templateDir: string
  /** Directory receiving `preload.cjs` */
  outDir: string
  /** esbuild aliases, used by tests to map workspace sources */
  alias?: Record<string, string>
}

function watchPlugin(onRebuild: () => void): Plugin {
  let initial = true
  return {
    name: 'uni-desktop-watch',
    setup(build) {
      build.onEnd((result) => {
        if (result.errors.length > 0) {
          logger.error('main process rebuild failed:', result.errors[0]?.text)
          return
        }
        // The initial build's output is exactly what `dev` spawns with, and its
        // completion races the electron spawn: firing a restart on it would
        // kill the app right after launch, whichever order they finish in.
        if (initial) {
          initial = false
          return
        }
        onRebuild()
      })
    },
  }
}

export async function bundleEntry(options: BundleEntryOptions): Promise<BuildContext | undefined> {
  const buildOptions = {
    entryPoints: [options.entryPath],
    bundle: true,
    platform: 'node' as const,
    format: 'cjs' as const,
    target: 'node18',
    outfile: join(options.outDir, MAIN_BUNDLE_FILE),
    external: options.baked.updater === false ? UPDATER_DISABLED_EXTERNALS : ELECTRON_EXTERNALS,
    alias: options.alias,
    resolveExtensions: ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.json', '.css'],
    define: { __DESKTOP_CONFIG__: JSON.stringify(options.baked) },
    logLevel: 'silent' as const,
    plugins: options.watch ? [watchPlugin(() => options.onRebuild?.())] : undefined,
  }

  if (!options.watch) {
    try {
      await build(buildOptions)
    }
    catch (error) {
      if (options.baked.updater !== false && isMissingUpdaterError(error))
        throw new DesktopError('updater is enabled, but `electron-updater` is not installed. Run `pnpm add -D electron-updater` in your project first.')
      throw error
    }
    return undefined
  }

  const ctx = await context(buildOptions)
  await ctx.watch()
  return ctx
}

export async function bundlePreload(options: BundlePreloadOptions): Promise<void> {
  await build({
    entryPoints: [join(options.templateDir, 'preload.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    outfile: join(options.outDir, PRELOAD_BUNDLE_FILE),
    external: ['electron'],
    alias: options.alias,
    logLevel: 'silent',
  })
}
