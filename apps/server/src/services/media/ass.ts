import type { Cue, SubtitlePlacement, SubtitleSpan } from './webvtt.ts'

import { assSource } from './webvtt.ts'

export function assWindow(cues: Cue[]) {
  const header = cues[0]?.[assSource]?.header
  if (!header || !cues.every(cue => cue[assSource]?.header === header))
    return undefined
  return [header, ...cues.map(cue => cue[assSource]!.event)].join('\n')
}

function timeOf(value = '') {
  const match = /^(\d+):(\d{2}):(\d{2}\.\d{1,3})$/.exec(value)
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : NaN
}

function fields(format: string[], raw: string) {
  // Dialogue text is the last field and may itself contain commas.
  const parts = raw.split(',')
  return Object.fromEntries(format.map((name, i) => [
    name,
    (i === format.length - 1 ? parts.slice(i).join(',') : parts[i] ?? '').trim(),
  ]))
}

function rgb(value = '') {
  const match = /^(?:&H)?([\da-f]{6}|[\da-f]{8})&?$/i.exec(value)
  const color = match?.[1]?.slice(-6)
  return color && `#${color.slice(4)}${color.slice(2, 4)}${color.slice(0, 2)}`.toLowerCase()
}

function spansOf(value: string, height: number) {
  const spans: SubtitleSpan[] = []
  let hidden = false
  let size: number | undefined
  let color: string | undefined
  for (const piece of value.split(/(\{[^}]*\})/)) {
    if (!piece)
      continue
    if (piece.startsWith('{') && piece.endsWith('}')) {
      for (const tag of piece.slice(1, -1).split('\\')) {
        const alpha = /^(?:1a|alpha)&h([\da-f]{2})&?$/i.exec(tag)
        const font = /^fs([\d.]+)$/i.exec(tag)
        const fill = /^(?:1c|c)(&h[\da-f]+&?)$/i.exec(tag)
        if (alpha)
          hidden = alpha[1]?.toLowerCase() === 'ff'
        if (font && height > 0) {
          const fraction = Number(font[1]) / height
          size = fraction > 0 && fraction <= 0.4 ? fraction : undefined
        }
        if (fill)
          color = rgb(fill[1])
      }
    }
    else {
      spans.push({
        text: piece.replace(/\\N/gi, '\n').replace(/\\h/g, '\u00A0'),
        ...(hidden ? { hidden: true as const } : {}),
        ...(size ? { size } : {}),
        ...(color ? { color } : {}),
      })
    }
  }
  return spans
}

function placementOf(
  tags: string,
  style: Record<string, string>,
  width: number,
  height: number,
  spans: SubtitleSpan[],
): SubtitlePlacement | undefined {
  const position = /\\pos\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/i.exec(tags)
  if (!position || !(width > 0) || !(height > 0))
    return undefined

  const x = Number(position[1]) / width
  const y = Number(position[2]) / height
  if (!Number.isFinite(x) || !Number.isFinite(y))
    return undefined
  const alignment = Number(/\\an([1-9])/i.exec(tags)?.[1] ?? style.alignment)
  const size = Number(style.fontsize) / height
  const bold = /\\b(-?\d+)/i.exec(tags)?.[1] ?? style.bold
  const italic = /\\i([01])/i.exec(tags)?.[1] ?? style.italic
  return {
    x: Math.max(-1, Math.min(2, x)),
    y: Math.max(-1, Math.min(2, y)),
    anchor: Number.isInteger(alignment) && alignment >= 1 && alignment <= 9 ? alignment : 2,
    ...(size > 0 && size <= 0.4 ? { size } : {}),
    color: rgb(style.primarycolour),
    bold: Number(bold || 0) !== 0,
    italic: Number(italic || 0) !== 0,
    spans,
  }
}

/** Read static ASS signs, alongside regular dialogue on the same track. */
export function parseAss(text: string, complete = true): Cue[] {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  if (!complete && lines.at(-1) !== '')
    lines.pop()
  const eventFormat = lines.findIndex(line => /^\[events\]/i.test(line))
  const formatIndex = lines.findIndex((line, index) => index > eventFormat && /^format:/i.test(line))
  const header = eventFormat >= 0 && formatIndex > eventFormat
    ? lines.slice(0, formatIndex + 1).join('\n')
    : ''
  let section = ''
  let format: string[] = []
  let width = 0
  let height = 0
  const styles = new Map<string, Record<string, string>>()
  const cues: Cue[] = []
  for (const line of lines) {
    if (line.startsWith('[')) {
      section = line.trim().toLowerCase()
      format = []
      continue
    }

    const separator = line.indexOf(':')
    if (separator < 0)
      continue
    const key = line.slice(0, separator).trim().toLowerCase()
    const value = line.slice(separator + 1).trim()
    if (section === '[script info]') {
      if (key === 'playresx')
        width = Number(value)
      if (key === 'playresy')
        height = Number(value)
    }
    if (key === 'format')
      format = value.toLowerCase().split(',').map(field => field.trim())
    if ((section === '[v4+ styles]' || section === '[v4 styles]') && key === 'style' && format.length) {
      const style = fields(format, value)
      if (style.name)
        styles.set(style.name, style)
    }
    if (section !== '[events]' || key !== 'dialogue' || format.at(-1) !== 'text')
      continue

    const row = fields(format, value)
    const start = timeOf(row.start)
    const end = timeOf(row.end)
    const raw = row.text ?? ''
    const tags = (raw.match(/\{[^}]*\}/g) ?? []).join('')
    // ASS drawings are vector paths, not words to display as captions.
    if (!(end > start))
      continue
    const source = { header, event: line }
    if (/\\p[1-9]/i.test(tags)) {
      cues.push({ start, end, text: '', [assSource]: source })
      continue
    }
    const spans = spansOf(raw, height)
    const content = spans.map(span => span.hidden ? span.text.replace(/[^\n]/g, '') : span.text).join('').trim()
    if (!content)
      continue

    const style = styles.get(row.style ?? '') ?? {}
    const placement = placementOf(tags, style, width, height, spans)
    const italic = /^\{[^}]*\\i1[^}]*\}/i.test(raw) || Number(style.italic || 0) !== 0
    cues.push(placement
      ? { start, end, text: content, placement, [assSource]: source }
      : { start, end, [assSource]: source, text: italic ? `<i>${content}</i>` : content })
  }
  return cues
}
