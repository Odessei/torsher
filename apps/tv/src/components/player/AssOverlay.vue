<script setup lang="ts">
import type JASSUB from 'jassub'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import canvasWorkerUrl from './assCanvas.worker.ts?worker&url'

const props = defineProps<{
  script: string
  seconds: number
  width?: number | null
  height?: number | null
}>()
const emit = defineEmits<{ ready: [value: boolean] }>()
const canvas = ref<HTMLCanvasElement>()
const visible = ref(false)
const canvas2d = window.TorsherShell?.assCanvas2d === true
let renderer: JASSUB | undefined
let disposed = false
let drawing = false
let loaded = ''

function stop() {
  disposed = true
  visible.value = false
  emit('ready', false)
  if (renderer) {
    // Vue owns the canvas. Terminate even if worker initialization is pending.
    renderer._ro.disconnect()
    renderer._worker.terminate()
    renderer = undefined
  }
}

async function draw() {
  if (!renderer || drawing || disposed)
    return
  drawing = true
  const current = renderer
  const { script, seconds } = props
  try {
    await current.ready
    if (disposed)
      return
    const changed = loaded !== script
    if (changed) {
      await current.renderer.setTrack(script)
      loaded = script
    }
    await current.manualRender(
      {
        mediaTime: seconds,
        width: props.width || 1920,
        height: props.height || 1080,
        expectedDisplayTime: performance.now(),
      },
      changed,
    )
    if (!disposed && !visible.value) {
      visible.value = true
      emit('ready', true)
    }
  }
  catch {
    stop()
  }
  finally {
    drawing = false
    if (!disposed && (script !== props.script || seconds !== props.seconds))
      void draw()
  }
}

onMounted(async () => {
  if (
    !canvas.value?.transferControlToOffscreen
    || typeof WebAssembly === 'undefined'
  ) {
    return
  }
  try {
    const [{ default: Renderer }, { default: font }] = await Promise.all([
      import('jassub'),
      import('jassub/dist/default.woff2?url'),
    ])
    if (disposed || !canvas.value)
      return
    renderer = new Renderer({
      ...(canvas2d ? { workerUrl: canvasWorkerUrl } : {}),
      canvas: canvas.value,
      subContent: props.script,
      fonts: [new URL(font, document.baseURI).href],
      queryFonts: false,
      maxRenderHeight: 1080,
      libassMemoryLimit: 32,
      libassGlyphLimit: 1000,
    })
    renderer._worker.addEventListener('error', stop)
    loaded = props.script
    void draw()
  }
  catch {
    stop()
  }
})
watch(() => [props.script, props.seconds], draw)
onBeforeUnmount(stop)
</script>

<template>
  <canvas
    ref="canvas"
    class="ass-overlay"
    :data-renderer="visible && canvas2d ? 'canvas2d' : undefined"
    :style="{ visibility: visible ? 'visible' : 'hidden' }"
  />
</template>

<style scoped>
.ass-overlay {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  z-index: 4;
  pointer-events: none;
}
</style>
