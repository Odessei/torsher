<script setup lang="ts">
import type { TimedCue } from '../../lib/tracks.ts'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'

type Placement = NonNullable<TimedCue['placement']>
const props = defineProps<{
  cues: Placement[]
  width?: number | null
  height?: number | null
}>()

const aspect = computed(() =>
  props.width && props.width > 0 && props.height && props.height > 0
    ? props.width / props.height
    : 16 / 9)

const overlay = ref<HTMLDivElement>()
const available = shallowRef({ width: 0, height: 0 })
let resizes: ResizeObserver | undefined

onMounted(() => {
  const element = overlay.value
  if (!element)
    return
  available.value = { width: element.clientWidth, height: element.clientHeight }
  resizes = new ResizeObserver(([entry]) => {
    if (entry) {
      const { width, height } = entry.contentRect
      available.value = { width, height }
    }
  })
  resizes.observe(element)
})
onBeforeUnmount(() => resizes?.disconnect())

const frame = computed(() => {
  const { width, height } = available.value
  return {
    width: Math.min(width, height * aspect.value),
    height: Math.min(height, width / aspect.value),
  }
})

function fontSize(size: number) {
  return `${frame.value.height * size}px`
}

function position(cue: Placement) {
  const column = (cue.anchor - 1) % 3
  const row = Math.floor((cue.anchor - 1) / 3)
  return {
    left: `${cue.x * 100}%`,
    top: `${cue.y * 100}%`,
    transform: `translate(${column * -50}%, ${(row - 2) * 50}%)`,
    textAlign: (['left', 'center', 'right'] as const)[column],
    color: cue.color,
    fontWeight: cue.bold ? 'bold' : undefined,
    fontStyle: cue.italic ? 'italic' : undefined,
    fontSize: fontSize(cue.size ?? 0.045),
  }
}
</script>

<template>
  <div ref="overlay" class="positioned-subtitles">
    <div
      class="positioned-subtitles__frame"
      :style="{ width: `${frame.width}px`, height: `${frame.height}px` }"
    >
      <div
        v-for="(cue, i) in cues"
        :key="i"
        class="positioned-subtitles__cue"
        :style="position(cue)"
      >
        <span
          v-for="(span, index) in cue.spans"
          :key="index"
          :aria-hidden="span.hidden"
          :style="{
            visibility: span.hidden ? 'hidden' : undefined,
            color: span.color,
            fontSize: span.size ? fontSize(span.size) : undefined,
          }"
          v-text="span.text"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.positioned-subtitles {
  position: absolute;
  z-index: 4;
  inset: 0;
  display: grid;
  place-items: center;
  pointer-events: none;
}

.positioned-subtitles__frame {
  position: relative;
  overflow: hidden;
}

.positioned-subtitles__cue {
  position: absolute;
  width: max-content;
  color: white;
  font-family: Arial, sans-serif;
  line-height: 1.05;
  white-space: pre;
  text-shadow: 0 1px 2px black;
}
</style>
