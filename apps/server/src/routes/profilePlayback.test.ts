import type { PlaybackSession } from '../services/media/index.ts'
import * as folders from '../services/library/folders.ts'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import { ACCESS_TOKEN_COOKIE, PROFILE_COOKIE } from '../config.ts'
import { getDb, migrateDb } from '../db/index.ts'
import { torrents, users } from '../db/schema.ts'
import {
  createProfile,
  defaultProfile,
  updateProfile,
} from '../services/profiles/index.ts'
import { bindSessionProfile } from '../services/profiles/playbackAccess.ts'
import { storeMetaCache } from '../services/tmdb/cache.ts'
import { movie } from '../services/tmdb/fixtures/index.ts'
import { signToken } from '../utils/token.ts'

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  stop: vi.fn(),
  cues: vi.fn(),
  playlist: vi.fn(),
  segment: vi.fn(),
}))
vi.mock('../services/media/sessions.ts', async original => ({
  ...(await original<typeof import('../services/media/sessions.ts')>()),
  getSession: mocks.get,
}))
vi.mock('../services/media/index.ts', async original => ({
  ...(await original<typeof import('../services/media/index.ts')>()),
  getSession: mocks.get,
  stopSession: mocks.stop,
  sessionCues: mocks.cues,
  buildPlaylist: mocks.playlist,
}))
const app = createApp()
let profileId: string
let sourceId: string
let session: PlaybackSession
let cookies: Record<string, string>
let token: string
beforeAll(async () => {
  await migrateDb()
  getDb()
    .insert(users)
    .values({ id: 'owner', username: 'Owner', passwordHash: 'hash' })
    .run()
  defaultProfile()
  profileId = createProfile({
    name: 'Child',
    color: 'violet',
    language: null,
    ageLimit: 12,
  }).id
  const torrent = getDb()
    .insert(torrents)
    .values({
      infoHash: 'a'.repeat(40),
      name: 'Synthetic',
      source: 'magnet',
      status: 'ready',
      titleId: 'tmdb:movie:901',
      files: [{ path: 'Synthetic.mp4', size: 100, padding: false }],
    })
    .returning()
    .get()
  sourceId = torrent.id
  storeMetaCache('tmdb:movie:901:ru-RU:v3', {
    ...movie,
    id: 901,
    release_dates: {
      results: [{ iso_3166_1: 'RU', release_dates: [{ certification: '6+' }] }],
    },
  })
  session = {
    id: 'playback-1',
    subject: 'owner',
    torrent,
    library: null,
    fileIndex: 0,
    media: { duration: 120 },
    decision: { mode: 'hls' },
    status: 'ready',
    hls: { starts: [0], segmentCount: 1, segment: mocks.segment },
  } as unknown as PlaybackSession
  bindSessionProfile(session, profileId)
  mocks.get.mockReturnValue(session)
  mocks.playlist.mockReturnValue('#EXTM3U')
  mocks.stop.mockResolvedValue(undefined)
  cookies = {
    [ACCESS_TOKEN_COOKIE]: signToken('owner', 'user_access'),
    [PROFILE_COOKIE]: profileId,
  }
  token = signToken('owner', 'stream', 0, profileId)
})
afterAll(() => app.close())

it('gives the receiver only the selected playback and accepts credential-free requests', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/playback/playback-1/cast',
    cookies,
  })
  expect(response.statusCode).toBe(200)
  const { url } = response.json()
  const origin = 'https://www.gstatic.com'
  const preflight = await app.inject({
    method: 'OPTIONS',
    url,
    headers: { origin, 'access-control-request-method': 'GET' },
  })
  expect(preflight.statusCode).toBe(204)
  expect(preflight.headers['access-control-allow-origin']).toBe('*')
  const receiver = await app.inject({ url, headers: { origin } })
  expect(receiver.statusCode).toBe(200)
  expect(receiver.headers['access-control-allow-origin']).toBe('*')
  expect(receiver.headers['access-control-allow-credentials']).toBeUndefined()
  expect(
    (
      await app.inject({
        url: url.replace('/playback-1/', '/another-playback/'),
      })
    ).statusCode,
  ).toBe(404)
})

