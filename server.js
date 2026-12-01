const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { exec } = require('child_process');

const PORT = 3000;
const iconBufferCache = {};

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (let k = 0; k < 8; k++) {
            c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
        }
    }
    return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const combined = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(combined), 0);
    return Buffer.concat([len, combined, crcBuf]);
}

function pointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
    const v0x = cx - ax, v0y = cy - ay;
    const v1x = bx - ax, v1y = by - ay;
    const v2x = px - ax, v2y = py - ay;
    const dot00 = v0x * v0x + v0y * v0y;
    const dot01 = v0x * v1x + v0y * v1y;
    const dot02 = v0x * v2x + v0y * v2y;
    const dot11 = v1x * v1x + v1y * v1y;
    const dot12 = v1x * v2x + v1y * v2y;
    const inv = 1 / (dot00 * dot11 - dot01 * dot01);
    const u = (dot11 * dot02 - dot01 * dot12) * inv;
    const v = (dot00 * dot12 - dot01 * dot02) * inv;
    return u >= 0 && v >= 0 && u + v <= 1;
}

function getPwaIconPng(size) {
    if (iconBufferCache[size]) return iconBufferCache[size];

    const raw = Buffer.alloc((size * 4 + 1) * size);
    const cx = size / 2;
    const cy = size / 2;
    const circleR = size * 0.36;
    const ax = size * 0.42, ay = size * 0.34;
    const bx = size * 0.42, by = size * 0.66;
    const tx = size * 0.67, ty = size * 0.50;

    for (let y = 0; y < size; y++) {
        const rowStart = y * (size * 4 + 1);
        raw[rowStart] = 0;
        for (let x = 0; x < size; x++) {
            const px = x + 0.5;
            const py = y + 0.5;
            const dist = Math.hypot(px - cx, py - cy);

            let r = 3, g = 3, b = 3;
            if (dist <= circleR + 1) {
                const alpha = dist <= circleR - 0.5 ? 1 : Math.max(0, Math.min(1, circleR + 0.5 - dist));
                const t = Math.max(0, Math.min(1, (px + py) / (2 * size)));
                r = Math.round(r * (1 - alpha) + 255 * alpha);
                g = Math.round(g * (1 - alpha) + Math.round(t * 55) * alpha);
                b = Math.round(b * (1 - alpha) + Math.round(51 * (1 - t)) * alpha);
            }

            let hits = 0;
            for (let sx = 0.25; sx <= 0.75; sx += 0.5) {
                for (let sy = 0.25; sy <= 0.75; sy += 0.5) {
                    if (pointInTriangle(x + sx, y + sy, ax, ay, bx, by, tx, ty)) hits++;
                }
            }
            if (hits > 0) {
                const tAlpha = hits / 4;
                r = Math.round(r * (1 - tAlpha) + 255 * tAlpha);
                g = Math.round(g * (1 - tAlpha) + 255 * tAlpha);
                b = Math.round(b * (1 - tAlpha) + 255 * tAlpha);
            }

            const idx = rowStart + 1 + x * 4;
            raw[idx] = r;
            raw[idx + 1] = g;
            raw[idx + 2] = b;
            raw[idx + 3] = 255;
        }
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;

    const png = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        makePngChunk('IHDR', ihdr),
        makePngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
        makePngChunk('IEND', Buffer.alloc(0))
    ]);
    iconBufferCache[size] = png;
    return png;
}

const lyricsCache = {};
let top100Cache = null;
let top100CacheTime = 0;
let top100CacheSource = '';

const CHART_URLS = [
    'https://rss.marketingtools.apple.com/api/v2/kr/music/most-played/100/songs.json',
    'https://rss.applemarketingtools.com/api/v2/kr/music/most-played/100/songs.json',
    'https://rss.marketingtools.apple.com/api/v2/us/music/most-played/100/songs.json',
    'https://itunes.apple.com/kr/rss/topsongs/limit=100/json',
    'https://itunes.apple.com/us/rss/topsongs/limit=100/json'
];

