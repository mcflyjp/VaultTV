/**
 * VaultTV Media Server
 * ─────────────────────────────────────────────────────────────────────────────
 * Self-hosted streaming server. Serves the VaultTV web app + all media APIs
 * from a single port so any device on your network (or internet, if you
 * port-forward) can access your library via a browser.
 *
 * First run:  node index.js   then open http://localhost:8080
 * The setup wizard will guide you through creating an admin password.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const express      = require('express')
const compression  = require('compression')
const cors         = require('cors')
const cookieParser = require('cookie-parser')
const jwt          = require('jsonwebtoken')
const bcrypt       = require('bcryptjs')
const chokidar     = require('chokidar')
const path         = require('path')
const fs           = require('fs')
const https        = require('https')
const http         = require('http')
const zlib         = require('zlib')
const { spawn }    = require('child_process')
const os           = require('os')
const dns          = require('dns')
const torrents     = require('./torrent')
const dav          = require('./webdav')
const plat         = require('./platforms')

// ── Outbound DNS ──────────────────────────────────────────────────────────────
// Resolve IPv4 before IPv6 for every outbound request this server makes.
//
// Many VPN clients block IPv6 outright to stop traffic leaking outside the
// tunnel, which leaves a machine advertising working IPv6 that silently fails.
// Cloudflare hosts answer with AAAA records first, so fetch picked an IPv6
// address and failed with a bare "fetch failed" while the same host answered
// fine over IPv4. That took down relay registration, and would equally affect
// TMDB, IGDB and add-on requests.
dns.setDefaultResultOrder('ipv4first')

// ── Paths ─────────────────────────────────────────────────────────────────────
const SERVER_DIR = __dirname
const DIST_DIR   = path.join(SERVER_DIR, '..', 'dist')

// Persistent data lives in %APPDATA%\VaultTV (or ~/.config/VaultTV on Linux/Mac) —
// stable across reinstalls, unlike anywhere inside the install directory itself
// (the tray app passes VAULTTV_CONFIG_DIR pointing here; this same default also
// covers standalone .bat usage, so config.json is NEVER install-directory-relative
// regardless of how the server is launched)
const DATA_DIR = path.join(
  process.env.APPDATA || path.join(os.homedir(), '.config'),
  'VaultTV'
)
const CONFIG_DIR  = process.env.VAULTTV_CONFIG_DIR || DATA_DIR
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json')
fs.mkdirSync(DATA_DIR, { recursive: true })

const STATE_FILE     = path.join(DATA_DIR, 'watched-folders.json')
const LIBRARY_FILE   = path.join(DATA_DIR, 'library.json')
const PROGRESS_FILE  = path.join(DATA_DIR, 'progress.json')
const AUTH_FILE      = path.join(DATA_DIR, 'auth.json')
const ROM_STATE_FILE     = path.join(DATA_DIR, 'rom-folders.json')
const ROM_ARTWORK_FILE   = path.join(DATA_DIR, 'rom-artwork-cache.json') // { "<platform>::<normalized title>": boxArtUrl }
const READING_STATE_FILE   = path.join(DATA_DIR, 'reading-folders.json')
const READING_ARTWORK_FILE = path.join(DATA_DIR, 'reading-artwork-cache.json') // "<kind>::<normalized title>" -> coverUrl | null
// Manual per-issue corrections — filename parsing ("034 (2013)") is a best
// guess and is sometimes wrong or ambiguous (scanlation group tags, foreign
// reprint years, missing issue numbers). Set via the right-click cover art
// modal; once saved here, every future scrape (automatic or manual) uses
// these instead of re-deriving from the filename.
const READING_OVERRIDES_FILE = path.join(DATA_DIR, 'reading-overrides.json') // "<kind>::<normalized title>" -> { seriesTitle?, year?, issueNumber? }

// ── Config ────────────────────────────────────────────────────────────────────
let config = {
  port:          8080,
  tmdbKey:       '',
  jwtSecret:     generateSecret(),
  sessionDays:   30,
  tunnelUrl:     '',
  serverToken:   generateSecret(), // stable ID used to register with the relay
  folders:       [],
  retroarchPath: '', // path to retroarch.exe — set via /roms/retroarch, supports UNC/mapped-drive paths
  igdbClientId:     '', // IGDB (via Twitch dev account) — free, ~4 req/sec, no monthly cap.
  igdbClientSecret: '', // Both used server-side only (never exposed to the client) to scrape box art.
  comicVineApiKey: '', // Optional — comics/ebook covers work with zero keys via Open Library by
                        // default; this just improves comic-specific cover accuracy if set.
  // RetroArch Cloud Sync share. Enabled explicitly rather than by default: it
  // is reachable through the public tunnel, so it should only exist once the
  // user has asked for it and has a password generated for it.
  webdavEnabled:  false,
  webdavUser:     'vaulttv',
  webdavPassword: '',
}

if (fs.existsSync(CONFIG_FILE)) {
  try {
    const loaded = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    config = { ...config, ...loaded }
    console.log('[config] Loaded config.json')
  } catch (e) {
    console.warn('[config] Could not parse config.json:', e.message)
  }
} else {
  // Write a default config on first run
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8')
  console.log('[config] Created default config.json')
}

function saveConfig() {
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8') } catch (e) { console.warn('[config] Save failed:', e.message) }
}

// Merge config folders into watched list (config always wins on path/type/name)
let watchedFolders = loadJson(STATE_FILE, [])

/**
 * Reconcile the runtime watched-folder list against config.folders, which is
 * the durable source of truth.
 *
 * This used to run only once at startup. watchedFolders is mutable runtime
 * state, so it could drift — end up empty while config.json still listed both
 * folders — and because streamFile()'s guard is built on it, EVERY stream then
 * failed with 403 "Path is not inside a watched folder" until someone
 * restarted the server. Worse, that message points at the file rather than the
 * real cause, and the knock-on failure was silent: ffprobe would fetch the 403
 * page instead of video, find no streams, report null codecs, and the player
 * would conclude no transcode was needed — surfacing as an unexplained
 * "Transcode failed". Callable on demand now so that state self-heals.
 */
function syncFoldersFromConfig() {
  for (const cf of (config.folders || [])) {
    if (!cf.id || !cf.path) continue
    const ex = watchedFolders.find(w => w.id === cf.id)
    if (ex) { ex.folderPath = cf.path; ex.type = cf.type || ex.type; ex.name = cf.name || ex.name }
    else watchedFolders.push({ id: cf.id, folderPath: cf.path, type: cf.type || 'movie', name: cf.name || path.basename(cf.path) })
  }
  saveJson(STATE_FILE, watchedFolders)
}

/** Windows paths are case-insensitive — comparing raw strings made a folder
 *  stored as "D:\TV Shows" reject files scanned under "D:\TV SHOWS". */
function isInsideWatchedFolder(filePath) {
  if (!filePath) return false
  const p = filePath.toLowerCase()
  return watchedFolders.some(f => f.folderPath && p.startsWith(f.folderPath.toLowerCase()))
}

syncFoldersFromConfig()

const PORT       = config.port       || 8080
const JWT_SECRET = config.jwtSecret  || generateSecret()
const SESSION_MS = (config.sessionDays || 30) * 86400 * 1000

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.avi', '.mov', '.m4v', '.wmv', '.flv', '.webm', '.ts'])
const MIME_TYPES = {
  '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv', '.webm': 'video/webm', '.ts': 'video/mp2t',
}

// ── ROM platform mapping (RetroArch libretro cores, Windows .dll names) ───────
// v1 scope: unambiguous cartridge/disc extensions only. Deliberately excludes
// .zip/.7z (arcade/MAME romsets — one extension covers dozens of systems with
// no reliable way to tell them apart from the filename alone) and disambiguates
// .bin in favor of Genesis/Mega Drive over PS1 (PS1 dumps are matched via
// .cue/.chd/.pbp instead, which are unambiguous).
// Platform definitions now live in server/platforms.js, shared by the scanner
// and the launcher so the mapping exists in exactly one place.

// IGDB platform IDs for our supported platform names — used to scope box-art
// search results to the right console when scraping. (IGDB's own IDs, not
// TheGamesDB's — the two services number platforms completely differently.)
const IGDB_PLATFORM_IDS = {
  'NES':              18,
  'SNES':             19,
  'N64':              4,
  'Game Boy':         33,
  'Game Boy Color':   22,
  'Game Boy Advance': 24,
  'Genesis':          29,
  'PlayStation':      7,
  'Atari 2600':       59,
}

// Common RetroArch install locations to check for auto-detect. Mapped network
// drives aren't included here (they're not predictable/enumerable) — those are
// found via the manual file picker instead, which supports any drive letter.
const RETROARCH_COMMON_PATHS = [
  'C:\\RetroArch-Win64\\retroarch.exe',
  'C:\\RetroArch\\retroarch.exe',
  'C:\\Program Files\\RetroArch-Win64\\retroarch.exe',
  'C:\\Program Files (x86)\\Steam\\steamapps\\common\\RetroArch\\retroarch.exe',
  'D:\\Program Files (x86)\\Steam\\steamapps\\common\\RetroArch\\retroarch.exe',
  'D:\\SteamLibrary\\steamapps\\common\\RetroArch\\retroarch.exe',
]

let romFolders    = loadJson(ROM_STATE_FILE, [])
let romArtwork    = loadJson(ROM_ARTWORK_FILE, {}) // cache: "<platform>::<normalized title>" -> boxArtUrl | null (null = searched, no match)
let readingFolders   = loadJson(READING_STATE_FILE, [])
let readingArtwork   = loadJson(READING_ARTWORK_FILE, {})
let readingOverrides = loadJson(READING_OVERRIDES_FILE, {})

// Reading library (comics + ebooks) — file extensions we recognize, mapped to
// which client-side reader handles them. CBZ/EPUB/PDF are parsed client-side
// (jszip/epub.js/pdf.js) from the raw bytes streamed by /reading/file below;
// this server side only scans folders and serves files, same division of
// labor as the ROM library (server finds files, client does the rendering).
const READING_EXTS = {
  '.cbz':  'comic',
  '.cbr':  'comic',
  '.epub': 'book',
  '.pdf':  'book',
}

function normalizeGameTitle(name) {
  // Strip common ROM-filename cruft: region/revision tags in (parens) or
  // [brackets], a leading catalog-number prefix from numbered ROM sets
  // ("310 Rave Master..." → "Rave Master...", since searching IGDB for the
  // raw "310 ..." string returns nothing), and extra whitespace — so
  // "Super Mario World (USA) [!]" matches the same cache entry as
  // "Super Mario World".
  return name
    .replace(/\s*[([][^)\]]*[)\]]\s*/g, ' ')
    .replace(/^\s*\d+[\s._-]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

// ── Auth helpers ──────────────────────────────────────────────────────────────
function loadAuth()  { return loadJson(AUTH_FILE, { passwordHash: null }) }
function saveAuth(d) { saveJson(AUTH_FILE, d) }
function isSetupDone() { return !!loadAuth().passwordHash }

function signToken(payload) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: `${config.sessionDays || 30}d` })
}

function verifyToken(token) {
  try { return jwt.verify(token, JWT_SECRET) }
  catch { return null }
}

function requireAuth(req, res, next) {
  // Cross-origin clients (the Electron desktop app loads from file://, not
  // the Media Server's own origin) can never rely on the vt_session cookie —
  // it's SameSite=Lax, which browsers simply never attach to a cross-site
  // fetch/XHR regardless of credentials mode. Those clients instead send the
  // server's stable API token as a header, set once in their own Settings.
  const bearer = req.headers['x-vaulttv-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (bearer && config.serverToken && bearer === config.serverToken) return next()

  // A media element (<video src="…">) cannot set request headers, and the
  // vt_session cookie is SameSite=Lax so browsers never attach it to a
  // cross-site media load either. That left /transcode unreachable from any
  // remote client: the request came back as the /__login HTML redirect, the
  // <video> got markup instead of a stream, and the UI reported it as
  // "Transcode failed — the stream may be DRM-protected". Such URLs carry the
  // same server token in the query string instead.
  const queryToken = typeof req.query?.token === 'string' ? req.query.token : ''
  if (queryToken && config.serverToken && queryToken === config.serverToken) return next()

  const token = req.cookies?.vt_session
  if (!token || !verifyToken(token)) {
    // Only a browser actually navigating to a page should be redirected to the
    // login screen. Everything else needs a 401 it can report.
    //
    // req.accepts('html') is true for `Accept: */*`, which is what fetch() and
    // every media player send, so testing it redirected API calls and media
    // requests too. A player then received the login page with a 200, had
    // nothing to decode and stopped: a black screen with no error anywhere.
    // A fetch fared no better, following the redirect to HTML and failing to
    // parse it, which surfaced to the user as "Failed to fetch" rather than
    // "you are not signed in".
    //
    // Sec-Fetch-Mode is sent by every current browser and says plainly whether
    // this is a document navigation. The Accept check is kept as a fallback for
    // clients that do not send it, but now requires html to be asked for
    // explicitly rather than matched by a wildcard.
    const isNavigation = req.headers['sec-fetch-mode'] === 'navigate'
      || (!req.headers['sec-fetch-mode'] && /text\/html/.test(req.headers.accept || ''))
    if (isNavigation) return res.redirect('/__login')
    return res.status(401).json({ error: 'Not authenticated' })
  }
  next()
}

// ── App ───────────────────────────────────────────────────────────────────────
const app = express()
app.use(cors({ origin: true, credentials: true }))
// gzips text responses (JSON, HTML, JS) — /library alone can be several MB
// once a couple thousand files are scanned, which is what was silently
// timing out on phones over anything slower than LAN. Video/audio streams
// aren't affected: their MIME types are already marked non-compressible in
// the same mime-db this middleware checks, so Range-request streaming is
// untouched.
app.use(compression())

// ── RetroArch save sync (WebDAV) ──────────────────────────────────────────────
// A small WebDAV share that RetroArch's own Cloud Sync pushes saves to, so a
// game resumes on whichever device is picked up next. See server/webdav.js for
// why RetroArch does the syncing rather than VaultTV copying files itself.
const SAVES_DIR = path.join(DATA_DIR, 'cloud-saves')

function webdavRouter() {
  const router = express.Router()

  // Basic auth. RetroArch's WebDAV driver sends credentials this way, and this
  // share is reachable over the public tunnel, so it is never left open: if no
  // password has been generated the share behaves as if it does not exist.
  router.use((req, res, next) => {
    if (!config.webdavEnabled || !config.webdavPassword) return res.status(404).end()
    const header = req.headers.authorization || ''
    if (header.startsWith('Basic ')) {
      const [user, ...rest] = Buffer.from(header.slice(6), 'base64').toString('utf8').split(':')
      if (user === config.webdavUser && rest.join(':') === config.webdavPassword) {
        try { fs.mkdirSync(SAVES_DIR, { recursive: true }) } catch {}
        return next()
      }
    }
    res.set('WWW-Authenticate', 'Basic realm="VaultTV saves"').status(401).end()
  })

  const resolve = req => dav.safeResolve(SAVES_DIR, req.path)

  router.options('/*', (req, res) => {
    res.set('DAV', '1, 2')
    res.set('Allow', 'OPTIONS, PROPFIND, GET, HEAD, PUT, MKCOL, DELETE, MOVE')
    res.status(200).end()
  })

  // PROPFIND is how RetroArch discovers what the server already holds, and so
  // what it needs to pull. Depth 1 lists a directory's children; Depth 0 is the
  // resource alone.
  router.propfind('/*', (req, res) => {
    const target = resolve(req)
    if (!target || !fs.existsSync(target)) return res.status(404).end()
    const base  = req.baseUrl.replace(/\/$/, '')
    const stat  = fs.statSync(target)
    const depth = req.headers.depth === '0' ? 0 : 1
    const parts = [dav.propfindEntry(`${base}${dav.encodeHref(req.path)}`, stat, stat.isDirectory())]

    if (depth === 1 && stat.isDirectory()) {
      for (const name of fs.readdirSync(target)) {
        try {
          const childStat = fs.statSync(path.join(target, name))
          const childPath = path.posix.join(req.path, name)
          parts.push(dav.propfindEntry(`${base}${dav.encodeHref(childPath)}`, childStat, childStat.isDirectory()))
        } catch { /* vanished between readdir and stat */ }
      }
    }
    res.status(207).type('application/xml; charset=utf-8')
       .send(`<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
${parts.join('\n')}
</D:multistatus>`)
  })

  router.get('/*', (req, res) => {
    const target = resolve(req)
    if (!target || !fs.existsSync(target) || fs.statSync(target).isDirectory()) return res.status(404).end()
    res.sendFile(target)
  })

  router.head('/*', (req, res) => {
    const target = resolve(req)
    if (!target || !fs.existsSync(target)) return res.status(404).end()
    const stat = fs.statSync(target)
    res.set('Content-Length', String(stat.size)).set('Last-Modified', stat.mtime.toUTCString()).status(200).end()
  })

  // Written to a temp file and renamed, so an interrupted upload cannot leave a
  // half written save in place of a good one. A save is the one file a user
  // cannot regenerate.
  router.put('/*', (req, res) => {
    const target = resolve(req)
    if (!target) return res.status(403).end()
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const tmp = `${target}.part-${Date.now()}`
      const out = fs.createWriteStream(tmp)
      req.pipe(out)
      out.on('finish', () => {
        try { fs.renameSync(tmp, target); res.status(201).end() }
        catch (e) { try { fs.unlinkSync(tmp) } catch {} ; res.status(500).end() }
      })
      out.on('error', () => { try { fs.unlinkSync(tmp) } catch {} ; res.status(500).end() })
    } catch { res.status(500).end() }
  })

  router.mkcol('/*', (req, res) => {
    const target = resolve(req)
    if (!target) return res.status(403).end()
    if (fs.existsSync(target)) return res.status(405).end()
    try { fs.mkdirSync(target, { recursive: true }); res.status(201).end() } catch { res.status(500).end() }
  })

  router.delete('/*', (req, res) => {
    const target = resolve(req)
    if (!target || !fs.existsSync(target)) return res.status(404).end()
    try { fs.rmSync(target, { recursive: true, force: true }); res.status(204).end() } catch { res.status(500).end() }
  })

  router.move('/*', (req, res) => {
    const from = resolve(req)
    let dest = req.headers.destination || ''
    try { dest = new URL(dest).pathname.replace(req.baseUrl, '') } catch { /* already a path */ }
    const to = dav.safeResolve(SAVES_DIR, dest)
    if (!from || !to || !fs.existsSync(from)) return res.status(404).end()
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.renameSync(from, to)
      res.status(201).end()
    } catch { res.status(500).end() }
  })

  return router
}

// Mounted before the JSON body parser on purpose: a PUT here carries a raw save
// file, and anything that consumes the request stream first leaves nothing to
// write to disk.
app.use('/dav', webdavRouter())

app.use(express.json({ limit: '50mb' }))
app.use(cookieParser())

// ── Auth routes (no auth required) ───────────────────────────────────────────

