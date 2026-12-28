import { z } from 'zod'
import type { PlaybackSession } from '../services/media/index.ts'
import {
  hlsParams,
  hlsSegmentParams,
  streamQuery,
  subtitleParams,
} from '../dto/playback.ts'
import {
  buildPlaylist,
  getSession,
  SegmentTimeoutError,
  sessionCues,
  stopSession,
  TranscodeFailedError,
} from '../services/media/index.ts'
import { currentSubtitleSource } from '../services/media/sessions.ts'
import {
  downloadedSubtitleId,
  subtitleOffsetsOf,
} from '../services/media/downloadedSubtitles.ts'
import {
  addonSubtitleTrack,
  addonSubtitleTracks,
  addonSubtitleView,
} from '../services/subtitles/addons.ts'
import { tvMaster, tvVtt } from '../services/media/tvCaptions.ts'
import {
  diagnosticContext,
  recordFailure,
} from '../services/diagnostics/index.ts'
import type { FastifyRequest } from 'fastify'
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import type { FileHandle } from 'node:fs/promises'
import { diagnosticId } from '../dto/diagnostics.ts'
import {
  requireStream,
  streamSubjectOf,
  viewerStillOnProfile,
} from '../middleware/auth.ts'
import { EngineError } from '../services/engine/index.ts'
import { throttleLog } from '../services/logs/index.ts'
import { sessionAccessible } from '../services/profiles/playbackAccess.ts'
import { ipRateLimit } from '../utils/rateLimit.ts'

const REPEAT_LOG_MS = 60 * 1000

// Сессия истекла или сервер перезапущен: телевизор видит это как сбой
// перекодирования. Плеер повторяет запрос, поэтому запись — раз в минуту
function logUnknownSession(request: FastifyRequest, id: string) {
  const reported = diagnosticId.safeParse(id)
  recordFailure('playback', 'playback_not_found', diagnosticContext(request), {
    ...(reported.success ? { reportedSession: reported.data } : {}),
    statusCode: 404,
  })
  if (throttleLog(`hls-unknown:${id}`, REPEAT_LOG_MS)) {
    request.log
      .child({ source: 'playback', session: id })
      .info(`hls: unknown session ${id}`)
  }
}

// Причина сбоя — хвост stderr ffmpeg: суть ошибки в последней строке
function lastLine(text: string) {
  return text.trim().split('\n').at(-1)?.trim() ?? ''
}

/**
 * Перепакованный поток для hls.js: плейлист и сегменты MPEG-TS. Как и поток
 * файла, адреса несут токен потока — hls.js не обновляет сессию.
 */
