import '@std/dotenv/load';
import * as kvBlobTool from "@kitsonk/kv-toolbox/blob";

/*******************************************************************************/
/*                                                                             */
/*   * Proxy/cache implementation with both KV and in-memory storage modes *   */
/*                                                                             */
/*   This proxy-api supports two "storage-modes" for caching responses:        */
/*   1) KV-mode. Deno KV is the "primary" cache, but also using memory as a    */
/*      shorter-living "first level" cache. For historical reasons, this is    */
/*      the default mode.                                                      */
/*   2) In-memory mode. Caching is only done in memory.                        */
/*   3) TODO: Implement support for Valkey/Redis caching.                      */
/*                                                                             */
/*   The service can be used with 3 different "userscopes":                    */
/*   1) As a "personal" proxy-API serving only one specific last.fm username.  */
/*   2) As a "multiuser" proxy-API supporting a defined list of usernames.     */
/*   3) As an "open" proxy-API supporting any usernames.                       */
/*                                                                             */
/*   Since Deno KV has a max record size of 64K per value, library             */
/*   @kitsonk/kv-toolbox/blob is used to to spread large audioscrobbler        */
/*   responses over multiple records when using KV for caching.                */
/*                                                                             */
/*******************************************************************************/

const proxyStart = Temporal.Now.instant();
const MaxMemCache = 2000; // 2000 items in cache => 500 users with max playlist length (200 scrobbles) => approx. 50MB memory used?
const fallbackUser = 'rockland'; // If no user is specified, use this as fallback last.fm username
const keyNamespace = 'lfmw'; // "Namespace" used for KV cache keys (and for future Valkey/Redis ditto?)
const apikey = Deno.env.get('audioscrobbler_apikey'); // The default used API-key
/* A Map for special users with their own API keys: */
const specialUsers = (Deno.env.get('audioscrobbler_special_users')?.toLowerCase()?.split(/\s*;\s*/) ?? []).reduce((map, user) => {
    const split = user.split('/');
    if (split.length === 2) {
        const username = split[0].trim();
        const apiKey = split[1].trim();
        if (username.length && apiKey.length) {
            return map.set(username, apiKey)
        }
    }
    console.error(`Problem parsing username/apikey for special user: "${split}"`);
    return map;
}, new Map<string, string>());
const userScope = Deno.env.get('audioscrobbler_user') || fallbackUser; // Single user mode with "user", or Multi-user mode with either "user1;user2;user3" or just "*" for 'open mode' supporting all users
const tracks = Deno.env.get('audioscrobbler_trackslimit');
const cachetype = Deno.env.get('proxy_use')?.toLocaleLowerCase() === 'mem' ? 'in-memory' : 'KV'; // TODO: Add Valkey/Redis support too?
// Allow CORS for given hostname(s) and their subdomains. Multiple hostnames separated by semicolon:
const corsAllowHostnames = Deno.env.get('audioscrobbler_cors_allow_hostnames')?.toLowerCase()?.split(/\s*;\s*/) ?? [];
const msOneDay = 86400000;
const msOneHour = 3600000;
const expireCachedValues = 10 * msOneDay; // Don't keep cached values in KV forever

let fetchSuccessCount = 0;
let fetchErrorCount = 0;
// TODO: Also a returned-cached-content count? (readFromCache)
let hibernate = false; // In case of error 26 or 29, enter Hibernate mode TODO: But this should ideally be related to the used API-key (with specialUsers there can be multiple keys in use)

/**
 * Map containing waiting times for each last.fm method.
 */
const waitNext = new Map([
    // Seconds until the next call to a last.fm method is allowed.
    // Avoid too fast retries when errors. Errors might be caused by overloaded last.fm servers.
    // But well, I might actually be overthinking this a bit :-) ...
    ['user.getinfo', {
        ok: 3600,
        failedWithFallback: 1800,
        failedWithoutFallback: 60
    }],
    ['user.getrecenttracks', {
        ok: 30,
        failedWithFallback: 120,
        failedWithoutFallback: 60
    }]
]);

