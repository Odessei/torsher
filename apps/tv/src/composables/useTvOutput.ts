import type { ReceiverTrack, TvCaption } from '../lib/tvCaptions.ts'
import {
  captionTag,
  receiverSelection,
  selectAirPlay,
  tvManifest,
  vttUrl,
} from '../lib/tvCaptions.ts'
import type { Ref } from 'vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

type AirPlayVideo = HTMLVideoElement & {
  webkitShowPlaybackTargetPicker?: () => void
  webkitCurrentPlaybackTargetIsWireless?: boolean
}

interface CastSession {
  getMediaSession: () => {
    media: { tracks?: ReceiverTrack[] }
    activeTrackIds?: number[]
    editTracksInfo: (
      request: unknown,
      success: () => void,
      error: () => void,
    ) => void
  } | null
  loadMedia: (request: CastLoadRequest) => Promise<void>
}

interface CastLoadRequest {
  activeTrackIds?: number[]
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
        MediaInfo: new (
          url: string,
          contentType: string,
        ) => { tracks?: ReceiverTrack[] }
        Track: new (id: number, type: string) => ReceiverTrack
        TrackType: { TEXT: string }
        TextTrackType: { SUBTITLES: string }
        EditTracksInfoRequest: new (ids: number[]) => unknown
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

export async function receiverSource(sessionId: string) {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), 5000)
  try {
    const response = await fetch(
      `/api/playback/${encodeURIComponent(sessionId)}/cast`,
      { method: 'POST', signal: controller.signal },
    )
    if (!response.ok)
      throw new Error('Cast stream unavailable')
    const output = (await response.json()) as {
      url: string
      contentType: string
    }
    const url = new URL(output.url, location.origin)
    if (url.origin !== location.origin)
      throw new Error('Unexpected Cast stream origin')
    return { url, contentType: output.contentType }
  }
  finally {
    window.clearTimeout(timer)
  }
}

export function useTvOutput(
  video: Ref<HTMLVideoElement | undefined>,
  enabled: boolean,
  captions: Ref<{
    session?: string
    direct: boolean
    tracks: TvCaption[]
    selected: string | null
  }>,
  onCaptionError: () => void,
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
  let change = 0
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
    change++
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

  async function updateCaptions() {
    const run = ++change
    const media = host?.chrome?.cast?.media
    if (!media || !casting.value || !activeMedia)
      return
    const id = captions.value.selected
    // HLS tracks can appear after loadMedia has resolved.
    for (let i = 0; i < 9; i++) {
      if (run !== change || !casting.value || disposed)
        return
      const result = context?.getCurrentSession()?.getMediaSession()
      const tracks = result?.media.tracks ?? []
      const active = result?.activeTrackIds ?? []
      const next = receiverSelection(tracks, active, id)
      if (result && next && tracks.some(track => track.type === 'TEXT')) {
        if (
          next.length === active.length
          && next.every(n => active.includes(n))
        ) {
          return
        }
        try {
          await new Promise<void>((resolve, reject) =>
            result.editTracksInfo(
              new media.EditTracksInfoRequest(next),
              resolve,
              reject,
            ),
          )
        }
        catch {
          if (run === change)
            onCaptionError()
        }
        return
      }
      if (!id && !captions.value.tracks.length)
        return
      await new Promise(resolve => setTimeout(resolve, 350))
    }
    if (run === change && id)
      onCaptionError()
  }
  watch(
    () => captions.value.selected,
    () => {
      if (casting.value)
        void updateCaptions()
    },
  )

  watch(
    [video, airPlaying, captions],
    ([el, wireless, state], _, cleanup) => {
      if (!enabled || !airPlay.value || !el?.textTracks || !state.session)
        return
      const id = wireless ? state.selected : null
      let sidecar: HTMLTrackElement | undefined
      if (id && state.direct && el.src) {
        const track = state.tracks.find(t => t.id === id)
        sidecar = document.createElement('track')
        sidecar.kind = 'subtitles'
        sidecar.label = captionTag(id)
        sidecar.srclang = track?.language || 'und'
        sidecar.src = vttUrl(
          new URL(el.src, location.origin),
          state.session,
          id,
        )
        sidecar.onerror = onCaptionError
        el.append(sidecar)
      }
      const apply = () => selectAirPlay(el.textTracks, id)
      el.textTracks.addEventListener('addtrack', apply)
      el.addEventListener('loadedmetadata', apply)
      apply()
      const timer
        = id
          && window.setTimeout(() => {
            if (!selectAirPlay(el.textTracks, id))
              onCaptionError()
          }, 3000)
      cleanup(() => {
        if (timer)
          window.clearTimeout(timer)
        el.textTracks.removeEventListener('addtrack', apply)
        el.removeEventListener('loadedmetadata', apply)
        if (sidecar) {
          sidecar.onerror = null
          sidecar.remove()
        }
      })
    },
    { flush: 'post' },
  )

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
      const { url, contentType } = await receiverSource(sessionId)
      if (disposed || run !== generation)
        return
      const session = context.getCurrentSession()
      if (!session)
        throw new Error('Cast session unavailable')
      const state = captions.value
      const hls = contentType === 'application/vnd.apple.mpegurl'
      const info = new media.MediaInfo(
        hls && state.tracks.length
          ? tvManifest(url.href, state.selected)
          : url.href,
        contentType,
      )
      if (!hls && state.tracks.length) {
        info.tracks = state.tracks.map((item, i) => {
          const track = new media.Track(i + 1, media.TrackType.TEXT)
          track.trackContentId = vttUrl(url, sessionId, item.id)
          track.trackContentType = 'text/vtt'
          track.subtype = media.TextTrackType.SUBTITLES
          track.name = `${item.title || item.language || ''} ${captionTag(item.id)}`
          track.language = item.language || 'und'
          return track
        })
      }
      const request = new media.LoadRequest(info)
      if (info.tracks && !hls) {
        request.activeTrackIds = receiverSelection(
          info.tracks,
          [],
          state.selected,
        )
      }
      request.currentTime = Math.max(0, position)
      request.autoplay = !paused
      await session.loadMedia(request)
      if (disposed || run !== generation) {
        context.endCurrentSession(true)
        return
      }
      activeMedia = sessionId
      casting.value = true
      void updateCaptions()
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
