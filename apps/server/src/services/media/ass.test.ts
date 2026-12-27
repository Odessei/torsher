import { describe, expect, it } from 'vitest'
import { assWindow, parseAss } from './ass.ts'
import { mergeCues } from './webvtt.ts'

const header = `[Script Info]
PlayResX: 640
PlayResY: 360
[V4+ Styles]
Format: Name, Fontsize, PrimaryColour, Bold, Italic, Alignment
Style: Default,18,&H00FFFFFF,0,0,2
[Events]
Format: Layer, Start, End, Style, Text
`
const timed = 'Dialogue: 0,0:00:04.57,0:00:08.05,Default,'

describe('aSS playback cues', () => {
  it('keeps separate positions and hides padding while preserving its width', () => {
    const cues = parseAss(header + [
      timed + String.raw`{\an6\pos(320,90)\fs9}Class: None{\1a&HFF&}xxxxxx\N{\1a&H00&\fs18}Title, rank`,
      timed + String.raw`{\an7\pos(80,200)}Strength`,
      `${timed}Ordinary dialogue.`,
    ].join('\n'))

    expect(cues[0]).toMatchObject({
      start: 4.57,
      end: 8.05,
      text: 'Class: None\nTitle, rank',
      placement: {
        x: 0.5,
        y: 0.25,
        anchor: 6,
        spans: [
          { text: 'Class: None', size: 9 / 360 },
          { text: 'xxxxxx\n', hidden: true, size: 9 / 360 },
          { text: 'Title, rank', size: 18 / 360 },
        ],
      },
    })
    expect(cues[1]?.placement).toMatchObject({ x: 0.125, anchor: 7 })
    expect(cues[2]?.placement).toBeUndefined()
  })

  it('keeps drawings only in the ASS script and drops incomplete events', () => {
    const cues = parseAss(header + [
      timed + String.raw`{\p1}m 0 0 l 100 100`,
      `${timed}Complete.`,
      `${timed}Still being written`,
    ].join('\n'), false)
    expect(cues.map(cue => cue.text).filter(Boolean)).toEqual(['Complete.'])
    expect(assWindow(cues)).toContain('\\p1')
    expect(assWindow(cues)).not.toContain('Still being written')
  })

  it('keeps equal labels positioned over different parts of a frame', () => {
    const cues = parseAss(header + [
      timed + String.raw`{\pos(10,20)}HP`,
      timed + String.raw`{\pos(40,20)}HP`,
    ].join('\n'))
    expect(mergeCues([cues, cues])).toHaveLength(2)
  })

  it('decodes ASS hard spaces in a positioned label', () => {
    const [cue] = parseAss(header + timed + String.raw`{\pos(80,200)}Exercise\h\h100`)
    expect(cue?.text).toBe('Exercise\u00A0\u00A0100')
    expect(cue?.placement?.spans[0]?.text).toBe(cue?.text)
  })
})