const MemCache = new Map<string, {time: number; value: string}>([
    // Map for "first-level" in-memory cache
]);
const textDecoder = new TextDecoder();
const lastSegmentOfKeysWithBigValues = ['getrecenttracks-OkResponse']; // Keys with big values. To store values in KV, use @kitsonk/kv-toolbox/blob for these.
const Caching = function(kvCache?: Deno.Kv, keysHandlesBig: string[] = [], expireIn = expireCachedValues) {
    function keyHandlesBig(key: string) : boolean {
        const lastKeySegment = key.split('.').at(-1);
        return keysHandlesBig.includes(lastKeySegment);
    }
    async function get(key: string): Promise<string | undefined> {
        // Memory:
        let strVal = MemCache.get<{time: number, value: string}>(key)?.value ?? undefined;
        // if (strVal !== undefined) console.log(` $$$ ${key} was SUCCESSFULLY READ from the 1ST LEVEL in-memory cache!`);
        // KV:
        if (strVal === undefined && kvCache) {
            if (keyHandlesBig(key)) {
                const val = await kvBlobTool.get(kvCache, [keyNamespace, key]);
                strVal = val.value ? textDecoder.decode(val.value) : undefined;
            } else {
                const val = await kvCache.get<string>([keyNamespace, key]);
                strVal = val.value ?? undefined;
            }
            if (strVal !== undefined) { // Update 1st level (in-memory) cache with value read from KV
                MemCache.set(key, {time: Date.now(), value: strVal});
                // console.log(` $$$ ${key} was UPDATED in 1st level in-memory cache with data from 2nd level KV-cache`);
            }
        }
        return strVal;
    }
    async function set(key: string, value: string, firstLevelOnly = false) {
        MemCache.set(key, {time: Date.now(), value: value});
        if (kvCache && !firstLevelOnly) {
            if (keyHandlesBig(key)) {
                await kvBlobTool.set(kvCache, [keyNamespace, key], kvBlobTool.toBlob(value), {expireIn: expireIn});
            } else {
                await kvCache.set([keyNamespace, key], value, {expireIn: expireIn});
            }
            // console.log(` $$$ ${key} was UPDATED with new data in 1st and 2nd level cache`);
        } else {
            // console.log(` $$$ ${key} was UPDATED with new data ONLY in 1st level in-memory cache`);
        }
    }
    return { // The Caching methods:
        get: get,
        set: set
    }
}

// A daily "cron" deleting oldest in-memory cache entries (for long running processes)
Deno.cron('Daily in-memory cache cleanup', '53 1 * * *', () => { // Daily UTC 01:53
    const before = MemCache.size;
    for (let [key, val] of MemCache)
        if (Date.now() - val.time > 2 * msOneDay) { // TODO: 5 days?
            MemCache.delete(key)
            // console.log(`In-memory cache item with key "${key}" was deleted.`)
        }
    console.log(` *** ${nowStamp()} - 🧹 The daily in-memory cache cleanup ran. ${before - MemCache.size} items was deleted. Now ${MemCache.size} items in cache...`);
});

