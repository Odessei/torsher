import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { config } from '../config.ts'
import { messageResponse } from '../dto/common.ts'
import { historyRange, overviewResponse } from '../dto/overview.ts'
import { requireOwner } from '../middleware/auth.ts'
import { getOverview } from '../services/overview/index.ts'

const quotaOverviewResponse = overviewResponse.extend({
  storage: overviewResponse.shape.storage.extend({
    accountQuota: z.literal(true).optional(),
  }),
})

export const overviewRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('onRequest', requireOwner)

  app.get(
    '',
    {
      schema: {
        operationId: 'getOverview',
        tags: ['Overview'],
        querystring: z.object({ range: historyRange.optional() }),
        response: { 200: quotaOverviewResponse, 401: messageResponse },
      },
    },
    async (request) => {
      const overview = await getOverview(request.query.range)
      const quotaFile = config.accountQuotaFile
      if (!quotaFile)
        return overview

      return {
        ...overview,
        storage: {
          ...overview.storage,
          accountQuota: true as const,
        },
      }
    },
  )
}
