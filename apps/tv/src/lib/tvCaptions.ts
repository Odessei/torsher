export interface TvCaption {
  id: string
  title: string | null
  language: string | null
}

export interface ReceiverTrack {
  trackId: number
  type: string
  name?: string
  language?: string
  trackContentId?: string
  trackContentType?: string
  subtype?: string
}

export function tvManifest(url: string, id?: string | null) {
  const master = url.replace(/\/main\.m3u8(?=\?|$)/, '/tv.m3u8')
  return id
    ? `${master + (master.includes('?') ? '&' : '?')}selected=${encodeURIComponent(id)}`
    : master
}

export function vttUrl(source: URL, session: string, id: string) {
  const url = new URL(
    `/api/hls/${encodeURIComponent(session)}/text/${encodeURIComponent(id)}/all.vtt`,
    source.origin,
  )
  const token = source.searchParams.get('token')
  if (token)
    url.searchParams.set('token', token)
  return url.href
}

export function captionTag(id: string) {
  return `[${id.slice(0, 9)}]`
}

// HLS track IDs are assigned by the receiver, not the sender. Preserve
// non-text tracks (audio, video) on every change, including "Off".
export function receiverSelection(
  tracks: ReceiverTrack[],
  active: number[],
  id: string | null,
) {
  const text = tracks.filter(track => track.type === 'TEXT')
  const keep = active.filter(
    key => !text.some(track => track.trackId === key),
  )
  if (!id)
    return keep
  const match = text.find(
    track =>
      track.name?.endsWith(captionTag(id))
      || track.trackContentId?.includes(`/text/${id}/`),
  )
  return match ? [...keep, match.trackId] : undefined
}

export function selectAirPlay(
  tracks: ArrayLike<TextTrack>,
  selected: string | null,
) {
  let found = !selected
  for (const track of Array.from(tracks)) {
    if (!/\[[sfam][0-9a-f]+\]$/.test(track.label) || track.kind !== 'subtitles')
      continue
    const show = !!selected && track.label.endsWith(captionTag(selected))
    if (show)
      found = true
    const mode = show ? 'showing' : 'disabled'
    if (track.mode !== mode)
      track.mode = mode
  }
  return found
}