it('serves timed Cast captions without cookies and blocks cross-session, revoked and invalid tracks', async () => {
  const previous = { ...session }
  const { buildPlaylist } = await import('../services/media/hls.ts')
  try {
    Object.assign(session, {
      media: {
        duration: 120,
        subtitles: [
          { index: 3, text: true, language: 'rus', title: 'Russian' },
        ],
      },
      external: [],
      downloadedSubtitles: [],
      subtitleKeys: new Map(),
      hls: {
        starts: [0, 60],
        duration: 120,
        segmentCount: 2,
        waitForSubtitleWindow: vi.fn(async () => true),
      },
    })
    mocks.playlist.mockImplementation(buildPlaylist)
    mocks.cues.mockResolvedValue({
      cues: [
        { start: 1, end: 2, text: 'Before' },
        { start: 61, end: 62, text: 'After' },
      ],
      done: false,
    })
    const response = await app.inject({
      method: 'POST',
      url: '/api/playback/playback-1/cast',
      cookies,
    })
    const { url } = response.json()
    const origin = 'https://www.gstatic.com'
    const master = new URL(url.replace('main.m3u8', 'tv.m3u8'), origin)
    const get = (target: URL) =>
      app.inject({ url: target.pathname + target.search, headers: { origin } })
    const list = await get(master)
    expect(list.statusCode).toBe(200)
    const playlist = new URL(list.body.match(/URI="([^"]+)"/)![1]!, master)
    const segments = await get(playlist)
    expect(segments.statusCode).toBe(200)
    const target = new URL(
      segments.body.split('\n').find(s => s.startsWith('1.vtt'))!,
      playlist,
    )
    const captions = await get(target)
    expect(captions.statusCode).toBe(200)
    expect(captions.headers['content-type']).toContain('text/vtt')
    expect(captions.headers['access-control-allow-origin']).toBe('*')
    expect(captions.body).toContain('After')
    expect(captions.body).not.toContain('Before')
    expect(mocks.cues).toHaveBeenCalledWith(session, 's3', 60)
    for (const [before, after] of [
      ['s3', 's99'],
      ['1.vtt', '2.vtt'],
      ['playback-1', 'other'],
      ['1.vtt', 'all.vtt'],
    ] as const) {
      expect(
        (await get(new URL(target.href.replace(before, after)))).statusCode,
      ).toBe(404)
    }
    expect((await app.inject({ url: target.pathname })).statusCode).toBe(401)
    updateProfile(profileId, { ageLimit: 6 })
    expect((await get(target)).statusCode).not.toBe(200)
    expect(mocks.cues).toHaveBeenCalledTimes(1)
  }
  finally {
    Object.assign(session, previous)
    updateProfile(profileId, { ageLimit: 12 })
    mocks.cues.mockReset()
    mocks.playlist.mockReturnValue('#EXTM3U')
  }
})

it('exposes complete sidecar text only on a ready direct stream', async () => {
  const previous = { ...session }
  try {
    Object.assign(session, {
      media: { duration: 120, subtitles: [], container: 'mp4' },
      external: [{ fileIndex: 4, language: 'ukr', title: null }],
      downloadedSubtitles: [],
      subtitleKeys: new Map(),
      hls: null,
      decision: { mode: 'direct' },
    })
    mocks.cues.mockResolvedValue({
      cues: [
        { start: 1, end: 2, text: 'One' },
        { start: 61, end: 62, text: 'Two' },
      ],
      done: true,
    })
    const path = '/api/hls/playback-1/text/f4/'
    const query = `?token=${token}`
    const response = await app.inject({ url: `${path}all.vtt${query}` })
    expect(response.statusCode).toBe(200)
    expect(response.body).toContain('One')
    expect(response.body).toContain('Two')
    expect(response.body).not.toContain('X-TIMESTAMP-MAP')
    expect((await app.inject({ url: `${path}0.vtt${query}` })).statusCode).toBe(
      404,
    )
  }
  finally {
    Object.assign(session, previous)
    mocks.cues.mockReset()
  }
})

