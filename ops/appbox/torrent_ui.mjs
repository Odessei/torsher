import { Buffer } from 'node:buffer'
import { constants } from 'node:fs'
import { chmod, open, readdir } from 'node:fs/promises'
import { createServer, get } from 'node:http'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const pagePath = '/torrent-ui/'
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const statuses = new Map(Object.entries({
  idle: 'Ожидание',
  partial: 'Частично скачана',
  queued: 'В очереди',
  downloading: 'Скачивается',
  stalled: 'Ждёт пиров',
  seeding: 'Раздаётся',
  complete: 'Скачана',
  paused: 'Пауза',
  uploading: 'Раздаётся',
  stalledUP: 'Ждёт подключений',
  stalledDL: 'Ждёт пиров',
  stoppedUP: 'Остановлена',
  stoppedDL: 'Остановлена',
  checkingUP: 'Проверка',
  checkingDL: 'Проверка',
  checkingResumeData: 'Проверка',
  queuedUP: 'В очереди',
  queuedDL: 'В очереди',
  forcedUP: 'Раздаётся',
  forcedDL: 'Скачивается',
  metaDL: 'Получает метаданные',
  forcedMetaDL: 'Получает метаданные',
  error: 'Ошибка',
  missingFiles: 'Файлы отсутствуют',
  moving: 'Перемещение',
}))

function amount(value) {
  return Number.isFinite(value) && value > 0 ? value : 0
}

function rate(value) {
  if (!value)
    return '—'
  if (value >= 1e6)
    return `${number.format(value / 1e6)} МБ/с`
  if (value >= 1e3)
    return `${number.format(value / 1e3)} КБ/с`
  return `${number.format(value)} Б/с`
}

function escape(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    '\'': '&#39;',
  }[char]))
}

export function torsherJobs(data) {
  if (!Array.isArray(data.items))
    throw new Error('Unexpected torrent list')
  return data.items.map(item => ({
    name: String(item.name || 'Без названия'),
    source: String(item.primaryTrackerHost || 'Torsher'),
    client: 'Torsher',
    status: item.streaming ? 'Идёт просмотр' : item.error ? 'Ошибка' : statuses.get(item.state) || 'Неизвестно',
    progress: item.state === 'complete' || item.state === 'seeding'
      ? 1
      : amount(item.progress?.downloaded) / (amount(item.progress?.wanted) || Infinity),
    download: amount(item.downloadSpeed),
    upload: amount(item.uploadSpeed),
  }))
}

export function qbJobs(items, tracker) {
  if (!Array.isArray(items))
    throw new Error('Unexpected torrent list')
  return items.map(item => ({
    name: String(item.name || 'Без названия'),
    source: tracker,
    client: 'Cross-seed',
    status: statuses.get(item.state) || 'Неизвестно',
    progress: amount(item.progress),
    download: amount(item.dlspeed),
    upload: amount(item.upspeed),
  }))
}

async function readControl(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
      throw new Error('Invalid control permissions')
    }
    return JSON.parse(await file.readFile('utf8'))
  }
  finally {
    await file.close()
  }
}

async function fetchQbJobs(path, tracker) {
  const { webPort, password } = await readControl(join(path, 'control.json'))
  if (!Number.isInteger(webPort) || webPort < 1024 || webPort > 65535 || typeof password !== 'string') {
    throw new Error('Invalid client settings')
  }
  const base = `http://127.0.0.1:${webPort}`
  const options = { redirect: 'error', signal: AbortSignal.timeout(4000) }
  const login = await fetch(`${base}/api/v2/auth/login`, {
    ...options,
    method: 'POST',
    headers: { referer: `${base}/` },
    body: new URLSearchParams({ username: 'admin', password }),
  })
  const cookie = /^SID=[^;\s]+/.exec(login.headers.get('set-cookie') || '')?.[0]
  if (!login.ok || !cookie || (await login.text()).trim() !== 'Ok.')
    throw new Error('Client login failed')
  try {
    const response = await fetch(`${base}/api/v2/torrents/info`, {
      ...options,
      headers: { referer: `${base}/`, cookie },
    })
    if (!response.ok)
      throw new Error('Client query failed')
    return qbJobs(await response.json(), tracker)
  }
  finally {
    await fetch(`${base}/api/v2/auth/logout`, {
      ...options,
      method: 'POST',
      headers: { referer: `${base}/`, cookie },
    }).catch(() => {})
  }
}

