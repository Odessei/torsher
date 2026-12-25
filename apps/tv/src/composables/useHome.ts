import {
  diagnostic,
  diagnosticAction,
  diagnosticParams,
} from '../diagnostics/index.ts'
import { noteContinueReceived } from '../diagnostics/continue.ts'
import type {
  AddonCatalogRow,
  GenreRow,
  HomeResponse,
  HomeRow,
  MineRecommendations,
} from '@torsher/api-client'
import type { Ref } from 'vue'
import type { LoadError } from '../lib/loadError.ts'
import { onScopeDispose, ref, shallowRef, watch } from 'vue'
import {
  captureTitleViewer,
  isTitleViewer,
  titleActions,
  titleViewerId,
} from '../titleActions.ts'
import { api, loadErrorOf } from '../api.ts'
import { replaceContinueRow } from '../lib/continue.ts'
import { createLatest } from '../lib/latest.ts'
import { noteHasAddonStreams, noteHasSources } from '../serverSources.ts'
import { useCatalogLanguage } from './useCatalogLanguage.ts'

export type HomeMode = 'all' | 'movies' | 'series' | 'library'

export type HomeStatus = 'loading' | 'ready' | 'error'

export function withForYouRow(
  rows: HomeRow[],
  recommendations: MineRecommendations | undefined,
  profileId: string | undefined,
): HomeRow[] {
  if (!recommendations?.hasPersonalSignals || recommendations.profileId !== profileId)
    return rows

  const top = rows.findIndex(row => row.id === 'trending')
  const topRow = rows[top]
  const topTitles = new Set(topRow?.kind === 'top10' ? topRow.items.map(card => card.id) : [])
  const items = recommendations.items
    .map(item => item.card)
    .filter(card => card.poster && !topTitles.has(card.id))
    .slice(0, 10)
  if (items.length < 4)
    return rows

  const index = top < 0 ? rows.length : top + 1
  return [
    ...rows.slice(0, index),
    { id: 'forYou', kind: 'posters', title: 'home.rows.forYou', items },
    ...rows.slice(index),
  ]
}

export function withGenreRows(
  rows: HomeRow[],
  genres: GenreRow[],
  mode: HomeMode,
): HomeRow[] {
  if (!genres.length || (mode !== 'movies' && mode !== 'series'))
    return rows

  const popular = mode === 'movies' ? 'popularMovies' : 'popularSeries'
  const index = rows.findIndex(row => row.id === popular)
  if (index < 0)
    return [...rows, ...genres]

  return [...rows.slice(0, index + 1), ...genres, ...rows.slice(index + 1)]
}

