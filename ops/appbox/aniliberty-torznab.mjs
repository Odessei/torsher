import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const mirrors = [
  'https://api.anilibria.app/api/v1',
  'https://aniliberty.top/api/v1',
]
const MAX_RESULTS = 50
const TORRENT_FIELDS
  = 'hash,size,label,seeders,leechers,created_at,updated_at,description'
const MAX_TORRENT_BYTES = 16 * 1024 * 1024
const XML = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  '\'': '&apos;',
}
const caps = `<caps><server title="AniLiberty" />
  <limits max="${MAX_RESULTS}" default="${MAX_RESULTS}" />
  <searching>
    <search available="yes" supportedParams="q" />
    <tv-search available="yes" supportedParams="q" />
    <movie-search available="yes" supportedParams="q" />
  </searching>
  <categories><category id="5000" name="TV"><subcat id="5070" name="Anime" /></category></categories>
</caps>`

class UpstreamError extends Error {
  constructor(status, retryAfter = null) {
    super(`AniLiberty API HTTP ${status}`)
    this.status = status
    this.retryAfter = retryAfter
  }
}

async function upstream(path, query, deadline) {
  let failure
  for (const mirror of mirrors) {
    try {
      const signal = AbortSignal.any([
        deadline,
        AbortSignal.timeout(path.endsWith('/file') ? 3000 : 2000),
      ])
      const response = await fetch(
        `${mirror}${path}?${new URLSearchParams(query)}`,
        {
          redirect: 'error',
          signal,
        },
      )
      if (response.ok) {
        return path.endsWith('/file')
          ? torrentBytes(response)
          : await response.json()
      }

      const retryAfter = response.headers.get('retry-after')
      await response.body?.cancel()
      const error = new UpstreamError(response.status, retryAfter)
      if (response.status < 500 || retryAfter)
        throw error
      failure = error
    }
    catch (error) {
      if (error instanceof UpstreamError)
        throw error
      failure = error
    }
    if (deadline.aborted)
      break
  }
  if (failure instanceof UpstreamError)
    throw failure
  throw new UpstreamError(
    deadline.aborted || failure?.name === 'TimeoutError' ? 504 : 502,
  )
}

async function torrentBytes(response) {
  if (
    response.headers.get('content-type')?.split(';')[0]
    !== 'application/x-bittorrent'
  ) {
    await response.body?.cancel()
    throw new UpstreamError(502)
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > MAX_TORRENT_BYTES)
      throw new UpstreamError(502)
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  if (bytes[0] !== 0x64)
    throw new UpstreamError(502)
  return bytes
}

function apiArray(data) {
  const rows = Array.isArray(data) ? data : data?.data
  if (!Array.isArray(rows))
    throw new UpstreamError(502)
  return rows
}

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, char => XML[char])
}

function searchItem(torrent, release, fileOrigin) {
  if (
    typeof torrent?.label !== 'string'
    || !/^[a-f0-9]{40}$/i.test(torrent.hash)
  ) {
    return ''
  }
  const category = release?.type?.value === 'DORAMA' ? 5000 : 5070
  const description
    = typeof torrent.description === 'string' ? torrent.description.trim() : ''
  const episodes = /^(\d{1,4})(?:\s*[-–]\s*(\d{1,4}))?$/.exec(description)
  const range = episodes
    ? episodes
        .slice(1)
        .filter(Boolean)
        .map(ep => `E${ep.padStart(2, '0')}`)
        .join('-')
    : ''
  const main = release?.name?.main
  const title = [
    main && main !== torrent.label ? `${main} /` : '',
    range,
    torrent.label,
    'RUS',
  ]
    .filter(Boolean)
    .join(' ')
  const link = `${fileOrigin}/file/${torrent.hash}.torrent`
  const timestamp = new Date(
    torrent.updated_at ?? torrent.created_at,
  ).getTime()
  const seeders = Number.isSafeInteger(torrent.seeders)
    ? Math.max(0, torrent.seeders)
    : 0
  const leechers = Number.isSafeInteger(torrent.leechers)
    ? Math.max(0, torrent.leechers)
    : 0
  const size = Number.isSafeInteger(torrent.size)
    ? Math.max(0, torrent.size)
    : 0
  const details
    = typeof release?.alias === 'string'
      ? `<comments>https://aniliberty.top/anime/releases/release/${encodeURIComponent(release.alias)}</comments>`
      : ''
  return `<item><title>${escapeXml(title)}</title><guid isPermaLink="false">aniliberty:${torrent.hash}</guid>
<link>${escapeXml(link)}</link>${details}
${Number.isFinite(timestamp) ? `<pubDate>${new Date(timestamp).toUTCString()}</pubDate>` : ''}
<size>${size}</size><enclosure url="${escapeXml(link)}" length="${size}" type="application/x-bittorrent" />
<torznab:attr name="category" value="${category}" /><torznab:attr name="infohash" value="${torrent.hash}" />
<torznab:attr name="seeders" value="${seeders}" /><torznab:attr name="peers" value="${seeders + leechers}" />
<torznab:attr name="downloadvolumefactor" value="0" /><torznab:attr name="uploadvolumefactor" value="1" /></item>`
}