// ── SSO: Supabase token → vt_session cookie ───────────────────────────────────
// Called by the public web app after Supabase login when the user has a
// server_url set. Validates the Supabase access token by calling the Supabase
// /auth/v1/user endpoint, then mints a local vt_session cookie.
app.get('/auth/sso', async (req, res) => {
  const token = req.query.token
  if (!token) return res.redirect('/__login?error=missing_token')

  // Only works if supabaseUrl + supabaseAnonKey are configured
  if (!config.supabaseUrl || !config.supabaseAnonKey) {
    return res.redirect('/__login?error=supabase_not_configured')
  }

  try {
    const r = await fetch(`${config.supabaseUrl}/auth/v1/user`, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'apikey': config.supabaseAnonKey,
      },
    })
    if (!r.ok) return res.redirect('/__login?error=invalid_token')
    // Token is valid — create a local server session
    const vtToken = signToken({ role: 'admin', sso: true })
    res.cookie('vt_session', vtToken, {
      httpOnly: true,
      sameSite: 'none',
      secure: !req.headers.host?.includes('localhost'),
      maxAge: SESSION_MS,
    })
    res.redirect('/')
  } catch (e) {
    console.error('[auth/sso] Error verifying Supabase token:', e.message)
    res.redirect('/__login?error=sso_failed')
  }
})

// Setup check — used by login page to know if setup is needed
app.get('/auth/status', (req, res) => {
  const token = req.cookies?.vt_session
  res.json({
    setupDone:       isSetupDone(),
    authenticated:   !!(token && verifyToken(token)),
    serverName:      config.serverName || 'VaultTV Server',
  })
})

// First-run password setup
app.post('/auth/setup', async (req, res) => {
  if (isSetupDone()) return res.status(400).json({ error: 'Already set up' })
  const { password } = req.body || {}
  if (!password || password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' })
  const hash = await bcrypt.hash(password, 12)
  saveAuth({ passwordHash: hash })
  const token = signToken({ role: 'admin' })
  res.cookie('vt_session', token, { httpOnly: true, sameSite: 'lax', maxAge: SESSION_MS })
  console.log('[auth] Admin password set — server is ready')
  res.json({ ok: true })
})

// Login
app.post('/auth/login', async (req, res) => {
  const { password } = req.body || {}
  const auth = loadAuth()
  if (!auth.passwordHash) return res.status(403).json({ error: 'Server not set up yet' })
  const ok = await bcrypt.compare(password || '', auth.passwordHash)
  if (!ok) return res.status(401).json({ error: 'Incorrect password' })
  const token = signToken({ role: 'admin' })
  res.cookie('vt_session', token, { httpOnly: true, sameSite: 'lax', maxAge: SESSION_MS })
  console.log('[auth] Login successful')
  res.json({ ok: true })
})

// Logout
app.post('/auth/logout', (req, res) => {
  res.clearCookie('vt_session')
  res.json({ ok: true })
})

// ── Setup page (served before auth) ──────────────────────────────────────────
app.get('/__setup', (req, res) => {
  // Allow the OAuth popup to return here even after setup is complete
  if (isSetupDone() && req.query.relay !== 'claim') return res.redirect('/__login')
  res.send(setupPage())
})

// ── Login page (served before auth) ──────────────────────────────────────────
app.get('/__login', (req, res) => {
  if (!isSetupDone()) return res.redirect('/__setup')
  const token = req.cookies?.vt_session
  if (token && verifyToken(token)) return res.redirect('/')
  res.send(loginPage())
})

// Unauthenticated ping — used by remote devices to check if server is reachable
// Lightweight access log for media endpoints. Deliberately placed BEFORE the
// auth middleware so rejected requests (302 to /__login) show up too.
// Previously the server logged nothing for successful requests and only
// ffmpeg stderr lines containing "Error"/"Invalid" — so the basic question
// "did this client even reach the server?" was unanswerable from the log,
// which made remote debugging of the Android app guesswork.
app.use((req, res, next) => {
  if (!/^\/(stream|transcode|probe|library)/.test(req.path)) return next()
  const t0 = Date.now()
  let logged = false
  // 'finish' alone misses aborted requests — a media element that gives up
  // mid-stream never lets the response finish, so those vanished from the log
  // entirely and made it look like the client never called at all.
  const done = (ev) => {
    if (logged) return
    logged = true
    const tok = req.query.token ? 'query' : (req.headers['x-vaulttv-token'] ? 'header' : 'NONE')
    const ua  = (req.headers['user-agent'] || '').slice(0, 48)
    console.log(`[req] ${req.method} ${req.path} -> ${res.statusCode} ${Date.now() - t0}ms ${ev} token=${tok} range=${req.headers.range || '-'} ua="${ua}"`)
  }
  res.on('finish', () => done('finish'))
  res.on('close',  () => done('ABORTED'))
  next()
})

// Unauthenticated on purpose, and the only capability probe a client can make
// before it has a session: `torrents` tells it whether this server can play an
// add-on result carrying only an infoHash. An older Media Server omits the
// field, and a client reading it as absent keeps marking those unplayable
// rather than offering a link that would 404.
app.get('/ping', (req, res) => res.json({ ok: true, torrents: torrents.isAvailable() }))

// Client-side diagnostics funnel. The Android app runs inside a WebView with
// no reachable devtools, so player errors were invisible from here and had to
// be inferred from request patterns. Unauthenticated on purpose: it only
// writes to the log, and gating it would defeat the point when auth is itself
// the suspected failure.
// Rate-limited because this stays unauthenticated: gating it on auth would
// defeat its purpose precisely when auth is the thing being debugged, but the
// server is reachable over a public tunnel, so an ungated endpoint that writes
// to the log is a spam vector. 20/minute is plenty for real diagnostics.
let clientLogHits = []
app.post('/clientlog', express.json({ limit: '16kb' }), (req, res) => {
  const now = Date.now()
  clientLogHits = clientLogHits.filter(t => now - t < 60_000)
  if (clientLogHits.length >= 20) return res.status(429).json({ error: 'rate limited' })
  clientLogHits.push(now)
  // Strip newlines so a crafted payload can't forge extra log lines.
  console.log(`[client] ${JSON.stringify(req.body || {}).replace(/[\r\n]+/g, ' ').slice(0, 700)}`)
  res.json({ ok: true })
})

// ── Everything below requires auth ────────────────────────────────────────────
app.use((req, res, next) => {
  // Skip auth for setup/login pages, auth API routes, and media streaming
  // (stream is gated by watched-folder path check inside streamFile)
  if (req.path.startsWith('/__') || req.path.startsWith('/auth/')) return next()
  if (req.path === '/stream' || req.path === '/stream/by-filename') return next()
  // Torrent playback is exempt for the same reason /stream is: the URL is
  // handed to an external player, VLC or MX on a TV, which carries none of
  // this server's cookies. The infoHash in the path is the only thing it can
  // reach, it is validated as 40 hex characters, and it names a torrent the
  // caller already knew about, so this exposes no file of the user's that a
  // path could not already name.
  if (req.path.startsWith('/torrent/')) return next()
  requireAuth(req, res, next)
})

// Health check (authenticated)
app.get('/api/health', (req, res) => {
  res.json({
    ok:      true,
    name:    'VaultTV Server',
    version: '1.0.0',
    watching: watchedFolders.length,
    uptime:  Math.floor(process.uptime()),
    tmdbKey: !!tmdbKey(),
    // Lets a client know, before it offers one, whether this server can play
    // an add-on result that carries only an infoHash. A client talking to an
    // older Media Server sees this absent and keeps marking those unplayable
    // rather than handing out a link that would 404.
    torrents: torrents.isAvailable(),
  })
})

// TMDB key endpoint — the React app fetches this on startup so the key
// never needs to be baked into the built JS
app.get('/api/tmdb-key', (req, res) => {
  res.json({ key: config.tmdbKey || '' })
})

// Remote-access status for the web app's Settings → Remote Access card.
// That card used to call /internal/status directly — a relative fetch that
// only ever hit the server if you were already browsing its own origin, and
// /internal/* is hard-restricted to localhost requests server-side regardless
// (see the /internal middleware above), so it silently 403'd for every
// cross-origin caller (the desktop app, vaulttv.pages.dev, anywhere that
// isn't the server's own address). This route sits behind the same blanket
// requireAuth as the rest of /api/* instead — reachable cross-origin with the
// server's own API token, same as every other companion.js call.
app.get('/api/remote-access', (req, res) => {
  res.json({ tunnelUrl: config.tunnelUrl || '', lanUrl: lanBaseUrl() })
})

/**
 * This server's LAN address, e.g. http://192.168.1.232:8080.
 *
 * Used for casting: a Cast receiver is a native device, not a browser page, so
 * it isn't bound by the mixed-content rule that forces the phone's WebView onto
 * the HTTPS tunnel. Handing the TV the LAN URL keeps a ~6 Mbps stream on the
 * local network instead of routing it out to Cloudflare and back — which is
 * what caused casting to buffer even though the TV sits on the same switch as
 * the server.
 */
// Interfaces that are not the local network, however much they look like it.
// A VPN's virtual adapter holds a perfectly ordinary private address and often
// enumerates FIRST, so taking the first non-internal IPv4 handed out the VPN's
// address as the LAN one. Cast receivers are given this URL to pull from, and a
// TV cannot reach the far end of a VPN tunnel, so casting simply failed.
const VIRTUAL_NIC = /wireguard|surfshark|openvpn|nordlynx|proton|tailscale|zerotier|tap-|tun[0-9]|vethernet|hyper-v|virtualbox|vmware|loopback|bluetooth/i

/**
 * This machine's address on the local network.
 *
 * Prefers 192.168/16, then 172.16/12, then 10/8: home routers almost always
 * hand out the first, while 10/8 is what VPNs most often use, so it is the
 * least trustworthy of the three even after the name filter.
 */
function lanBaseUrl() {
  const candidates = []
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL_NIC.test(name)) continue
    for (const nic of addrs || []) {
      if (!nic || nic.family !== 'IPv4' || nic.internal) continue
      const rank = nic.address.startsWith('192.168.') ? 0
                 : /^172\.(1[6-9]|2\d|3[01])\./.test(nic.address) ? 1
                 : nic.address.startsWith('10.') ? 2
                 : 3
      candidates.push({ address: nic.address, rank })
    }
  }
  if (!candidates.length) return ''
  candidates.sort((a, b) => a.rank - b.rank)
  return `http://${candidates[0].address}:${PORT}`
}

// ── SSE: live folder-change events ───────────────────────────────────────────
const sseClients   = new Set()
const pendingChanges = {}

app.get('/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders()
  res.write('event: connected\ndata: {}\n\n')
  const hb = setInterval(() => res.write(':heartbeat\n\n'), 25000)
  sseClients.add(res)
  req.on('close', () => { clearInterval(hb); sseClients.delete(res) })
})

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  for (const client of sseClients) {
    try { client.write(payload) } catch { sseClients.delete(client) }
  }
}

// ── Watched folders ───────────────────────────────────────────────────────────
const watchers = {}

app.get('/folders', (req, res) => {
  res.json(watchedFolders.map(f => ({ ...f, exists: fs.existsSync(f.folderPath) })))
})

app.post('/folders', (req, res) => {
  const { id, folderPath, type, name } = req.body || {}
  if (!id || !folderPath || !type) return res.status(400).json({ error: 'id, folderPath, and type are required' })
  if (!['movie', 'tv'].includes(type)) return res.status(400).json({ error: 'type must be "movie" or "tv"' })
  if (!fs.existsSync(folderPath)) return res.status(404).json({ error: `Folder not found: ${folderPath}` })
  stopWatcher(id)
  watchedFolders = watchedFolders.filter(f => f.id !== id)
  const entry = { id, folderPath, type, name: name || path.basename(folderPath) }
  watchedFolders.push(entry)
  saveJson(STATE_FILE, watchedFolders)
  startWatcher(entry)
  res.status(201).json(entry)
})

app.delete('/folders/:id', (req, res) => {
  stopWatcher(req.params.id)
  watchedFolders = watchedFolders.filter(f => f.id !== req.params.id)
  saveJson(STATE_FILE, watchedFolders)
  res.json({ ok: true })
})

