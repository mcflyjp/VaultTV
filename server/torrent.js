/**
 * VaultTV Media Server — torrent streaming
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Plays the add-on results that carry only an infoHash instead of a link.
 *
 * Stremio add-ons answer in two shapes: a direct url, which anything can play,
 * and a bare torrent reference, which the client is expected to resolve by
 * joining a swarm itself. Stremio ships a BitTorrent engine and plays the
 * second kind. VaultTV's clients are web pages and WebViews with no raw
 * sockets, so they cannot, and until now those results were dead on arrival:
 * for a title nobody had cached on a debrid service, every result was one.
 *
 * The engine therefore lives here rather than in the client. This process has
 * real sockets, so it joins the swarm, and hands the result to any VaultTV
 * client as ordinary HTTP with range support, exactly like a local file. One
 * implementation serves the browser, the desktop app, the phone and the TV,
 * none of which need to know a torrent was involved.
 *
 * The cost of that choice is that playback needs this machine awake, which is
 * the one way it differs from Stremio, where the engine sits on the device.
 *
 * Nothing is kept. Pieces are written to a scratch folder while a stream is
 * being watched and deleted the moment it goes idle, so this never becomes a
 * download manager with a library to manage. They go to disk rather than
 * memory deliberately: an episode is routinely several gigabytes, and holding
 * one in RAM would fail outright on a machine with less of it to spare.
 */

const os   = require('os')
const path = require('path')
const fs   = require('fs')

/* ── Tunables ─────────────────────────────────────────────────────────────── */

// Torrents held at once. Each costs memory and peer connections, and a viewer
// realistically watches one thing while perhaps having abandoned another.
const MAX_ACTIVE = 4

// How long a torrent survives with nobody reading it. Long enough to cover
// pausing, seeking, or stepping away mid-episode; short enough that a browse
// through several candidates does not leave four swarms running.
const IDLE_MS = 10 * 60 * 1000

// Giving up on a swarm that never produces metadata. A healthy torrent answers
// in seconds; waiting longer only holds a request open that is going nowhere.
const METADATA_TIMEOUT_MS = 45 * 1000

// Public trackers, added to every magnet. Add-ons hand back an infoHash with no
// tracker list at all, and DHT alone finds peers slowly or not at all.
const TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.tracker.cl:1337/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.torrent.eu.org:451/announce',
]

// Where pieces land while something is being watched. Cleared per torrent on
// release, and the whole folder is swept at startup in case a previous run was
// killed before it could tidy up after itself.
const SCRATCH_DIR = path.join(os.tmpdir(), 'vaulttv-torrents')

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.avi', '.mov', '.m4v', '.webm', '.ts', '.m2ts', '.wmv', '.flv'])

const MIME_BY_EXT = {
  '.mp4': 'video/mp4',   '.m4v': 'video/mp4',  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm', '.avi': 'video/x-msvideo', '.mov': 'video/quicktime',
  '.ts': 'video/mp2t',   '.m2ts': 'video/mp2t', '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
}

/* ── Client lifecycle ─────────────────────────────────────────────────────── */

let clientPromise = null
const lastUsed = new Map() // infoHash -> timestamp

/**
 * The WebTorrent client, created on first use.
 *
 * WebTorrent 3 is ESM only and this server is CommonJS, hence the dynamic
 * import. It is also deliberately lazy: the overwhelming majority of sessions
 * never touch a torrent, and starting a BitTorrent client at boot would open
 * ports and burn memory for a feature nobody asked for that run.
 */
async function getClient() {
  if (!clientPromise) {
    clientPromise = import('webtorrent')
      .then(({ default: WebTorrent }) => {
        // A previous run killed mid-stream leaves its pieces behind, and
        // nothing else will ever come back for them.
        try { fs.rmSync(SCRATCH_DIR, { recursive: true, force: true }) } catch { /* nothing to clear */ }
        try { fs.mkdirSync(SCRATCH_DIR, { recursive: true }) } catch { /* created on demand */ }

        const client = new WebTorrent({ dht: true })
        client.on('error', err => console.warn('[torrent] client error:', err.message))
        console.log('[torrent] engine started')
        return client
      })
      .catch(err => {
        // Reset, so a later request can retry rather than being stuck with a
        // rejected promise for the lifetime of the process.
        clientPromise = null
        throw err
      })
  }
  return clientPromise
}

