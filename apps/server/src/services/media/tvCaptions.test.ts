import { expect, it } from 'vitest'
import { tvMaster, tvVtt } from './tvCaptions.ts'
import { parseWebVtt } from './webvtt.ts'

it('maps TS time and preserves crossing cues across a seek with the user offset', () => {
  const cues = [{ start: 4.7, end: 6.5, text: 'A' }]
  for (const start of [0, 5]) {
    const text = tvVtt(cues, 200, { start, end: start + 5 })
    expect(text).toContain('X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000')
    expect(parseWebVtt(text)).toEqual([{ start: 4.9, end: 6.7, text: 'A' }])
  }
  expect(tvVtt(cues, 300, { start: 0, end: 5 })).not.toContain('-->')
  expect(tvVtt(cues, -6500)).toBe('WEBVTT\n\n')
})
it('does not interpret untrusted cues as markup or extra timings', () => {
  const text = tvVtt(
    [
      {
        start: 0,
        end: 4,
        text: '<i>Hello</i>\n\n00:01.000 --> 00:02.000\n<img>',
      },
    ],
    -500,
  )
  expect(text).not.toContain('X-TIMESTAMP-MAP')
  expect(text).toContain('00:00:00.000 --> 00:00:03.500')
  expect(text).toContain('<i>Hello</i>')
  expect(text).not.toContain('<img>')
  expect(text.match(/-->/g)).toHaveLength(1)
})
it('rejects injected playlist directives and selects only one subtitle track', () => {
  const text = tvMaster(
    [
      { id: 's1', language: 'ukr', title: '"\n#EXT-X-KEY:URI="other"' },
      { id: 's2', language: 'rus', title: null },
    ],
    '?token=abc',
    1000000,
    's2',
  )
  expect(text).not.toContain('#EXT-X-KEY')
  expect(text).toContain('LANGUAGE="uk"')
  expect(text.match(/DEFAULT=YES/g)).toHaveLength(1)
  expect(text).toContain('text/s2/track.m3u8?token=abc')
  expect(text).toContain('main.m3u8?token=abc')
})
