import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
// eslint-disable-next-line test/no-import-node-test -- Appbox tests run without a package install.
import test from 'node:test'
import { createAdapter, search } from './aniliberty-torznab.mjs'

const fileOrigin = 'http://ani.example'
const hash = 'a'.repeat(40)
const torrent = {
  hash,
  label: 'Quiet Harbor [1080p][1-12]',
  description: '1-12',
  size: 2_000_000,
  seeders: 12,
  leechers: 3,
  updated_at: '2026-09-23T16:11:37+00:00',
}
const release = {
  name: { main: 'Тихая гавань & друзья' },
  type: { value: 'TV' },
  alias: 'quiet-harbor',
  torrents: [torrent],
}

test('recent releases stay within the upstream page size across page boundaries', async () => {
  const pages = []
  const result = await search(
    new URLSearchParams({ offset: '48', limit: '5' }),
    fileOrigin,
    async (path, query) => {
      assert.equal(path, '/anime/torrents')
      assert.equal(query.limit, 50)
      pages.push(query.page)
      return {
        data: Array.from({ length: 50 }, () => ({ ...torrent, release })),
        meta: { pagination: { total: 100 } },
      }
    },
  )
  assert.deepEqual(pages, [1, 2])
  assert.equal(result.match(/<item>/g).length, 5)
  assert.match(result, /offset="48" total="100"/)
})

test('batches torrent details once after search regardless of duplicate hits', async () => {
  const calls = []
  const result = await search(
    new URLSearchParams({ q: 'Quiet Harbor' }),
    fileOrigin,
    async (path, query) => {
      calls.push([path, query])
      return path === '/app/search/releases'
        ? [{ id: 7 }, { id: 1 }, { id: 7 }]
        : { data: [release] }
    },
  )
  assert.deepEqual(
    calls.map(([path]) => path),
    ['/app/search/releases', '/anime/releases/list'],
  )
  assert.equal(calls[1][1].ids, '7,1')
  assert.match(result, /Тихая гавань &amp; друзья \/ E01-E12 Quiet Harbor/)
  assert.match(result, /name="seeders" value="12"/)
  assert.match(result, /name="peers" value="15"/)
  assert.ok(result.includes(`${fileOrigin}/file/${hash}.torrent`))
})

test('empty search and mismatched categories never expose unrelated releases', async () => {
  const paths = []
  const empty = await search(
    new URLSearchParams({ q: 'No such title' }),
    fileOrigin,
    async (path) => {
      paths.push(path)
      return []
    },
  )
  assert.deepEqual(paths, ['/app/search/releases'])
  assert.doesNotMatch(empty, /<item>/)
  const limited = await search(
    new URLSearchParams({ cat: '2000' }),
    fileOrigin,
    async () => ({
      data: [{ ...torrent, release }],
    }),
  )
  assert.doesNotMatch(limited, /<item>/)
})

test('internal API requires the Torznab key and only downloads a validated hash', async () => {
  const calls = []
  const server = createAdapter({
    apiKey: 'synthetic-key',
    fileOrigin,
    requestUpstream: async (path) => {
      calls.push(path)
      return Buffer.from('d1:ai1ee')
    },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    assert.equal((await fetch(`${base}/api?t=caps`)).status, 401)
    assert.equal(
      (await fetch(`${base}/api?t=caps&apikey=synthetic-key`)).status,
      200,
    )
    assert.equal((await fetch(`${base}/file/invalid.torrent`)).status, 404)
    const file = await fetch(`${base}/file/${hash}.torrent`)
    assert.equal(file.headers.get('content-type'), 'application/x-bittorrent')
    assert.equal(await file.text(), 'd1:ai1ee')
    assert.deepEqual(calls, [`/anime/torrents/${hash}/file`])
  }
  finally {
    server.close()
  }
})