/**
 * Drop torrents nobody has read for a while, and the oldest if over the cap.
 *
 * Without this every title a person auditions stays in the swarm for the rest
 * of the session, uploading and holding memory.
 */
async function reap() {
  const client = await getClient()
  const now = Date.now()

  for (const t of [...client.torrents]) {
    const last = lastUsed.get(t.infoHash) || 0
    if (now - last > IDLE_MS) {
      console.log(`[torrent] releasing idle ${t.infoHash.slice(0, 8)}`)
      lastUsed.delete(t.infoHash)
      try { t.destroy({ destroyStore: true }) } catch { /* already gone */ }
    }
  }

  while (client.torrents.length > MAX_ACTIVE) {
    const oldest = [...client.torrents].sort(
      (a, b) => (lastUsed.get(a.infoHash) || 0) - (lastUsed.get(b.infoHash) || 0)
    )[0]
    if (!oldest) break
    console.log(`[torrent] over cap, releasing ${oldest.infoHash.slice(0, 8)}`)
    lastUsed.delete(oldest.infoHash)
    try { oldest.destroy({ destroyStore: true }) } catch { /* already gone */ }
  }
}

/* ── Acquiring a torrent and choosing its file ────────────────────────────── */

/**
 * Add a torrent by infoHash, or return the one already running.
 *
 * Resolves only once metadata has arrived, since nothing about the files is
 * knowable before that.
 */