export async function serve(
    searchParams: URLSearchParams,
    reqHeaders: Headers,
    info: Deno.ServeHandlerInfo
): Promise<{ body: string; options: object }> {

    // KV or "in-memory" cache:
    using kvCache = cachetype === 'KV' ? await Deno.openKv(Deno.env.get('proxy_kv_path')?.trim()) : undefined;
    const cache = Caching(kvCache, lastSegmentOfKeysWithBigValues);

    const origin = reqHeaders.get('Origin');
    const xForwardedFor = reqHeaders.get('X-Forwarded-For')?.substring(0,255).trim(); // TODO: verify that it is ip-adresses?
    const xForwardedForNote = xForwardedFor ? ` (${xForwardedFor}) ` : ' ';
    const respHeaders = new Headers({ 'Content-Type': 'application/json' });
    if (origin && allowedForCors(origin)) {
        if (corsAllowHostnames.includes('*')) {
            respHeaders.set('Access-Control-Allow-Origin', '*');
        } else {
            respHeaders.set('Access-Control-Allow-Origin', origin);
            respHeaders.set('Vary', 'Origin');
        }
    }

    if (!apikey) {
        return apiKeyMissing(respHeaders);
    }
    // Ignore all incoming parameters but 'method' (and eventually 'user'). Using fixed values for the rest...
    const method = (searchParams.get('method') ?? '').trim().toLowerCase();
    if (method === 'proxy.inspect') {
        return await proxyInspect(respHeaders);
    }
    if (!['user.getrecenttracks', 'user.getinfo'].includes(method)) {
        return methodError(method, respHeaders);
    }
    let user = validatedUsername(searchParams.get('user') ?? '') || validatedUsername(userScope) || fallbackUser;
    if (!user || !(userScope === '*' || userScope.split(/\s*;\s*/).includes(user))) {
        console.log('method', method);
        console.log('userScope', userScope);
        console.log('user', user);
        return userMissing(respHeaders); // user missing or invalid
    }

    // Memory-cache size-check and cleanup...
    if (MemCache.size > MaxMemCache) {
        console.log(`Memory cache is very big with ${MemCache.size} entries. Clearing old entries in the in-memory cache...`);
        for (let [key, val] of MemCache)
            if (Date.now() - val.time > msOneHour) {
                MemCache.delete(key)
            }
        console.log(`After clearing old entries, the memory cache has ${MemCache.size} entries.`);
        if (MemCache.size > MaxMemCache / 2) {
            console.log('Clearing ALL entries in the in-memory cache. It seems pressure is high now...');
            MemCache.clear();
        }
    }

    if (method === 'user.getinfo') {
        // log for getinfo only, because few requests pr visitor (often only one)
        const logData = {
            method: method,
            date: new Date().toISOString(),
            userAgent: reqHeaders.get('User-Agent') ?? '',
            origin: origin ?? '',
            referer: reqHeaders.get('Referer') ?? '',
            ...remoteAddr(info)
        };
        console.log(`[${fetchSuccessCount}/${fetchErrorCount}]${xForwardedForNote}proxy: \n`, logData);
    }
    const nextTimeString = await cache.get(`${cacheKeyBase(user, method)}-NextTime`);
    const nextTime = Number.parseInt(nextTimeString || '0', 10);
    if (Date.now() <= nextTime) {
        console.log(` *** ${nowStamp()} - Too early for '${method}' (Next time: ${dateInYyyyMmDdHhMmSs(new Date(nextTime))}). Will use cached data instead...`);
        return await fallback(method, respHeaders);
    }
    const fUrl = new URL('https://ws.audioscrobbler.com/2.0');
    fUrl.searchParams.append('method', method);
    fUrl.searchParams.append('user', user);
    fUrl.searchParams.append('api_key', specialUsers.get(user) || apikey);
    fUrl.searchParams.append('format', 'json');
    let result;
    let json;

    if (method === 'user.getrecenttracks') {
        if (tracks) {
            fUrl.searchParams.append('limit', tracks);
        }
        fUrl.searchParams.append('extended', '1');
    }

    await cache.set(`${cacheKeyBase(user, method)}-NextTime`, String(waitUntil(method).ok), { firstLevelOnly: true } ); // To reduce risk of multiple concurrent similar fetches {Using "js destructuring" trick for named function argument}

    try {
        // console.log(`fetching ${fUrl.href} ...`);
        result = await fetch(fUrl.href, {
            headers: {
                'User-Agent': 'Proxy-api (https://github.com/StigNygaard/lastfm-widgets)'
            }
        });
    } catch (e) {
        console.error(`[${fetchSuccessCount}/${++fetchErrorCount}] await fetch() error ${result?.status} - ${result?.statusText} `, e);
        return await fallback(method, respHeaders);
    }
    try {
        json = await result.json(); // Check if result.headers.get('Content-Type')?.includes('application/json') ?
    } catch (e) {
        console.error(`Proxy [${fetchSuccessCount}/${++fetchErrorCount}] await result.json() error `, e);
        try {
            const text = await result.text();
            console.error(`Proxy received unexpected response which had Content-Type header:\n`, result.headers.get('Content-Type'));
            console.error(`Proxy received unexpected response which parsed as text is:\n`, text);
        } catch (_err) { /* ignore */ }
        return await fallback(method, respHeaders);
    }
    if (!result.ok && json.error) {
        console.error(`Proxy [${fetchSuccessCount}/${++fetchErrorCount}] [${fUrl.href}] ${result.status} - ${result.statusText} `, json);
        if ([26, 29].includes(json.error)) {
            hibernate = true;
            console.warn(`⛔ Going into *Hibernate* mode because proxy received: ${json.error} - ${json.message} !`);
        } else {
            console.warn(`Proxy received error: ${json.error} - ${json.message}`);
        }
        return await fail(method, respHeaders);
    }
    if (result.ok && !json.error) {
        if (hibernate) {
            hibernate = false;
            console.log('🟢 Proxy leaving *Hibernate* mode - seems to work again');
        }
        fetchSuccessCount++;
        return await success(method, result.status, result.statusText, json, respHeaders);
    } else {
        console.error(`Proxy [${fetchSuccessCount}/${++fetchErrorCount}] Last.fm fetch FAILED: ${result?.status} - ${result?.statusText}`);
        return await fail(method, respHeaders);
    }


    async function success(method: string, _status: string | number, _statusText: string, jsonObj: Record<string, unknown>, headers: Headers): Promise<{
        body: string,
        options: object
    }> {
        if (method==='user.getrecenttracks')
            slimRecentTracksData(jsonObj) // Slim user.getrecenttracks data to reduce cache size used
        else if (method==='user.getinfo') {
            slimInfoData(jsonObj); // Slim user.getinfo data to reduce cache size used
        }
        const json = JSON.stringify(jsonObj);
        const cachedText = await cache.get(`${cacheKeyBase(user, method)}-OkResponse`);
        // Update cache only if the new value differs from currently cached value (avoid unnecessary writes to KV)
        if (json.length && json !== cachedText) {
            console.log(` --- ${nowStamp()} - Cached value for ${cacheKeyBase(user, method)}-OkResponse has length=${cachedText?.length} (new length: ${json.length}).`);
            if (method == 'user.getinfo') {
                console.log(` +++ ${nowStamp()} - UPDATE CACHE for ${cacheKeyBase(user, method)}-OkResponse: \n`, json);
            } else {
                console.log(` +++ ${nowStamp()} - UPDATE CACHE for ${cacheKeyBase(user, method)}-OkResponse (length=${json.length}).`);
            }
            await cache.set(`${cacheKeyBase(user, method)}-OkResponse`, json);
        } else {
            // console.log(` *** SKIP updating cached json - there's no change in data for '${method}-OkResponse'`);
        }
        // TODO make/set one cache-structure with both OkTime & NextTime?...
        // await cache.set(`${method}-OkTime`, Date.now().toString());
        await cache.set(`${cacheKeyBase(user, method)}-NextTime`, String(waitUntil(method).ok));
        return {
            body: json,
            options: {
                status: 200,
                statusText: 'OK',
                headers: headers
            }
        };
    }

    async function fail(method: string, headers: Headers): Promise<{ body: string, options: object }> {
        const okResponse = await cache.get(`${cacheKeyBase(user, method)}-OkResponse`);
        console.log(` *** ${nowStamp()} - Failing - Fallback value from cache has length ${okResponse?.length}...`);
        await cache.set(`${cacheKeyBase(user, method)}-FailTime`, Date.now().toString());
        if (okResponse) {
            await cache.set(`${cacheKeyBase(user, method)}-NextTime`, String(waitUntil(method).failedWithFallback));
        } else {
            await cache.set(`${cacheKeyBase(user, method)}-NextTime`, String(waitUntil(method).failedWithoutFallback));
        }
        return await fallback(method, headers, okResponse);
    }

    async function fallback(method: string, headers: Headers, okResponse?: string): Promise<{ body: string, options: object }> {
        okResponse ||= await cache.get(`${cacheKeyBase(user, method)}-OkResponse`);
        if (okResponse) {
            console.log(` *** ${nowStamp()} - Returning cached/fallback ${method}-OkResponse value of length ${okResponse.length} from cache.`);
            return {
                body: okResponse,
                options: {
                    status: 200,
                    statusText: 'OK - Using previously cached response',
                    headers: headers
                }
            };
        } else {
            console.warn(` *** ${nowStamp()} - Fallback cache NOT ready for method ${method}-OkResponse`);
            return {
                body: JSON.stringify({error: 16, message: 'Not ready. Try again later'}),
                options: {
                    status: 425,
                    statusText: 'Not ready. Successful response not available in proxy cache',
                    headers: headers
                }
            };
        }
    }

    function waitUntil(method: string) {
        const now = Date.now();
        const data = waitNext.get(method);
        if (hibernate || !data) {
            if (!data) console.error(`ERROR! Unknown method "${method}"`);
            return {
                ok: 3600000 + now,
                failedWithFallback: 3600000 + now,
                failedWithoutFallback: 3600000 + now
            };
        }
        return {
            ok: data.ok * 1000 + now,
            failedWithFallback: data.failedWithFallback * 1000 + now,
            failedWithoutFallback: data.failedWithoutFallback * 1000 + now
        };
    }

    function listMemCache(itemCount) {
        // PS: I could make an always "iterate-sorted" map: https://tsmx.net/javascript-map-sorted-for-loop/ ?
        const all = MemCache.entries().toArray().sort((a, b) => a[0].localeCompare(b[0]));
        const logItems = itemCount < 0 ? all.slice(itemCount) : all.slice(0,itemCount);
        logItems.forEach( // The *last* itemCount items
            ([key, val]) => {
                console.log(`Key: ${key}, Time: ${dateInYyyyMmDdHhMmSs(new Date(val.time))}, Size: ${val.value?.length}`);
            }
        );
        // But maybe iterate all and also look for oldest item in the cache?
    }

    async function proxyInspect(headers: Headers) {
        console.log('** PROXY INSPECT **');
        console.log(' * In-memory cache - last 20 *');
        listMemCache(-20); // Don't do this if very big MemCache?
        console.log(`=> In-memory cache size: ${MemCache.size} items`);

        const inspected = {
            denoVersion: `${Deno.version.deno} (${navigator.userAgent.toLowerCase()})`,
            proxyStart: proxyStart,
            uptime: proxyStart.until(Temporal.Now.instant()).round({smallestUnit: "seconds", largestUnit: "days"}).toLocaleString(),
            cacheType: cachetype,
            userScope: userScope,
            fetchSuccessCount: fetchSuccessCount,
            fetchErrorCount: fetchErrorCount,
            memoryCacheItems: MemCache.size
        }

        if (kvCache) {
            console.log(' * KV cache - first 20 *');
            const cacheItems = kvCache.list({prefix: [keyNamespace]});
            let itemCount = 0;
            for await (const cacheItem of cacheItems) {
                itemCount++;
                if (itemCount <= 20) {
                    console.log(`Cache Item: key = ${cacheItem.key}, value length = `, cacheItem.value?.length);
                }
                // If it takes too long to count then escape loop? Clear cache?
            }
            console.log(`=> KV cache size: ${itemCount} items.`);
            inspected.kvCacheItems = itemCount;
        }

        return {
            body: JSON.stringify(inspected),
            options: {
                status: 200,
                statusText: 'OK',
                headers: headers
            }
        };
    }

} // serve

