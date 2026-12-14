const {
    app
} = require('electron');
const path = require('path');
const os = require('os');
const https = require('https');
const {
    execFile
} = require('child_process');
const fs = require('fs').promises;

// Steam item settings
const STEAM_APP_ID = 4318510;
const STEAM_ITEMS_URL = 'https://cdn1.heatlabs.net/steam-items.json';
const STEAM_INVENTORY_CONTEXT_ID = 2;
const STEAM_ID64_BASE = 76561197960265728n;
const MEDAL_TIERS = ['bronze', 'silver', 'gold', 'platinum', 'emerald', 'diamond'];
const MEDAL_CACHE_VERSION = 2;
const SPLASH_MEDAL_WAIT_MS = 1500;

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Small https GET helper (follows redirects). Returns a string, or a Buffer when binary = true.
function httpGet(url, {
    timeout = 8000,
    binary = false,
    redirects = 3
} = {}) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, {
            headers: {
                'User-Agent': 'HEATLabsDesktop',
                'Accept': '*/*'
            }
        }, res => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
                res.resume();
                const next = new URL(res.headers.location, url).toString();
                resolve(httpGet(next, {
                    timeout,
                    binary,
                    redirects: redirects - 1
                }));
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                const err = new Error(`HTTP ${res.statusCode} for ${url}`);
                err.statusCode = res.statusCode;
                reject(err);
                return;
            }
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const buffer = Buffer.concat(chunks);
                resolve(binary ? buffer : buffer.toString('utf8'));
            });
        });
        req.setTimeout(timeout, () => req.destroy(new Error(`Request timed out: ${url}`)));
        req.on('error', reject);
    });
}

function regQuery(key, value) {
    return new Promise(resolve => {
        if (process.platform !== 'win32') return resolve(null);
        execFile('reg', ['query', key, '/v', value], {
            windowsHide: true,
            timeout: 3000
        }, (error, stdout) => {
            if (error) return resolve(null);
            const match = stdout.match(new RegExp(value + '\\s+REG_\\w+\\s+(.+)'));
            resolve(match ? match[1].trim() : null);
        });
    });
}

async function getSteamInstallPath() {
    if (process.platform === 'win32') {
        const regPath = await regQuery('HKCU\\Software\\Valve\\Steam', 'SteamPath');
        if (regPath) return regPath;
        return 'C:\\Program Files (x86)\\Steam';
    }
    if (process.platform === 'darwin') {
        return path.join(os.homedir(), 'Library', 'Application Support', 'Steam');
    }
    return path.join(os.homedir(), '.steam', 'steam');
}

// Returns the SteamID64 of the Steam account that is currently logged in, or null
async function getActiveSteamId64() {
    // 1. The live logged-in account (Windows registry, only set while Steam is running)
    const activeUser = await regQuery('HKCU\\Software\\Valve\\Steam\\ActiveProcess', 'ActiveUser');
    if (activeUser) {
        try {
            const accountId = BigInt(activeUser);
            if (accountId > 0n) return (STEAM_ID64_BASE + accountId).toString();
        } catch (e) {
            // fall through to loginusers.vdf
        }
    }

    // 2. Fall back to the most recently used account in loginusers.vdf
    try {
        const steamPath = await getSteamInstallPath();
        const vdf = await fs.readFile(path.join(steamPath, 'config', 'loginusers.vdf'), 'utf8');
        const blockRegex = /"(\d{17})"\s*\{([^}]*)\}/g;
        let block;
        while ((block = blockRegex.exec(vdf)) !== null) {
            if (/"MostRecent"\s+"1"/i.test(block[2])) return block[1];
        }
    } catch (e) {
        // Steam not installed or file unreadable
    }
    return null;
}

// Reads the player's public Steam Community inventory for the app and returns the item names they own
async function fetchOwnedItemNames(steamId64) {
    const owned = new Set();
    let startAssetId = null;

    for (let page = 0; page < 5; page++) {
        let url = `https://steamcommunity.com/inventory/${steamId64}/${STEAM_APP_ID}/${STEAM_INVENTORY_CONTEXT_ID}?l=english&count=500`;
        if (startAssetId) url += `&start_assetid=${startAssetId}`;

        const data = JSON.parse(await httpGet(url));
        if (!data || !Array.isArray(data.assets)) break; // empty inventory

        const ownedKeys = new Set(data.assets.map(a => `${a.classid}_${a.instanceid}`));
        for (const desc of data.descriptions || []) {
            if (!ownedKeys.has(`${desc.classid}_${desc.instanceid}`)) continue;
            [desc.name, desc.market_name, desc.market_hash_name].forEach(n => {
                if (n) owned.add(String(n).trim().toLowerCase());
            });
        }

        if (data.more_items && data.last_assetid) {
            startAssetId = data.last_assetid;
        } else {
            break;
        }
    }
    return owned;
}

function getImageMime(url) {
    if (/\.webp(\?|$)/i.test(url)) return 'image/webp';
    if (/\.jpe?g(\?|$)/i.test(url)) return 'image/jpeg';
    if (/\.gif(\?|$)/i.test(url)) return 'image/gif';
    return 'image/png';
}

