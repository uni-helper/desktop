import type { UpdaterEvent } from '../channels'
import type { DesktopBridge } from '../types'
import { getBridge } from '../bridge'
import { shimChannels, updaterChannels } from '../channels'
import { invokeUniApi } from '../result'

interface UpdateManager {
  onCheckForUpdate: (callback: (res: { hasUpdate: boolean }) => void) => void
  onUpdateReady: (callback: (res: { errMsg: string, version?: string }) => void) => void
  onUpdateFailed: (callback: (res: { errMsg: string }) => void) => void
  applyUpdate: () => Promise<unknown> | undefined
}

let cachedBridge: DesktopBridge | undefined
let cachedManager: UpdateManager | undefined

/**
 * Desktop `uni.getUpdateManager()`: uni-spec shape over the electron-updater
 * bridge. Pure-browser opens have no bridge: the factory returns undefined
 * and `patchUni` skips it, matching uni-h5's missing implementation.
 *
 * Cached per bridge reference so repeated calls share one `onUpdaterEvent`
 * subscription instead of leaking preload listeners.
 */
export function getUpdateManager(): UpdateManager | undefined {
  const bridge = getBridge()
  if (!bridge)
    return undefined
  if (bridge === cachedBridge && cachedManager)
    return cachedManager

  const listeners = {
    checkForUpdate: [] as ((res: { hasUpdate: boolean }) => void)[],
    updateReady: [] as ((res: { errMsg: string, version?: string }) => void)[],
    updateFailed: [] as ((res: { errMsg: string }) => void)[],
  }
  let lastEvent: UpdaterEvent | undefined
  let receivedLiveEvent = false

  const deliver = (event: UpdaterEvent): void => {
    lastEvent = event
    if (event.type === 'updateAvailable')
      listeners.checkForUpdate.forEach(callback => callback({ hasUpdate: true }))
    else if (event.type === 'updateNotAvailable')
      listeners.checkForUpdate.forEach(callback => callback({ hasUpdate: false }))
    else if (event.type === 'updateReady')
      listeners.updateReady.forEach(callback => callback({ errMsg: 'ok', version: event.version }))
    else if (event.type === 'updateFailed')
      listeners.updateFailed.forEach(callback => callback({ errMsg: event.message }))
  }

  // Register through the preload hook, then pull the last event (late subscribe).
  bridge.onUpdaterEvent?.((event: unknown) => {
    receivedLiveEvent = true
    deliver(event as UpdaterEvent)
  })
  void bridge.invoke(shimChannels.getUpdateManager)
    .then((res) => {
      if (receivedLiveEvent)
        return
      const event = (res as { event?: UpdaterEvent | null })?.event
      if (event)
        deliver(event)
    })
    .catch(() => {})

  const manager: UpdateManager = {
    onCheckForUpdate: (callback) => {
      listeners.checkForUpdate.push(callback)
      if (lastEvent?.type === 'updateAvailable')
        queueMicrotask(() => callback({ hasUpdate: true }))
      else if (lastEvent?.type === 'updateNotAvailable')
        queueMicrotask(() => callback({ hasUpdate: false }))
    },
    onUpdateReady: (callback) => {
      listeners.updateReady.push(callback)
      if (lastEvent?.type === 'updateReady') {
        const version = lastEvent.version
        queueMicrotask(() => callback({ errMsg: 'ok', version }))
      }
    },
    onUpdateFailed: (callback) => {
      listeners.updateFailed.push(callback)
      if (lastEvent?.type === 'updateFailed') {
        const message = lastEvent.message
        queueMicrotask(() => callback({ errMsg: message }))
      }
    },
    applyUpdate: () => invokeUniApi('applyUpdate', {}, async () => {
      await bridge.invoke(updaterChannels.applyUpdate)
      return {}
    }),
  }

  cachedBridge = bridge
  cachedManager = manager
  return manager
}