function keep(obj?: Record<string, unknown>, ...keepProps: string[]){
    if (obj) Object.keys(obj).forEach(key => {
        if (!keepProps.includes(key)) delete obj[key]
    });
}

function slimInfoData(obj: Record<string, unknown>) {
    const user = obj.user;
    if (user) {
        // @ts-expect-error: I hate Typescript
        keep(user, 'url', 'name', 'realname', 'image', 'registered', 'type');
        // @ts-expect-error: I hate Typescript
        const image = user.image;
        if (image) { // Keep only "large" and "extralarge" data in user.image[] array
            for (let i = image.length - 1; i >= 0; i--) {
                if (!['large', 'extralarge'].includes(image[i].size)) {
                    image.splice(i, 1);
                }
            }
        }
    }
}

function slimRecentTracksData(obj: Record<string, unknown>) {
    // @ts-expect-error: I hate Typescript
    const tracks = obj.recenttracks?.track;
    if (tracks) {
        for (const track of tracks) {
            keep(track.artist, 'url', 'name');
            if (track.image) { // Keep only "medium" and "large" data in track.image[] array
                for (let i = track.image.length - 1; i >= 0; i--) {
                    if (!['medium', 'large'].includes(track.image[i].size)) {
                        track.image.splice(i, 1);
                    }
                }
            }
            keep(track.album, '#text');
            keep(track, 'artist', 'date', 'name', 'image', 'album', 'url', '@attr', 'loved');
        }
    }
}