it('allows an invited browser to hand off text on its own guest host only', async () => {
  const host = 'guest.example.test'
  vi.stubEnv('TORSHER_GUEST_HOST', host)
  const headers = { host, origin: `https://${host}` }
  const previous = { ...session }
  const allow = vi
    .spyOn(folders, 'playableMediaFile')
    .mockReturnValue(
      {} as NonNullable<ReturnType<typeof folders.playableMediaFile>>,
    )
  try {
    const issued = await app.inject({
      method: 'POST',
      url: '/api/guest/invites',
      cookies,
      payload: { name: 'Test browser', profileId },
    })
    expect(issued.statusCode).toBe(201)
    const invite = new URLSearchParams(
      new URL(issued.json().url).hash.slice(1),
    ).get('token')
    const claim = await app.inject({
      method: 'POST',
      url: '/api/guest/claim',
      headers,
      payload: { token: invite, browser: true },
    })
    expect(claim.statusCode).toBe(204)
    const guest = Object.fromEntries(
      claim.cookies.map(cookie => [cookie.name, cookie.value]),
    )
    Object.assign(session, {
      library: { id: 'media-id' },
      torrent: null,
      external: [{ fileIndex: 3, language: 'eng', title: null }],
      media: { duration: 120, subtitles: [] },
      downloadedSubtitles: [],
      subtitleKeys: new Map(),
    })
    mocks.cues.mockResolvedValue({
      cues: [{ start: 0, end: 1, text: 'Guest' }],
      done: true,
    })
    const start = await app.inject({
      method: 'POST',
      url: '/api/playback/playback-1/cast',
      headers,
      cookies: guest,
    })
    expect(start.statusCode).toBe(200)
    expect(
      (await app.inject({ url: start.json().url, headers: { host } }))
        .statusCode,
    ).toBe(200)
    const url = start.json().url.replace('main.m3u8', 'text/f3/0.vtt')
    const receiver = { host, origin: 'https://www.gstatic.com' }
    expect(
      (
        await app.inject({
          method: 'OPTIONS',
          url,
          headers: { ...receiver, 'access-control-request-method': 'GET' },
        })
      ).statusCode,
    ).toBe(204)
    const sub = await app.inject({ url, headers: receiver })
    expect(sub.statusCode).toBe(200)
    expect(sub.body).toContain('Guest')
    expect((await app.inject({ url })).statusCode).toBe(401)
    allow.mockReturnValue(undefined)
    expect((await app.inject({ url, headers: receiver })).statusCode).not.toBe(
      200,
    )
  }
  finally {
    Object.assign(session, previous)
    allow.mockRestore()
    mocks.cues.mockReset()
    vi.unstubAllEnvs()
  }
})

it('rechecks cached classification for HLS and denies session metadata/subtitles/progress after age changes', async () => {
  expect(
    (await app.inject({ url: `/api/hls/playback-1/main.m3u8?token=${token}` }))
      .statusCode,
  ).toBe(200)
  updateProfile(profileId, { ageLimit: 6 })
  for (const url of [
    '/api/playback/playback-1',
    '/api/playback/playback-1/subtitles/s0',
    `/api/hls/playback-1/main.m3u8?token=${token}`,
    `/api/hls/playback-1/0.ts?token=${token}`,
  ])
    expect((await app.inject({ url, cookies })).statusCode, url).toBe(404)
  expect(
    (
      await app.inject({
        method: 'PUT',
        url: '/api/watch-state',
        cookies,
        payload: { profileId, torrentId: sourceId, fileIndex: 0, position: 10 },
      })
    ).statusCode,
  ).toBe(404)
  expect(mocks.segment).not.toHaveBeenCalled()
  expect(mocks.cues).not.toHaveBeenCalled()
  updateProfile(profileId, { ageLimit: 12 })
})
it('profile switch blocks old session reads and progress, while stopping it still releases resources', async () => {
  const switched = { ...cookies, [PROFILE_COOKIE]: defaultProfile().id }
  expect(
    (await app.inject({ url: '/api/playback/playback-1', cookies: switched }))
      .statusCode,
  ).toBe(404)
  expect(
    (
      await app.inject({
        method: 'PUT',
        url: '/api/watch-state',
        cookies: switched,
        payload: { profileId, torrentId: sourceId, fileIndex: 0, position: 10 },
      })
    ).statusCode,
  ).toBe(404)
  expect(
    (
      await app.inject({
        method: 'DELETE',
        url: '/api/playback/playback-1',
        cookies: switched,
      })
    ).statusCode,
  ).toBe(200)
  expect(mocks.stop).toHaveBeenCalledWith(
    'playback-1',
    'client',
    expect.anything(),
  )
})
it('rechecks the actual source after its title mapping changes', async () => {
  getDb()
    .update(torrents)
    .set({ titleId: null })
    .where(eq(torrents.id, sourceId))
    .run()
  expect(
    (await app.inject({ url: `/api/hls/playback-1/main.m3u8?token=${token}` }))
      .statusCode,
  ).toBe(404)
})
