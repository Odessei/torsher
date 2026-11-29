import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// eslint-disable-next-line test/no-import-node-test -- Appbox tests run without a package install.
import { it } from 'node:test'
import { crossSeedJobs, qbJobs, render, torsherJobs, webServer } from './torrent_ui.mjs'

const main = {
  name: 'Example <img src=x>',
  state: 'downloading',
  progress: { downloaded: 3, wanted: 4 },
  downloadSpeed: 1e6,
  uploadSpeed: 1000,
}
const cross = { name: 'Example seed', state: 'uploading', progress: 1, upspeed: 5e6 }

it('combines job progress with searchable client and tracker labels', () => {
  const rows = [...torsherJobs({ items: [main] }), ...qbJobs([cross], 'example-tracker')]
  assert.equal(rows[0].progress, 0.75)
  assert.equal(rows[1].status, 'Раздаётся')
  assert.match(render(rows, []), /Example &lt;img src=x&gt;/)
  assert.match(render(rows, ['offline']), /Нет связи: offline/)
  assert.doesNotMatch(render(rows, [], 'example-tracker', 'Cross-seed'), /img src/)
  assert.match(render(rows, [], '\"><script>'), /&quot;&gt;&lt;script&gt;/)
})

it('discovers clients and distinguishes missing control files from unreachable clients', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'torrent-ui-'))
  t.after(() => rm(root, { recursive: true }))
  for (const name of ['example-tracker', 'offline', 'tools', '.partial']) await mkdir(join(root, name))
  const result = await crossSeedJobs(root, async (_, tracker) => {
    if (tracker === 'tools')
      throw Object.assign(new Error('No client settings'), { code: 'ENOENT' })
    if (tracker === 'offline')
      throw new Error('Client connection failed')
    return qbJobs([cross], tracker)
  })
  assert.equal(result.items.length, 1)
  assert.deepEqual(result.failed, ['offline'])
})

it('reads both clients only after an owner check and never caches results', async (t) => {
  let bridgeCalls = 0
  const server = webServer(async (path, cookie) => {
    if (cookie !== 'test-owner=1')
      return new Response(null, { status: 403 })
    return Response.json(path.endsWith('/settings/torrent') ? { activeStreams: 0 } : { items: [main] })
  }, async () => {
    bridgeCalls++
    return { items: qbJobs([cross], 'example-tracker'), failed: [] }
  })
  server.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/torrent-ui/`
  const anonymous = await fetch(url, { redirect: 'manual' })
  assert.equal(anonymous.status, 303)
  assert.equal(anonymous.headers.get('location'), '/panel/')
  assert.equal((await fetch(url, { headers: { cookie: 'test-guest=1' } })).status, 403)
  assert.equal(bridgeCalls, 0)
  const owner = await fetch(url, { headers: { cookie: 'test-owner=1' } })
  assert.equal(owner.status, 200)
  assert.equal(owner.headers.get('cache-control'), 'no-store')
  assert.match(await owner.text(), /Всего 2 · Torsher 1 · Cross-seed 1/)
  assert.equal(bridgeCalls, 1)
})
