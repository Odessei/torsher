<script setup lang="ts">
import type { TimedCue } from '../../lib/tracks.ts'
import { computed } from 'vue'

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

function position(cue: Placement) {
  const column = (cue.anchor - 1) % 3
  const row = Math.floor((cue.anchor - 1) / 3)
  return {
    'left': `${cue.x * 100}%`,
    'top': `${cue.y * 100}%`,
    'transform': `translate(${column * -50}%, ${(row - 2) * 50}%)`,
    'textAlign': (['left', 'center', 'right'] as const)[column],
    'color': cue.color,
    'fontWeight': cue.bold ? 'bold' : undefined,
    'fontStyle': cue.italic ? 'italic' : undefined,
    '--ass-size': (cue.size ?? 0.045) * 100,
  }
}
</script>

<template>
  <div class="positioned-subtitles" :style="{ '--ass-aspect': aspect }">
    <div class="positioned-subtitles__frame">
      <div
        v-for="(cue, i) in cues"
        :key="i"
        class="positioned-subtitles__cue"
        :style="position(cue)"
      >
        <span
          v-for="(span, index) in cue.spans"
          :key="index"
          class="positioned-subtitles__span"
          :aria-hidden="span.hidden"
          :style="{
            'visibility': span.hidden ? 'hidden' : undefined,
            'color': span.color,
            '--ass-size': span.size ? span.size * 100 : undefined,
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
  container-type: size;
}

.positioned-subtitles__frame {
  position: relative;
  width: 100%;
  height: 100%;
  width: min(100cqw, calc(100cqh * var(--ass-aspect)));
  height: min(100cqh, calc(100cqw / var(--ass-aspect)));
  overflow: hidden;
  container-type: size;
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

.positioned-subtitles__span {
  font-size: calc(var(--ass-size) * 1vh);
  font-size: calc(var(--ass-size) * 1cqh);
}
</style>
