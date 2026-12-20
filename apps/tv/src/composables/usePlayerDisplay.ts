import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

type Orientation = 'landscape' | 'portrait'

export function usePlayerDisplay(web: boolean) {
  const phone = ref(false)
  const portraitViewport = ref(false)
  const orientation = ref<Orientation>('landscape')
  const rotation = computed(() => {
    if (!phone.value || portraitViewport.value === (orientation.value === 'portrait'))
      return 0
    return portraitViewport.value ? 90 : -90
  })

  function toggleOrientation() {
    orientation.value = orientation.value === 'landscape' ? 'portrait' : 'landscape'
  }

  let detach: (() => void) | undefined
  onMounted(() => {
    if (!web || typeof matchMedia !== 'function')
      return

    const portrait = matchMedia('(orientation: portrait)')
    const handset = matchMedia('(pointer: coarse) and (max-width: 640px), (pointer: coarse) and (max-height: 640px)')
    const syncViewport = () => {
      phone.value = handset.matches
      portraitViewport.value = portrait.matches
    }

    syncViewport()
    const queries = [portrait, handset]
    for (const query of queries) {
      if (typeof query.addEventListener === 'function')
        query.addEventListener('change', syncViewport)
      else query.addListener(syncViewport)
    }
    detach = () => {
      for (const query of queries) {
        if (typeof query.removeEventListener === 'function')
          query.removeEventListener('change', syncViewport)
        else query.removeListener(syncViewport)
      }
    }
  })
  onBeforeUnmount(() => detach?.())

  return { phone, orientation, rotation, toggleOrientation }
}
