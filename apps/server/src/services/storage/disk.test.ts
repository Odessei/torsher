import { readFile, stat, statfs } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { config } from '../../config.ts'
import { diskUsage } from './disk.ts'

vi.mock('node:fs/promises', () => ({ readFile: vi.fn(), stat: vi.fn(), statfs: vi.fn() }))

const quotaFile = '/runtime/quota.json'
const sampledAt = Math.floor(Date.now() / 1000)
const dataMount = resolve('/data')
const nestedMount = resolve(dataMount, 'other-volume')

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv('TORSHER_ACCOUNT_QUOTA_FILE', quotaFile)
  vi.spyOn(config, 'dataDir', 'get').mockReturnValue(resolve(dataMount, 'db'))
  vi.mocked(statfs).mockResolvedValue({ bsize: 1024, frsize: 1024, blocks: 1000, bfree: 800, bavail: 800, files: 0, ffree: 0, type: 0 })
  vi.mocked(stat).mockImplementation(async (path) => {
    const onData = path === dataMount || (typeof path === 'string' && path.startsWith(dataMount + sep))
    return { dev: onData && path !== nestedMount ? 1 : 2 } as Awaited<ReturnType<typeof stat>>
  })
  vi.mocked(readFile).mockResolvedValue(JSON.stringify({ limitBytes: 512_000, usedBytes: 384_000, sampledAt }))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('account disk capacity', () => {
  it('caps the data volume before storage consumers use its capacity', async () => {
    await expect(diskUsage(config.dataDir)).resolves.toEqual({ total: 512_000, free: 128_000, quotaSampledAt: sampledAt })
    await expect(diskUsage(resolve(dataMount, 'torrents'))).resolves.toEqual({ total: 512_000, free: 128_000, quotaSampledAt: sampledAt })
  })

  it('keeps the physical free space of any volume when it is the stricter bound', async () => {
    vi.mocked(statfs).mockResolvedValue({ bsize: 1024, frsize: 1024, blocks: 1000, bfree: 20, bavail: 20, files: 0, ffree: 0, type: 0 })
    await expect(diskUsage(config.dataDir)).resolves.toEqual({ total: 512_000, free: 20_480 })
    await expect(diskUsage('/other')).resolves.toEqual({ total: 1_024_000, free: 20_480 })
    await expect(diskUsage(nestedMount)).resolves.toEqual({ total: 1_024_000, free: 20_480 })
  })

  it('does not give out shared free space when the quota probe is stale or missing', async () => {
    vi.mocked(readFile).mockResolvedValueOnce(JSON.stringify({ limitBytes: 512_000, usedBytes: 384_000, sampledAt: sampledAt - 151 }))
    vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
    await expect(diskUsage(config.dataDir)).rejects.toThrow('Account quota is unavailable')
    await expect(diskUsage(config.dataDir)).rejects.toThrow('Account quota is unavailable')
  })
})
