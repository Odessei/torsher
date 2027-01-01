import { effectScope, ref, shallowRef } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../api.ts'
import { useSubtitles } from './useSubtitles.ts'

vi.mock('../api.ts', () => ({
  api: { playback: { getPlaybackSubtitles: vi.fn() } },
}))

const getCues = vi.mocked(api.playback.getPlaybackSubtitles)
const cue = { start: 4, end: 6, text: 'Subtitle' }

beforeEach(() => {
  getCues.mockReset()
  vi.useFakeTimers()
})

afterEach(() => vi.useRealTimers())

function setup(seconds: number) {
  const element = new EventTarget()
  const position = ref(seconds)
  const scope = effectScope()
  const subtitles = scope.run(() =>
    useSubtitles(shallowRef(element as HTMLVideoElement), position),
  )!
  return { element, position, subtitles, stop: () => scope.stop() }
}

it('shows overlapping copies once and preserves distinct dialogue and later repeats', async () => {
  getCues.mockResolvedValue({ cues: [
    cue,
    { ...cue, start: 4.001, end: 6.1 },
    { ...cue, text: 'Other' },
    { ...cue, start: 7, end: 8 },
  ], done: true })
  const { position, subtitles, stop } = setup(5)
  try {
    subtitles.show('session', 'f0')
    await Promise.resolve()
    expect(subtitles.html.value).toBe('Subtitle<br>Other')
    position.value = 6.05
    expect(subtitles.html.value).toBe('Subtitle')
    position.value = 7
    expect(subtitles.html.value).toBe('Subtitle')
  }
  finally {
    stop()
  }
})

it('renders MKV and WebVTT line endings once across separate windows', async () => {
  const timing = { start: 501.04, end: 505.54 }
  getCues
    .mockResolvedValueOnce({ cues: [{ ...timing, text: 'One\nTwo' }], done: true })
    .mockResolvedValueOnce({ cues: [{ ...timing, text: 'One\r\nTwo' }], done: true })
  const { element, subtitles, stop } = setup(502)
  try {
    subtitles.show('session', 's4')
    await Promise.resolve()
    element.dispatchEvent(new Event('seeked'))
    await Promise.resolve()
    expect(subtitles.html.value).toBe('One<br>Two')
  }
  finally {
    stop()
  }
})

it('uses shifted source time for both the cue window and overlap', async () => {
  getCues.mockResolvedValue({ cues: [cue], done: true })
  const { position, subtitles, stop } = setup(6)
  try {
    subtitles.show('session', 'f0', 500)
    await Promise.resolve()
    expect(getCues).toHaveBeenLastCalledWith(
      'session',
      'f0',
      { from: '5' },
      expect.anything(),
    )
    expect(subtitles.html.value).toBe('Subtitle')

    subtitles.setOffset(-500)
    expect(getCues).toHaveBeenLastCalledWith(
      'session',
      'f0',
      { from: '6' },
      expect.anything(),
    )
    expect(subtitles.html.value).toBe('')
    position.value = 3.5
    expect(subtitles.html.value).toBe('Subtitle')

    position.value = 0
    subtitles.setOffset(500)
    expect(getCues).toHaveBeenLastCalledWith(
      'session',
      'f0',
      { from: '0' },
      expect.anything(),
    )
    expect(subtitles.html.value).toBe('')
  }
  finally {
    stop()
  }
})

it('loads immediately after a seek and ignores a late response for the old window', async () => {
  let resolveFirst!: (value: Awaited<ReturnType<typeof getCues>>) => void
  getCues.mockImplementationOnce(
    () => new Promise(resolve => (resolveFirst = resolve)),
  )
  getCues.mockResolvedValueOnce({ cues: [cue], done: true })
  const { element, position, subtitles, stop } = setup(0)
  try {
    subtitles.show('session', 'f0')
    const firstSignal = getCues.mock.calls[0]?.[3]?.signal
    position.value = 5
    element.dispatchEvent(new Event('seeked'))
    expect(firstSignal?.aborted).toBe(true)
    expect(getCues).toHaveBeenCalledTimes(2)
    resolveFirst({ cues: [{ ...cue, text: 'Stale window' }], done: true })
    await Promise.resolve()
    expect(subtitles.html.value).toBe('Subtitle')
  }
  finally {
    stop()
  }
})

it('renders positioned signs separately and applies the same offset and track lifecycle', async () => {
  const placement = { x: 0.25, y: 0.25, anchor: 7, spans: [{ text: 'Level' }] }
  getCues.mockResolvedValueOnce({
    ass: '[Script Info]',
    cues: [cue, { ...cue, text: 'Level', placement }],
    done: true,
  })
  getCues.mockResolvedValueOnce({ cues: [cue], done: true })
  const { position, subtitles, stop } = setup(5)
  try {
    subtitles.show('session', 's3', 500)
    await Promise.resolve()
    expect(subtitles.html.value).toBe('Subtitle')
    expect(subtitles.ass.value).toBe('[Script Info]')
    expect(subtitles.effectiveSeconds.value).toBe(4.5)
    expect(subtitles.positioned.value).toEqual([placement])
    position.value = 6.5
    expect(subtitles.positioned.value).toEqual([])
    position.value = 5
    subtitles.show('session', 's2')
    expect(subtitles.ass.value).toBeUndefined()
    await Promise.resolve()
    expect(subtitles.html.value).toBe('Subtitle')
    expect(subtitles.positioned.value).toEqual([])
  }
  finally {
    stop()
  }
})

it('suspends local polling during Cast and resumes at the new position', async () => {
  getCues.mockResolvedValue({ cues: [cue], done: true })
  const { position, subtitles, stop } = setup(0)
  try {
    subtitles.show('session', 'f0')
    subtitles.suspendLocalCaptions(true)
    position.value = 40
    subtitles.show('session', 'f1')
    await vi.advanceTimersByTimeAsync(15000)
    expect(getCues).toHaveBeenCalledTimes(1)
    subtitles.suspendLocalCaptions(false)
    expect(getCues).toHaveBeenLastCalledWith(
      'session',
      'f1',
      { from: '40' },
      expect.anything(),
    )
  }
  finally {
    stop()
  }
})
