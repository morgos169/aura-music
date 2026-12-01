const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const PORT = 3000;
const lyricsCache = {};

function httpsGetJson(url, headers = {}, redirectCount = 0) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, {
            headers: {
                'User-Agent': 'AuraMusic/1.1 (personal playlist; lyrics display)',
                'Accept': 'application/json, text/javascript, */*;q=0.1',
                ...headers
            }
        }, (res) => {
            const status = res.statusCode || 0;
            if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
                if (redirectCount >= 5) {
                    return reject(new Error('Too many redirects'));
                }
                const next = new URL(res.headers.location, url).toString();
                res.resume();
                return resolve(httpsGetJson(next, headers, redirectCount + 1));
            }

            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                if (status >= 400) {
                    return reject(new Error(`HTTP ${status} for ${url}`));
                }
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    reject(new Error(`Invalid JSON from ${url}: ${e.message}`));
                }
            });
        });
        req.setTimeout(15000, () => {
            req.destroy(new Error(`Timeout fetching ${url}`));
        });
        req.on('error', reject);
    });
}

function stripSyncedLrc(synced) {
    if (!synced) return null;
    return synced.replace(/\[\d{2}:\d{2}\.\d{2,3}\]/g, '').trim() || null;
}

function fetchLrcLibLyrics(title, artist) {
    return new Promise((resolve) => {
        const cleanTitle = title.replace(/[^\w\uac00-\ud7a3\s]/gi, ' ').replace(/\s+/g, ' ').trim();
        const cleanArtist = artist.replace(/[^\w\uac00-\ud7a3\s]/gi, ' ').replace(/\s+/g, ' ').trim();
        if (!cleanTitle) return resolve(null);

        const headers = {
            'User-Agent': 'AuraMusic/1.1 (https://lrclib.net; personal lyrics display)'
        };

        const getUrl =
            `https://lrclib.net/api/get?artist_name=${encodeURIComponent(cleanArtist)}` +
            `&track_name=${encodeURIComponent(cleanTitle)}`;

        httpsGetJson(getUrl, headers)
            .then((data) => {
                const lyrics = data.plainLyrics || stripSyncedLrc(data.syncedLyrics);
                if (lyrics) {
                    resolve({ text: lyrics.trim(), source: 'LRCLIB' });
                    return null;
                }
                return null;
            })
            .catch(() => null)
            .then((hit) => {
                if (hit) {
                    resolve(hit);
                    return;
                }
                const searchUrl = `https://lrclib.net/api/search?q=${encodeURIComponent(`${cleanArtist} ${cleanTitle}`)}`;
                return httpsGetJson(searchUrl, headers)
                    .then((results) => {
                        if (!Array.isArray(results) || results.length === 0) {
                            resolve(null);
                            return;
                        }
                        const match = results.find(r => r.plainLyrics || r.syncedLyrics) || results[0];
                        const lyrics = match.plainLyrics || stripSyncedLrc(match.syncedLyrics);
                        if (lyrics) {
                            resolve({ text: lyrics.trim(), source: 'LRCLIB' });
                        } else {
                            resolve(null);
                        }
                    })
                    .catch(() => resolve(null));
            });
    });
}

function fetchLyricsOvh(title, artist) {
    return new Promise((resolve) => {
        const cleanTitle = title.trim();
        const cleanArtist = artist.trim();
        if (!cleanTitle || !cleanArtist) return resolve(null);

        const url =
            `https://api.lyrics.ovh/v1/${encodeURIComponent(cleanArtist)}/${encodeURIComponent(cleanTitle)}`;

        httpsGetJson(url, {
            'User-Agent': 'AuraMusic/1.1 (personal lyrics display)'
        })
            .then((data) => {
                if (data && data.lyrics) {
                    resolve({ text: String(data.lyrics).trim(), source: 'lyrics.ovh' });
                } else {
                    resolve(null);
                }
            })
            .catch(() => resolve(null));
    });
}

async function resolveLyrics(title, artist) {
    const fromLrc = await fetchLrcLibLyrics(title, artist);
    if (fromLrc) return fromLrc;
    return fetchLyricsOvh(title, artist);
}

const STATIC_ROUTES = {
    '/manifest.json': {
        file: 'manifest.json',
        contentType: 'application/manifest+json; charset=utf-8',
        headers: { 'Cache-Control': 'no-cache' }
    },
    '/service-worker.js': {
        file: 'service-worker.js',
        contentType: 'application/javascript; charset=utf-8',
        headers: { 'Service-Worker-Allowed': '/', 'Cache-Control': 'no-cache' }
    },
    '/icon-192.png': {
        file: 'icon-192.png',
        contentType: 'image/png',
        headers: { 'Cache-Control': 'public, max-age=86400' }
    },
    '/icon-512.png': {
        file: 'icon-512.png',
        contentType: 'image/png',
        headers: { 'Cache-Control': 'public, max-age=86400' }
    }
};

function serveStaticFile(res, fileName, contentType, extraHeaders = {}) {
    const filePath = path.join(__dirname, fileName);
    fs.readFile(filePath, (err, content) => {
        if (err) {
            res.writeHead(404);
            res.end(`Not found: ${fileName}`);
            return;
        }
        res.writeHead(200, { 'Content-Type': contentType, ...extraHeaders });
        res.end(content);
    });
}

const handler = (req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    if (pathname === '/api/lyrics') {
        const title = parsedUrl.searchParams.get('title') || '';
        const artist = parsedUrl.searchParams.get('artist') || '';
        const cacheKey = `${title}::${artist}`.toLowerCase();

        if (lyricsCache[cacheKey]) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ success: true, ...lyricsCache[cacheKey] }));
        }

        resolveLyrics(title, artist)
            .then(result => {
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                if (result) {
                    lyricsCache[cacheKey] = { lyrics: result.text, source: result.source };
                    res.end(JSON.stringify({
                        success: true,
                        lyrics: result.text,
                        source: result.source
                    }));
                } else {
                    res.end(JSON.stringify({
                        success: false,
                        lyrics: null,
                        source: null
                    }));
                }
            })
            .catch(err => {
                console.error(err);
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ success: false, lyrics: null, error: err.message }));
            });
    } else if (STATIC_ROUTES[pathname]) {
        const route = STATIC_ROUTES[pathname];
        serveStaticFile(res, route.file, route.contentType, route.headers);
    } else {
        serveStaticFile(res, 'index.html', 'text/html; charset=utf-8');
    }
};

const server = http.createServer(handler);

if (!process.env.VERCEL) {
    server.listen(PORT, () => {
        const url = `http://localhost:${PORT}`;
        console.log(`서버가 시작되었습니다: ${url}`);
        const startCmd = process.platform === 'win32' ? 'start ""' : 'open';
        exec(`${startCmd} ${url}`);
    });
}

module.exports = handler;