async function acquire(infoHash) {
  const client = await getClient()

  // WebTorrent 3 made both of these async: they hand back a promise, not a
  // torrent. Awaiting is required even where an older example would not.
  const existing = await client.get(infoHash)
  if (existing?.ready) {
    lastUsed.set(infoHash, Date.now())
    return existing
  }

  const magnet = `magnet:?xt=urn:btih:${infoHash}` + TRACKERS.map(t => `&tr=${encodeURIComponent(t)}`).join('')

  let timer
  const expired = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Timed out finding peers for this torrent')),
      METADATA_TIMEOUT_MS
    )
  })

  // Pieces are written under SCRATCH_DIR and removed when the torrent is
  // released. An in-memory store was the obvious choice for something that
  // keeps nothing, but a single episode is commonly several gigabytes and
  // that would put all of it in RAM at once.
  const added = existing ? Promise.resolve(existing) : client.add(magnet, { path: SCRATCH_DIR })

  let torrent = null
  try {
    torrent = await Promise.race([added, expired])
    // add() normally resolves once metadata has arrived, but a torrent handed
    // back from a previous add may still be waiting for it.
    if (!torrent.ready) {
      await Promise.race([
        new Promise(resolve => torrent.once('ready', resolve)),
        expired,
      ])
    }
    lastUsed.set(torrent.infoHash, Date.now())
    return torrent
  } catch (err) {
    // A swarm that never answered would otherwise keep running, and nothing
    // will come back for it: the request it was for has already failed.
    try {
      const orphan = torrent || await added.catch(() => null)
      if (orphan) {
        lastUsed.delete(orphan.infoHash)
        orphan.destroy({ destroyStore: true })
      }
    } catch { /* nothing to clean up */ }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Which file inside the torrent to play.
 *
 * The add-on usually names one through fileIdx, which is authoritative: for a
 * season pack it is the only thing distinguishing one episode from another.
 * Without it, the largest video file is the right guess, since a release
 * commonly bundles samples, subtitles and artwork alongside the feature.
 */
function pickFile(torrent, fileIdx) {
  if (fileIdx != null && torrent.files[fileIdx]) return torrent.files[fileIdx]

  const videos = torrent.files.filter(f => VIDEO_EXTS.has(path.extname(f.name).toLowerCase()))
  const pool = videos.length ? videos : torrent.files
  return pool.reduce((biggest, f) => (f.length > (biggest?.length || 0) ? f : biggest), null)
}

/* ── HTTP ─────────────────────────────────────────────────────────────────── */

/**
 * Serve one file from a torrent over HTTP, honouring range requests.
 *
 * Range support is what makes this behave like a file rather than a download:
 * it is how a player seeks, and how ffmpeg reads when a stream needs
 * transcoding on the way through.
 */
async function streamTorrent(req, res, infoHash, fileIdx) {
  let torrent
  try {
    torrent = await acquire(infoHash)
  } catch (err) {
    console.warn(`[torrent] ${infoHash.slice(0, 8)}: ${err.message}`)
    if (!res.headersSent) res.status(504).json({ error: err.message })
    return
  }

  const file = pickFile(torrent, fileIdx)
  if (!file) {
    if (!res.headersSent) res.status(404).json({ error: 'No playable file in this torrent' })
    return
  }

  lastUsed.set(torrent.infoHash, Date.now())
  reap().catch(() => { /* housekeeping must never fail a request */ })

  const total    = file.length
  const mimeType = MIME_BY_EXT[path.extname(file.name).toLowerCase()] || 'video/mp4'
  const range    = req.headers.range

  // Keep the idle timer honest for the whole of a long read, so a torrent is
  // never reaped out from under a stream that is still being watched.
  const touch = setInterval(() => lastUsed.set(torrent.infoHash, Date.now()), 30 * 1000)
  const done  = () => clearInterval(touch)
  res.on('close', done)
  res.on('finish', done)

  let start = 0
  let end   = total - 1

  if (range) {
    const [rawStart, rawEnd] = String(range).replace(/bytes=/, '').split('-')
    start = parseInt(rawStart, 10) || 0
    if (rawEnd) end = Math.min(parseInt(rawEnd, 10), total - 1)
    if (start >= total) {
      done()
      return res.status(416).set('Content-Range', `bytes */${total}`).end()
    }
    res.status(206).set({
      'Content-Range':  `bytes ${start}-${end}/${total}`,
      'Accept-Ranges':  'bytes',
      'Content-Length': end - start + 1,
      'Content-Type':   mimeType,
    })
  } else {
    res.status(200).set({
      'Accept-Ranges':  'bytes',
      'Content-Length': total,
      'Content-Type':   mimeType,
    })
  }

  const stream = file.createReadStream({ start, end })
  stream.on('error', err => {
    console.warn(`[torrent] read error on ${file.name}: ${err.message}`)
    done()
    if (!res.headersSent) res.status(500).end()
    else res.destroy()
  })
  stream.pipe(res)
}

/**
 * What the client needs to know before offering a torrent as playable:
 * whether this server can serve it at all. Reported by /api/health so a client
 * running against an older Media Server degrades to marking these unplayable
 * rather than offering a link that will 404.
 */
function isAvailable() {
  try {
    require.resolve('webtorrent')
    return true
  } catch {
    return false
  }
}

/** Current swarm state, for the status endpoint and for debugging a slow start. */
async function status() {
  if (!clientPromise) return { running: false, torrents: [] }
  const client = await getClient()
  return {
    running: true,
    torrents: client.torrents.map(t => ({
      infoHash: t.infoHash,
      name: t.name,
      peers: t.numPeers,
      progress: Math.round((t.progress || 0) * 100),
      downloadSpeed: t.downloadSpeed,
    })),
  }
}

/** Stop everything, for a clean shutdown. */
async function shutdown() {
  if (!clientPromise) return
  try {
    const client = await getClient()
    for (const t of [...client.torrents]) {
      try { t.destroy({ destroyStore: true }) } catch { /* going away anyway */ }
    }
    await new Promise(resolve => client.destroy(resolve))
    try { fs.rmSync(SCRATCH_DIR, { recursive: true, force: true }) } catch { /* best effort */ }
    console.log('[torrent] engine stopped')
  } catch { /* going away anyway */ }
  clientPromise = null
  lastUsed.clear()
}

module.exports = { streamTorrent, isAvailable, status, shutdown }
