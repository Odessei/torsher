import type { StatsFs } from 'node:fs'
import { readFile, stat, statfs } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { config } from '../../config.ts'

export interface DiskUsage {
  total: number
  /** Доступно непривилегированному процессу — столько и получит движок */
  free: number
  quotaSampledAt?: number
}

interface AccountQuota {
  limitBytes: number
  usedBytes: number
  sampledAt: number
}

async function readAccountQuota(file: string): Promise<AccountQuota> {
  const quota = JSON.parse(await readFile(file, 'utf8')) as AccountQuota
  const age = Date.now() / 1000 - quota.sampledAt
  if (!Number.isSafeInteger(quota.limitBytes) || quota.limitBytes <= 0
    || !Number.isSafeInteger(quota.usedBytes) || quota.usedBytes < 0
    || !Number.isSafeInteger(quota.sampledAt) || age < -5 || age > 150) {
    throw new Error('Account quota is unavailable')
  }
  return quota
}

function capDiskUsage(disk: DiskUsage, quota: AccountQuota): DiskUsage {
  const quotaFree = Math.max(0, quota.limitBytes - quota.usedBytes)
  return {
    total: Math.min(disk.total, quota.limitBytes),
    free: Math.min(disk.free, quotaFree),
    ...(quotaFree <= disk.free && { quotaSampledAt: quota.sampledAt }),
  }
}

/** Счётчики statfs выражены в frsize, а bsize — оптимальный размер передачи. */
export function diskUsageFromStats(
  stats: Pick<StatsFs, 'bsize' | 'blocks' | 'bavail'> & { frsize?: number },
): DiskUsage {
  const blockSize
    = stats.frsize && stats.frsize > 0 ? stats.frsize : stats.bsize
  return {
    total: stats.blocks * blockSize,
    free: stats.bavail * blockSize,
  }
}

/**
 * Объём и свободное место тома, на котором лежит каталог. Каталога ещё нет
 * (движок не запускался) — том ближайшего существующего родителя.
 */
export async function diskUsage(path: string): Promise<DiskUsage> {
  let current = path

  for (;;) {
    try {
      const stats = await statfs(current)

      return await applyAccountQuota(current, diskUsageFromStats(stats))
    }
    catch (err) {
      const parent = dirname(current)

      if (
        (err as NodeJS.ErrnoException).code !== 'ENOENT'
        || parent === current
      ) {
        throw err
      }

      current = parent
    }
  }
}

async function applyAccountQuota(path: string, disk: DiskUsage): Promise<DiskUsage> {
  const quotaFile = config.accountQuotaFile
  if (!quotaFile)
    return disk

  const anchor = resolve(config.dataDir)
  const { dev } = await stat(anchor)
  // The database can be in a subdirectory of the data mount.
  let dataRoot = anchor
  while (dirname(dataRoot) !== dataRoot) {
    const parent = dirname(dataRoot)
    if ((await stat(parent)).dev !== dev)
      break
    dataRoot = parent
  }

  const resolved = resolve(path)
  if (resolved !== dataRoot) {
    const prefix = dataRoot.endsWith(sep) ? dataRoot : dataRoot + sep
    if (!resolved.startsWith(prefix))
      return disk

    if ((await stat(resolved)).dev !== dev)
      return disk
  }

  // A missing quota snapshot must never expose host-wide capacity as available.
  const quota = await readAccountQuota(quotaFile).catch((error: unknown) => {
    throw new Error('Account quota is unavailable', { cause: error })
  })
  return capDiskUsage(disk, quota)
}