app.get('/folders/:id/scan', (req, res) => {
  const folder = watchedFolders.find(f => f.id === req.params.id)
  if (!folder) return res.status(404).json({ error: 'Not found' })
  try {
    const files = scanDir(folder.folderPath)
    console.log(`[scan] ${folder.id} → ${folder.folderPath} → ${files.length} files`)
    res.json({ id: folder.id, files, count: files.length })
  } catch (e) {
    console.error(`[scan] ${folder.id} error:`, e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── ROM library (RetroArch) ────────────────────────────────────────────────────
// v1: RetroArch only. Folder paths and the retroarch.exe path may point at a
// mapped network drive (e.g. Z:\Roms) — fs/child_process treat those exactly
// like local paths once Windows has the drive mapped, no special handling needed.

app.get('/roms/folders', (req, res) => {
  res.json(romFolders.map(f => ({ ...f, exists: fs.existsSync(f.folderPath) })))
})

app.post('/roms/folders', (req, res) => {
  const { id, folderPath, name } = req.body || {}
  if (!id || !folderPath) return res.status(400).json({ error: 'id and folderPath are required' })
  if (!fs.existsSync(folderPath)) return res.status(404).json({ error: `Folder not found: ${folderPath}` })
  romFolders = romFolders.filter(f => f.id !== id)
  const entry = { id, folderPath, name: name || path.basename(folderPath) }
  romFolders.push(entry)
  saveJson(ROM_STATE_FILE, romFolders)
  res.status(201).json(entry)
})

app.delete('/roms/folders/:id', (req, res) => {
  romFolders = romFolders.filter(f => f.id !== req.params.id)
  saveJson(ROM_STATE_FILE, romFolders)
  res.json({ ok: true })
})

app.get('/roms/folders/:id/scan', (req, res) => {
  const folder = romFolders.find(f => f.id === req.params.id)
  if (!folder) return res.status(404).json({ error: 'Not found' })
  try {
    const games = scanRomDir(folder.folderPath)
    for (const g of games) {
      const cacheKey = `${g.platform}::${normalizeGameTitle(g.name)}`
      if (Object.prototype.hasOwnProperty.call(romArtwork, cacheKey)) g.boxArt = romArtwork[cacheKey]
    }
    console.log(`[roms] ${folder.id} → ${folder.folderPath} → ${games.length} games`)
    res.json({ id: folder.id, games, count: games.length })
    // Automatic background scrape — doesn't block the response. Capped per scan
    // so a big folder doesn't burst IGDB's rate limit all at once; the next
    // scan/rescan picks up wherever this pass left off (cache persists).
    scrapeMissingArtwork(games)
      .then(r => { if (r.quotaExceeded) igdbQuotaExceededAt = Date.now() })
      .catch(e => console.warn('[roms] background scrape error:', e.message))
  } catch (e) {
    console.error(`[roms] ${folder.id} error:`, e.message)
    res.status(500).json({ error: e.message })
  }
})

// Manually triggered "Scrape All" — walks every configured ROM folder and
// scrapes anything not yet cached, with no per-call batch cap (unlike the
// automatic post-scan scrape). Runs in the background; the client re-polls
// after a delay to pick up results, same pattern as the auto-scrape refresh.
let igdbQuotaExceededAt = null // set when IGDB starts returning 429s, read by /roms/igdb-key

app.post('/roms/artwork/scrape-all', (req, res) => {
  if (!igdbCreds().ok) return res.status(400).json({ error: 'IGDB credentials not configured' })
  const allGames = romFolders.flatMap(f => {
    try { return scanRomDir(f.folderPath) } catch { return [] }
  })
  res.json({ ok: true, count: allGames.length })
  scrapeMissingArtwork(allGames, Infinity)
    .then(r => { if (r.quotaExceeded) igdbQuotaExceededAt = Date.now() })
    .catch(e => console.warn('[roms] scrape-all error:', e.message))
})

// ── Automatic box-art scraping (IGDB via Twitch OAuth) ─────────────────────────
const IGDB_SCRAPE_BATCH_LIMIT = 15  // per scan
const IGDB_SCRAPE_DELAY_MS    = 260 // IGDB allows ~4 req/sec — stay comfortably under that

const sleep = ms => new Promise(r => setTimeout(r, ms))

class ArtworkApiError extends Error {}

async function scrapeMissingArtwork(games, limit = IGDB_SCRAPE_BATCH_LIMIT) {
  if (!igdbCreds().ok) return { scraped: 0, total: 0 }
  const unscraped = games.filter(g => {
    const key = `${g.platform}::${normalizeGameTitle(g.name)}`
    return !Object.prototype.hasOwnProperty.call(romArtwork, key)
  }).slice(0, limit)
  if (!unscraped.length) return { scraped: 0, total: 0 }

  console.log(`[roms] Scraping box art for ${unscraped.length} game(s)…`)
  let changed = false
  let quotaExceeded = false
  for (const g of unscraped) {
    const cacheKey = `${g.platform}::${normalizeGameTitle(g.name)}`
    try {
      const url = await fetchBoxArt(normalizeGameTitle(g.name), g.platform)
      romArtwork[cacheKey] = url // null on no-match is cached too, so we don't keep re-querying misses
      changed = true
    } catch (e) {
      if (e instanceof ArtworkApiError) {
        console.warn(`[roms] IGDB rate limit hit — stopping scrape early (${e.message})`)
        quotaExceeded = true
        break
      }
      console.warn(`[roms] Scrape failed for "${g.name}":`, e.message)
    }
    if (unscraped.length > 1) await sleep(IGDB_SCRAPE_DELAY_MS)
  }
  if (changed) saveJson(ROM_ARTWORK_FILE, romArtwork)
  return { scraped: unscraped.length, total: games.length, quotaExceeded }
}

function simplifyTitle(s) {
  return (s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

// Drops leading/trailing "the" entirely so "Zelda, The" (common ROM-naming
// convention) and "The Legend of Zelda" (official title) compare equal
// instead of failing an exact match over word order alone.
function coreTitle(s) {
  return simplifyTitle(s).replace(/^the\s+|\s+the$/g, '').trim()
}

// IGDB auth is Twitch's OAuth client-credentials grant — the resulting app
// access token is valid for ~60 days, so it's cached in memory and only
// refreshed once it's actually expired (or missing), not on every lookup.
let igdbToken = null // { accessToken, expiresAt }

async function getIgdbToken() {
  if (igdbToken && igdbToken.expiresAt > Date.now() + 60_000) return igdbToken.accessToken
  const params = new URLSearchParams({
    client_id:     igdbCreds().id,
    client_secret: igdbCreds().secret,
    grant_type:    'client_credentials',
  })
  const res = await fetch(`https://id.twitch.tv/oauth2/token?${params}`, { method: 'POST' })
  if (!res.ok) throw new Error(`Twitch OAuth HTTP ${res.status} — check your IGDB Client ID/Secret`)
  const data = await res.json()
  igdbToken = { accessToken: data.access_token, expiresAt: Date.now() + (data.expires_in * 1000) }
  return igdbToken.accessToken
}

const ARTWORK_LOG_FILE = path.join(DATA_DIR, 'artwork-scrape-log.txt')
function logArtwork(line) {
  try { fs.appendFileSync(ARTWORK_LOG_FILE, `[${new Date().toISOString()}] ${line}\n`) } catch {}
}

async function igdbSearch(gameName, platformId, token) {
  const escaped = gameName.replace(/"/g, '\\"')
  const query = [
    `search "${escaped}";`,
    'fields name,cover.image_id;',
    platformId ? `where platforms = (${platformId});` : '',
    'limit 10;',
  ].filter(Boolean).join(' ')

  const res = await fetch('https://api.igdb.com/v4/games', {
    method: 'POST',
    headers: {
      'Client-ID':     igdbCreds().id,
      'Authorization': `Bearer ${token}`,
      'Content-Type':  'text/plain',
    },
    body: query,
  })
  if (res.status === 429) throw new ArtworkApiError('IGDB rate limit hit')
  if (!res.ok) throw new Error(`IGDB HTTP ${res.status}: ${await res.text().catch(() => '')}`)
  return res.json()
}

async function fetchBoxArt(gameName, platformName) {
  const platformId = IGDB_PLATFORM_IDS[platformName]
  const token = await getIgdbToken()

  let games = await igdbSearch(gameName, platformId, token)
  let usedFallback = false
  // If scoping to our platform ID returns nothing, the ID mapping may be off
  // for this console (or IGDB just doesn't tag this particular entry with
  // it) — retry unscoped rather than silently reporting "no match" over a
  // filter bug rather than an actual missing game.
  if (platformId && (!Array.isArray(games) || games.length === 0)) {
    games = await igdbSearch(gameName, null, token)
    usedFallback = true
  }

  if (!Array.isArray(games) || games.length === 0) {
    logArtwork(`NO RESULTS  "${gameName}" (platform=${platformName}/${platformId ?? 'none'}, fallback=${usedFallback})`)
    return null
  }
  const hasArt = g => !!g.cover?.image_id

  // Prefer the closest title match, but always prefer a candidate that
  // actually has cover art over one that doesn't (ROM-hack/beta entries in
  // IGDB frequently have no cover uploaded at all).
  const target = coreTitle(gameName)
  const tier = g => {
    const t = coreTitle(g.name)
    if (t === target) return 0
    if (t.startsWith(target) || target.startsWith(t)) return 1
    return 2
  }
  const ranked = [...games].sort((a, b) => {
    const artDiff = Number(hasArt(b)) - Number(hasArt(a))
    if (artDiff !== 0) return artDiff
    return tier(a) - tier(b)
  })

  const game = ranked[0]
  if (!hasArt(game)) {
    logArtwork(`NO COVER    "${gameName}" → best match "${game.name}" (of ${games.length} results, fallback=${usedFallback}) has no cover art in IGDB`)
    return null
  }
  logArtwork(`MATCHED     "${gameName}" → "${game.name}" (fallback=${usedFallback})`)
  return `https://images.igdb.com/igdb/image/upload/t_cover_big/${game.cover.image_id}.jpg`
}

// Manually set (or clear) box art for one game, overriding whatever the scraper found/missed
app.post('/roms/artwork', (req, res) => {
  const { platform, name, url } = req.body || {}
  if (!platform || !name) return res.status(400).json({ error: 'platform and name are required' })
  const cacheKey = `${platform}::${normalizeGameTitle(name)}`
  romArtwork[cacheKey] = url || null
  saveJson(ROM_ARTWORK_FILE, romArtwork)
  res.json({ ok: true, boxArt: romArtwork[cacheKey] })
})

// Force a fresh IGDB lookup for one game, bypassing the cache (including a cached miss).
// `query` optionally overrides what's actually sent to IGDB (e.g. the user
// typing the real title when the ROM filename doesn't match anything) — the result
// is still cached/applied under the game's own name+platform key.
app.post('/roms/artwork/rescan', async (req, res) => {
  const { platform, name, query } = req.body || {}
  if (!platform || !name) return res.status(400).json({ error: 'platform and name are required' })
  if (!igdbCreds().ok) return res.status(400).json({ error: 'IGDB credentials not configured' })
  try {
    const url = await fetchBoxArt((query || '').trim() || normalizeGameTitle(name), platform)
    const cacheKey = `${platform}::${normalizeGameTitle(name)}`
    romArtwork[cacheKey] = url
    saveJson(ROM_ARTWORK_FILE, romArtwork)
    res.json({ boxArt: url })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

app.get('/roms/igdb-key', (req, res) => {
  // IGDB's rate limit clears within seconds (unlike TheGamesDB's month-long
  // quota), so only report it as "exceeded" if it happened very recently —
  // otherwise it'd falsely show as permanently blocked after one blip.
  const recentQuotaHit = igdbQuotaExceededAt && (Date.now() - igdbQuotaExceededAt) < 30_000
  res.json({ hasKey: igdbCreds().ok, userSupplied: !!(config.igdbClientId && config.igdbClientSecret), quotaExceededAt: recentQuotaHit ? igdbQuotaExceededAt : null })
})

app.post('/roms/igdb-key', (req, res) => {
  const { clientId, clientSecret } = req.body || {}
  if (!clientId || !clientSecret) return res.status(400).json({ error: 'clientId and clientSecret are required' })
  config.igdbClientId = clientId
  config.igdbClientSecret = clientSecret
  igdbToken = null // force a fresh token exchange with the new credentials
  saveConfig()
  res.json({ ok: true })
})

/**
 * Walk a ROM folder, carrying the platform down from the folder that names it.
 *
 * `inherited` is the platform established by an ancestor directory, which is
 * what lets a disc image be identified at all: .iso says nothing on its own,
 * but an .iso under a folder called PS2 plainly is one. A file whose platform
 * cannot be established either way is left out rather than guessed at, so an
 * emulator's own directory or a folder of PC games does not become library
 * content.
 */
function scanRomDir(dir, depth = 0, results = [], inherited = null) {
  if (depth > 6) return results
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { console.warn(`[roms] cannot read dir: ${dir} — ${e.message}`); return results }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      // A directory naming a console sets the platform for everything beneath
      // it; otherwise whatever an ancestor established carries on down.
      scanRomDir(full, depth + 1, results, plat.platformFromFolder(e.name) || inherited)
    } else if (e.isFile()) {
      const ext = path.extname(e.name).toLowerCase()
      if (!plat.isGameExt(ext)) continue
      // The folder wins over the extension: a .bin under PlayStation is a disc
      // track, the same .bin under Genesis is a cartridge dump.
      const platform = inherited || plat.platformFromExt(ext)
      if (!platform) continue
      results.push({
        name: path.basename(e.name, ext),
        filename: e.name,
        path: full,
        ext,
        platform: platform.name,
        platformId: platform.id,
        core: platform.core || null,
        emulator: platform.emulator || null,
      })
    }
  }
  return results
}

function scanReadingDir(dir, depth = 0, results = []) {
  if (depth > 6) return results
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { console.warn(`[reading] cannot read dir: ${dir} — ${e.message}`); return results }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      scanReadingDir(full, depth + 1, results)
    } else if (e.isFile()) {
      const ext = path.extname(e.name).toLowerCase()
      const kind = READING_EXTS[ext]
      if (kind) {
        results.push({
          name: path.basename(e.name, ext),
          filename: e.name,
          path: full,
          ext,
          kind, // 'comic' | 'book'
        })
      }
    }
  }
  return results
}

// ── Reading library (comics + ebooks) ──────────────────────────────────────
app.get('/reading/folders', (req, res) => {
  res.json(readingFolders.map(f => ({ ...f, exists: fs.existsSync(f.folderPath) })))
})

// `category` only matters for EPUB/PDF folders — CBZ/CBR files are always
// comics regardless of what's set here. There's no reliable way to tell a
// prose novel from a graphic novel by file type alone (both are commonly
// EPUB/PDF), so the folder itself carries the distinction the user picks
// when adding it, same as how ROM folders don't need per-file classification.
const READING_CATEGORIES = ['comics', 'graphic-novels', 'novels']

app.post('/reading/folders', (req, res) => {
  const { id, folderPath, name, category } = req.body || {}
  if (!id || !folderPath) return res.status(400).json({ error: 'id and folderPath are required' })
  if (!fs.existsSync(folderPath)) return res.status(404).json({ error: `Folder not found: ${folderPath}` })
  readingFolders = readingFolders.filter(f => f.id !== id)
  const entry = { id, folderPath, name: name || path.basename(folderPath), category: READING_CATEGORIES.includes(category) ? category : 'novels' }
  readingFolders.push(entry)
  saveJson(READING_STATE_FILE, readingFolders)
  res.status(201).json(entry)
})

app.delete('/reading/folders/:id', (req, res) => {
  readingFolders = readingFolders.filter(f => f.id !== req.params.id)
  saveJson(READING_STATE_FILE, readingFolders)
  res.json({ ok: true })
})

app.get('/reading/folders/:id/scan', (req, res) => {
  const folder = readingFolders.find(f => f.id === req.params.id)
  if (!folder) return res.status(404).json({ error: 'Not found' })
  try {
    const items = scanReadingDir(folder.folderPath)
    for (const it of items) {
      it.category = it.kind === 'comic' ? 'comics' : (folder.category || 'novels')
      const cacheKey = `${it.kind}::${normalizeGameTitle(it.name)}`
      if (Object.prototype.hasOwnProperty.call(readingArtwork, cacheKey)) {
        const cached = readingArtwork[cacheKey]
        // Backward-compat: cache used to store a bare cover URL string before
        // publisher tracking was added — treat that as { cover: <string> }.
        if (cached && typeof cached === 'object') { it.cover = cached.cover; it.publisher = cached.publisher || null }
        else { it.cover = cached; it.publisher = null }
      }
      if (Object.prototype.hasOwnProperty.call(readingOverrides, cacheKey)) it.override = readingOverrides[cacheKey]
    }
    console.log(`[reading] ${folder.id} → ${folder.folderPath} → ${items.length} items`)
    res.json({ id: folder.id, items, count: items.length })
    // Automatic background scrape, same fire-and-forget pattern as the ROM
    // library's box art — doesn't block the response, capped per scan.
    scrapeMissingReadingArt(items)
      .then(r => { if (r.quotaExceeded) readingQuotaExceededAt = Date.now() })
      .catch(e => console.warn('[reading] background art scrape error:', e.message))
  } catch (e) {
    console.error(`[reading] ${folder.id} error:`, e.message)
    res.status(500).json({ error: e.message })
  }
})

// Manually triggered "Scrape All" — mirrors the ROM library's equivalent
app.post('/reading/artwork/scrape-all', (req, res) => {
  const allItems = readingFolders.flatMap(f => {
    try { return scanReadingDir(f.folderPath) } catch { return [] }
  })
  res.json({ ok: true, count: allItems.length })
  scrapeMissingReadingArt(allItems, Infinity)
    .then(r => { if (r.quotaExceeded) readingQuotaExceededAt = Date.now() })
    .catch(e => console.warn('[reading] scrape-all error:', e.message))
})

// Manually set (or clear) cover art for one item
app.post('/reading/artwork', (req, res) => {
  const { kind, name, url, publisher } = req.body || {}
  if (!kind || !name) return res.status(400).json({ error: 'kind and name are required' })
  const cacheKey = `${kind}::${normalizeGameTitle(name)}`
  // Preserve whatever publisher was already scraped unless one's explicitly
  // passed — manually fixing just the cover shouldn't wipe the DC/Marvel tag.
  const existing = readingArtwork[cacheKey]
  const existingPublisher = existing && typeof existing === 'object' ? existing.publisher : null
  readingArtwork[cacheKey] = { cover: url || null, publisher: publisher !== undefined ? publisher : existingPublisher }
  saveJson(READING_ARTWORK_FILE, readingArtwork)
  res.json({ ok: true, cover: readingArtwork[cacheKey].cover })
})

// Force a fresh lookup for one item, bypassing the cache. Optional year /
// issueNumber let the user correct what filename-parsing guessed wrong (a
// mistagged scanlation year, a missing issue number, etc.) — once passed,
// they're saved to READING_OVERRIDES_FILE so every future scrape (including
// unattended background ones) keeps using the corrected values, not just this
// one-off lookup.
app.post('/reading/artwork/rescan', async (req, res) => {
  const { kind, name, query, year: yearOverride, issueNumber: issueOverride } = req.body || {}
  if (!kind || !name) return res.status(400).json({ error: 'kind and name are required' })
  try {
    const cacheKey = `${kind}::${normalizeGameTitle(name)}`
    const defaultTitle = kind === 'comic' ? comicSeriesTitle(name) : normalizeGameTitle(name)
    const year = kind === 'comic'
      ? (yearOverride != null && yearOverride !== '' ? parseInt(yearOverride, 10) : extractComicYear(name))
      : null
    const issueNumber = kind === 'comic'
      ? (issueOverride != null && issueOverride !== '' ? parseInt(issueOverride, 10) : extractComicIssueNumber(name))
      : null
    if (kind === 'comic' && (yearOverride != null || issueOverride != null)) {
      readingOverrides[cacheKey] = {
        ...(yearOverride != null && yearOverride !== '' ? { year: parseInt(yearOverride, 10) } : {}),
        ...(issueOverride != null && issueOverride !== '' ? { issueNumber: parseInt(issueOverride, 10) } : {}),
      }
      saveJson(READING_OVERRIDES_FILE, readingOverrides)
    }
    const result = await fetchReadingArt((query || '').trim() || defaultTitle, kind, year, issueNumber)
    readingArtwork[cacheKey] = result
    saveJson(READING_ARTWORK_FILE, readingArtwork)
    res.json({ cover: result.cover, publisher: result.publisher })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

app.get('/reading/comicvine-key', (req, res) => {
  const recentQuotaHit = readingQuotaExceededAt && (Date.now() - readingQuotaExceededAt) < 30_000
  res.json({ hasKey: !!comicVineKey(), userSupplied: !!config.comicVineApiKey, quotaExceededAt: recentQuotaHit ? readingQuotaExceededAt : null })
})

app.post('/reading/comicvine-key', (req, res) => {
  const { key } = req.body || {}
  config.comicVineApiKey = (key || '').trim()
  saveConfig()
  res.json({ ok: true })
})

// ── Automatic cover-art scraping (ComicVine for comics if a key is set,
// Open Library otherwise — Open Library needs zero API key/signup at all,
// so covers work out of the box for both comics and ebooks; ComicVine is
// purely an accuracy upgrade for comics specifically when configured) ──────
const READING_SCRAPE_BATCH_LIMIT = 15
const READING_SCRAPE_DELAY_MS    = 300

let readingQuotaExceededAt = null

async function scrapeMissingReadingArt(items, limit = READING_SCRAPE_BATCH_LIMIT) {
  const unscraped = items.filter(it => {
    const key = `${it.kind}::${normalizeGameTitle(it.name)}`
    return !Object.prototype.hasOwnProperty.call(readingArtwork, key)
  }).slice(0, limit)
  if (!unscraped.length) return { scraped: 0, total: 0 }

  console.log(`[reading] Scraping cover art for ${unscraped.length} item(s)…`)
  let changed = false
  let quotaExceeded = false
  for (const it of unscraped) {
    const cacheKey = `${it.kind}::${normalizeGameTitle(it.name)}`
    try {
      const override = readingOverrides[cacheKey]
      const searchTitle = it.kind === 'comic' ? comicSeriesTitle(it.name) : normalizeGameTitle(it.name)
      const year = it.kind === 'comic' ? (override?.year ?? extractComicYear(it.name)) : null
      const issueNumber = it.kind === 'comic' ? (override?.issueNumber ?? extractComicIssueNumber(it.name)) : null
      const result = await fetchReadingArt(searchTitle, it.kind, year, issueNumber)
      readingArtwork[cacheKey] = result
      changed = true
    } catch (e) {
      if (e instanceof ArtworkApiError) {
        console.warn(`[reading] rate limit hit — stopping scrape early (${e.message})`)
        quotaExceeded = true
        break
      }
      console.warn(`[reading] Scrape failed for "${it.name}":`, e.message)
    }
    if (unscraped.length > 1) await sleep(READING_SCRAPE_DELAY_MS)
  }
  if (changed) saveJson(READING_ARTWORK_FILE, readingArtwork)
  return { scraped: unscraped.length, total: items.length, quotaExceeded }
}

// Always returns { cover, publisher } — publisher is only ever populated by
// ComicVine (used to group the Comics section by DC/Marvel/Dark Horse/etc in
// the UI); Open Library results always have publisher: null since grouping
// by publisher was only requested for comics, not novels.
async function fetchReadingArt(title, kind, year, issueNumber) {
  if (kind === 'comic' && comicVineKey()) {
    try {
      const result = await fetchComicVineCover(title, year, issueNumber)
      if (result?.cover) return result
    } catch (e) {
      if (e instanceof ArtworkApiError) throw e
      console.warn('[reading] ComicVine lookup failed, falling back to Open Library:', e.message)
    }
  }
  const cover = await fetchOpenLibraryCover(title)
  return { cover, publisher: null }
}

// The publication year in "(2012)" is the ONE piece of parenthetical info
// that actually disambiguates which volume of a long-running series this is
// (Batman has been relaunched under the same one-word name a dozen times
// since 1940) — pull it out before comicSeriesTitle strips all parens as cruft.
function extractComicYear(name) {
  const m = name.match(/\((19|20)\d{2}\)/)
  return m ? parseInt(m[0].slice(1, -1)) : null
}

// Comic filenames carry the issue number AFTER the series name ("X-Men 001
// (2020).cbz"), unlike ROM catalog numbers which come first — so this strips
// a trailing issue number / "Vol N" marker to search for the series itself
// ("X-Men"), not the literal "x men 001" which matches nothing real and was
// exactly what let a completely unrelated (and inappropriate) result through
// via the old "just take the first search result" fallback below.
function comicSeriesTitle(name) {
  return normalizeGameTitle(name)
    .replace(/\s*#?\d+\s*$/, '')
    .replace(/\s+(vol(ume)?)\s*\d*\s*$/i, '')
    .trim()
}

// The trailing issue number stripped by comicSeriesTitle above — needed
// separately so we can fetch that specific issue's own cover instead of the
// volume's cover (see fetchComicVineIssueCover: a ComicVine "volume" record
// has exactly one representative image, so #1/#2/#3 of the same series would
// otherwise all resolve to that same image).
function extractComicIssueNumber(name) {
  const m = normalizeGameTitle(name).match(/\s*#?(\d+)\s*$/)
  return m ? parseInt(m[1], 10) : null
}

// Only ever return a cover for a confident title match (exact, or one is a
// clean prefix of the other) — never fall back to "just pick the first
// result," which is how an unrelated/inappropriate cover could get attached
// to a mainstream title in the first place. No match found means no cover,
// which is always the safer outcome than a wrong one. When a publication
// year is known and multiple titles match equally well (e.g. a dozen
// "Batman" volumes across 80 years), the one whose start_year matches wins —
// without this a long-running series just gets whichever volume ComicVine
// happens to rank first, usually the oldest/most "canonical" one, not the
// specific relaunch the file is actually from.
//
// The year on a comic filename is that ISSUE's own cover/release year, not
// necessarily the volume's start_year — a series that launched in 2011 keeps
// publishing issues dated years later, so an exact start_year === year check
// only ever matches the very first year of a run. When no exact match exists,
// fall back to the candidate with the latest start_year that's still <= the
// target year (the volume that was actually running/on-sale that year) —
// otherwise every later-dated issue silently falls through to matches[0] and
// every one of them ends up pinned to the same wrong volume/cover.
function confidentMatch(candidates, target, getTitle, year, getYear) {
  const matches = candidates.filter(c => {
    const t = coreTitle(getTitle(c))
    return t === target || (t.length > 3 && target.length > 3 && (t.startsWith(target) || target.startsWith(t)))
  })
  if (!matches.length) return null
  if (year && getYear) {
    const yearMatch = matches.find(c => getYear(c) === year)
    if (yearMatch) return yearMatch
    const runningDuring = matches
      .filter(c => { const y = getYear(c); return y != null && y <= year })
      .sort((a, b) => getYear(b) - getYear(a))
    if (runningDuring.length) return runningDuring[0]
  }
  return matches[0]
}

async function fetchComicVineCover(title, year, issueNumber) {
  const params = new URLSearchParams({
    api_key: comicVineKey(),
    format:  'json',
    query:   title,
    resources: 'volume', // series-level search — much less noisy than individual issues
    field_list: 'id,name,image,start_year,publisher',
    limit: '100', // must be wide enough to include the real long-running volume,
                   // not just whatever ComicVine ranks in the top 10 by relevance
  })
  const res = await fetch(`https://comicvine.gamespot.com/api/search/?${params}`, {
    headers: { 'User-Agent': 'VaultTV/1.0' }, // ComicVine requires a User-Agent header
  })
  if (res.status === 420 || res.status === 429) throw new ArtworkApiError('ComicVine rate limit hit')
  if (!res.ok) throw new Error(`ComicVine HTTP ${res.status}`)
  const data = await res.json()
  const results = data?.results
  if (!Array.isArray(results) || !results.length) return { cover: null, publisher: null }
  const best = confidentMatch(results, coreTitle(title), r => r.name || '', year, r => r.start_year ? parseInt(r.start_year) : null)
  let cover = best?.image?.medium_url || best?.image?.small_url || null
  // The volume's own image is the same for every issue in it — once we know
  // WHICH volume this file belongs to, look up that specific issue number
  // within it so #1/#2/#3 get their own distinct covers instead of all
  // falling back to the volume's single representative image.
  if (issueNumber != null && best?.id) {
    try {
      const issueCover = await fetchComicVineIssueCover(best.id, issueNumber)
      if (issueCover) cover = issueCover
    } catch (e) {
      if (e instanceof ArtworkApiError) throw e
      console.warn('[reading] issue-level cover lookup failed, using volume cover:', e.message)
    }
  }
  return {
    cover,
    publisher: best?.publisher?.name || null,
  }
}

async function fetchComicVineIssueCover(volumeId, issueNumber) {
  const params = new URLSearchParams({
    api_key: comicVineKey(),
    format:  'json',
    filter:  `volume:${volumeId},issue_number:${issueNumber}`,
    field_list: 'image,issue_number',
    limit: '1',
  })
  const res = await fetch(`https://comicvine.gamespot.com/api/issues/?${params}`, {
    headers: { 'User-Agent': 'VaultTV/1.0' },
  })
  if (res.status === 420 || res.status === 429) throw new ArtworkApiError('ComicVine rate limit hit')
  if (!res.ok) throw new Error(`ComicVine HTTP ${res.status}`)
  const data = await res.json()
  const issue = data?.results?.[0]
  return issue?.image?.medium_url || issue?.image?.small_url || null
}

async function fetchOpenLibraryCover(title) {
  const params = new URLSearchParams({ title, limit: '10' })
  const res = await fetch(`https://openlibrary.org/search.json?${params}`)
  if (res.status === 429) throw new ArtworkApiError('Open Library rate limit hit')
  if (!res.ok) throw new Error(`Open Library HTTP ${res.status}`)
  const data = await res.json()
  const docs = (data?.docs || []).filter(d => d.cover_i)
  if (!docs.length) return null
  const best = confidentMatch(docs, coreTitle(title), d => d.title || '')
  if (!best?.cover_i) return null
  return `https://covers.openlibrary.org/b/id/${best.cover_i}-M.jpg`
}

// Streams the raw file so the client-side reader (jszip for CBZ, epub.js for
// EPUB, pdf.js for PDF) can parse it directly — same "server finds files,
// client renders them" split as ROM launching. `path` must be one of the
// paths this server already returned via the scan endpoint above; nothing
// else is servable, and only within a configured reading folder.
app.get('/reading/file', (req, res) => {
  const filePath = req.query.path
  if (!filePath) return res.status(400).json({ error: 'path is required' })
  // Case-insensitive for the same reason as isInsideWatchedFolder — a Windows
  // path differing only in case is the same folder, not an escape attempt.
  const inFolder = readingFolders.some(f =>
    f.folderPath && filePath.toLowerCase().startsWith(f.folderPath.toLowerCase()))
  if (!inFolder) return res.status(403).json({ error: 'Path is outside configured reading folders' })
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' })
  res.sendFile(filePath)
})

// ── Native folder picker ──────────────────────────────────────────────────────
// Opens the real Windows folder chooser so paths never have to be typed. That
// typing was the worst of what remained in setup, and the paths involved are
// exactly the kind people get wrong: UNC shares, drive letters that have moved,
// names containing spaces.
//
// The dialog appears on the machine running the Media Server, wherever the
// request came from. During setup that is the machine the user is sitting at,
// which is the case worth optimising; a browser on another device is told to
// type the path instead, since a dialog it cannot see would simply hang.
//
// The server is a utilityProcess and has no dialog module of its own, so it
// asks the tray process over the parent port. Outside Electron, for instance
// during `node server/index.js` in development, there is no parent to ask and
// the endpoint reports that rather than hanging.
const pendingPicks = new Map()
let pickSeq = 0

if (process.parentPort) {
  process.parentPort.on('message', (e) => {
    const msg = e?.data
    if (!msg || msg.type !== 'pick-folder-result') return
    const resolve = pendingPicks.get(msg.id)
    if (resolve) { pendingPicks.delete(msg.id); resolve(msg.result) }
  })
}

app.post('/pick-folder', async (req, res) => {
  if (!process.parentPort) {
    return res.status(501).json({ error: 'Folder picker is only available when the Media Server app is running' })
  }
  const id = ++pickSeq
  const title = typeof req.body?.title === 'string' ? req.body.title.slice(0, 80) : 'Select Folder'

  const result = await new Promise((resolve) => {
    pendingPicks.set(id, resolve)
    try {
      process.parentPort.postMessage({ type: 'pick-folder', id, title })
    } catch {
      pendingPicks.delete(id)
      return resolve(null)
    }
    // A dialog left open forever would hold this request, and with it a socket,
    // until the user noticed. Five minutes is long enough to find a folder on a
    // slow network share and short enough not to leak.
    setTimeout(() => {
      if (pendingPicks.has(id)) { pendingPicks.delete(id); resolve(null) }
    }, 5 * 60_000)
  })

  if (!result) return res.json({ canceled: true })
  res.json({ canceled: false, path: result.path, name: result.name })
})

// ── Save sync settings ────────────────────────────────────────────────────────
// Turning this on generates a password rather than asking for one: these
// credentials are typed into RetroArch once per device and never recalled, so
// a memorable password buys nothing and a weak one is exposed on the tunnel.
app.get('/saves/config', (req, res) => {
  res.json({
    enabled:  !!config.webdavEnabled,
    username: config.webdavUser,
    password: config.webdavPassword || '',
    url:      `${config.tunnelUrl || lanBaseUrl()}/dav`,
    lanUrl:   `${lanBaseUrl()}/dav`,
  })
})

app.post('/saves/config', (req, res) => {
  const { enabled, regenerate } = req.body || {}
  if (enabled !== undefined) config.webdavEnabled = !!enabled
  if (config.webdavEnabled && (!config.webdavPassword || regenerate)) {
    config.webdavPassword = generateSecret().slice(0, 24)
  }
  saveConfig()
  try { fs.mkdirSync(SAVES_DIR, { recursive: true }) } catch {}
  console.log(`[saves] WebDAV sync ${config.webdavEnabled ? 'enabled' : 'disabled'}`)
  res.json({ ok: true, enabled: config.webdavEnabled, username: config.webdavUser, password: config.webdavPassword })
})

// ── RetroArch cloud sync configuration ────────────────────────────────────────
// Writes the cloud sync settings into retroarch.cfg directly, so the user does
// not have to walk five menus on every device they play on. That manual setup
// was the whole cost of the feature: the server side is a few seconds of work
// and the per device configuration was the part that took real time.
//
// The keys are discovered from the user's own retroarch.cfg rather than
// hardcoded. RetroArch writes every setting it knows about into that file, so
// what is present is an exact description of what this build supports, and
// guessing names against the wrong version would write settings that are
// silently ignored.

/** Where retroarch.cfg lives for a given retroarch executable. */
function retroarchConfigPath(exePath) {
  const dir = path.dirname(exePath)
  const candidates = [
    path.join(dir, 'retroarch.cfg'),                                  // portable install
    path.join(os.homedir(), 'AppData', 'Roaming', 'RetroArch', 'retroarch.cfg'),
    path.join(os.homedir(), '.config', 'retroarch', 'retroarch.cfg'),
  ]
  return candidates.find(p => fs.existsSync(p)) || null
}

/**
 * Set keys in a retroarch.cfg, preserving everything else.
 *
 * RetroArch rewrites this file wholesale when it exits, so edits must be made
 * while it is closed; the endpoint checks for a running instance first. Only
 * keys already present are changed, because an unknown key is not merely
 * useless, it can make RetroArch discard the line on its next write.
 */
function patchRetroarchCfg(text, values) {
  const applied = []
  const missing = []
  let out = text
  for (const [key, value] of Object.entries(values)) {
    const re = new RegExp('^(\\s*' + key + '\\s*=\\s*).*$', 'm')
    if (re.test(out)) {
      out = out.replace(re, '$1"' + String(value).replace(/"/g, '') + '"')
      applied.push(key)
    } else {
      missing.push(key)
    }
  }
  return { out, applied, missing }
}

app.post('/saves/configure-retroarch', (req, res) => {
  if (!config.webdavEnabled || !config.webdavPassword) {
    return res.status(400).json({ error: 'Turn on save sync first' })
  }
  if (!config.retroarchPath || !fs.existsSync(config.retroarchPath)) {
    return res.status(400).json({ error: 'RetroArch is not set up yet. Set its location under Games first.' })
  }
  const cfgPath = retroarchConfigPath(config.retroarchPath)
  if (!cfgPath) {
    return res.status(404).json({ error: 'Could not find retroarch.cfg. Launch RetroArch once so it creates one, then try again.' })
  }

  // The URL has to be the one this device can actually reach. A LAN address is
  // preferred when there is one: saves are small, but a round trip through the
  // tunnel is pointless for a machine on the same network.
  const base = (lanBaseUrl() || config.tunnelUrl || '').replace(/\/$/, '')
  if (!base) return res.status(500).json({ error: 'No reachable address for this server yet' })

  let text
  try { text = fs.readFileSync(cfgPath, 'utf8') } catch (e) {
    return res.status(500).json({ error: `Could not read retroarch.cfg: ${e.message}` })
  }

  const { out, applied, missing } = patchRetroarchCfg(text, {
    cloud_sync_enable:      'true',
    cloud_sync_driver:      'webdav',
    cloud_sync_sync_saves:  'true',
    webdav_url:             `${base}/dav`,
    webdav_username:        config.webdavUser,
    webdav_password:        config.webdavPassword,
  })

  // Nothing matched means this RetroArch predates cloud sync, which arrived in
  // 1.16. Saying so is far more use than reporting success over a file that
  // gained no settings.
  if (!applied.length) {
    return res.status(400).json({
      error: 'This version of RetroArch has no cloud sync settings. Update RetroArch to 1.16 or newer, then try again.',
    })
  }

  try {
    fs.copyFileSync(cfgPath, `${cfgPath}.vaulttv-backup`)
    fs.writeFileSync(cfgPath, out, 'utf8')
  } catch (e) {
    return res.status(500).json({ error: `Could not write retroarch.cfg: ${e.message}` })
  }

  console.log(`[saves] configured RetroArch cloud sync in ${cfgPath} (${applied.length} settings)`)
  res.json({ ok: true, configPath: cfgPath, applied, missing, url: `${base}/dav` })
})

// What is actually stored, so the user can see sync is working without digging
// through the filesystem.
app.get('/saves/list', (req, res) => {
  const out = []
  const walk = (dir, rel) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      const r    = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(full, r)
      else {
        try { const st = fs.statSync(full); out.push({ path: r, size: st.size, modified: st.mtime }) } catch {}
      }
    }
  }
  walk(SAVES_DIR, '')
  out.sort((a, b) => new Date(b.modified) - new Date(a.modified))
  res.json({ files: out.slice(0, 200), total: out.length })
})

app.get('/roms/retroarch', (req, res) => {
  res.json({ path: config.retroarchPath || '', exists: config.retroarchPath ? fs.existsSync(config.retroarchPath) : false })
})

app.post('/roms/retroarch', (req, res) => {
  const { path: exePath } = req.body || {}
  if (!exePath) return res.status(400).json({ error: 'path is required' })
  if (!fs.existsSync(exePath)) return res.status(404).json({ error: `File not found: ${exePath}` })
  config.retroarchPath = exePath
  saveConfig()
  res.json({ ok: true, path: exePath })
})

app.get('/roms/retroarch/detect', (req, res) => {
  const found = RETROARCH_COMMON_PATHS.find(p => fs.existsSync(p))
  res.json({ found: found || null })
})

app.post('/roms/launch', (req, res) => {
  const { romPath, ext, platformId } = req.body || {}
  if (!romPath || !ext) return res.status(400).json({ error: 'romPath and ext are required' })
  if (!config.retroarchPath) return res.status(400).json({ error: 'RetroArch path not configured' })
  if (!fs.existsSync(config.retroarchPath)) return res.status(404).json({ error: 'Configured RetroArch executable not found' })
  if (!fs.existsSync(romPath)) return res.status(404).json({ error: 'ROM file not found' })

  // Prefer the platform the scan established from the folder. Falling back to
  // the extension would pick the wrong core for a disc image, where the same
  // .iso is a GameCube, PS2, Saturn or PSP game depending only on where it sits.
  const meta = (platformId && plat.PLATFORMS.find(p => p.id === platformId)) || plat.platformFromExt(ext)
  if (!meta) return res.status(400).json({ error: `Unrecognised game file: ${ext}` })

  // Catalogued but not playable here. Saying which emulator does play it is far
  // more use than a missing-core error about a core that will never exist.
  if (!meta.core) {
    return res.status(400).json({
      error: `${meta.name} games need ${meta.emulator}, which RetroArch cannot run. VaultTV can list these but not launch them yet.`,
    })
  }

  const coreDir = path.join(path.dirname(config.retroarchPath), 'cores')
  const corePath = path.join(coreDir, meta.core)
  if (!fs.existsSync(corePath)) {
    return res.status(404).json({ error: `${meta.name} needs the ${meta.core} core, which is not installed in ${coreDir}. Add it via RetroArch's Core Downloader.` })
  }

  try {
    const child = spawn(config.retroarchPath, ['-L', corePath, romPath], { detached: true, stdio: 'ignore' })
    child.unref()
    console.log(`[roms] Launched ${path.basename(romPath)} (${meta.name}) via RetroArch`)
    res.json({ ok: true })
  } catch (e) {
    console.error('[roms] Launch failed:', e.message)
    res.status(500).json({ error: e.message })
  }
})

function startWatcher(folder) {
  if (watchers[folder.id]) return
  const w = chokidar.watch(folder.folderPath, {
    persistent: true, ignoreInitial: true, depth: 5,
    awaitWriteFinish: { stabilityThreshold: 3000, pollInterval: 500 },
  })
  w.on('add',    fp => handleChange(folder, 'add',    fp))
   .on('unlink', fp => handleChange(folder, 'remove', fp))
   .on('error',  err => console.error(`[watch] Error in ${folder.id}:`, err))
  watchers[folder.id] = w
  console.log(`[watch] Watching: ${folder.folderPath}`)
}

function stopWatcher(id) {
  if (watchers[id]) { watchers[id].close(); delete watchers[id] }
}

function handleChange(folder, action, filePath) {
  if (!VIDEO_EXTS.has(path.extname(filePath).toLowerCase())) return
  const filename = path.basename(filePath)
  clearTimeout(pendingChanges[folder.id])
  pendingChanges[folder.id] = setTimeout(() => {
    delete pendingChanges[folder.id]
    broadcast('folder-changed', { sourceId: folder.id, sourceName: folder.name, type: folder.type, action, filename, timestamp: Date.now() })
  }, 2000)
}

const SKIP_FOLDERS = new Set([
  'shorts', 'short', 'featurettes', 'featurette', 'samples', 'sample',
  'extras', 'extra', 'behind the scenes', 'behindthescenes',
  'deleted scenes', 'deletedscenes', 'interviews', 'interview',
  'scenes', 'trailers', 'trailer', 'specials', 'special',
  'bonus', 'bonus content', 'making of', 'makingof',
])

function shouldSkipFolder(name) {
  return SKIP_FOLDERS.has(name.toLowerCase().replace(/[-_.]/g, ' ').trim())
}

function shouldSkipFile(name) {
  return /[.\s_-]sample[.\s_-]|[.\s_-]sample\.|^sample[.\s_-]/i.test(name)
}

function scanDir(dir, depth = 0, results = [], rootFolder = null) {
  if (depth > 8) return results
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { console.warn(`[scan] cannot read dir: ${dir} — ${e.message}`); return results }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (shouldSkipFolder(e.name)) { console.log(`[scan] Skipping extras folder: ${e.name}`); continue }
      scanDir(full, depth + 1, results, depth === 0 ? e.name : rootFolder)
    } else if (e.isFile() && VIDEO_EXTS.has(path.extname(e.name).toLowerCase())) {
      if (shouldSkipFile(e.name)) { console.log(`[scan] Skipping sample file: ${e.name}`); continue }
      results.push({ name: e.name, path: full, rootFolder: rootFolder || null })
    }
  }
  return results
}

// ── Library ───────────────────────────────────────────────────────────────────
app.get('/library', (req, res) => {
  try {
    res.json(fs.existsSync(LIBRARY_FILE) ? JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8')) : { sources: [], files: [] })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.put('/library', (req, res) => {
  const { sources, files } = req.body || {}
  if (!Array.isArray(sources) || !Array.isArray(files)) return res.status(400).json({ error: 'body must be { sources: [], files: [] }' })
  fs.writeFileSync(LIBRARY_FILE, JSON.stringify({ sources, files }, null, 2), 'utf8')
  res.json({ ok: true })
})

// ── Progress sync ─────────────────────────────────────────────────────────────
app.get('/progress', (req, res) => {
  const data = loadJson(PROGRESS_FILE, {})
  res.json(Object.values(data))
})

app.patch('/progress', (req, res) => {
  if (!Array.isArray(req.body)) return res.status(400).json({ error: 'body must be an array' })
  const data = loadJson(PROGRESS_FILE, {})
  let changed = 0
  for (const entry of req.body) {
    if (!entry.id || !entry.type) continue
    const key = `${entry.type}:${entry.id}`
    if (!data[key] || (entry.timestamp || 0) >= (data[key].timestamp || 0)) {
      data[key] = entry; changed++
    }
  }
  if (changed) saveJson(PROGRESS_FILE, data)
  res.json({ ok: true, updated: changed })
})

app.delete('/progress/:key', (req, res) => {
  const data = loadJson(PROGRESS_FILE, {})
  if (data[req.params.key]) { delete data[req.params.key]; saveJson(PROGRESS_FILE, data) }
  res.json({ ok: true })
})

// ── Video streaming ───────────────────────────────────────────────────────────

// Stream by filename — lets remote devices (FireTV, phone) play local files
// without knowing the server-side path. Looks up the file in library.json.
app.get('/stream/by-filename', (req, res) => {
  const { filename } = req.query
  if (!filename) return res.status(400).json({ error: 'filename required' })
  const lib = loadJson(LIBRARY_FILE, { files: [] })
  const record = (lib.files || []).find(f => f.filename === filename)
  if (!record?.companionPath) return res.status(404).json({ error: 'File not in scanned library' })
  req.query.path = record.companionPath
  return streamFile(req, res)
})

app.get('/stream', (req, res) => {
  const filePath = req.query.path
  if (!filePath) return res.status(400).json({ error: 'path required' })
  return streamFile(req, res)
})

/* ── Torrent streaming ── */

/**
 * Play an add-on result that carried only an infoHash.
 *
 * Deliberately shaped like /stream: the client asks for a URL and gets video
 * with range support, and nothing downstream, player or transcoder, needs to
 * know a swarm was involved. See torrent.js for why the engine lives here
 * rather than in the client.
 *
 * `i` is the add-on's fileIdx, which matters for a season pack where it is the
 * only thing telling one episode from another.
 */
app.get('/torrent/:infoHash', (req, res) => {
  const infoHash = String(req.params.infoHash || '').toLowerCase()
  // A bare 40 character hex hash. Validated rather than trusted because it is
  // used to join a swarm, and because anything else is a client bug worth
  // failing loudly instead of timing out on.
  if (!/^[0-9a-f]{40}$/.test(infoHash)) {
    return res.status(400).json({ error: 'infoHash must be 40 hex characters' })
  }
  const rawIdx  = req.query.i
  const fileIdx = rawIdx != null && rawIdx !== '' && Number.isInteger(Number(rawIdx))
    ? Number(rawIdx)
    : null
  return torrents.streamTorrent(req, res, infoHash, fileIdx)
})

/** What the swarm is doing, for Settings and for diagnosing a slow start. */
app.get('/torrent-status', async (req, res) => {
  try { res.json(await torrents.status()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})

function streamFile(req, res) {
  const filePath = req.query.path
  let allowed = isInsideWatchedFolder(filePath)
  if (!allowed) {
    // Before rejecting, re-reconcile against config.json — the runtime list may
    // simply have drifted out of sync (see syncFoldersFromConfig). Only a real
    // out-of-library path should 403.
    syncFoldersFromConfig()
    allowed = isInsideWatchedFolder(filePath)
    if (allowed) console.warn('[stream] watched-folder list had drifted; re-synced from config')
  }
  if (!allowed) return res.status(403).json({ error: 'Path is not inside a watched folder' })
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' })

  const stat     = fs.statSync(filePath)
  const total    = stat.size
  const mimeType = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'video/mp4'
  const range    = req.headers.range

  if (range) {
    const [rawStart, rawEnd] = range.replace(/bytes=/, '').split('-')
    const start = parseInt(rawStart, 10)
    // An open-ended range ("bytes=0-") must serve through the end of the file,
    // per RFC 7233. This used to cap it at 10 MB, which browsers tolerated
    // because they just re-request the next chunk — but ffmpeg opens ONE
    // continuous read for the whole title, so it saw the stream die after
    // 10 MB, logged "Stream ends prematurely … should be <full size>", and
    // aborted. Every transcode therefore produced ~11 MB of valid-but-truncated
    // MP4 and stopped, which surfaced as "Transcode failed" / a player that
    // never started. Node streams handle backpressure, so serving the full
    // remainder doesn't buffer the file in memory.
    const end   = rawEnd ? parseInt(rawEnd, 10) : total - 1
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Content-Type': mimeType,
    })
    fs.createReadStream(filePath, { start, end }).pipe(res)
  } else {
    res.writeHead(200, { 'Content-Length': total, 'Content-Type': mimeType, 'Accept-Ranges': 'bytes' })
    fs.createReadStream(filePath).pipe(res)
  }
}

/**
 * Rewrite a source URL that points back at THIS server so ffmpeg/ffprobe fetch
 * it over loopback instead of the public tunnel.
 *
 * Remote clients send us URLs built from their own companion base — e.g.
 * https://vault.bitclip.app/stream?path=… . Feeding that straight to ffmpeg
 * makes the server pull its own file back out through Cloudflare and in again:
 * two extra WAN trips, TLS, and Cloudflare buffering on every read, for bytes
 * already sitting on local disk. That's what made playback crawl once the
 * phone switched to the tunnel URL.
 */
function localizeSourceUrl(rawUrl) {
  try {
    const u = new URL(rawUrl)
    if (!/^\/(stream|stream\/by-filename)$/.test(u.pathname)) return rawUrl
    const selfHosts = new Set(['localhost', '127.0.0.1', '::1'])
    try { if (config.tunnelUrl) selfHosts.add(new URL(config.tunnelUrl).hostname) } catch {}
    for (const nic of Object.values(os.networkInterfaces()).flat()) {
      if (nic && nic.family === 'IPv4' && !nic.internal) selfHosts.add(nic.address)
    }
    if (!selfHosts.has(u.hostname)) return rawUrl
    return `http://127.0.0.1:${PORT}${u.pathname}${u.search}`
  } catch {
    return rawUrl
  }
}

/**
 * If `rawUrl` points at our own /transcode endpoint, return the inner `url`
 * it wraps (recursively). Guards against ffmpeg being pointed at this
 * server's own fragmented output, which it cannot demux.
 */
function unwrapTranscodeUrl(rawUrl) {
  let url = rawUrl
  for (let i = 0; i < 4; i++) {
    try {
      const u = new URL(url)
      if (!u.pathname.endsWith('/transcode')) return url
      const inner = u.searchParams.get('url')
      if (!inner) return url
      url = inner
    } catch { return url }
  }
  return url
}

// ── Probe ─────────────────────────────────────────────────────────────────────
app.get('/probe', (req, res) => {
  const sourceUrl = localizeSourceUrl(req.query.url)
  if (!sourceUrl) return res.status(400).json({ error: 'url required' })
  const ff = spawn('ffprobe', [
    '-v', 'quiet', '-print_format', 'json', '-show_streams',
    '-read_intervals', '%+#5', sourceUrl,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  ff.stdout.on('data', d => { out += d })
  ff.on('close', () => {
    try {
      const { streams = [] } = JSON.parse(out)
      // Audio tracks are reported with their per-type index (0:a:N), which is
      // what -map wants, plus whatever language tag exists. Many single-audio
      // rips carry NO language tag at all, so `lang` is frequently null — the
      // client must treat that as "usable", not "not English".
      const audioTracks = streams
        .filter(s => s.codec_type === 'audio')
        .map((s, i) => ({
          index:    i,
          codec:    s.codec_name || null,
          lang:     s.tags?.language?.toLowerCase() || null,
          title:    s.tags?.title || null,
          channels: s.channels || null,
        }))
      const result = {
        audioCodec: streams.find(s => s.codec_type === 'audio')?.codec_name || null,
        videoCodec: streams.find(s => s.codec_type === 'video')?.codec_name || null,
        audioTracks,
      }
      // Log what the client actually receives — null codecs make the player
      // silently skip transcoding, which is indistinguishable downstream from
      // "transcode was attempted and failed".
      console.log(`[probe] -> audio=${result.audioCodec} video=${result.videoCodec} tracks=${audioTracks.length}`)
      res.json(result)
    } catch {
      console.warn('[probe] ffprobe output unparseable — returning null codecs (client will NOT transcode)')
      res.json({ audioCodec: null, videoCodec: null, audioTracks: [] })
    }
  })
  ff.on('error', err => res.status(err.code === 'ENOENT' ? 500 : 500).json({ error: err.message }))
})

// ── Transcode ─────────────────────────────────────────────────────────────────
app.get('/transcode', (req, res) => {
  const { url: rawUrlParam, t, tv, al, ai, rx } = req.query
  if (!rawUrlParam) return res.status(400).json({ error: 'url required' })
  try { new URL(rawUrlParam) } catch { return res.status(400).json({ error: 'Invalid URL' }) }
  // Unwrap a transcode URL handed back to us. When that happened, ffmpeg was
  // told to read this endpoint's own output: it re-entered the server (visible
  // in the log as a request with a `Lavf/*` user-agent) and died on the
  // fragmented stream with "Invalid data found when processing input".
  const rawSourceUrl = unwrapTranscodeUrl(rawUrlParam)
  if (rawSourceUrl !== rawUrlParam) console.warn('[transcode] unwrapped a nested /transcode URL')
  // Read our own files over loopback, never back out through the tunnel.
  const sourceUrl = localizeSourceUrl(rawSourceUrl)
  if (sourceUrl !== rawSourceUrl) console.log('[transcode] source localized to loopback')

  const startSec       = parseFloat(t)  || 0
  // Remux wins over any request to re-encode the video: the whole point is to
  // leave it untouched.
  const remux          = rx === '1'
  const transcodeVideo = !remux && tv === '1'
  // `ai` (audio stream index) is authoritative. `al` is only still accepted so
  // an older cached client doesn't break; it can't be resolved to an index
  // here without another ffprobe, so it degrades to the first track — the
  // wrong language at worst, never a failed play.
  const audioIndex = Number.isInteger(+ai) && +ai >= 0 ? +ai : 0
  if (al && ai == null) console.warn(`[transcode] legacy al=${al} without ai — using first audio track`)

  const args = ['-threads', '2']
  if (startSec > 0) args.push('-ss', String(startSec))
  args.push('-i', sourceUrl)
  if (transcodeVideo) {
    // -pix_fmt yuv420p is REQUIRED, not cosmetic. Most HEVC rips are 10-bit
    // (yuv420p10le); without this libx264 preserves that and emits H.264
    // "High 10" profile, which no browser can decode — so the transcode
    // "succeeded" and still played nothing, which is the exact failure this
    // whole path exists to avoid. Forcing 8-bit yields plain High profile.
    // veryfast rather than ultrafast: measured 3.1x realtime encoding at
    // ultrafast, so there was plenty of CPU headroom being spent on bitrate
    // instead of compression — it produced ~6.3 Mbps for 1080p, which a
    // Cloudflare tunnel struggles to sustain. veryfast plus an explicit cap
    // lands around 3-4 Mbps at similar quality and still encodes well ahead of
    // playback. maxrate/bufsize also flatten the spikes that trigger rebuffering.
    args.push('-map', '0:V:0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
              '-maxrate', '4M', '-bufsize', '8M',
              '-pix_fmt', 'yuv420p', '-threads', '2')
  } else {
    args.push('-map', '0:V:0', '-c:v', 'copy')
  }
  // Capital V selects real video streams only. Lowercase v also matches the
  // "attached pic" stream that releases with embedded cover art carry, so
  // cover.jpg could be chosen as the video track.
  //
  // Audio is selected by index, resolved by the client from /probe. The old
  // `0:a:m:language:<lang>` selector was fatal rather than a preference: a rip
  // whose audio carries no language tag matched nothing, and ffmpeg aborted
  // with "Stream map '' matches no streams" before producing a byte — which
  // reached the browser as MediaError 4 and got reported as possible DRM.
  // The trailing `?` keeps a bad index from being fatal for the same reason.
  args.push('-map', `0:a:${audioIndex}?`)
  // Downmix to stereo: this endpoint is the compatibility fallback, and a 5.1
  // AAC track is exactly the kind of thing a phone/browser silently refuses to
  // render. -dn drops the stray data stream mkv sources carry into the mp4.
  // +default_base_moof is REQUIRED for browsers, not optional tuning. Without
  // it Chrome's demuxer never resolves fragment base offsets, so a <video>
  // element receives megabytes of perfectly valid MP4 (ftyp/moov/moof all
  // present, ffprobe reads it fine) and simply hangs — no loadedmetadata, no
  // error event, just an eternal spinner. -dn drops the stray data track mkv
  // sources otherwise carry into the mp4.
  // -map_chapters -1 matters more than it looks: BluRay-sourced MKVs carry
  // chapters, and the mp4 muxer turns those into a third "bin_data" track that
  // -dn does NOT strip. ffprobe reads such a file happily, but a browser
  // <video> element stalls on it forever — no loadedmetadata, no error, just a
  // spinner — which is indistinguishable from a network hang. Dropping
  // chapters leaves a clean h264+aac pair.
  if (remux) {
    // Remux: keep the video exactly as it is and convert only the audio.
    //
    // For a player that can already decode the video, re-encoding it is pure
    // waste, and at 4K it is worse than waste: a 2160p 10-bit HEVC source
    // cannot be re-encoded in real time, so playback starves and the client
    // gives up after a few seconds. Copying the video costs almost nothing.
    //
    // Matroska rather than fragmented MP4 deliberately. Fragmented MP4 is what
    // browsers need, but it is also what made MX Player refuse to hardware
    // decode HEVC and fall back to software. Matroska carries the same copied
    // stream in a container every Android player handles natively.
    //
    // Seeking is not possible in either form: both are produced on the fly
    // into a pipe with no index, so a player can only move within what it has
    // already buffered.
    args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-dn', '-map_chapters', '-1',
              '-f', 'matroska', 'pipe:1')
  } else {
    args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-dn', '-map_chapters', '-1',
              '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
              '-f', 'mp4', 'pipe:1')
  }

  res.setHeader('Content-Type', remux ? 'video/x-matroska' : 'video/mp4')
  res.setHeader('Cache-Control', 'no-cache')
  const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] })
  ff.stdout.pipe(res)
  ff.stderr.on('data', d => { const l = d.toString(); if (l.includes('Error') || l.includes('Invalid')) console.error('[transcode]', l.trim()) })
  ff.on('close', code => { if (code !== 0) console.warn(`[transcode] exit ${code}`); if (!res.writableEnded) res.end() })
  ff.on('error', err => { console.error('[transcode] spawn:', err.message); if (!res.writableEnded) res.end() })
  req.on('close', () => { if (!ff.killed) ff.kill('SIGKILL') })
})

// ── Subtitles ─────────────────────────────────────────────────────────────────
app.get('/subtitles', async (req, res) => {
  try {
    const { imdb_id, lang = 'en', query, year } = req.query
    if (!imdb_id && !query) return res.status(400).json({ error: 'imdb_id or query required' })

    const hasRealImdbId = imdb_id && /^tt\d+/i.test(imdb_id.split(':')[0])
    let searchUrl
    if (hasRealImdbId) {
      const [rawId, season, episode] = imdb_id.split(':')
      const bareId = rawId.replace(/^tt/i, '')
      let p = `/search/imdbid-${bareId}/sublanguageid-${lang}`
      if (season && episode) p += `/season-${season}/episode-${episode}`
      searchUrl = `https://rest.opensubtitles.org${p}`
    } else if (query) {
      searchUrl = `https://rest.opensubtitles.org/search/query-${encodeURIComponent(query).replace(/%20/g, '+')}${year ? `/year-${year}` : ''}/sublanguageid-${lang}`
    } else {
      return res.status(400).json({ error: 'Valid imdb_id or query required' })
    }

    const searchResp = await httpGet(searchUrl, { 'X-User-Agent': 'VaultTV v1.0' })
    if (searchResp.status !== 200) return res.status(404).json({ error: 'OpenSubtitles error' })

    const results = JSON.parse(searchResp.body.toString())
    if (!Array.isArray(results) || !results.length) return res.status(404).json({ error: 'No subtitles found' })

    results.sort((a, b) => parseInt(b.SubDownloadsCnt || 0) - parseInt(a.SubDownloadsCnt || 0))
    const best = results[0]
    if (!best.SubDownloadLink) return res.status(404).json({ error: 'No download link' })

    const dlResp = await httpGet(best.SubDownloadLink, { 'X-User-Agent': 'VaultTV v1.0' })
    const isGzip = dlResp.headers['content-encoding'] === 'gzip' || (dlResp.body[0] === 0x1f && dlResp.body[1] === 0x8b)
    const srtBuffer = isGzip
      ? await new Promise((ok, fail) => zlib.gunzip(dlResp.body, (e, b) => e ? fail(e) : ok(b)))
      : dlResp.body

    const vtt = 'WEBVTT\n\n' + srtBuffer.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
      .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2').trim() + '\n'

    res.setHeader('Content-Type', 'text/vtt; charset=utf-8')
    res.setHeader('Cache-Control', 'public, max-age=3600')
    res.send(vtt)
  } catch (e) {
    console.error('[subtitles]', e.message)
    if (!res.headersSent) res.status(500).json({ error: e.message })
  }
})

// ── Admin settings page ───────────────────────────────────────────────────────
app.get('/__admin', (req, res) => {
  if (!isSetupDone()) return res.redirect('/__setup')
  const token = req.cookies?.vt_session
  if (!token || !verifyToken(token)) return res.redirect('/__login')
  res.send(adminPage())
})

// Save general settings (serverName, tmdbKey, sessionDays)
app.post('/__admin/settings', (req, res) => {
  if (!isSetupDone() || !verifyToken(req.cookies?.vt_session)) return res.status(401).json({ error: 'Not authenticated' })
  const { serverName, tmdbKey, sessionDays, tunnelUrl, supabaseUrl, supabaseAnonKey } = req.body || {}
  const updated = { ...config }
  if (serverName    !== undefined) updated.serverName    = serverName.trim()
  if (tmdbKey       !== undefined) updated.tmdbKey       = tmdbKey.trim()
  if (sessionDays   !== undefined && parseInt(sessionDays) > 0) updated.sessionDays = parseInt(sessionDays)
  if (tunnelUrl     !== undefined) updated.tunnelUrl     = tunnelUrl.trim()
  if (supabaseUrl   !== undefined) updated.supabaseUrl   = supabaseUrl.trim()
  if (supabaseAnonKey !== undefined) updated.supabaseAnonKey = supabaseAnonKey.trim()
  config = updated
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8') }
  catch (e) { return res.status(500).json({ error: e.message }) }
  res.json({ ok: true })
})

// Add a folder
app.post('/__admin/folders', (req, res) => {
  if (!isSetupDone() || !verifyToken(req.cookies?.vt_session)) return res.status(401).json({ error: 'Not authenticated' })
  const { folderPath, type, name } = req.body || {}
  if (!folderPath || !type) return res.status(400).json({ error: 'folderPath and type required' })
  if (!['movie', 'tv'].includes(type)) return res.status(400).json({ error: 'type must be movie or tv' })
  if (!fs.existsSync(folderPath)) return res.status(404).json({ error: `Path not found: ${folderPath}` })
  const id = name ? name.toLowerCase().replace(/\s+/g, '_') : path.basename(folderPath).toLowerCase().replace(/\s+/g, '_')
  const entry = { id, folderPath, type, name: name || path.basename(folderPath) }
  watchedFolders = watchedFolders.filter(f => f.id !== id)
  watchedFolders.push(entry)
  saveJson(STATE_FILE, watchedFolders)
  config.folders = watchedFolders.map(f => ({ id: f.id, path: f.folderPath, type: f.type, name: f.name }))
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8') } catch {}
  startWatcher(entry)
  res.json({ ok: true, folder: entry })
})

// Remove a folder
app.delete('/__admin/folders/:id', (req, res) => {
  if (!isSetupDone() || !verifyToken(req.cookies?.vt_session)) return res.status(401).json({ error: 'Not authenticated' })
  stopWatcher(req.params.id)
  watchedFolders = watchedFolders.filter(f => f.id !== req.params.id)
  saveJson(STATE_FILE, watchedFolders)
  config.folders = watchedFolders.map(f => ({ id: f.id, path: f.folderPath, type: f.type, name: f.name }))
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8') } catch {}
  res.json({ ok: true })
})

// Change password
app.post('/__admin/password', async (req, res) => {
  if (!isSetupDone() || !verifyToken(req.cookies?.vt_session)) return res.status(401).json({ error: 'Not authenticated' })
  const { current, newPassword } = req.body || {}
  const auth = loadAuth()
  const ok = await bcrypt.compare(current || '', auth.passwordHash)
  if (!ok) return res.status(401).json({ error: 'Current password is incorrect' })
  if (!newPassword || newPassword.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' })
  const hash = await bcrypt.hash(newPassword, 12)
  saveAuth({ passwordHash: hash })
  res.json({ ok: true })
})

// ── Serve the React web app ───────────────────────────────────────────────────
// Redirect root to setup/login if needed, then serve the built dist/

app.get('/', (req, res) => {
  if (!isSetupDone()) return res.redirect('/__setup')
  const token = req.cookies?.vt_session
  if (!token || !verifyToken(token)) return res.redirect('/__login')
  serveApp(res)
})

function serveApp(res) {
  const indexPath = path.join(DIST_DIR, 'index.html')
  if (!fs.existsSync(indexPath)) {
    return res.status(503).send(buildRequiredPage())
  }
  let html = fs.readFileSync(indexPath, 'utf8')
  // Inject TMDB key and server URL so the React app can use them
  // without needing VITE_TMDB_KEY baked into the build
  const inject = `<script>
    window.__VAULTTV_SERVER = true;
    window.__TMDB_KEY = ${JSON.stringify(tmdbKey())};
    window.__COMPANION_ONLINE = true;
    window.__SUPABASE_URL = ${JSON.stringify(config.supabaseUrl || '')};
    window.__SUPABASE_ANON_KEY = ${JSON.stringify(config.supabaseAnonKey || '')};
  </script>`
  html = html.replace('</head>', inject + '\n</head>')
  res.setHeader('Content-Type', 'text/html')
  res.send(html)
}

app.get('/__admin/relay/status', (req, res) => {
  if (!isSetupDone() || !verifyToken(req.cookies?.vt_session)) return res.status(401).json({ error: 'Not authenticated' })
  res.json({ linked: !!config.relayLinked, tunnelUrl: config.tunnelUrl || null })
})

app.post('/__admin/relay/claim', async (req, res) => {
  if (!isSetupDone() || !verifyToken(req.cookies?.vt_session)) return res.status(401).json({ error: 'Not authenticated' })
  const { supabaseToken } = req.body || {}
  if (!supabaseToken) return res.status(400).json({ error: 'supabaseToken required' })
  try {
    // Relay verifies the Supabase token itself and links userId → serverToken
    const relayRes = await fetch(`${RELAY_URL}/api/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${supabaseToken}` },
      body: JSON.stringify({ serverToken: config.serverToken }),
    })
    const data = await relayRes.json()
    if (!relayRes.ok) return res.status(relayRes.status).json(data)
    config.relayLinked = true
    saveConfig()
    registerWithRelay()
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Static assets (JS, CSS, images) — served without auth (needed by login page too)
if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR, { index: false }))
}

// SPA fallback — React Router handles client-side routing
app.get('*', (req, res) => {
  // Skip API-style paths
  if (req.path.startsWith('/api/') || req.path.startsWith('/auth/') || req.path.startsWith('/__')) return res.status(404).json({ error: 'Not found' })
  if (!isSetupDone()) return res.redirect('/__setup')
  const token = req.cookies?.vt_session
  if (!token || !verifyToken(token)) return res.redirect('/__login')
  serveApp(res)
})

// ── Helpers ───────────────────────────────────────────────────────────────────
function loadJson(file, fallback) {
  try { if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) }
  catch (e) { console.warn(`[json] Could not load ${path.basename(file)}:`, e.message) }
  return fallback
}

function saveJson(file, data) {
  try { fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8') }
  catch (e) { console.warn(`[json] Could not save ${path.basename(file)}:`, e.message) }
}

function generateSecret() {
  try { return require('crypto').randomBytes(32).toString('hex') }
  catch { return 'vaulttv-change-this-secret-' + Date.now() }
}

function httpGet(url, reqHeaders = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http
    const req = lib.get(url, { headers: { 'User-Agent': 'VaultTV v1.0', ...reqHeaders } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return httpGet(res.headers.location, reqHeaders).then(resolve).catch(reject)
      }
      const chunks = []
      res.on('data', d => chunks.push(d))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks), headers: res.headers }))
    })
    req.on('error', reject)
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('timeout')) })
  })
}