export async function crossSeedJobs(root, list = fetchQbJobs) {
  const clients = (await readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && /^[a-z0-9][a-z0-9-]{0,48}$/.test(entry.name))
  const results = await Promise.all(clients.map(async ({ name }) => {
    try {
      return { items: await list(join(root, name), name), failed: [] }
    }
    catch (error) {
      return { items: [], failed: error.code === 'ENOENT' ? [] : [name] }
    }
  }))
  return { items: results.flatMap(result => result.items), failed: results.flatMap(result => result.failed) }
}

function readBridge(socketPath) {
  return new Promise((resolve, reject) => {
    const request = get({ socketPath, path: '/jobs', signal: AbortSignal.timeout(6500) }, async (response) => {
      try {
        if (response.statusCode !== 200)
          throw new Error('Bridge unavailable')
        const chunks = []
        for await (const chunk of response) chunks.push(chunk)
        resolve(JSON.parse(Buffer.concat(chunks)))
      }
      catch (error) {
        reject(error)
      }
    })
    request.on('error', reject)
  })
}

export function render(items, failed, search = '', client = '') {
  const count = name => items.filter(item => item.client === name).length
  const query = search.trim().toLocaleLowerCase('ru')
  const visible = items.filter(item => (!client || item.client === client)
    && `${item.name} ${item.source} ${item.status}`.toLocaleLowerCase('ru').includes(query))
    .sort((a, b) => b.download - a.download || b.upload - a.upload || a.name.localeCompare(b.name, 'ru'))
  const rows = visible.map((item) => {
    const done = Math.min(100, amount(item.progress) * 100)
    return `<tr><th scope="row">${escape(item.name)}<small>${escape(item.source)} · ${escape(item.client)}</small></th><td>${escape(item.status)}</td><td><progress max="100" value="${done}" aria-label="Прогресс"></progress>${number.format(done)}%</td><td>${rate(item.download)}</td><td>${rate(item.upload)}</td></tr>`
  }).join('')
  return `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Раздачи Appbox</title><style>
  :root{color-scheme:dark;background:#10131a;color:#ebedf5;font:16px system-ui,sans-serif}*{box-sizing:border-box}body{margin:0}main{max-width:1240px;margin:auto;padding:clamp(16px,4vw,54px)}header{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}h1{margin:0;font-size:clamp(26px,5vw,38px);letter-spacing:-.03em}a{color:#b2c4ff}p,small{color:#aab4c9}form{display:flex;flex-wrap:wrap;gap:8px;margin:22px 0 12px}input,select,button{min-height:44px;padding:8px 12px;border:1px solid #414b61;border-radius:8px;background:#191f2c;color:inherit;font:inherit}input{flex:1 1 200px;min-width:0}button{cursor:pointer;background:#bfcdff;color:#121831;border-color:transparent}.table{overflow:auto;border:1px solid #353e53;border-radius:12px}table{width:100%;border-collapse:collapse;text-align:left;font-variant-numeric:tabular-nums}th,td{padding:12px;border-bottom:1px solid #30394c}th[scope=row]{width:100%;overflow-wrap:anywhere;font-weight:550}thead{background:#1c2434}td{white-space:nowrap}small{display:block;margin-top:4px;font-weight:400}progress{width:58px;margin-right:7px;accent-color:#9eafff}tbody tr:last-child>*{border-bottom:0}.warning{color:#ffd28e}
  @media(max-width:640px){table,tbody{display:block;width:100%}thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}tbody tr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 8px;padding:10px 12px;border-bottom:1px solid #30394c}tbody tr:last-child{border-bottom:0}tbody td,tbody th{padding:4px 0;border:0}th[scope=row]{grid-column:1/-1}tbody td:nth-child(2){white-space:normal}tbody td:nth-child(4)::before{content:'↓ '}tbody td:nth-child(5)::before{content:'↑ '}}
  </style><main><header><h1>Раздачи Appbox</h1><a href="/panel/downloads">Управление загрузками Torsher</a></header><p>Всего ${items.length} · Torsher ${count('Torsher')} · Cross-seed ${count('Cross-seed')}</p>
  ${failed.length ? `<p class="warning" role="status">Нет связи: ${failed.map(escape).join(', ')}</p>` : ''}
  <form action="${pagePath}"><input type="search" name="q" value="${escape(search)}" placeholder="Название или трекер" aria-label="Поиск раздач"><select name="client" aria-label="Клиент"><option value="">Все клиенты</option>${['Torsher', 'Cross-seed'].map(name => `<option${name === client ? ' selected' : ''}>${name}</option>`).join('')}</select><button>Обновить</button></form>
  ${rows ? `<div class="table"><table role="table" aria-label="Раздачи"><thead><tr><th scope="col">Раздача</th><th scope="col">Статус</th><th scope="col">Прогресс</th><th scope="col">Приём</th><th scope="col">Отдача</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p>Раздач по этому фильтру нет.</p>'}</main></html>`
}

