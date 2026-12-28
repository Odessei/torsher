import type { Cue } from './webvtt.ts'
import { TS_OFFSET_SECONDS } from './hls.ts'

function timestamp(ms: number) {
  const pad = (value: number, width = 2) =>
    String(Math.floor(value)).padStart(width, '0')
  return `${pad(ms / 3600000)}:${pad((ms / 60000) % 60)}:${pad((ms / 1000) % 60)}.${pad(ms % 1000, 3)}`
}

function safeText(text: string) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\0/g, '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join('\n')
    .replace(/&(?!(?:amp|gt|lt|nbsp|lrm|rlm);)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/&lt;(\/?[ibu])&gt;/gi, '<$1>')
}

// Each HLS segment must contain the entire cue even if it straddles the cut.
// The MPEG-TS muxer shifts audio/video only, not the extracted text.
export function tvVtt(
  cues: Cue[],
  offsetMs: number,
  window?: { start: number, end: number },
) {
  const lines = ['WEBVTT']
  if (window) {
    lines.push(
      `X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:${TS_OFFSET_SECONDS * 90000}`,
    )
  }
  lines.push('')
  for (const cue of cues) {
    const start = Math.max(0, Math.round(cue.start * 1000) + offsetMs)
    const end = Math.round(cue.end * 1000) + offsetMs
    if (
      !Number.isFinite(start + end)
      || end <= start
      || (window && (end <= window.start * 1000 || start >= window.end * 1000))
    ) {
      continue
    }
    const text = safeText(cue.text)
    if (text)
      lines.push(`${timestamp(start)} --> ${timestamp(end)}`, text, '')
  }
  return `${lines.join('\n')}\n`
}

const languages: Record<string, string> = {
  rus: 'ru',
  ukr: 'uk',
  eng: 'en',
  jpn: 'ja',
  ger: 'de',
  deu: 'de',
  fre: 'fr',
  fra: 'fr',
  spa: 'es',
  chi: 'zh',
  zho: 'zh',
  kor: 'ko',
  pol: 'pl',
}

export function tvMaster(
  tracks: { id: string, language: string | null, title: string | null }[],
  query: string,
  bitrate: number,
  selected?: string,
) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3']
  for (const track of tracks) {
    const code = track.language?.toLowerCase() ?? ''
    const lang = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(code)
      ? (languages[code] ?? code)
      : 'und'
    const title = track.title
      ?.replace(/[^\p{L}\p{N} ._()-]/gu, ' ')
      .trim()
      .slice(0, 56)
    const name = `${title || lang.toUpperCase()} [${track.id.slice(0, 9)}]`
    const active = selected === track.id ? 'YES' : 'NO'
    lines.push(
      `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="cc",NAME="${name}",LANGUAGE="${lang}",DEFAULT=${active},AUTOSELECT=${active},URI="text/${track.id}/track.m3u8${query}"`,
    )
  }
  lines.push(
    `#EXT-X-STREAM-INF:BANDWIDTH=${Math.ceil(bitrate)}${tracks.length ? ',SUBTITLES="cc"' : ''}`,
    `main.m3u8${query}`,
    '',
  )
  return lines.join('\n')
}