// ── HTML pages ────────────────────────────────────────────────────────────────
function pageShell(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} — VaultTV</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0a0a0f;color:#fff;min-height:100vh;display:flex;align-items:center;justify-content:center}
  .card{background:#13131a;border:1px solid rgba(255,255,255,.1);border-radius:16px;padding:2.5rem 2rem;width:100%;max-width:400px;margin:1rem}
  h1{font-size:1.4rem;font-weight:800;margin-bottom:.3rem}
  .sub{color:rgba(255,255,255,.45);font-size:.85rem;margin-bottom:1.75rem}
  label{display:block;font-size:.82rem;font-weight:600;color:rgba(255,255,255,.65);margin-bottom:.35rem}
  input{width:100%;padding:.65rem .9rem;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);border-radius:8px;color:#fff;font-size:.92rem;outline:none;margin-bottom:1rem;transition:border-color .2s}
  input:focus{border-color:#7c3aed}
  button{width:100%;padding:.75rem;background:#7c3aed;border:none;border-radius:8px;color:#fff;font-size:.92rem;font-weight:700;cursor:pointer;transition:background .2s}
  button:hover{background:#6d28d9}
  button:disabled{opacity:.5;cursor:default}
  .err{color:#f87171;font-size:.82rem;margin-top:.5rem;display:none}
  .logo{font-size:1.8rem;font-weight:900;letter-spacing:-.03em;margin-bottom:1.5rem;color:#fff}
  .logo span{color:#7c3aed}
</style>
</head>
<body>${body}</body>
</html>`
}

function loginPage() {
  return pageShell('Sign In', `
<div class="card">
  <div class="logo">Vault<span>TV</span></div>
  <h1>Sign in</h1>
  <p class="sub">Enter your server password to continue.</p>
  <form id="f">
    <label>Password</label>
    <input type="password" id="pw" autofocus autocomplete="current-password" placeholder="Your server password">
    <button type="submit" id="btn">Sign in</button>
    <p class="err" id="err">Incorrect password.</p>
  </form>
  <script>
    const f=document.getElementById('f'),btn=document.getElementById('btn'),err=document.getElementById('err')
    f.addEventListener('submit',async e=>{
      e.preventDefault(); btn.disabled=true; btn.textContent='Signing in…'; err.style.display='none'
      const r=await fetch('/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:document.getElementById('pw').value})})
      if(r.ok){window.location='/'}else{err.style.display='block';btn.disabled=false;btn.textContent='Sign in'}
    })
  </script>
</div>`)
}

function setupPage() {
  const supabaseUrl  = config.supabaseUrl  || SUPABASE_URL
  const supabaseAnonKey = config.supabaseAnonKey || SUPABASE_ANON_KEY
  return pageShell('Setup', `
<style>
  .steps{display:flex;gap:.5rem;margin-bottom:2rem;justify-content:center}
  .step-dot{width:8px;height:8px;border-radius:50%;background:rgba(255,255,255,.2);transition:background .3s}
  .step-dot.active{background:#7c3aed;width:24px;border-radius:4px}
  .step-dot.done{background:#34d399}
  .slide{display:none}.slide.active{display:block}
  .google-btn{width:100%;padding:.75rem;background:#fff;border:none;border-radius:8px;color:#1a1a1a;font-size:.92rem;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:.6rem;transition:opacity .2s}
  .google-btn:hover{opacity:.9}
  .google-btn:disabled{opacity:.5;cursor:default}
  .skip{display:block;text-align:center;margin-top:1rem;font-size:.82rem;color:rgba(255,255,255,.35);cursor:pointer;text-decoration:underline;background:none;border:none;width:100%}
  .skip:hover{color:rgba(255,255,255,.6)}
  .success-icon{font-size:2.5rem;text-align:center;margin-bottom:1rem}
</style>
<div class="card">
  <div class="logo">Vault<span>TV</span></div>

  <!-- Step indicators -->
  <div class="steps">
    <div class="step-dot active" id="dot-0"></div>
    <div class="step-dot" id="dot-1"></div>
  </div>

  <!-- Step 1: Password -->
  <div class="slide active" id="slide-0">
    <h1>Welcome to VaultTV</h1>
    <p class="sub">Create an admin password to secure your server.</p>
    <form id="pw-form">
      <label>Admin password</label>
      <input type="password" id="pw" autofocus autocomplete="new-password" placeholder="At least 8 characters">
      <label>Confirm password</label>
      <input type="password" id="pw2" autocomplete="new-password" placeholder="Repeat password">
      <button type="submit" id="pw-btn">Continue →</button>
      <p class="err" id="pw-err">Passwords don't match or too short.</p>
    </form>
  </div>

  <!-- Step 2: Link VaultTV account -->
  <div class="slide" id="slide-1">
    <h1>Link your account</h1>
    <p class="sub" style="margin-bottom:1.5rem">Sign in with the same account you use in the VaultTV app. This lets any of your devices find this server automatically — no manual URL entry.</p>
    <button class="google-btn" id="google-btn" onclick="signInWithGoogle()">
      <svg width="18" height="18" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.18 1.48-4.97 2.31-8.16 2.31-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>
      Sign in with Google
    </button>
    <button class="skip" onclick="skipLink()">Skip for now — I'll do this later in settings</button>
    <p id="link-msg" style="margin-top:.75rem;font-size:.82rem;color:rgba(255,255,255,.35);text-align:center;min-height:1.2em"></p>
  </div>

  <script>
    const SUPABASE_URL = ${JSON.stringify(supabaseUrl)}
    const SUPABASE_KEY = ${JSON.stringify(supabaseAnonKey)}

    function goToStep(n) {
      document.querySelectorAll('.slide').forEach((s,i) => s.classList.toggle('active', i===n))
      document.querySelectorAll('.step-dot').forEach((d,i) => {
        d.classList.toggle('active', i===n)
        d.classList.toggle('done', i<n)
      })
    }

    // ── Step 1: password ──────────────────────────────────────────────────────
    const pwForm = document.getElementById('pw-form')
    const pwBtn  = document.getElementById('pw-btn')
    const pwErr  = document.getElementById('pw-err')
    pwForm.addEventListener('submit', async e => {
      e.preventDefault()
      const pw = document.getElementById('pw').value
      const pw2 = document.getElementById('pw2').value
      if (pw !== pw2 || pw.length < 8) { pwErr.style.display = 'block'; return }
      pwBtn.disabled = true; pwBtn.textContent = 'Setting up…'; pwErr.style.display = 'none'
      const r = await fetch('/auth/setup', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ password: pw }) })
      if (r.ok) {
        goToStep(1)
      } else {
        pwErr.style.display = 'block'; pwBtn.disabled = false; pwBtn.textContent = 'Continue →'
      }
    })

    // ── Step 2: Google link ───────────────────────────────────────────────────
    function signInWithGoogle() {
      if (!SUPABASE_URL) { document.getElementById('link-msg').textContent = 'Supabase not configured — skip for now.'; return }
      const redirectTo = window.location.origin + '/__setup?relay=claim'
      const oauthUrl = SUPABASE_URL + '/auth/v1/authorize?provider=google&redirect_to=' + encodeURIComponent(redirectTo)
      const popup = window.open(oauthUrl, 'vaulttv-auth', 'width=500,height=650,left=200,top=100')
      document.getElementById('google-btn').disabled = true
      document.getElementById('link-msg').textContent = 'Waiting for sign-in…'
      const timer = setInterval(() => { if (popup && popup.closed) { clearInterval(timer); document.getElementById('google-btn').disabled = false; document.getElementById('link-msg').textContent = '' } }, 500)
    }

    function skipLink() { window.location = '/' }

    // ── Handle OAuth return in popup ──────────────────────────────────────────
    const params = new URLSearchParams(window.location.search)
    if (params.get('relay') === 'claim') {
      document.body.innerHTML = '<div style="display:flex;align-items:center;justify-content:center;height:100vh;font-family:-apple-system,sans-serif;background:#0a0a0f;color:#e5e5ea;flex-direction:column;gap:1rem"><div id="msg" style="font-size:1.1rem;font-weight:600">Linking account…</div></div>'
      const msg = document.getElementById('msg')
      const hash = new URLSearchParams(window.location.hash.slice(1))
      const accessToken = hash.get('access_token')
      if (!accessToken) { msg.textContent = '❌ No token — please try again.'; setTimeout(() => window.close(), 3000) }
      else {
        fetch('/__admin/relay/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ supabaseToken: accessToken })
        }).then(async r => {
          if (r.ok) {
            msg.innerHTML = '✓ Account linked! Taking you to VaultTV…'
            msg.style.color = '#34d399'
            if (window.opener && !window.opener.closed) window.opener.postMessage('relay-claimed', window.location.origin)
            setTimeout(() => { if (!window.opener || window.opener.closed) window.location = '/'; else window.close() }, 1500)
          } else {
            const d = await r.json().catch(() => ({}))
            msg.textContent = '❌ ' + (d.error || 'Link failed — try again in settings.')
            setTimeout(() => window.close(), 4000)
          }
        }).catch(e => { msg.textContent = '❌ ' + e.message; setTimeout(() => window.close(), 4000) })
      }
    }

    // Listen for popup completing
    window.addEventListener('message', e => {
      if (e.origin === window.location.origin && e.data === 'relay-claimed') {
        window.location = '/'
      }
    })
  </script>
</div>`)
}

function adminPage() {
  const folders = watchedFolders.map(f => ({
    id: f.id, path: f.folderPath, type: f.type, name: f.name,
    exists: fs.existsSync(f.folderPath),
  }))
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Settings — VaultTV Server</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0a0a0f;color:#e5e5ea;min-height:100vh}
  header{background:#13131a;border-bottom:1px solid rgba(255,255,255,.08);padding:1rem 2rem;display:flex;align-items:center;gap:1rem;position:sticky;top:0;z-index:10}
  .logo{font-size:1.3rem;font-weight:900;color:#fff;text-decoration:none}.logo span{color:#7c3aed}
  header nav{margin-left:auto;display:flex;gap:.75rem}
  header nav a{color:rgba(255,255,255,.5);text-decoration:none;font-size:.85rem;padding:.4rem .8rem;border-radius:6px;transition:all .2s}
  header nav a:hover{background:rgba(255,255,255,.07);color:#fff}
  .container{max-width:860px;margin:0 auto;padding:2rem 1.5rem}
  h2{font-size:1.5rem;font-weight:800;margin-bottom:.3rem}
  .page-sub{color:rgba(255,255,255,.4);font-size:.88rem;margin-bottom:2rem}
  .section{background:#13131a;border:1px solid rgba(255,255,255,.08);border-radius:14px;padding:1.5rem;margin-bottom:1.5rem}
  .section-title{font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.08em;color:#7c3aed;margin-bottom:1.1rem}
  .field{margin-bottom:1rem}
  .field:last-child{margin-bottom:0}
  label{display:block;font-size:.82rem;font-weight:600;color:rgba(255,255,255,.55);margin-bottom:.35rem}
  input[type=text],input[type=password],input[type=number],select{width:100%;padding:.6rem .85rem;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1);border-radius:8px;color:#fff;font-size:.9rem;outline:none;transition:border-color .2s}
  input:focus,select:focus{border-color:#7c3aed}
  select option{background:#1a1a24}
  .row{display:flex;gap:.75rem}
  .row input{flex:1}
  .row select{width:130px;flex:none}
  .btn{display:inline-flex;align-items:center;gap:.4rem;padding:.6rem 1.2rem;border:none;border-radius:8px;font-size:.88rem;font-weight:700;cursor:pointer;transition:all .2s}
  .btn-primary{background:#7c3aed;color:#fff}.btn-primary:hover{background:#6d28d9}
  .btn-danger{background:rgba(239,68,68,.15);color:#f87171;border:1px solid rgba(239,68,68,.25)}.btn-danger:hover{background:rgba(239,68,68,.25)}
  .btn-sm{padding:.4rem .85rem;font-size:.8rem}
  .btn:disabled{opacity:.5;cursor:default}
  .folder-list{display:flex;flex-direction:column;gap:.6rem;margin-bottom:1rem}
  .folder-row{display:flex;align-items:center;gap:.75rem;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07);border-radius:10px;padding:.75rem 1rem}
  .folder-info{flex:1;min-width:0}
  .folder-name{font-weight:700;font-size:.9rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .folder-path{font-size:.75rem;color:rgba(255,255,255,.35);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:.15rem}
  .folder-type{font-size:.7rem;font-weight:700;padding:.2rem .5rem;border-radius:4px;margin-left:.5rem;flex:none}
  .type-movie{background:rgba(124,58,237,.2);color:#a78bfa}
  .type-tv{background:rgba(16,185,129,.15);color:#34d399}
  .badge-missing{font-size:.7rem;padding:.15rem .5rem;border-radius:4px;background:rgba(239,68,68,.15);color:#f87171;margin-left:.5rem;flex:none}
  .toast{position:fixed;bottom:1.5rem;right:1.5rem;background:#1a1a2e;border:1px solid rgba(255,255,255,.12);border-radius:10px;padding:.75rem 1.25rem;font-size:.88rem;font-weight:600;display:none;z-index:100;box-shadow:0 8px 32px rgba(0,0,0,.5)}
  .toast.ok{border-color:#34d399;color:#34d399}
  .toast.err{border-color:#f87171;color:#f87171}
  .divider{height:1px;background:rgba(255,255,255,.07);margin:1rem 0}
  .stat-row{display:flex;gap:1.5rem;flex-wrap:wrap;margin-bottom:1rem}
  .stat{background:rgba(255,255,255,.04);border-radius:10px;padding:.75rem 1rem;flex:1;min-width:120px}
  .stat-val{font-size:1.4rem;font-weight:800;color:#a78bfa}
  .stat-lbl{font-size:.75rem;color:rgba(255,255,255,.4);margin-top:.1rem}
</style>
</head>
<body>
<header>
  <a class="logo" href="/__admin">Vault<span>TV</span> <span style="font-size:.75rem;font-weight:500;color:rgba(255,255,255,.3);margin-left:.25rem">Server Settings</span></a>
  <nav>
    <a href="/">← Back to app</a>
    <a href="#" onclick="logout();return false">Sign out</a>
  </nav>
</header>
<div class="container">
  <h2>Server Settings</h2>
  <p class="page-sub">Manage your VaultTV Server — folders, API keys, and account settings.</p>

  <!-- Status -->
  <div class="section">
    <div class="section-title">Server Status</div>
    <div class="stat-row">
      <div class="stat"><div class="stat-val" id="s-folders">${folders.length}</div><div class="stat-lbl">Media folders</div></div>
      <div class="stat"><div class="stat-val" id="s-uptime">—</div><div class="stat-lbl">Uptime</div></div>
      <div class="stat"><div class="stat-val" style="color:${tmdbKey() ? '#34d399' : '#f87171'}">${tmdbKey() ? '✓' : '✗'}</div><div class="stat-lbl">TMDB ${config.tmdbKey ? 'key' : 'built in'}</div></div>
    </div>
    <div style="margin-top:1rem;display:flex;align-items:center;gap:1rem;flex-wrap:wrap">
      <button class="btn btn-primary" id="rescan-btn" onclick="triggerRescan()" ${tmdbKey() ? '' : 'disabled title="No TMDB key available"'}>Rescan Library</button>
      <span id="rescan-status" style="font-size:.82rem;color:rgba(255,255,255,.5)"></span>
    </div>
  </div>

  <!-- Media Folders -->
  <div class="section">
    <div class="section-title">Media Folders</div>
    <div class="folder-list" id="folder-list">
      ${folders.length ? folders.map(f => folderRowHtml(f)).join('') : '<p style="color:rgba(255,255,255,.3);font-size:.88rem">No folders added yet.</p>'}
    </div>
    <div class="divider"></div>
    <div class="row" style="align-items:flex-end;margin-top:.75rem">
      <div class="field" style="flex:1;margin:0">
        <label>Folder path</label>
        <div style="display:flex;gap:6px"><input type="text" id="new-path" placeholder="D:\\Movies" style="flex:1"><button class="btn" type="button" onclick="browseFolder('new-path')">Browse...</button></div>
      </div>
      <div class="field" style="margin:0">
        <label>Type</label>
        <select id="new-type"><option value="movie">Movies</option><option value="tv">TV Shows</option></select>
      </div>
      <div class="field" style="margin:0">
        <label>Name (optional)</label>
        <input type="text" id="new-name" placeholder="Movies" style="width:140px">
      </div>
      <button class="btn btn-primary" onclick="addFolder()">Add folder</button>
    </div>
  </div>

  <!-- General Settings -->
  <div class="section">
    <div class="section-title">General</div>
    <div class="field">
      <label>Server name</label>
      <input type="text" id="serverName" value="${escHtml(config.serverName || 'VaultTV Server')}" placeholder="VaultTV Server">
    </div>
    <div class="field">
      <label>TMDB API key</label>
      <input type="text" id="tmdbKey" value="${escHtml(config.tmdbKey || '')}" placeholder="Optional — leave blank to use the built-in key">
    </div>
    <div class="field">
      <label>Session length (days)</label>
      <input type="number" id="sessionDays" value="${config.sessionDays || 30}" min="1" max="365" style="width:120px">
    </div>
    <div class="field">
      <label>Remote access URL <span style="font-size:.8rem;color:rgba(255,255,255,.4)">(Cloudflare Tunnel)</span></label>
      <input type="text" id="tunnelUrl" value="${escHtml(config.tunnelUrl || '')}" placeholder="https://your-tunnel.trycloudflare.com">
      <p style="margin:.35rem 0 0;font-size:.8rem;color:rgba(255,255,255,.4)">Paste your Cloudflare Tunnel URL here to access VaultTV from outside your home network.</p>
    </div>
    <div class="field">
      <label>Supabase URL <span style="font-size:.8rem;color:rgba(255,255,255,.4)">(required for remote access)</span></label>
      <input type="text" id="supabaseUrl" value="${escHtml(config.supabaseUrl || '')}" placeholder="https://yourproject.supabase.co">
    </div>
    <div class="field">
      <label>Supabase Anon Key</label>
      <input type="text" id="supabaseAnonKey" value="${escHtml(config.supabaseAnonKey || '')}" placeholder="eyJ...">
    </div>
    <div class="field">
      <label>API Token <span style="font-size:.8rem;color:rgba(255,255,255,.4)">(paste into the desktop app's Settings → Companion Server)</span></label>
      <input type="text" readonly value="${escHtml(config.serverToken || '')}" onclick="this.select()" style="font-family:monospace;font-size:.8rem;opacity:.85">
      <p style="margin:.35rem 0 0;font-size:.8rem;color:rgba(255,255,255,.4)">The desktop app talks to this server cross-origin, so it can't rely on your browser login cookie — paste this token in once and it authenticates every request instead.</p>
    </div>
    <button class="btn btn-primary" onclick="saveSettings()">Save settings</button>
  </div>

  <!-- Remote Access / Relay -->
  <div class="section">
    <div class="section-title">Remote Access — VaultTV Relay</div>
    <p style="font-size:.85rem;color:rgba(255,255,255,.5);margin-bottom:1rem;line-height:1.6">
      Link your VaultTV account so clients can find this server automatically after login — no manual URL entry needed.
    </p>
    <div id="relay-status" style="margin-bottom:1rem;font-size:.85rem;color:rgba(255,255,255,.4)">Checking relay status…</div>
    <div style="display:flex;gap:.75rem;flex-wrap:wrap;align-items:center">
      <button class="btn btn-primary" onclick="linkWithGoogle()">Sign in with Google</button>
      <span style="color:rgba(255,255,255,.25);font-size:.85rem">or</span>
      <div style="display:flex;gap:.5rem;align-items:center">
        <input type="email" id="link-email" placeholder="your@email.com" style="width:220px;margin:0">
        <button class="btn btn-primary" onclick="linkWithMagicLink()">Send Magic Link</button>
      </div>
    </div>
    <p id="magic-link-msg" style="margin:.6rem 0 0;font-size:.82rem;color:rgba(255,255,255,.35)">Sign in with your VaultTV account to link this server.</p>
  </div>

  <!-- Change Password -->
  <div class="section">
    <div class="section-title">Change Password</div>
    <div class="field">
      <label>Current password</label>
      <input type="password" id="cur-pw" placeholder="Current password">
    </div>
    <div class="field">
      <label>New password</label>
      <input type="password" id="new-pw" placeholder="At least 8 characters">
    </div>
    <div class="field">
      <label>Confirm new password</label>
      <input type="password" id="new-pw2" placeholder="Repeat new password">
    </div>
    <button class="btn btn-primary" onclick="changePassword()">Change password</button>
  </div>
</div>

<div class="toast" id="toast"></div>

<script>
  // Uptime
  fetch('/api/health').then(r=>r.json()).then(d=>{
    const s=d.uptime,h=Math.floor(s/3600),m=Math.floor((s%3600)/60)
    document.getElementById('s-uptime').textContent = h>0 ? h+'h '+m+'m' : m+'m'
  }).catch(()=>{})

  // Rescan status polling
  let rescanPoll
  function updateRescanStatus(){
    fetch('/__admin/rescan/status').then(r=>r.json()).then(d=>{
      const el=document.getElementById('rescan-status')
      const btn=document.getElementById('rescan-btn')
      if(d.running){
        el.textContent='⏳ Scanning…'
        btn.disabled=true
        if(!rescanPoll) rescanPoll=setInterval(updateRescanStatus,3000)
      } else {
        clearInterval(rescanPoll); rescanPoll=null
        btn.disabled=false
        if(d.lastResult){
          const sec=Math.round(d.lastResult.durationMs/1000)
          const when=d.lastRun ? new Date(d.lastRun).toLocaleString() : ''
          el.textContent='Last run: '+when+' — '+d.lastResult.total+' files, '+d.lastResult.matched+' matched ('+sec+'s)'
        } else {
          el.textContent=''
        }
      }
    }).catch(()=>{})
  }
  updateRescanStatus()

  // Opens the native folder chooser on the machine running the Media Server and
  // drops the chosen path into the field, so UNC shares and paths with spaces
  // never have to be typed. A browser on another device gets told to type it,
  // because the dialog would open on a screen the user is not looking at.
  async function browseFolder(targetId){
    const btn = event && event.target
    if (btn) { btn.disabled = true; btn.textContent = 'Choose...' }
    try {
      const r = await fetch('/pick-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ title: 'Select a media folder' }),
      })
      const d = await r.json()
      if (!r.ok) { alert(d.error || 'Folder picker unavailable'); return }
      if (d.canceled) return
      const el = document.getElementById(targetId)
      el.value = d.path
      // Pre-fill the name from the folder so the common case needs no typing.
      const nameEl = document.getElementById('new-name')
      if (nameEl && !nameEl.value) nameEl.value = d.name
    } catch (e) {
      alert('Could not open the folder picker: ' + e.message)
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Browse...' }
    }
  }

  async function triggerRescan(){
    const {ok,data}=await api('POST','/__admin/rescan')
    if(ok){ toast(data.message||'Rescan started'); updateRescanStatus() }
    else { toast(data.error||'Failed to start rescan',false) }
  }

  function escHtml(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}

  function toast(msg, ok=true){
    const t=document.getElementById('toast')
    t.textContent=msg; t.className='toast '+(ok?'ok':'err'); t.style.display='block'
    clearTimeout(t._t); t._t=setTimeout(()=>t.style.display='none', 3000)
  }

  async function api(method, url, body){
    const r=await fetch(url,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})
    return {ok:r.ok,data:await r.json()}
  }

  function folderRowHtml(f){
    return '<div class="folder-row" id="fr-'+f.id+'">'
      +'<div class="folder-info">'
      +'<div class="folder-name">'+escHtml(f.name)
      +'<span class="folder-type type-'+f.type+'">'+(f.type==='movie'?'Movies':'TV Shows')+'</span>'
      +(f.exists===false?'<span class="badge-missing">Not found</span>':'')
      +'</div>'
      +'<div class="folder-path">'+escHtml(f.path)+'</div>'
      +'</div>'
      +'<button class="btn btn-danger btn-sm" onclick="removeFolder('+JSON.stringify(f.id)+')">Remove</button>'
      +'</div>'
  }

  async function addFolder(){
    const p=document.getElementById('new-path').value.trim()
    const t=document.getElementById('new-type').value
    const n=document.getElementById('new-name').value.trim()
    if(!p){toast('Enter a folder path',false);return}
    const {ok,data}=await api('POST','/__admin/folders',{folderPath:p,type:t,name:n||undefined})
    if(ok){
      const list=document.getElementById('folder-list')
      if(list.querySelector('p'))list.innerHTML=''
      list.insertAdjacentHTML('beforeend',folderRowHtml({...data.folder,exists:true}))
      document.getElementById('new-path').value=''
      document.getElementById('new-name').value=''
      document.getElementById('s-folders').textContent=list.querySelectorAll('.folder-row').length
      toast('Folder added')
    } else { toast(data.error||'Failed to add folder',false) }
  }

  async function removeFolder(id){
    if(!confirm('Remove this folder from VaultTV Server?'))return
    const {ok,data}=await api('DELETE','/__admin/folders/'+id)
    if(ok){
      document.getElementById('fr-'+id)?.remove()
      const list=document.getElementById('folder-list')
      if(!list.querySelector('.folder-row'))list.innerHTML='<p style="color:rgba(255,255,255,.3);font-size:.88rem">No folders added yet.</p>'
      document.getElementById('s-folders').textContent=list.querySelectorAll('.folder-row').length
      toast('Folder removed')
    } else { toast(data.error||'Failed to remove',false) }
  }

  async function saveSettings(){
    const {ok,data}=await api('POST','/__admin/settings',{
      serverName:document.getElementById('serverName').value.trim(),
      tmdbKey:document.getElementById('tmdbKey').value.trim(),
      sessionDays:parseInt(document.getElementById('sessionDays').value)||30,
      tunnelUrl:document.getElementById('tunnelUrl').value.trim(),
      supabaseUrl:document.getElementById('supabaseUrl').value.trim(),
      supabaseAnonKey:document.getElementById('supabaseAnonKey').value.trim(),
    })
    ok ? toast('Settings saved') : toast(data.error||'Failed to save',false)
  }

  // Check relay registration status on page load
  async function checkRelayStatus() {
    const el = document.getElementById('relay-status')
    if (!el) return
    try {
      const res = await fetch('/__admin/relay/status', { credentials: 'include' })
      const d = await res.json()
      console.log('[relay-status]', res.status, d)
      if (!res.ok) {
        el.textContent = 'Status check failed (' + res.status + '): ' + (d.error || JSON.stringify(d))
      } else if (d.linked && d.tunnelUrl) {
        el.innerHTML = '<span style="color:#34d399">✓ Linked</span> — remote clients will be redirected to <strong>' + d.tunnelUrl + '</strong>'
      } else if (d.linked) {
        el.innerHTML = '<span style="color:#fbbf24">⚠ Linked but no tunnel URL set</span> — add a tunnel URL in General settings above.'
      } else {
        el.innerHTML = '<span style="color:rgba(255,255,255,.35)">Not linked yet — click Link My Account below.</span>'
      }
    } catch (e) { el.textContent = 'Could not reach relay status endpoint: ' + e.message }
  }
  checkRelayStatus()

  function getSupabaseCreds() {
    const url = '${escHtml(config.supabaseUrl || '')}'
    const key = '${escHtml(config.supabaseAnonKey || '')}'
    if (!url || !key) { toast('Add Supabase URL and Anon Key in General settings first', false); return null }
    return { url, key }
  }

  async function linkWithGoogle() {
    const creds = getSupabaseCreds(); if (!creds) return
    const redirectTo = window.location.origin + '/__admin?relay=claim'
    const oauthUrl = creds.url + '/auth/v1/authorize?provider=google&redirect_to=' + encodeURIComponent(redirectTo)
    const popup = window.open(oauthUrl, 'vaulttv-auth', 'width=500,height=650,left=200,top=100')
    if (!popup) toast('Pop-up blocked — allow pop-ups for this page and try again', false)
  }

  async function linkWithMagicLink() {
    const creds = getSupabaseCreds(); if (!creds) return
    const email = document.getElementById('link-email').value.trim()
    if (!email) { toast('Enter your email address first', false); return }
    const redirectTo = window.location.origin + '/__admin?relay=claim'
    const res = await fetch(creds.url + '/auth/v1/magiclink', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: creds.key },
      body: JSON.stringify({ email, options: { emailRedirectTo: redirectTo } }),
    })
    if (res.ok) {
      document.getElementById('magic-link-msg').textContent = '✓ Check your email — click the link to complete linking.'
      document.getElementById('magic-link-msg').style.color = '#34d399'
    } else {
      const d = await res.json().catch(() => ({}))
      toast(d.error_description || d.msg || 'Failed to send magic link', false)
    }
  }

  // On page load: if this is the OAuth return popup, complete the claim and close
  async function handleOAuthReturn() {
    const params = new URLSearchParams(window.location.search)
    if (params.get('relay') !== 'claim') return
    const hash = new URLSearchParams(window.location.hash.slice(1))
    const accessToken = hash.get('access_token')
    // Show a "closing" page immediately — don't render the full admin UI
    document.body.innerHTML = '<div style="display:flex;align-items:center;justify-content:center;height:100vh;font-family:-apple-system,sans-serif;background:#0a0a0f;color:#e5e5ea;flex-direction:column;gap:1rem"><div id="msg" style="font-size:1.1rem;font-weight:600">Linking account…</div></div>'
    const msg = document.getElementById('msg')
    if (!accessToken) { msg.textContent = '❌ No token found — please try again.'; return }
    try {
      const res = await fetch('/__admin/relay/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Cookie': document.cookie },
        credentials: 'include',
        body: JSON.stringify({ supabaseToken: accessToken }),
      })
      const data = await res.json()
      if (res.ok) {
        msg.innerHTML = '✓ Account linked! You can close this window.'
        msg.style.color = '#34d399'
        // Notify the opener so it refreshes relay status
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage('relay-claimed', window.location.origin)
        }
        setTimeout(() => window.close(), 2000)
      } else {
        msg.textContent = '❌ ' + (data.error || 'Failed to link — please try again.')
        msg.style.color = '#f87171'
      }
    } catch (e) {
      msg.textContent = '❌ Error: ' + e.message
      msg.style.color = '#f87171'
    }
  }

  // Listen for the popup completing the claim
  window.addEventListener('message', e => {
    if (e.origin === window.location.origin && e.data === 'relay-claimed') {
      checkRelayStatus()
      toast('Account linked! Remote access is now active.')
    }
  })

  // Poll every 8s as fallback in case postMessage didn't fire
  setInterval(checkRelayStatus, 8000)

  handleOAuthReturn()

  async function changePassword(){
    const cur=document.getElementById('cur-pw').value
    const np=document.getElementById('new-pw').value
    const np2=document.getElementById('new-pw2').value
    if(np!==np2){toast('New passwords don\\'t match',false);return}
    if(np.length<8){toast('Password must be at least 8 characters',false);return}
    const {ok,data}=await api('POST','/__admin/password',{current:cur,newPassword:np})
    if(ok){
      toast('Password changed')
      document.getElementById('cur-pw').value=''
      document.getElementById('new-pw').value=''
      document.getElementById('new-pw2').value=''
    } else { toast(data.error||'Failed',false) }
  }

  async function logout(){
    await fetch('/auth/logout',{method:'POST'})
    window.location='/__login'
  }
</script>
</body>
</html>`

  function folderRowHtml(f) {
    return `<div class="folder-row" id="fr-${f.id}">
      <div class="folder-info">
        <div class="folder-name">${escHtml(f.name)}<span class="folder-type type-${f.type}">${f.type === 'movie' ? 'Movies' : 'TV Shows'}</span>${!f.exists ? '<span class="badge-missing">Not found</span>' : ''}</div>
        <div class="folder-path">${escHtml(f.path)}</div>
      </div>
      <button class="btn btn-danger btn-sm" onclick="removeFolder('${f.id}')">Remove</button>
    </div>`
  }

  function escHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  }
}

function buildRequiredPage() {
  return pageShell('Build Required', `
<div class="card">
  <div class="logo">Vault<span>TV</span></div>
  <h1>Build required</h1>
  <p class="sub">The VaultTV web app hasn't been built yet. Run the following command in the VaultTV project folder, then restart the server.</p>
  <pre style="background:rgba(0,0,0,.4);border-radius:8px;padding:1rem;font-size:.82rem;color:#a78bfa;overflow:auto;margin-top:1rem">npm run build</pre>
</div>`)
}

// ── Server-side TMDB matching ─────────────────────────────────────────────────

function parseFilename(filename) {
  let name = filename.slice(0, filename.lastIndexOf('.')) || filename
  const tvMatch = name.match(/^(.+?)[.\s_-]+[Ss](\d{1,2})[Ee](\d{1,2})/i)
  if (tvMatch) {
    const rawTitle = tvMatch[1].replace(/[._]/g, ' ').trim()
    return { title: cleanTitle(rawTitle), year: null, season: Number(tvMatch[2]), episode: Number(tvMatch[3]), isTV: true }
  }
  const yearParen = name.match(/^(.+?)\s*\((\d{4})\)/)
  if (yearParen) return { title: cleanTitle(yearParen[1]), year: yearParen[2], isTV: false }
  const yearDot = name.match(/^(.+?)[.\s](\d{4})[.\s]/)
  if (yearDot) return { title: cleanTitle(yearDot[1]), year: yearDot[2], isTV: false }
  return { title: cleanTitle(name), year: null, isTV: false }
}

function cleanTitle(raw) {
  return raw.replace(/[._]/g, ' ').replace(/\s+/g, ' ').trim().replace(/\b\w/g, c => c.toUpperCase())
}

function cleanFolderName(name) {
  return name.replace(/\s*\(\d{4}\)\s*$/, '').replace(/\s*\[\d{4}\]\s*$/, '').trim()
}

function parseQuality(filename) {
  const f = filename.toUpperCase()
  let score = 0, resolution = '', source = '', codec = ''
  if (/2160P|4K|UHD/.test(f))       { resolution = '4K';    score += 4000 }
  else if (/1080P/.test(f))          { resolution = '1080p'; score += 1080 }
  else if (/720P/.test(f))           { resolution = '720p';  score += 720  }
  else if (/480P/.test(f))           { resolution = '480p';  score += 480  }
  else                               { resolution = 'SD';    score += 100  }
  if (/BLURAY|BDRIP|BLU-RAY/.test(f))          { source = 'BluRay'; score += 300 }
  else if (/WEB-DL|WEBDL/.test(f))             { source = 'WEB-DL'; score += 220 }
  else if (/AMZN|DSNP|NF|HULU|ATVP|HBO/.test(f)){ source = 'WEB';  score += 200 }
  else if (/WEBRIP/.test(f))                   { source = 'WEBRip'; score += 180 }
  else if (/HDTV/.test(f))                     { source = 'HDTV';   score += 100 }
  else if (/DVDRIP|DVD/.test(f))               { source = 'DVDRip'; score += 50  }
  if (/AV1/.test(f))                           { codec = 'AV1';   score += 20 }
  else if (/X265|H\.265|HEVC/.test(f))         { codec = 'HEVC';  score += 15 }
  else if (/X264|H\.264|AVC/.test(f))          { codec = 'H.264'; score += 5  }
  const label = [resolution, source, codec].filter(Boolean).join(' ') || 'Unknown'
  return { resolution, source, codec, score, label }
}

function titleScore(resultTitle, query) {
  const norm = s => s.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim()
  const a = norm(resultTitle), b = norm(query)
  if (a === b) return 100
  const queryWords = b.split(' ').filter(Boolean)
  const resultWords = new Set(a.split(' ').filter(Boolean))
  const overlap = queryWords.filter(w => resultWords.has(w)).length
  const lenPenalty = Math.abs(a.length - b.length) / Math.max(a.length, b.length)
  return Math.round((overlap / Math.max(queryWords.length, 1) * 0.7 + (1 - lenPenalty) * 0.3) * 99)
}

async function matchTmdb(parsed, tmdbKey, forceType) {
  if (!tmdbKey) return null
  const { title, year, isTV } = parsed
  const type = forceType || (isTV ? 'tv' : 'movie')
  const base = 'https://api.themoviedb.org/3'
  try {
    const params = new URLSearchParams({ api_key: tmdbKey, query: title, language: 'en-US' })
    if (year) params.set('year', year)
    const res = await fetch(`${base}/search/${type}?${params}`)
    if (!res.ok) return null
    const data = await res.json()
    const results = data.results || []
    if (!results.length) {
      const res2 = await fetch(`${base}/search/multi?${new URLSearchParams({ api_key: tmdbKey, query: title })}`)
      if (!res2.ok) return null
      const data2 = await res2.json()
      const r = (data2.results || []).find(r => r.media_type === 'movie' || r.media_type === 'tv')
      return r ? normaliseTmdb(r, r.media_type) : null
    }
    const best = results.reduce((b, r) => {
      const s = titleScore(r.title || r.name || '', title)
      return (!b || s > b._score) ? { ...r, _score: s } : b
    }, null)
    return best ? normaliseTmdb(best, type) : null
  } catch { return null }
}

function normaliseTmdb(r, type) {
  return {
    tmdbId: r.id, title: r.title || r.name || '', media_type: type,
    poster_path: r.poster_path || null,
    year: (r.release_date || r.first_air_date || '').slice(0, 4),
    overview: r.overview || '', vote_average: r.vote_average || 0,
  }
}

// ── Server-side rescan ────────────────────────────────────────────────────────

let rescanRunning = false
let rescanCancelled = false
let rescanLastRun = null
let rescanLastResult = null // { total, matched, durationMs }

async function rescanAllFolders() {
  if (rescanRunning) return
  if (!tmdbKey()) { console.warn('[rescan] No TMDB key available — skipping'); return }
  rescanRunning = true
  rescanCancelled = false
  const startMs = Date.now()
  console.log(`[rescan] Starting full library rescan (${watchedFolders.length} folders)`)

  try {
    const existing = loadJson(LIBRARY_FILE, { sources: [], files: [] })
    const existingByKey = Object.fromEntries(
      (existing.files || []).map(f => [`${f.sourceId}::${f.showFolder || ''}::${f.filename}`, f])
    )

    const allFiles = []
    const nextSources = []

    for (const folder of watchedFolders) {
      if (rescanCancelled) { console.log('[rescan] Cancelled by user'); break }
      if (!fs.existsSync(folder.folderPath)) {
        console.warn(`[rescan] Skipping missing folder: ${folder.folderPath}`)
        nextSources.push({ id: folder.id, name: folder.name, type: folder.type, dirName: folder.name, folderPath: folder.folderPath, fileCount: 0, scannedAt: Date.now() })
        continue
      }

      const raw = scanDir(folder.folderPath)
      console.log(`[rescan] ${folder.id}: ${raw.length} files found`)
      const results = []
      const seen = new Set()

      for (const { name, path: filePath, rootFolder } of raw) {
        const fileKey = `${rootFolder || ''}::${name}`
        if (seen.has(fileKey)) continue
        seen.add(fileKey)

        const cacheKey = `${folder.id}::${rootFolder || ''}::${name}`
        const cached = existingByKey[cacheKey]
        if (cached && cached.matched !== false) {
          results.push({ ...cached, companionPath: filePath })
          continue
        }

        const parsed = parseFilename(name)
        const titleForTmdb = folder.type === 'tv' && rootFolder ? cleanFolderName(rootFolder) : parsed.title
        const match = await matchTmdb({ ...parsed, title: titleForTmdb, isTV: folder.type === 'tv' }, tmdbKey(), folder.type)
        const quality = parseQuality(name)

        results.push({
          id:           `${folder.id}::${fileKey}`,
          filename:     name,
          sourceId:     folder.id,
          sourceType:   folder.type,
          showFolder:   rootFolder || null,
          tmdbId:       match?.tmdbId       || null,
          title:        match?.title        || titleForTmdb || parsed.title,
          media_type:   match?.media_type   || folder.type,
          poster_path:  match?.poster_path  || null,
          year:         match?.year         || parsed.year || '',
          overview:     match?.overview     || '',
          vote_average: match?.vote_average || 0,
          parsedSeason:  parsed.season  || null,
          parsedEpisode: parsed.episode || null,
          matched:      !!match,
          qualityScore: quality.score,
          qualityLabel: quality.label,
          companionPath: filePath,
        })
      }

      allFiles.push(...results)
      nextSources.push({ id: folder.id, name: folder.name, type: folder.type, dirName: folder.name, folderPath: folder.folderPath, fileCount: results.length, scannedAt: Date.now() })
      console.log(`[rescan] ${folder.id}: ${results.length} matched`)
    }

    saveJson(LIBRARY_FILE, { sources: nextSources, files: allFiles })
    broadcast('library-updated', { total: allFiles.length, sources: nextSources.length })

    const matched = allFiles.filter(f => f.matched).length
    const durationMs = Date.now() - startMs
    rescanLastRun = new Date().toISOString()
    rescanLastResult = { total: allFiles.length, matched, durationMs }
    console.log(`[rescan] Done — ${allFiles.length} files, ${matched} matched (${Math.round(durationMs / 1000)}s)`)
  } catch (e) {
    console.error('[rescan] Error:', e.message)
  } finally {
    rescanRunning = false
  }
}

// Trigger rescan endpoint
app.post('/__admin/rescan', (req, res) => {
  if (!isSetupDone() || !verifyToken(req.cookies?.vt_session)) return res.status(401).json({ error: 'Not authenticated' })
  if (rescanRunning) return res.json({ ok: true, message: 'Rescan already in progress' })
  rescanAllFolders()
  res.json({ ok: true, message: 'Rescan started' })
})

// Rescan status
app.get('/__admin/rescan/status', (req, res) => {
  if (!isSetupDone() || !verifyToken(req.cookies?.vt_session)) return res.status(401).json({ error: 'Not authenticated' })
  res.json({ running: rescanRunning, lastRun: rescanLastRun, lastResult: rescanLastResult })
})

// ── Internal endpoints (localhost only, no auth — used by tray icon) ──────────
app.use('/internal', (req, res, next) => {
  const ip = req.socket.remoteAddress || ''
  if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
    return res.status(403).json({ error: 'Localhost only' })
  }
  next()
})

app.post('/internal/reload-config', (req, res) => {
  try {
    const fresh = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    config = { ...config, ...fresh }
    res.json({ ok: true })
    // Re-register with relay if tunnel URL changed
    if (config.tunnelUrl && config.relayLinked) registerWithRelay()
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

app.get('/internal/status', (req, res) => {
  res.json({ running: rescanRunning, lastRun: rescanLastRun, lastResult: rescanLastResult, version: '1.0.0', tunnelUrl: config.tunnelUrl || '' })
})

app.post('/internal/rescan', (req, res) => {
  if (rescanRunning) return res.json({ ok: true, message: 'Already running' })
  rescanAllFolders()
  res.json({ ok: true, message: 'Rescan started' })
})

app.post('/internal/cancel-rescan', (req, res) => {
  if (!rescanRunning) return res.json({ ok: true, message: 'Nothing to cancel' })
  rescanCancelled = true
  res.json({ ok: true, message: 'Cancellation requested' })
})

// ── Startup ───────────────────────────────────────────────────────────────────
for (const folder of watchedFolders) {
  if (fs.existsSync(folder.folderPath)) startWatcher(folder)
  else console.warn(`[watch] Folder not found, skipping: ${folder.folderPath}`)
}

const server = app.listen(PORT, '0.0.0.0', () => {
  const nets  = os.networkInterfaces()
  const lanIp = Object.values(nets).flat().find(n => n.family === 'IPv4' && !n.internal)?.address || 'your-pc-ip'

  console.log('\n🎬 VaultTV Server running')
  console.log(`   Local:   http://localhost:${PORT}`)
  console.log(`   Network: http://${lanIp}:${PORT}`)
  if (!isSetupDone()) {
    console.log('\n   ⚡ First run — open the URL above and set your admin password.\n')
  } else {
    console.log(`   Watching ${watchedFolders.length} folder(s)`)
    console.log(`   TMDB key: ${config.tmdbKey ? 'user supplied ✓' : (tmdbKey() ? 'built in ✓' : 'NOT AVAILABLE')}`)
    console.log()
    if (tmdbKey() && watchedFolders.length) {
      setTimeout(() => rescanAllFolders(), 5000)
      setInterval(() => rescanAllFolders(), 24 * 60 * 60 * 1000)
    }
    // Start tunnel then register with relay
    startTunnel().then(() => registerWithRelay())
  }
})

const RELAY_URL       = 'https://vaulttv-relay.jeremypulis.workers.dev'
// Bundled Supabase credentials — same project used by the VaultTV apps
// ── Bundled API defaults ──────────────────────────────────────────────────────
// Shared keys that make a fresh install work without the user registering their
// own developer accounts, the same way the bundled Supabase credentials below
// let sign in work.
//
// This mattered more than it looks. The server's TMDB matcher returns null
// without a key, so a new install could scan an entire library, match nothing,
// and show no reason for it. The user had to discover on their own that a TMDB
// account was the missing piece.
//
// The file is generated at build time by scripts/make-defaults.cjs from .env,
// and both are gitignored: the value reaches users only inside an installer,
// never through the repository. A build without it simply falls back to asking
// the user for their own key, exactly as before.
const BUNDLED_DEFAULTS = (() => {
  const candidates = [
    process.env.VAULTTV_DEFAULTS,
    path.join(SERVER_DIR, 'defaults.json'),
    process.resourcesPath ? path.join(process.resourcesPath, 'defaults.json') : null,
    process.resourcesPath ? path.join(process.resourcesPath, 'app', 'server', 'defaults.json') : null,
    path.join(CONFIG_DIR, 'defaults.json'),
  ].filter(Boolean)
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'))
    } catch { /* malformed file is the same as no file */ }
  }
  return {}
})()

/**
 * The TMDB key to use.
 *
 * A key the user entered always wins, so anyone who would rather use their own
 * quota can. An environment variable comes next, which is how a self hosted or
 * development run supplies one without a build.
 */
/**
 * IGDB credentials, used server side only to scrape game box art.
 *
 * Bundled for the same reason as the TMDB key: registering a Twitch developer
 * application is a long way to go for cover images, and without credentials the
 * games library simply shows blank tiles with nothing explaining why.
 *
 * A user's own credentials still win. IGDB allows roughly four requests a
 * second per application, shared by everyone using the bundled pair, so anyone
 * scraping a very large collection may prefer their own.
 */
function igdbCreds() {
  const id     = config.igdbClientId     || process.env.VAULTTV_IGDB_CLIENT_ID     || BUNDLED_DEFAULTS.igdbClientId     || ''
  const secret = config.igdbClientSecret || process.env.VAULTTV_IGDB_CLIENT_SECRET || BUNDLED_DEFAULTS.igdbClientSecret || ''
  return { id, secret, ok: !!(id && secret) }
}

/** ComicVine key for comic covers. Optional: Open Library covers most books. */
function comicVineKey() {
  return config.comicVineApiKey || process.env.VAULTTV_COMICVINE_KEY || BUNDLED_DEFAULTS.comicVineApiKey || ''
}

function tmdbKey() {
  return config.tmdbKey || process.env.VAULTTV_TMDB_KEY || BUNDLED_DEFAULTS.tmdbKey || ''
}

const SUPABASE_URL     = 'https://hbxxdachzhmowlcrbacb.supabase.co'
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhieHhkYWNoemhtb3dsY3JiYWNiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODA4NTQwNDYsImV4cCI6MjA5NjQzMDA0Nn0.vs-9QrL_mSAf9UTjshlT-5UT-9wXXc77VQ1kE1jgnTk'

// ── Auto-start cloudflared tunnel ─────────────────────────────────────────────
let tunnelProc = null

async function startTunnel() {
  // If a tunnel URL is already in config and was recently set, skip auto-spawn
  // (user may have set it manually or a previous instance is still running)

  // Find cloudflared binary — check common install locations
  const candidates = [
    // Bundled by electron-builder extraResources
    process.resourcesPath ? path.join(process.resourcesPath, 'cloudflared.exe') : null,
    // Same directory as the server script (dev / manual installs)
    path.join(SERVER_DIR, '..', 'bin', 'cloudflared.exe'),
    path.join(SERVER_DIR, 'cloudflared.exe'),
    'cloudflared',                                    // in PATH
    'C:\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
    path.join(os.homedir(), 'cloudflared', 'cloudflared.exe'),
  ].filter(Boolean)

  let bin = null
  for (const c of candidates) {
    try {
      const { execFileSync } = require('child_process')
      execFileSync(c, ['--version'], { stdio: 'ignore', timeout: 3000 })
      bin = c
      break
    } catch {}
  }

  if (!bin) {
    console.log('   Tunnel: cloudflared not found — using manual tunnel URL from config.json')
    return
  }

  // A named tunnel (`cloudflared tunnel login` + `tunnel create` + `tunnel
  // route dns`, see ~/.cloudflared/config.yml) gives a stable hostname that
  // survives restarts — unlike the ephemeral --url quick-tunnel mode below,
  // whose *.trycloudflare.com URL is randomly regenerated every single spawn.
  // That randomness is what made the Server Admin panel and config.json
  // disagree on the "current" URL across multiple instances/restarts, and
  // made Supabase OAuth redirect allowlisting impossible (can't allowlist a
  // URL that changes every launch). Prefer the named tunnel whenever one's
  // configured; fall back to the quick tunnel for anyone who hasn't set one up.
  const namedConfigPath = path.join(os.homedir(), '.cloudflared', 'config.yml')
  if (fs.existsSync(namedConfigPath)) {
    const yml = fs.readFileSync(namedConfigPath, 'utf8')
    const hostnameMatch = yml.match(/hostname:\s*(\S+)/)
    if (hostnameMatch) {
      const stableUrl = `https://${hostnameMatch[1]}`
      console.log(`   Tunnel: starting named cloudflared tunnel (${bin}) → ${stableUrl}`)
      // --no-autoupdate is a top-level flag, not a `tunnel run` flag — passing
      // it after `run` makes cloudflared reject it and print usage + exit(0),
      // which looked like a silent no-op failure (no error, tunnel just never came up).
      tunnelProc = spawn(bin, ['--no-autoupdate', 'tunnel', 'run'], { stdio: ['ignore', 'pipe', 'pipe'] })
      // Known upfront — no need to scrape stdout for a URL like the quick-tunnel path does.
      if (stableUrl !== config.tunnelUrl) {
        config.tunnelUrl = stableUrl
        saveConfig()
        registerWithRelay()
      }
      tunnelProc.stdout.on('data', d => console.log(`   Tunnel: ${d.toString().trim()}`))
      tunnelProc.stderr.on('data', d => console.log(`   Tunnel: ${d.toString().trim()}`))
      tunnelProc.on('exit', code => {
        console.warn(`   Tunnel: cloudflared exited (code ${code}) — remote access may be unavailable`)
        tunnelProc = null
      })
      return
    }
  }

  console.log(`   Tunnel: starting cloudflared (${bin})…`)
  tunnelProc = spawn(bin, ['tunnel', '--url', `http://localhost:${PORT}`, '--no-autoupdate'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const urlRegex = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/

  function onData(data) {
    const text = data.toString()
    const match = text.match(urlRegex)
    if (match && match[0] !== config.tunnelUrl) {
      config.tunnelUrl = match[0]
      saveConfig()
      console.log(`   Tunnel: ✓  ${config.tunnelUrl}`)
      registerWithRelay()
    }
  }

  tunnelProc.stdout.on('data', onData)
  tunnelProc.stderr.on('data', onData)

  tunnelProc.on('exit', code => {
    console.warn(`   Tunnel: cloudflared exited (code ${code}) — remote access may be unavailable`)
    tunnelProc = null
  })
}

// Guards against stacking a second heartbeat timer, and a second retry chain,
// each time registration is re-attempted (startup, tunnel change, relay claim).
let relayHeartbeat = null
let relayRetry     = null

async function registerWithRelay(attempt = 0) {
  if (!config.tunnelUrl || !config.serverToken) return
  clearTimeout(relayRetry)
  try {
    const res = await fetch(`${RELAY_URL}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.serverToken}` },
      body: JSON.stringify({ tunnelUrl: config.tunnelUrl, version: '1.0.0' }),
    })
    if (res.ok) {
      console.log(`   Relay: registered ✓`)
      clearInterval(relayHeartbeat)
      relayHeartbeat = setInterval(async () => {
        try {
          const hb = await fetch(`${RELAY_URL}/api/heartbeat`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${config.serverToken}` },
          })
          // A 404 means the relay has forgotten this server, which happens if it
          // dropped the record while we were offline. Heartbeats alone will never
          // recover from that, so re-register rather than beat against nothing.
          if (hb.status === 404) {
            console.warn('   Relay: heartbeat rejected, re-registering')
            registerWithRelay()
          }
        } catch { /* transient; the next beat tries again */ }
      }, 60_000)
    } else {
      const body = await res.json().catch(() => ({}))
      scheduleRelayRetry(attempt, body.error || res.status)
    }
  } catch (e) {
    // fetch() reports every transport failure as the same bare "fetch failed".
    // The cause carries the detail that actually identifies the problem, such as
    // ENETUNREACH for a blocked address family or ENOTFOUND for DNS.
    const c = e.cause || {}
    scheduleRelayRetry(attempt, `${e.message} (${c.code || 'no code'}${c.message ? ': ' + c.message : ''})`)
  }
}

/**
 * Retry registration with backoff.
 *
 * Registration used to be attempted once, at startup and on a tunnel change.
 * A single failure, such as the network not being up yet when the service
 * starts, therefore left the server unregistered until someone restarted it,
 * and clients asking the relay where to connect silently found nothing. Backs
 * off 30s, 1m, 2m, 4m, then every 5 minutes.
 */
function scheduleRelayRetry(attempt, reason) {
  const delay = Math.min(30_000 * 2 ** attempt, 300_000)
  console.warn(`   Relay: registration failed — ${reason}; retrying in ${Math.round(delay / 1000)}s`)
  clearTimeout(relayRetry)
  relayRetry = setTimeout(() => registerWithRelay(attempt + 1), delay)
}

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n❌ Port ${PORT} is already in use. Check Task Manager for another node.exe instance.\n`)
  } else {
    console.error('Server error:', err.message)
  }
  process.exit(1)
})

process.on('SIGINT', () => {
  console.log('\n[shutdown] Stopping...')
  Object.keys(watchers).forEach(stopWatcher)
  process.exit(0)
})
