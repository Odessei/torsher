import type { Ref } from 'vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

type AirPlayVideo = HTMLVideoElement & {
  webkitShowPlaybackTargetPicker?: () => void
  webkitCurrentPlaybackTargetIsWireless?: boolean
}

interface CastSession {
  loadMedia: (request: CastLoadRequest) => Promise<void>
}

interface CastLoadRequest {
  currentTime: number
  autoplay: boolean
}

interface CastContext {
  setOptions: (options: { receiverApplicationId: string }) => void
  getCastState: () => string
  requestSession: () => Promise<void>
  getCurrentSession: () => CastSession | null
  endCurrentSession: (stopCasting: boolean) => void
  addEventListener: (event: string, listener: () => void) => void
  removeEventListener: (event: string, listener: () => void) => void
}

interface RemotePlayer {
  isConnected: boolean
  isPaused: boolean
  currentTime: number
}

interface RemoteController {
  addEventListener: (event: string, listener: () => void) => void
  removeEventListener: (event: string, listener: () => void) => void
  playOrPause: () => void
  seek: () => void
}

interface CastWindow {
  __onGCastApiAvailable?: (available: boolean) => void
  cast?: {
    framework: {
      CastContext: { getInstance: () => CastContext }
      RemotePlayer: new () => RemotePlayer
      RemotePlayerController: new (player: RemotePlayer) => RemoteController
    }
  }
  chrome?: {
    cast?: {
      media: {
        DEFAULT_MEDIA_RECEIVER_APP_ID: string
        MediaInfo: new (url: string, contentType: string) => unknown
        LoadRequest: new (media: unknown) => CastLoadRequest
      }
    }
  }
}

const sdkUrl
  = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1'
const castState = 'caststatechanged'
const remoteEvents = [
  'isConnectedChanged',
  'currentTimeChanged',
  'isPausedChanged',
]
let sdk: Promise<CastWindow> | undefined

function loadCast(): Promise<CastWindow> {
  if (sdk)
    return sdk
  const host = window as unknown as CastWindow
  sdk = new Promise((resolve, reject) => {
    if (host.cast && host.chrome?.cast) {
      resolve(host)
      return
    }
    const script = document.createElement('script')
    const previous = host.__onGCastApiAvailable
    const timer = window.setTimeout(finish, 10000, false)
    function finish(available: boolean) {
      window.clearTimeout(timer)
      host.__onGCastApiAvailable = previous
      if (available && host.cast && host.chrome?.cast)
        resolve(host)
      else reject(new Error('Google Cast unavailable'))
    }
    host.__onGCastApiAvailable = finish
    script.src = sdkUrl
    script.async = true
    script.onerror = () => finish(false)
    document.head.append(script)
  })
  return sdk
}

export function useTvOutput(
  video: Ref<HTMLVideoElement | undefined>,
  enabled: boolean,
  onRemoteState: (position: number, paused: boolean) => void,
) {
  const castAvailable = ref(false)
  const casting = ref(false)
  const airPlaying = ref(false)
  const busy = ref(false)
  const airPlay = computed(
    () =>
      enabled
      && !!(video.value as AirPlayVideo | undefined)
        ?.webkitShowPlaybackTargetPicker,
  )
  let host: CastWindow | undefined
  let context: CastContext | undefined
  let remote: RemotePlayer | undefined
  let controller: RemoteController | undefined
  let disposed = false
  let generation = 0
  let activeMedia: string | undefined

  function discovery() {
    const state = context?.getCastState()
    castAvailable.value = !!state && state !== 'NO_DEVICES_AVAILABLE'
  }

  function remoteChanged() {
    if (!activeMedia || !remote)
      return
    if (!remote.isConnected) {
      activeMedia = undefined
      casting.value = false
      return
    }
    onRemoteState(remote.currentTime, remote.isPaused)
  }

  function stop() {
    generation++
    if (activeMedia)
      context?.endCurrentSession(true)
    activeMedia = undefined
    casting.value = false
  }

  onMounted(async () => {
    // iOS uses the system AirPlay picker. Avoid loading the Cast SDK there.
    if (
      !enabled
      || !window.isSecureContext
      || !/Chrome\//.test(navigator.userAgent)
      || /iPhone|iPad|iPod/.test(navigator.userAgent)
    ) {
      return
    }
    try {
      host = await loadCast()
      if (disposed)
        return
      const framework = host.cast!.framework
      context = framework.CastContext.getInstance()
      context.setOptions({
        receiverApplicationId:
          host.chrome!.cast!.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
      })
      context.addEventListener(castState, discovery)
      discovery()
      remote = new framework.RemotePlayer()
      controller = new framework.RemotePlayerController(remote)
      for (const event of remoteEvents)
        controller.addEventListener(event, remoteChanged)
    }
    catch {}
  })

  watch(video, (element, _previous, cleanup) => {
    const el = element as AirPlayVideo | undefined
    if (!enabled || !el?.webkitShowPlaybackTargetPicker) {
      airPlaying.value = false
      return
    }
    const changed = () => {
      airPlaying.value = !!el?.webkitCurrentPlaybackTargetIsWireless
    }
    changed()
    el?.addEventListener(
      'webkitcurrentplaybacktargetiswirelesschanged',
      changed,
    )
    cleanup(() =>
      el?.removeEventListener(
        'webkitcurrentplaybacktargetiswirelesschanged',
        changed,
      ),
    )
  })

  async function send(sessionId: string, position: number, paused: boolean) {
    const media = host?.chrome?.cast?.media
    if (!context || !media || busy.value)
      return
    if (casting.value) {
      stop()
      return
    }
    busy.value = true
    const run = generation
    try {
      // Opening the picker must happen in the click's user activation.
      if (!context.getCurrentSession()) {
        try {
          await context.requestSession()
        }
        catch (err) {
          if ((err as { code?: string } | null)?.code === 'cancel')
            return
          throw err
        }
      }
      const response = await fetch(
        `/api/playback/${encodeURIComponent(sessionId)}/cast`,
        { method: 'POST' },
      )
      if (!response.ok)
        throw new Error('Cast stream unavailable')
      const output = (await response.json()) as {
        url: string
        contentType: string
      }
      if (disposed || run !== generation)
        return
      const session = context.getCurrentSession()
      if (!session)
        throw new Error('Cast session unavailable')
      const url = new URL(output.url, location.origin)
      if (url.origin !== location.origin)
        throw new Error('Unexpected Cast stream origin')
      const request = new media.LoadRequest(
        new media.MediaInfo(url.href, output.contentType),
      )
      request.currentTime = Math.max(0, position)
      request.autoplay = !paused
      await session.loadMedia(request)
      if (disposed || run !== generation) {
        context.endCurrentSession(true)
        return
      }
      activeMedia = sessionId
      casting.value = true
      video.value?.pause()
    }
    finally {
      busy.value = false
    }
  }

  onBeforeUnmount(() => {
    disposed = true
    stop()
    context?.removeEventListener(castState, discovery)
    for (const event of remoteEvents)
      controller?.removeEventListener(event, remoteChanged)
  })

  return {
    airPlay,
    airPlaying,
    castAvailable,
    casting,
    busy,
    send,
    stop,
    pickAirPlay: () =>
      (
        video.value as AirPlayVideo | undefined
      )?.webkitShowPlaybackTargetPicker?.(),
    toggle: () => controller?.playOrPause(),
    seek(time: number) {
      if (!remote || !controller)
        return
      remote.currentTime = time
      controller.seek()
    },
  }
}
