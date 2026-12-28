import { describe, expect, it } from 'vitest'
import {
  receiverSelection,
  selectAirPlay,
  tvManifest,
  vttUrl,
} from './tvCaptions.ts'

describe('receiver subtitles', () => {
  it('keeps the scoped token but does not forward unrelated query parameters', () => {
    const source = new URL(
      'https://example.org/api/library/files/1/stream?playback=x&token=a%2Bb',
    )
    expect(vttUrl(source, 'session', 'f2')).toBe(
      'https://example.org/api/hls/session/text/f2/all.vtt?token=a%2Bb',
    )
    expect(tvManifest('/api/hls/id/main.m3u8?token=abc', 's4')).toBe(
      '/api/hls/id/tv.m3u8?token=abc&selected=s4',
    )
  })
  it('switches Cast by track identity, not language, without dropping audio', () => {
    const tracks = [
      { type: 'AUDIO', trackId: 1 },
      { type: 'TEXT', trackId: 6, name: 'Russian [s4]' },
      { type: 'TEXT', trackId: 7, name: 'Russian [s5]' },
    ]
    expect(receiverSelection(tracks, [1, 6], 's5')).toEqual([1, 7])
    expect(receiverSelection(tracks, [1, 6], null)).toEqual([1])
    expect(receiverSelection(tracks, [1, 6], 's9')).toBeUndefined()
    expect(
      receiverSelection(
        [{ type: 'TEXT', trackId: 3, trackContentId: '/text/f2/all.vtt' }],
        [],
        'f2',
      ),
    ).toEqual([3])
  })
  it('clears only Torsher captions when wireless playback ends', () => {
    const tracks = ['RU [s1]', 'UK [s2]', 'unrelated'].map(
      label => ({ label, kind: 'subtitles', mode: 'showing' }) as TextTrack,
    )
    expect(selectAirPlay(tracks, 's2')).toBe(true)
    expect(tracks.map(t => t.mode)).toEqual([
      'disabled',
      'showing',
      'showing',
    ])
    expect(selectAirPlay(tracks, null)).toBe(true)
    expect(tracks.map(t => t.mode)).toEqual([
      'disabled',
      'disabled',
      'showing',
    ])
  })
})
