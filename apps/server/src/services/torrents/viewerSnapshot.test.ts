import { afterEach, expect, it, vi } from 'vitest'
import { createViewerSnapshot } from './viewerSnapshot.ts'

afterEach(() => {
  vi.useRealTimers()
})

it('shows fresh progress without leaving a timer or caching state', async () => {
  vi.useFakeTimers()
  const load = vi.fn(async () => new Map([['item', 1]]))
  const read = createViewerSnapshot(load)
  expect((await read()).get('item')).toBe(1)
  expect(vi.getTimerCount()).toBe(0)
  load.mockResolvedValue(new Map([['item', 2]]))
  expect((await read()).get('item')).toBe(2)
})

it('bounds viewer latency and shares slow work until recovery', async () => {
  vi.useFakeTimers()
  const slow = Promise.withResolvers<Map<string, number>>()
  const load = vi
    .fn(async () => new Map([['item', 2]]))
    .mockReturnValueOnce(slow.promise)
  const read = createViewerSnapshot(load)
  const pair = Promise.all([read(), read()])
  await vi.advanceTimersByTimeAsync(250)
  expect(await pair).toEqual([new Map(), new Map()])
  const retry = read()
  expect(load).toHaveBeenCalledTimes(1)
  slow.resolve(new Map([['item', 1]]))
  expect((await retry).get('item')).toBe(1)
  expect((await read()).get('item')).toBe(2)
  expect(load).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('clears the shared request after a failure', async () => {
  const load = vi
    .fn(async () => new Map([['item', 2]]))
    .mockRejectedValueOnce(new Error('failed'))
  const read = createViewerSnapshot(load)
  await expect(read()).rejects.toThrow('failed')
  expect((await read()).get('item')).toBe(2)
})