/** Ряды главной от сервера; «Фильмы» и «Сериалы» — тот же экран с другим `mode`. */
export function useHome(mode: Ref<HomeMode>) {
  const language = useCatalogLanguage()
  const status = ref<HomeStatus>('loading')
  const rows = shallowRef<HomeRow[]>([])
  const genreRows = shallowRef<GenreRow[]>([])
  const addonRows = shallowRef<AddonCatalogRow[]>([])
  const addonError = ref(false)
  const error = ref<LoadError>()
  const catalogError = ref<HomeResponse['catalogError']>()
  // Загрузок с лоадером: по нему экран отличает новую главную от тихого
  // обновления рядов (правка списков, «Продолжить» после плеера)
  const loads = ref(0)
  const latest = createLatest()
  const partial = createLatest()
  const addons = createLatest()
  const genres = createLatest()
  const refreshing = ref(false)
  let fullRun = 0

  async function load(quiet = false) {
    partial.cancel()
    addons.cancel()
    genres.cancel()
    if (!quiet) {
      genreRows.value = []
      addonRows.value = []
      addonError.value = false
    }
    const run = ++fullRun
    const viewer = captureTitleViewer()
    const expectedProfileId = titleViewerId()
    const currentMode = mode.value
    const currentLanguage = language.value
    refreshing.value = true
    if (!quiet)
      status.value = 'loading'

    const outcome = await latest.run(signal =>
      api.home.getHome(
        {
          mode: currentMode,
          language: currentLanguage,
          ...(expectedProfileId && {
            personalContinue: '1' as const,
            expectedProfileId,
          }),
        },
        { signal },
      ),
    )

    if (run === fullRun)
      refreshing.value = false

    if (
      !isTitleViewer(viewer)
      || mode.value !== currentMode
      || language.value !== currentLanguage
      || outcome.status === 'cancelled'
    ) {
      return false
    }

    if (outcome.status === 'failed') {
      // Тихое перечитывание оставляет прежние ряды
      if (!quiet) {
        error.value = loadErrorOf(outcome.error)
        status.value = 'error'
      }

      return false
    }

    noteHasSources(outcome.value.hasSources)
    if (currentMode !== 'library')
      noteHasAddonStreams(outcome.value.hasAddonStreams)
    for (const row of outcome.value.rows) {
      if (row.kind === 'continue')
        noteContinueReceived(row.items)
    }
    catalogError.value = outcome.value.catalogError
    rows.value = outcome.value.rows
    status.value = 'ready'

    // Тихое перечитывание — обновление тех же рядов, а не новая главная
    if (!quiet)
      loads.value++
    if (currentMode === 'movies' || currentMode === 'series') {
      void genres
        .run(signal =>
          api.home.getHomeGenreRows(
            { mode: currentMode, language: currentLanguage, expectedProfileId },
            { signal },
          ),
        )
        .then((result) => {
          if (
            result.status === 'done'
            && run === fullRun
            && isTitleViewer(viewer)
            && mode.value === currentMode
            && language.value === currentLanguage
          ) {
            genreRows.value = result.value.rows
          }
        })
    }
    if (outcome.value.hasAddonCatalogs && currentMode !== 'library') {
      void addons
        .run(signal =>
          api.home.getHomeAddonRows(
            { mode: currentMode, language: currentLanguage },
            { signal },
          ),
        )
        .then((result) => {
          if (
            run !== fullRun
            || !isTitleViewer(viewer)
            || result.status === 'cancelled'
          ) {
            return
          }
          if (result.status === 'done')
            addonRows.value = result.value.rows
          addonError.value = result.status === 'failed' || result.value.failed
        })
    }
    else {
      addonRows.value = []
      addonError.value = false
    }
    return true
  }

  /**
   * «Продолжить» после возврата из плеера: только этот ряд, без лоадера и без
   * перезагрузки рядов каталога. Ошибка оставляет прежний ряд.
   */
  async function refreshContinue() {
    if (status.value !== 'ready' || refreshing.value)
      return

    const context = diagnosticAction()
    const viewer = captureTitleViewer()
    const expectedProfileId = titleViewerId()
    const currentMode = mode.value
    const currentLanguage = language.value
    const outcome = await partial.run(signal =>
      api.home.getHomeContinue(
        {
          mode: currentMode,
          language: currentLanguage,
          ...(expectedProfileId && {
            personalContinue: '1' as const,
            expectedProfileId,
          }),
        },
        { ...diagnosticParams(context), signal },
      ),
    )
    if (!isTitleViewer(viewer) || outcome.status === 'cancelled')
      return
    if (outcome.status === 'failed') {
      diagnostic(
        { event: 'continue.refresh', outcome: 'failed', retained: true },
        context,
      )
      return
    }

    if (
      isTitleViewer(viewer)
      && !refreshing.value
      && mode.value === currentMode
      && language.value === currentLanguage
      && status.value === 'ready'
    ) {
      noteContinueReceived(outcome.value.items)
      rows.value = replaceContinueRow(rows.value, outcome.value)
      diagnostic(
        { event: 'continue.refresh', outcome: 'accepted', retained: false },
        context,
      )
    }
    else {
      diagnostic(
        { event: 'continue.refresh', outcome: 'stale', retained: true },
        context,
      )
    }
  }

  watch([mode, language, () => titleActions.viewer], () => load(), {
    immediate: true,
  })

  onScopeDispose(() => {
    latest.cancel()
    partial.cancel()
    addons.cancel()
    genres.cancel()
  })

  return {
    status,
    refreshing,
    rows,
    genreRows,
    addonRows,
    addonError,
    loads,
    error,
    catalogError,
    retry: () => load(),
    refresh: () => load(true),
    refreshContinue,
  }
}