function remoteAddr(info: Deno.ServeHandlerInfo): object {
    if ('hostname' in info.remoteAddr) {
        return {
            remoteIp: info.remoteAddr.hostname,
            remotePort: info.remoteAddr.port
        };
    }
    return {};
}

function allowedForCors(origin: string) {
    if (corsAllowHostnames.includes('*')) return true;
    let originHostname = null;
    try {
        originHostname = new URL(origin).hostname.toLowerCase();
        // Unfortunately, it is(/WAS?) too early to use URL.parse() instead, to avoid try/catch ( https://caniuse.com/mdn-api_url_parse_static )
    } catch (_e) {
        return false;
    }
    for (const corsAllowedHostname of corsAllowHostnames) {
        if (
            corsAllowedHostname.length &&
            (originHostname === corsAllowedHostname || originHostname?.endsWith(`.${corsAllowedHostname}`))
        ) {
            return true;
        }
    }
    return false;
}

function apiKeyMissing(headers: Headers) {
    console.error('API key not defined');
    return {
        body: JSON.stringify({error: 8, message: 'API key not defined'}),
        options: {
            status: 404,
            statusText: 'API key not defined in proxy',
            headers: headers
        }
    };
}

function userMissing(headers: Headers) {
    console.error('User is not defined or user is not in proxy\'s allowed user-scope');
    return {
        body: JSON.stringify({error: 6, message: 'User is not defined or user is not in proxy\'s allowed user-scope'}),
        options: {
            status: 400,
            statusText: 'User not defined or invalid',
            headers: headers
        }
    };
}