export async function search(params, fileOrigin, requestUpstream = upstream) {
  const query = params.get('q')?.trim()
  const limit = Math.min(
    MAX_RESULTS,
    Math.max(1, Math.trunc(Number(params.get('limit'))) || MAX_RESULTS),
  )
  const offsetValue = Number(params.get('offset'))
  const offset
    = Number.isSafeInteger(offsetValue) && offsetValue > 0 ? offsetValue : 0
  const deadline = AbortSignal.timeout(6100)
  let torrents
  let skip = offset
  let total
  if (query) {
    const matches = apiArray(
      await requestUpstream(
        '/app/search/releases',
        { query, include: 'id' },
        deadline,
      ),
    )
    const ids = [
      ...new Set(matches.map(item => item?.id).filter(Number.isSafeInteger)),
    ].slice(0, MAX_RESULTS)
    const releases = ids.length
      ? apiArray(
          await requestUpstream(
            '/anime/releases/list',
            {
              ids: ids.join(','),
              limit: ids.length,
              include: 'id,name,type,alias,torrents',
            },
            deadline,
          ),
        )
      : []
    torrents = releases.flatMap(release =>
      (release.torrents ?? []).map(torrent => [torrent, release]),
    )
  }
  else {
    const page = 1 + Math.floor(offset / MAX_RESULTS)
    skip = offset % MAX_RESULTS
    const fetchPage = number =>
      requestUpstream(
        '/anime/torrents',
        {
          limit: MAX_RESULTS,
          page: number,
          include: `${TORRENT_FIELDS},release.name,release.alias,release.type`,
        },
        deadline,
      )
    const firstPage = await fetchPage(page)
    const rows = apiArray(firstPage)
    total
      = firstPage.meta?.pagination?.total
        ?? Math.floor(offset / MAX_RESULTS) * MAX_RESULTS + rows.length
    if (rows.length === MAX_RESULTS && skip + limit > MAX_RESULTS)
      rows.push(...apiArray(await fetchPage(page + 1)))
    torrents = rows.map(torrent => [torrent, torrent.release])
  }
  const categories = params.get('cat')?.split(',').filter(Boolean)
  const items = torrents
    .filter(
      ([, release]) =>
        !categories?.length
        || categories.includes('5000')
        || (release?.type?.value !== 'DORAMA' && categories.includes('5070')),
    )
    .slice(skip, skip + limit)
    .map(([torrent, release]) => searchItem(torrent, release, fileOrigin))
  return `<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>
<title>AniLiberty</title><newznab:response offset="${offset}" total="${Number.isSafeInteger(total) ? total : torrents.length}" />${items.join('')}
</channel></rss>`
}

export function createAdapter({
  apiKey,
  fileOrigin,
  requestUpstream = upstream,
}) {
  const expectedKey = Buffer.from(apiKey)
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url, fileOrigin)
      const file = /^\/file\/([a-f0-9]{40})\.torrent$/i.exec(url.pathname)
      if (request.method !== 'GET' || (url.pathname !== '/api' && !file))
        return response.writeHead(404).end()

      if (file) {
        const bytes = await requestUpstream(
          `/anime/torrents/${file[1]}/file`,
          {},
          AbortSignal.timeout(6100),
        )
        return response
          .writeHead(200, {
            'content-type': 'application/x-bittorrent',
            'content-length': bytes.length,
          })
          .end(bytes)
      }

      const suppliedKey = Buffer.from(url.searchParams.get('apikey') ?? '')
      if (
        suppliedKey.length !== expectedKey.length
        || !timingSafeEqual(suppliedKey, expectedKey)
      ) {
        return response.writeHead(401).end()
      }

      const type = url.searchParams.get('t')
      if (type === 'caps') {
        return response
          .writeHead(200, { 'content-type': 'application/xml; charset=utf-8' })
          .end(caps)
      }
      if (!['search', 'tvsearch', 'movie'].includes(type))
        return response.writeHead(400).end()

      const rss = await search(url.searchParams, fileOrigin, requestUpstream)
      return response
        .writeHead(200, { 'content-type': 'application/xml; charset=utf-8' })
        .end(rss)
    }
    catch (error) {
      const status = error instanceof UpstreamError ? error.status : 502
      const headers
        = error instanceof UpstreamError && error.retryAfter
          ? { 'retry-after': error.retryAfter }
          : {}
      return response.writeHead(status, headers).end()
    }
  })
}

if (
  process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const apiKey = process.env.ANILIBERTY_TORZNAB_KEY
  const fileOrigin = process.env.ANILIBERTY_TORZNAB_URL
  if (!apiKey || !fileOrigin)
    throw new Error('AniLiberty Torznab key and internal origin are required')
  createAdapter({ apiKey, fileOrigin }).listen(
    Number(new URL(fileOrigin).port) || 80,
    '0.0.0.0',
  )
}
