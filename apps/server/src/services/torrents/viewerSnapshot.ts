/**
 * Статус раздач дополняет карточки. Если движок занят диском, отдаём
 * витрину без статусов. Не копим запросы при одновременном открытии экранов.
 * После таймаута исходная операция остаётся единственной до её завершения.
 */
export function createViewerSnapshot<T>(load: () => Promise<Map<string, T>>) {
  let pending: Promise<Map<string, T>> | undefined

  return async () => {
    pending ??= load().finally(() => {
      pending = undefined
    })

    let timer: ReturnType<typeof setTimeout> | undefined
    const budget = new Promise<Map<string, T>>((resolve) => {
      timer = setTimeout(() => resolve(new Map()), 250)
    })
    try {
      return await Promise.race([pending, budget])
    }
    finally {
      clearTimeout(timer)
    }
  }
}