function methodError(method: string, headers: Headers) {
    console.error(`Method '${method}' missing or not supported`);
    if (method.trim() === '') {
        return {
            body: JSON.stringify({error: 6, message: 'Method not specified'}),
            options: {
                status: 400,
                statusText: 'Method not specified',
                headers: headers
            }
        };
    } else {
        const msg = `Specified method '${method}' not available in proxy`;
        return {
            body: JSON.stringify({error: 3, message: msg}),
            options: {
                status: 404,
                statusText: 'Specified method not available in proxy',
                headers: headers
            }
        };
    }
}

function padTwoDigits(num: number) {
    return num.toString().padStart(2, "0");
}

function dateInYyyyMmDdHhMmSs(date: Date, dateDivider: string = "-") {
    // The function takes a Date object as a parameter and formats the date as YYYY-MM-DD hh:mm:ss.
    return (
        [
            date.getFullYear(),
            padTwoDigits(date.getMonth() + 1),
            padTwoDigits(date.getDate()),
        ].join(dateDivider) +
        " " +
        [
            padTwoDigits(date.getHours()),
            padTwoDigits(date.getMinutes()),
            padTwoDigits(date.getSeconds()),
        ].join(":")
    );
}

function nowStamp() {
    return dateInYyyyMmDdHhMmSs(new Date());
}

/**
 * Validates a username.
 * Returns the lowercased validated username or undefined if not valid formatted.
 * Does not check if the username actually exists on Last.fm.
 */
function validatedUsername(username: string): string | undefined {
    const validUsername = new RegExp(/^[a-z][a-z0-9_-]{1,14}$/);
    username = username.trim().toLowerCase();
    if (validUsername.exec(username)) {
        return username;
    }
}

/**
 * The "base-part" of cache key-names, containing the user and the method.
 * @param user
 * @param method
 */
function cacheKeyBase(user: string, method: string): string {
    return `${user}.${method}`;
}