export const hlsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('onRequest', ipRateLimit(1200))
  app.addHook('onRequest', requireStream)

  const tvConfig = { guest: true, castStream: true }
  const playlistType = 'application/vnd.apple.mpegurl'
  function tvSession(request: FastifyRequest, id: string) {
    const scoped = request.castStreamId ?? request.guestStreamId
    if (scoped && scoped !== id)
      return
    const session = getSession(id, streamSubjectOf(request))
    if (
      session?.status !== 'ready'
      || !session.media
      || session.library?.roomFile
      || (request.guest && !session.library)
      || !sessionAccessible(session, request.profileId)
    ) {
      return
    }
    return session
  }

  function tvTracks(session: PlaybackSession) {
    return [
      ...session
        .media!
        .subtitles
        .filter(t => t.text && session.hls)
        .map(t => ({
          id: `s${t.index}`,
          language: t.language,
          title: t.title,
        })),
      ...session.external.map(t => ({
        id: `f${t.fileIndex}`,
        language: t.language,
        title: t.title,
      })),
      ...session.downloadedSubtitles.map(t => ({
        id: downloadedSubtitleId(t),
        language: t.language,
        title: t.title,
      })),
      ...addonSubtitleTracks(session).map(addonSubtitleView),
    ]
  }

  function tokenQuery(token?: string) {
    return token ? `?token=${encodeURIComponent(token)}` : ''
  }

  app.get(
    '/:id/tv.m3u8',
    {
      config: tvConfig,
      schema: {
        hide: true,
        params: hlsParams,
        querystring: streamQuery.extend({
          selected: subtitleParams.shape.trackId.optional(),
        }),
      },
    },
    async (request, reply) => {
      const session = tvSession(request, request.params.id)
      if (!session?.hls)
        return reply.code(404).send()
      const bitrate = session.media?.video?.bitrate || 12000000
      return reply
        .type(playlistType)
        .header('Cache-Control', 'no-store')
        .send(
          tvMaster(
            tvTracks(session),
            tokenQuery(request.query.token),
            bitrate * 1.3 + 512000,
            request.query.selected,
          ),
        )
    },
  )

  app.get(
    '/:id/text/:trackId/:part',
    {
      config: tvConfig,
      schema: {
        hide: true,
        params: subtitleParams.extend({
          part: z.string().regex(/^(?:track\.m3u8|(?:all|\d{1,6})\.vtt)$/),
        }),
        querystring: streamQuery,
      },
    },
    async (request, reply) => {
      const { id, trackId, part } = request.params
      const session = tvSession(request, id)
      if (!session || !tvTracks(session).some(t => t.id === trackId))
        return reply.code(404).send()
      const { hls } = session
      reply
        .header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff')
      if (part === 'track.m3u8') {
        if (!hls)
          return reply.code(404).send()
        return reply
          .type(playlistType)
          .send(
            buildPlaylist(
              hls.starts,
              hls.duration,
              index => `${index}.vtt${tokenQuery(request.query.token)}`,
            ),
          )
      }
      const index = Number.parseInt(part, 10)
      const full = part === 'all.vtt'
      if (
        full
          ? !!hls || trackId.startsWith('s')
          : !hls || index >= hls.segmentCount
      ) {
        return reply.code(404).send()
      }
      const window = hls
        ? {
            start: hls.starts[index]!,
            end: hls.starts[index + 1] ?? hls.duration,
          }
        : undefined
      const scoped = trackId.startsWith('a') || trackId.startsWith('m')
      if (scoped && !(await currentSubtitleSource(session)))
        return reply.code(404).send()
      const key = session.subtitleKeys.get(trackId)
      const revision = session.playedEvidence?.probeKey
      const offset
        = key && revision
          ? (subtitleOffsetsOf(request.profileId, revision).get(key) ?? 0)
          : (addonSubtitleTrack(session, trackId)?.offsetMs ?? 0)
      try {
        if (hls && trackId.startsWith('s')) {
          const controller = new AbortController()
          reply.raw.once('close', () => controller.abort())
          await hls.waitForSubtitleWindow(index, controller.signal)
          if (controller.signal.aborted)
            return reply
        }
        const result = await sessionCues(
          session,
          trackId,
          Math.max(0, (window?.start ?? 0) - offset / 1000),
        )
        // The receiver has a stream token, but no browser session cookie.
        // Repeat auth after awaiting extraction, including owner token revocation.
        if (request.query.token) {
          await requireStream(request, reply)
          if (reply.sent)
            return reply
        }
        if (
          !result
          || (scoped && !(await currentSubtitleSource(session)))
          || tvSession(request, id) !== session
          || (!request.query.token
            && !viewerStillOnProfile(request, request.profileId))
          || !tvTracks(session).some(t => t.id === trackId)
        ) {
          return reply.code(404).send()
        }
        return reply
          .type('text/vtt; charset=utf-8')
          .send(tvVtt(result.cues, offset, window))
      }
      catch {
        return reply.code(502).send()
      }
    },
  )

  app.get(
    '/:id/main.m3u8',
    {
      config: { guest: true, roomStream: true, castStream: true },
      schema: { hide: true, params: hlsParams, querystring: streamQuery },
    },
    async (request, reply) => {
      const streamId
        = request.castStreamId ?? request.guestStreamId ?? request.roomStreamId
      if (streamId && streamId !== request.params.id)
        return reply.code(404).send({ message: 'Playback not found' })
      const session = getSession(request.params.id, streamSubjectOf(request))
      const hls = session?.hls

      if (
        !session
        || !sessionAccessible(session, request.profileId)
        || (request.guest && !session.library)
        || !hls
        || !session.media?.duration
        || (session.library?.roomFile
          && !(await session.library.roomFile.currentRevision()))
      ) {
        logUnknownSession(request, request.params.id)
        return reply.code(404).send({ message: 'Playback not found' })
      }

      const token = encodeURIComponent(request.query.token ?? '')
      const playlist = buildPlaylist(
        hls.starts,
        hls.duration,
        index => `${index}.ts${token ? `?token=${token}` : ''}`,
      )

      return reply
        .header('Content-Type', 'application/vnd.apple.mpegurl')
        .header('Cache-Control', 'no-store')
        .send(playlist)
    },
  )

  app.get(
    '/:id/:segment',
    {
      config: { guest: true, roomStream: true, castStream: true },
      schema: {
        hide: true,
        params: hlsSegmentParams,
        querystring: streamQuery,
      },
    },
    async (request, reply) => {
      const streamId
        = request.castStreamId ?? request.guestStreamId ?? request.roomStreamId
      if (streamId && streamId !== request.params.id)
        return reply.code(404).send({ message: 'Playback not found' })
      const session = getSession(request.params.id, streamSubjectOf(request))
      const hls = session?.hls
      const index = Number.parseInt(request.params.segment, 10)

      if (
        !session
        || !sessionAccessible(session, request.profileId)
        || (request.guest && !session.library)
        || !hls
        || (session.library?.roomFile
          && !(await session.library.roomFile.currentRevision()))
      ) {
        logUnknownSession(request, request.params.id)
        return reply.code(404).send({ message: 'Segment not found' })
      }

      if (index >= hls.segmentCount)
        return reply.code(404).send({ message: 'Segment not found' })

      // hls.js отменяет запрос сегмента при перемотке: ждать дальше незачем
      const controller = new AbortController()

      const roomFile = session.library?.roomFile
      const roomGuard
        = roomFile
          && setInterval(() => {
            if (!roomFile.current()) {
              controller.abort()
              reply.raw.destroy()
            }
          }, 1000)
      roomGuard?.unref()
      reply.raw.on('close', () => {
        controller.abort()
        clearInterval(roomGuard)
      })

      let file: FileHandle

      try {
        file = await hls.segment(index, controller.signal)
      }
      catch (err) {
        if (controller.signal.aborted)
          return reply

        if (err instanceof SegmentTimeoutError) {
          recordFailure(
            'playback',
            'segment_timeout',
            session.diagnosticContext,
            { session: session.id, statusCode: 504 },
          )
          return reply.code(504).send({ message: 'Segment is not ready' })
        }

        if (err instanceof EngineError && err.kind === 'unavailable') {
          recordFailure(
            'playback',
            'engine_unavailable',
            session.diagnosticContext,
            { session: session.id, statusCode: 503 },
          )
          if (throttleLog(`hls-engine:${session.id}`, REPEAT_LOG_MS))
            session.log.warn(`hls ${session.id}: engine unavailable`)
          return reply
            .code(503)
            .send({ message: 'Torrent engine is restarting' })
        }

        if (err instanceof TranscodeFailedError) {
          if (request.guest)
            await stopSession(session.id, 'client')
          recordFailure(
            'playback',
            'transcode_failed',
            session.diagnosticContext,
            { session: session.id, statusCode: 502 },
          )
          session.log.warn(
            `hls ${session.id}: transcoding failed at segment ${index}: ${lastLine(err.message)}`,
          )
          return reply.code(502).send({ message: 'Transcoding failed' })
        }

        throw err
      }

      if (
        (session.addonMedia || roomFile || request.guest)
        && (getSession(session.id, streamSubjectOf(request)) !== session
          || !sessionAccessible(session, request.profileId)
          || (roomFile && !(await roomFile.currentRevision()))
          || ((request.deviceId || request.guest)
            && !viewerStillOnProfile(request, request.profileId)))
      ) {
        await file.close()
        return reply.code(404).send({ message: 'Segment not found' })
      }

      return reply
        .header('Content-Type', 'video/mp2t')
        .header('Cache-Control', 'no-store')
        .send(file.createReadStream())
    },
  )
}