function httpsGetJson(url, headers = {}, redirectCount = 0) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, {
            headers: {
                'User-Agent': 'AuraMusic/1.1 (personal playlist; chart display)',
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

function mapAppleMarketingResults(results, sourceLabel) {
    return (results || []).map((item, index) => {
        let albumArt = item.artworkUrl100 || '';
        if (albumArt) {
            albumArt = albumArt.replace(/100x100bb/, '300x300bb');
        }
        return {
            rank: index + 1,
            id: String(item.id || `apple-${index + 1}`),
            title: item.name || '',
            artist: item.artistName || '',
            albumArt: albumArt || 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
            source: sourceLabel
        };
    }).filter(t => t.title && t.artist);
}

function mapItunesRssEntries(entries, sourceLabel) {
    return (entries || []).map((item, index) => {
        const images = item['im:image'] || [];
        const bestImg = images.length ? images[images.length - 1].label : '';
        const albumArt = bestImg
            ? String(bestImg).replace(/\d+x\d+bb/, '300x300bb')
            : 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
        const id =
            item.id?.attributes?.['im:id'] ||
            item['im:id']?.label ||
            `itunes-${index + 1}`;
        return {
            rank: index + 1,
            id: String(id),
            title: item['im:name']?.label || '',
            artist: item['im:artist']?.label || '',
            albumArt,
            source: sourceLabel
        };
    }).filter(t => t.title && t.artist);
}

function parseChartPayload(payload, url) {
    if (payload?.feed?.results?.length) {
        return {
            tracks: mapAppleMarketingResults(payload.feed.results, 'apple-marketing-tools'),
            source: url
        };
    }
    if (payload?.feed?.entry?.length) {
        const entries = Array.isArray(payload.feed.entry)
            ? payload.feed.entry
            : [payload.feed.entry];
        return {
            tracks: mapItunesRssEntries(entries, 'itunes-rss'),
            source: url
        };
    }
    return { tracks: [], source: url };
}

async function fetchOfficialChart(force = false) {
    const now = Date.now();
    if (!force && top100Cache && (now - top100CacheTime < 10 * 60 * 1000)) {
        return { tracks: top100Cache, source: top100CacheSource, cached: true };
    }

    let lastError = null;
    for (const url of CHART_URLS) {
        try {
            const payload = await httpsGetJson(url);
            const parsed = parseChartPayload(payload, url);
            if (parsed.tracks.length > 0) {
                top100Cache = parsed.tracks;
                top100CacheTime = now;
                top100CacheSource = parsed.source;
                return { tracks: parsed.tracks, source: parsed.source, cached: false };
            }
            lastError = new Error(`Empty chart from ${url}`);
        } catch (err) {
            lastError = err;
            console.error('Chart fetch failed:', url, err.message);
        }
    }

    throw lastError || new Error('All chart sources failed');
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

const handler = (req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    if (pathname === '/api/top100') {
        const force = parsedUrl.searchParams.get('refresh') === '1';
        fetchOfficialChart(force)
            .then(({ tracks, source, cached }) => {
                res.writeHead(200, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'no-store'
                });
                res.end(JSON.stringify({
                    success: true,
                    source,
                    cached: !!cached,
                    tracks
                }));
            })
            .catch(err => {
                console.error(err);
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ success: false, error: err.message }));
            });
    } else if (pathname === '/api/lyrics') {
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
    } else if (pathname === '/manifest.json') {
        const filePath = path.join(__dirname, 'manifest.json');
        fs.readFile(filePath, (err, content) => {
            if (err) {
                res.writeHead(404);
                res.end('Not found: manifest.json');
            } else {
                res.writeHead(200, {
                    'Content-Type': 'application/manifest+json; charset=utf-8',
                    'Cache-Control': 'no-cache'
                });
                res.end(content);
            }
        });
    } else if (pathname === '/service-worker.js') {
        const filePath = path.join(__dirname, 'service-worker.js');
        fs.readFile(filePath, (err, content) => {
            if (err) {
                res.writeHead(404);
                res.end('Not found: service-worker.js');
            } else {
                res.writeHead(200, {
                    'Content-Type': 'application/javascript; charset=utf-8',
                    'Service-Worker-Allowed': '/',
                    'Cache-Control': 'no-cache'
                });
                res.end(content);
            }
        });
    } else if (pathname === '/icon-192.png' || pathname === '/icon-512.png') {
        const size = pathname === '/icon-512.png' ? 512 : 192;
        const png = getPwaIconPng(size);
        res.writeHead(200, {
            'Content-Type': 'image/png',
            'Cache-Control': 'public, max-age=86400'
        });
        res.end(png);
    } else {
        const filePath = path.join(__dirname, 'index.html');
        fs.readFile(filePath, (err, content) => {
            if (err) {
                res.writeHead(404);
                res.end('파일을 찾을 수 없습니다: index.html');
            } else {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(content);
            }
        });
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