// Downloads the splash image for a medal
async function downloadMedalImage(itemDef) {
    const candidates = [];
    if (itemDef.splash_url) candidates.push(itemDef.splash_url);
    candidates.push(itemDef.icon_url.replace(/\.(png|jpe?g|gif)(\?.*)?$/i, '.webp$2'));
    candidates.push(itemDef.icon_url);

    let lastError = null;
    for (const url of [...new Set(candidates)]) {
        try {
            const buffer = await httpGet(url, {
                binary: true
            });
            if (buffer.length > 0) {
                return {
                    url,
                    buffer,
                    mime: getImageMime(url)
                };
            }
        } catch (error) {
            lastError = error;
            console.warn(`Medal image not available at ${url}: ${error.message}`);
        }
    }
    throw lastError || new Error('No medal image could be downloaded');
}

function getMedalRank(itemDef) {
    if (!itemDef || typeof itemDef.name !== 'string') return 0;
    if (!/medal/i.test(itemDef.name)) return 0;
    if (typeof itemDef.medal_rank === 'number') return itemDef.medal_rank;
    const lower = itemDef.name.toLowerCase();
    const tier = MEDAL_TIERS.findIndex(t => lower.includes(t));
    return tier >= 0 ? tier + 1 : 0;
}

function getMedalCachePath() {
    return path.join(app.getPath('appData'), 'HEATLabsDesktop', 'splash-medal.json');
}

async function readMedalCache() {
    try {
        const cache = JSON.parse(await fs.readFile(getMedalCachePath(), 'utf8'));
        return cache && cache.dataUri ? cache : null;
    } catch (e) {
        return null;
    }
}

async function writeMedalCache(medal) {
    try {
        const cachePath = getMedalCachePath();
        if (!medal) {
            await fs.unlink(cachePath).catch(() => {});
            return;
        }
        await fs.mkdir(path.dirname(cachePath), {
            recursive: true
        });
        await fs.writeFile(cachePath, JSON.stringify(medal));
    } catch (e) {
        console.error('Failed to write medal cache:', e);
    }
}

// Finds the highest medal the player owns and keeps it cached for the splash screen.
class SplashMedalService {
    constructor({
        onUpdate
    } = {}) {
        this.onUpdate = onUpdate;
        this.shownId = null;
        this.splashRequested = false;
        this.waitingForLive = false;
        this.refreshPromise = null;
    }

    // Kick off the live lookup (call as early as possible)
    start() {
        this.refresh().then(result => {
            if (!result.ok || !this.splashRequested || this.waitingForLive) return;
            const newId = result.medal ? result.medal.itemdefid : null;
            if (newId !== this.shownId) {
                this.shownId = newId;
                if (this.onUpdate) this.onUpdate(result.medal);
            }
        });
    }

    // The splash screen asks for its medal. Uses the cache instantly; on the very first run it
    async getForSplash() {
        this.splashRequested = true;
        const cache = await readMedalCache();
        if (cache) {
            this.shownId = cache.itemdefid;
            return cache;
        }
        this.waitingForLive = true;
        const result = await Promise.race([
            this.refresh(),
            delay(SPLASH_MEDAL_WAIT_MS).then(() => null)
        ]);
        this.waitingForLive = false;
        const medal = result && result.ok ? result.medal : null;
        this.shownId = medal ? medal.itemdefid : null;
        return medal;
    }

    // Resolves { ok, medal } and never rejects
    refresh() {
        if (this.refreshPromise) return this.refreshPromise;

        this.refreshPromise = (async () => {
            try {
                const steamId = await getActiveSteamId64();
                if (!steamId) {
                    console.log('Medal lookup: no Steam account found');
                    return {
                        ok: false
                    };
                }

                const [itemsJson, ownedNames] = await Promise.all([
                    httpGet(STEAM_ITEMS_URL),
                    fetchOwnedItemNames(steamId)
                ]);

                const itemDefs = (JSON.parse(itemsJson).items || [])
                    .filter(def => getMedalRank(def) > 0 && def.icon_url)
                    .sort((a, b) => getMedalRank(b) - getMedalRank(a));
                const best = itemDefs.find(def => ownedNames.has(String(def.name).trim().toLowerCase()));

                if (!best) {
                    await writeMedalCache(null);
                    return {
                        ok: true,
                        medal: null
                    };
                }

                // Reuse the cached image if it is still the same medal and icon
                let medal = await readMedalCache();
                const cacheIsCurrent = medal && medal.cacheVersion === MEDAL_CACHE_VERSION &&
                    medal.steamId === steamId && medal.itemdefid === best.itemdefid && medal.iconUrl === best.icon_url;

                if (!cacheIsCurrent) {
                    const image = await downloadMedalImage(best);
                    medal = {
                        cacheVersion: MEDAL_CACHE_VERSION,
                        steamId,
                        itemdefid: best.itemdefid,
                        name: best.name,
                        iconUrl: best.icon_url,
                        imageUrl: image.url,
                        dataUri: `data:${image.mime};base64,${image.buffer.toString('base64')}`
                    };
                    await writeMedalCache(medal);
                }

                console.log(`Medal lookup: highest medal is ${medal.name}`);
                return {
                    ok: true,
                    medal
                };
            } catch (error) {
                console.warn('Medal lookup failed:', error.message);
                return {
                    ok: false
                };
            }
        })();

        return this.refreshPromise;
    }
}

module.exports = SplashMedalService;
