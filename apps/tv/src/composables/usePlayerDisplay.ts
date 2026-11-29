import type { Ref } from 'vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

type Orientation = 'landscape' | 'portrait'
type LockableOrientation = ScreenOrientation & {
  lock?: (orientation: Orientation) => Promise<void>
}
type FullscreenVideo = HTMLVideoElement & {
  webkitDisplayingFullscreen?: boolean
  webkitEnterFullscreen?: () => void
  webkitExitFullscreen?: () => void
}

export function usePlayerDisplay(video: Ref<HTMLVideoElement | undefined>, web: boolean) {
  const phone = ref(false)
  const portraitViewport = ref(false)
  const orientation = ref<Orientation>('landscape')
  const fullscreen = ref(false)
  const supported = ref(false)
  const rotation = computed(() => {
    if (!phone.value || portraitViewport.value === (orientation.value === 'portrait'))
      return 0
    return portraitViewport.value ? 90 : -90
  })

  const nativeVideo = () => video.value as FullscreenVideo | undefined
  const pageFullscreen = () => document.fullscreenElement === document.documentElement

  function syncFullscreen() {
    const player = nativeVideo()
    fullscreen.value = pageFullscreen() || player?.webkitDisplayingFullscreen === true
    supported.value
      = document.fullscreenEnabled === true
        || (typeof player?.webkitEnterFullscreen === 'function' && player.readyState >= 1)
  }

  function toggleOrientation() {
    orientation.value = orientation.value === 'landscape' ? 'portrait' : 'landscape'
  }

  async function toggleFullscreen() {
    const player = nativeVideo()
    try {
      if (pageFullscreen())
        await document.exitFullscreen()
      else if (player?.webkitDisplayingFullscreen)
        player.webkitExitFullscreen?.()
      else if (document.fullscreenEnabled)
        await document.documentElement.requestFullscreen()
      else if (player?.webkitEnterFullscreen)
        player.webkitEnterFullscreen()
      else return false
      return true
    }
    catch {
      return false
    }
  }

  watch([fullscreen, orientation], () => {
    if (!phone.value || !pageFullscreen())
      return

    const screenOrientation = screen.orientation as LockableOrientation | undefined
    // The rotated layout also works when the browser denies an OS orientation lock.
    void screenOrientation?.lock?.(orientation.value).catch(() => {})
  })

  let detach: (() => void) | undefined
  onMounted(() => {
    if (!web)
      return

    const portrait = matchMedia('(orientation: portrait)')
    const handset = matchMedia('(pointer: coarse) and (max-width: 640px), (pointer: coarse) and (max-height: 640px)')
    const syncViewport = () => {
      phone.value = handset.matches
      portraitViewport.value = portrait.matches
    }
    const player = nativeVideo()
    const videoEvents = ['loadedmetadata', 'emptied', 'webkitbeginfullscreen', 'webkitendfullscreen']

    syncViewport()
    syncFullscreen()
    const queries = [portrait, handset]
    for (const query of queries) {
      if (typeof query.addEventListener === 'function')
        query.addEventListener('change', syncViewport)
      else query.addListener(syncViewport)
    }
    document.addEventListener('fullscreenchange', syncFullscreen)
    videoEvents.forEach(event => player?.addEventListener(event, syncFullscreen))

    detach = () => {
      for (const query of queries) {
        if (typeof query.removeEventListener === 'function')
          query.removeEventListener('change', syncViewport)
        else query.removeListener(syncViewport)
      }
      document.removeEventListener('fullscreenchange', syncFullscreen)
      videoEvents.forEach(event => player?.removeEventListener(event, syncFullscreen))
      if (fullscreen.value)
        void toggleFullscreen()
    }
  })
  onBeforeUnmount(() => detach?.())

  return { phone, orientation, rotation, fullscreen, supported, toggleOrientation, toggleFullscreen }
}