export function webServer(torsher, bridge) {
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', 'default-src \'none\'; style-src \'unsafe-inline\'; frame-ancestors \'none\'; form-action \'self\'; base-uri \'none\'')
    res.setHeader('Referrer-Policy', 'no-referrer')
    let url
    try {
      url = new URL(req.url, 'http://localhost')
    }
    catch {
      res.writeHead(400).end()
      return
    }
    if (req.method !== 'GET' || ![pagePath, pagePath.slice(0, -1)].includes(url.pathname)) {
      res.writeHead(404).end()
      return
    }
    const cookie = req.headers.cookie
    if (!cookie) {
      res.writeHead(303, { Location: '/panel/' }).end()
      return
    }
    try {
      // This endpoint is owner-only, including requests with guest sessions.
      const owner = await torsher('/api/settings/torrent', cookie)
      if (owner.status === 401 || owner.status === 403) {
        await owner.body?.cancel()
        res.writeHead(owner.status).end('Owner session required')
        return
      }
      if (!owner.ok || !Number.isInteger((await owner.json()).activeStreams))
        throw new Error('Owner check failed')
      const results = await Promise.allSettled([
        torsher('/api/torrents', cookie).then(async (response) => {
          if (!response.ok)
            throw new Error('Torsher query failed')
          return torsherJobs(await response.json())
        }),
        bridge(),
      ])
      const [main, cross] = results
      const items = [...(main.value || []), ...(cross.value?.items || [])]
      const failed = [...(main.status === 'rejected' ? ['Torsher'] : []), ...(cross.value?.failed || ['Cross-seed'])]
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
        render(items, failed, (url.searchParams.get('q') || '').slice(0, 200), url.searchParams.get('client') || ''),
      )
    }
    catch {
      res.writeHead(503).end('Torrent UI unavailable')
    }
  })
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , role, socketPath, upstream] = process.argv
  if (role === 'bridge' && socketPath && upstream) {
    process.umask(0o077)
    createServer(async (req, res) => {
      if (req.method !== 'GET' || req.url !== '/jobs') {
        res.writeHead(404).end()
        return
      }
      try {
        const result = await crossSeedJobs(upstream)
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(result))
      }
      catch {
        res.writeHead(503).end()
      }
    }).listen(socketPath, () => chmod(socketPath, 0o600).catch(() => process.exit(1)))
  }
  else if (role === 'web' && socketPath && upstream) {
    webServer((path, cookie) => fetch(`${upstream}${path}`, {
      headers: { cookie },
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    }), () => readBridge(socketPath)).listen(8080, '0.0.0.0')
  }
  else {
    process.exitCode = 2
  }
}
