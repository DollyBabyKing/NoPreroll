// ==UserScript==
// @name         NoPreroll - Twitch Pre-Roll Ad Blocker
// @namespace    https://github.com/DollyBabyKing/NoPreroll
// @version      1.0.0
// @description  Supprime les publicités pré-roll à l'ouverture d'un live Twitch tout en préservant par défaut les pubs mid-roll qui soutiennent les streamers. Compatible avec TwitchNoSub.
// @author       DollyBabyKing
// @match        https://*.twitch.tv/*
// @run-at       document-start
// @inject-into  page
// @grant        none
// @homepageURL  https://github.com/DollyBabyKing/NoPreroll
// @downloadURL  https://raw.githubusercontent.com/DollyBabyKing/NoPreroll/main/userscript/nopreroll.user.js
// @updateURL    https://raw.githubusercontent.com/DollyBabyKing/NoPreroll/main/userscript/nopreroll.user.js
// ==/UserScript==

/*
 * Astuce de configuration rapide dans la console sur twitch.tv :
 *   window.NoPrerollSetConfig({ blockMidroll: true })   // Bloquer aussi les mid-rolls
 *   window.NoPrerollSetConfig({ blockMidroll: false })  // Défaut : bloquer uniquement les pré-rolls
 *   window.NoPrerollSetConfig({ enabled: false })       // Désactiver temporairement
 */

/**
 * NoPreroll - Web Worker HLS Interceptor (Amazon IVS Worker patch)
 *
 * Inspiré de l'injection Worker de TwitchNoSub / TwitchAdSolutions :
 * Surcharge self.fetch à l'intérieur du Web Worker vidéo de Twitch afin de
 * détecter et contourner les publicités pré-roll dès l'ouverture d'un live,
 * tout en laissant passer par défaut les publicités mid-roll (qui rémunèrent
 * le streamer) et sans interférer avec les VODs (100% compatible TwitchNoSub).
 */
(function () {
    'use strict';

    function noPrerollWorkerBootstrap(initialConfig, initialGqlMeta) {
        const AD_SIGNIFIER = 'stitched';
        const BACKUP_PLAYER_TYPES = ['embed', 'popout', 'autoplay'];
        const FALLBACK_PLAYER_TYPE = 'embed';

        // Micro-segment fMP4 valide (vidéo noire + audio silencieux) servi si un segment pub résiduel est demandé
        const BLANK_MP4_DATA_URI =
            'data:video/mp4;base64,AAAAKGZ0eXBtcDQyAAAAAWlzb21tcDQyZGFzaGF2YzFpc282aGxzZgAABEltb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAYagAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAABqHRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAURtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAALuAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAADvbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAACzc3RibAAAAGdzdHNkAAAAAAAAAAEAAABXbXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAALuAAAAAAAAzZXNkcwAAAAADgICAIgABAASAgIAUQBUAAAAAAAAAAAAAAAWAgIACEZAGgICAAQIAAAAQc3R0cwAAAAAAAAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAeV0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAoAAAAFoAAAAAAGBbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAA9CQAAAAABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABLG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAOxzdGJsAAAAoHN0c2QAAAAAAAAAAQAAAJBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAoABaABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAOmF2Y0MBTUAe/+EAI2dNQB6WUoFAX/LgLUBAQFAAAD6AAA6mDgAAHoQAA9CW7y4KAQAEaOuPIAAAABBzdHRzAAAAAAAAAAAAAAAQc3RzYwAAAAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAAAAAQc3RjbwAAAAAAAAAAAAAASG12ZXgAAAAgdHJleAAAAAAAAAABAAAAAQAAAC4AAAAAAoAAAAAAACB0cmV4AAAAAAAAAAIAAAABAACCNQAAAAACQAAA';

        const config = Object.assign(
            {
                enabled: true,
                blockMidroll: false,
                forcePopoutToken: true,
                showBanner: true
            },
            initialConfig || {}
        );

        const gqlMeta = Object.assign(
            {
                clientId: 'kimne78kx3ncx6brgo4mv6wki5h1ko',
                deviceId: null,
                clientVersion: null,
                clientSession: null,
                clientIntegrity: null,
                authorization: undefined
            },
            initialGqlMeta || {}
        );

        const streamInfos = new Map();
        const streamInfosByUrl = new Map();
        const adSegmentCache = new Map();
        const pendingFetchRequests = new Map();
        let hasTriggeredPlayerReload = false;

        self.addEventListener('message', function (e) {
            const msg = e && e.data;
            if (!msg || typeof msg.key !== 'string') return;

            if (msg.key === 'NoPreroll:UpdateConfig' && msg.value) {
                Object.assign(config, msg.value);
            } else if (msg.key === 'NoPreroll:UpdateGqlMeta' && msg.value) {
                Object.assign(gqlMeta, msg.value);
            } else if (msg.key === 'NoPreroll:TriggeredPlayerReload') {
                hasTriggeredPlayerReload = true;
            } else if (msg.key === 'NoPreroll:FetchResponse' && msg.value) {
                const resData = msg.value;
                const pending = pendingFetchRequests.get(resData.id);
                if (!pending) return;
                pendingFetchRequests.delete(resData.id);

                if (resData.error) {
                    pending.reject(new Error(resData.error));
                } else {
                    pending.resolve(
                        new Response(resData.body, {
                            status: resData.status,
                            statusText: resData.statusText,
                            headers: resData.headers || {}
                        })
                    );
                }
            }
        });

        function parseAttributes(str) {
            const attrLine = str.includes(':') ? str.substring(str.indexOf(':') + 1) : str;
            const entries = attrLine
                .split(/(?:^|,)((?:[^=]*)=(?:"[^"]*"|[^,]*))/)
                .filter(Boolean)
                .map(function (part) {
                    const idx = part.indexOf('=');
                    if (idx === -1) return null;
                    const key = part.substring(0, idx).trim();
                    const rawVal = part.substring(idx + 1).trim();
                    const num = Number(rawVal);
                    if (!Number.isNaN(num) && rawVal !== '') {
                        return [key, num];
                    }
                    if (rawVal.startsWith('"') && rawVal.endsWith('"')) {
                        try {
                            return [key, JSON.parse(rawVal)];
                        } catch (_) {
                            return [key, rawVal.slice(1, -1)];
                        }
                    }
                    return [key, rawVal];
                })
                .filter(Boolean);
            return Object.fromEntries(entries);
        }

        function getServerTimeFromM3u8(encodingsM3u8, isV2) {
            if (isV2) {
                const matches = encodingsM3u8.match(/#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE="([^"]+)"/);
                return matches && matches.length > 1 ? matches[1] : null;
            }
            const matches = encodingsM3u8.match(/SERVER-TIME="([0-9.]+)"/);
            return matches && matches.length > 1 ? matches[1] : null;
        }

        function replaceServerTimeInM3u8(encodingsM3u8, newServerTime, isV2) {
            if (!newServerTime) return encodingsM3u8;
            if (isV2) {
                return encodingsM3u8.replace(
                    /(#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE=")[^"]+(")/,
                    '$1' + newServerTime + '$2'
                );
            }
            return encodingsM3u8.replace(/SERVER-TIME="[0-9.]+"/, 'SERVER-TIME="' + newServerTime + '"');
        }

        function getStreamUrlForResolution(encodingsM3u8, resolutionInfo) {
            const lines = encodingsM3u8.replaceAll('\r', '').split('\n');
            const targetParts = (resolutionInfo && resolutionInfo.Resolution ? resolutionInfo.Resolution : '1920x1080')
                .split('x')
                .map(Number);
            const targetPixels = (targetParts[0] || 1920) * (targetParts[1] || 1080);

            let matchedResolutionUrl = null;
            let matchedFrameRate = false;
            let closestResolutionUrl = null;
            let closestDiff = Infinity;
            let firstVariantUrl = null;

            for (let i = 0; i < lines.length - 1; i++) {
                const nextLine = lines[i + 1].trim();
                if (lines[i].startsWith('#EXT-X-STREAM-INF') && nextLine.includes('.m3u8')) {
                    if (!firstVariantUrl) firstVariantUrl = nextLine;
                    const attrs = parseAttributes(lines[i]);
                    const res = attrs['RESOLUTION'];
                    const fps = attrs['FRAME-RATE'];

                    if (res && resolutionInfo && resolutionInfo.Resolution) {
                        if (
                            res === resolutionInfo.Resolution &&
                            (!matchedResolutionUrl || (!matchedFrameRate && fps === resolutionInfo.FrameRate))
                        ) {
                            matchedResolutionUrl = nextLine;
                            matchedFrameRate = fps === resolutionInfo.FrameRate;
                            if (matchedFrameRate) return matchedResolutionUrl;
                        }
                        const parts = String(res).split('x').map(Number);
                        const diff = Math.abs((parts[0] || 0) * (parts[1] || 0) - targetPixels);
                        if (diff < closestDiff) {
                            closestDiff = diff;
                            closestResolutionUrl = nextLine;
                        }
                    }
                }
            }

            return matchedResolutionUrl || closestResolutionUrl || firstVariantUrl;
        }

        function ensureDeviceId() {
            if (!gqlMeta.deviceId) {
                const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
                let id = '';
                for (let i = 0; i < 32; i++) {
                    id += chars.charAt(Math.floor(Math.random() * chars.length));
                }
                gqlMeta.deviceId = id;
            }
            return gqlMeta.deviceId;
        }

        function gqlRequest(body) {
            const headers = {
                'Client-ID': gqlMeta.clientId || 'kimne78kx3ncx6brgo4mv6wki5h1ko',
                'X-Device-Id': ensureDeviceId()
            };
            if (gqlMeta.authorization) headers['Authorization'] = gqlMeta.authorization;
            if (gqlMeta.clientIntegrity) headers['Client-Integrity'] = gqlMeta.clientIntegrity;
            if (gqlMeta.clientVersion) headers['Client-Version'] = gqlMeta.clientVersion;
            if (gqlMeta.clientSession) headers['Client-Session-Id'] = gqlMeta.clientSession;

            return new Promise(function (resolve, reject) {
                const requestId = Math.random().toString(36).substring(2, 15);
                const timer = setTimeout(function () {
                    if (pendingFetchRequests.has(requestId)) {
                        pendingFetchRequests.delete(requestId);
                        reject(new Error('GQL FetchRequest timeout'));
                    }
                }, 6000);

                pendingFetchRequests.set(requestId, {
                    resolve: function (res) {
                        clearTimeout(timer);
                        resolve(res);
                    },
                    reject: function (err) {
                        clearTimeout(timer);
                        reject(err);
                    }
                });

                self.postMessage({
                    key: 'NoPreroll:FetchRequest',
                    value: {
                        id: requestId,
                        url: 'https://gql.twitch.tv/gql',
                        options: {
                            method: 'POST',
                            body: JSON.stringify(body),
                            headers: headers
                        }
                    }
                });
            });
        }

        function getAccessToken(channelName, playerType) {
            return gqlRequest({
                operationName: 'PlaybackAccessToken',
                variables: {
                    isLive: true,
                    login: channelName,
                    isVod: false,
                    vodID: '',
                    playerType: playerType,
                    platform: playerType === 'autoplay' ? 'android' : 'web'
                },
                extensions: {
                    persistedQuery: {
                        version: 1,
                        sha256Hash: 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9'
                    }
                }
            });
        }

        /**
         * Distingue une publicité pré-roll (au lancement du stream, reversée à Twitch)
         * d'une publicité mid-roll (pendant le live, reversée au streamer).
         */
        function detectMidroll(textStr, streamInfo) {
            if (/"PREROLL"/i.test(textStr) || /ROLL-TYPE="PREROLL"/i.test(textStr)) {
                return false;
            }
            if (/"MIDROLL"/i.test(textStr) || /ROLL-TYPE="MIDROLL"/i.test(textStr)) {
                return true;
            }
            // Fallback si Twitch omet l'attribut ROLL-TYPE : au-delà de 45s de flux live propre, c'est un mid-roll
            if (streamInfo.FirstCleanLiveAt && Date.now() - streamInfo.FirstCleanLiveAt > 45000) {
                return true;
            }
            return false;
        }

        function stripAdSegments(textStr, stripAllSegments, streamInfo) {
            let hasStripped = false;
            const lines = textStr.replaceAll('\r', '').split('\n');
            const safeUrl = 'https://twitch.tv';

            for (let i = 0; i < lines.length; i++) {
                lines[i] = lines[i]
                    .replaceAll(/(X-TV-TWITCH-AD-URL=")(?:[^"]*)(")/g, '$1' + safeUrl + '$2')
                    .replaceAll(/(X-TV-TWITCH-AD-CLICK-TRACKING-URL=")(?:[^"]*)(")/g, '$1' + safeUrl + '$2');

                const line = lines[i];
                if (i < lines.length - 1 && line.startsWith('#EXTINF') && (!line.includes(',live') || stripAllSegments)) {
                    const segmentUrl = lines[i + 1].trim();
                    if (segmentUrl && !adSegmentCache.has(segmentUrl)) {
                        streamInfo.NumStrippedSegments++;
                    }
                    if (segmentUrl) {
                        adSegmentCache.set(segmentUrl, Date.now());
                    }
                    hasStripped = true;
                }
                if (line.includes(AD_SIGNIFIER)) {
                    hasStripped = true;
                }
            }

            if (hasStripped) {
                for (let i = 0; i < lines.length; i++) {
                    if (lines[i].startsWith('#EXT-X-TWITCH-PREFETCH:')) {
                        lines[i] = '';
                    }
                }
            } else {
                streamInfo.NumStrippedSegments = 0;
            }

            streamInfo.IsStrippingSegments = hasStripped;

            const cutoff = Date.now() - 120000;
            adSegmentCache.forEach(function (ts, key) {
                if (ts < cutoff) adSegmentCache.delete(key);
            });

            return lines.join('\n');
        }

        async function processLiveM3U8(cleanUrl, textStr, prevFetch) {
            const streamInfo = streamInfosByUrl.get(cleanUrl);
            if (!streamInfo) return textStr;

            if (hasTriggeredPlayerReload) {
                hasTriggeredPlayerReload = false;
                streamInfo.LastPlayerReload = Date.now();
            }

            const haveAdTags = textStr.includes(AD_SIGNIFIER);

            if (!haveAdTags) {
                if (!streamInfo.FirstCleanLiveAt) {
                    streamInfo.FirstCleanLiveAt = Date.now();
                }
                streamInfo.LoggedMidrollPass = false;

                if (streamInfo.IsBlockingAd) {
                    console.log('[NoPreroll] Fin du pré-roll, retour au flux principal (' + streamInfo.ChannelName + ')');
                    streamInfo.IsBlockingAd = false;
                    streamInfo.IsStrippingSegments = false;
                    streamInfo.NumStrippedSegments = 0;
                    streamInfo.ActiveBackupPlayerType = null;

                    self.postMessage({
                        key: 'NoPreroll:Banner',
                        active: false
                    });

                    if (streamInfo.IsUsingModifiedM3U8) {
                        streamInfo.IsUsingModifiedM3U8 = false;
                        streamInfo.LastPlayerReload = Date.now();
                        self.postMessage({ key: 'NoPreroll:ReloadPlayer' });
                    } else {
                        self.postMessage({ key: 'NoPreroll:PauseResumePlayer' });
                    }
                }
                return textStr;
            }

            // Des marqueurs publicitaires sont présents dans la playlist
            const isMidroll = detectMidroll(textStr, streamInfo);
            streamInfo.IsMidroll = isMidroll;

            const shouldBlock = config.enabled && (!isMidroll || config.blockMidroll);

            if (!shouldBlock) {
                if (streamInfo.IsBlockingAd) {
                    streamInfo.IsBlockingAd = false;
                    streamInfo.ActiveBackupPlayerType = null;
                    self.postMessage({ key: 'NoPreroll:Banner', active: false });
                }
                if (isMidroll && !streamInfo.LoggedMidrollPass) {
                    streamInfo.LoggedMidrollPass = true;
                    console.log(
                        '[NoPreroll] Publicité mid-roll détectée sur ' +
                            streamInfo.ChannelName +
                            ' — conservée pour soutenir le streamer.'
                    );
                }
                return textStr;
            }

            // Blocage actif (pré-roll, ou mid-roll si l'option utilisateur est cochée)
            if (!streamInfo.IsBlockingAd) {
                streamInfo.IsBlockingAd = true;
                console.log(
                    '[NoPreroll] Contournement de la pub ' +
                        (isMidroll ? 'mid-roll' : 'pré-roll') +
                        ' sur ' +
                        streamInfo.ChannelName
                );
                self.postMessage({
                    key: 'NoPreroll:AdBlocked',
                    kind: isMidroll ? 'midroll' : 'preroll',
                    channel: streamInfo.ChannelName
                });
                self.postMessage({
                    key: 'NoPreroll:Banner',
                    active: config.showBanner !== false,
                    isMidroll: isMidroll,
                    playerType: null
                });
            }

            // Pour les pré-rolls, consommer un segment en arrière-plan aide Twitch à clôturer le slot pré-roll plus vite
            if (!isMidroll) {
                const lines = textStr.replaceAll('\r', '').split('\n');
                for (let i = 0; i < lines.length - 1; i++) {
                    if (lines[i].startsWith('#EXTINF') && !lines[i].includes(',live')) {
                        const adSegUrl = lines[i + 1].trim();
                        if (adSegUrl && !streamInfo.RequestedAds.has(adSegUrl)) {
                            streamInfo.RequestedAds.add(adSegUrl);
                            prevFetch(adSegUrl)
                                .then(function (r) {
                                    return r.blob();
                                })
                                .catch(function () {});
                            break;
                        }
                    }
                }
            }

            const currentResolution = streamInfo.Urls.get(cleanUrl);
            if (!currentResolution) {
                return stripAdSegments(textStr, false, streamInfo);
            }

            const codecs = currentResolution.Codecs || '';
            const isHevc = codecs.startsWith('hev') || codecs.startsWith('hvc');
            if (isHevc && streamInfo.ModifiedM3U8 && !streamInfo.IsUsingModifiedM3U8) {
                streamInfo.IsUsingModifiedM3U8 = true;
                streamInfo.LastPlayerReload = Date.now();
                self.postMessage({ key: 'NoPreroll:ReloadPlayer' });
            }

            let backupPlayerType = null;
            let backupM3u8 = null;
            let fallbackM3u8 = null;
            const isMinimalMode = streamInfo.LastPlayerReload > Date.now() - 1500;
            const startIndex = isMinimalMode ? 2 : 0; // En plein reload, privilégie autoplay pour une réponse rapide

            for (let idx = startIndex; !backupM3u8 && idx < BACKUP_PLAYER_TYPES.length; idx++) {
                const playerType = BACKUP_PLAYER_TYPES[idx];

                for (let attempt = 0; attempt < 2; attempt++) {
                    let isFresh = false;
                    let encodingsM3u8 = streamInfo.BackupEncodingsCache.get(playerType);

                    if (!encodingsM3u8) {
                        isFresh = true;
                        try {
                            const tokenRes = await getAccessToken(streamInfo.ChannelName, playerType);
                            if (tokenRes && tokenRes.status === 200) {
                                const tokenJson = await tokenRes.json();
                                const tokenObj = tokenJson && tokenJson.data && tokenJson.data.streamPlaybackAccessToken;
                                if (tokenObj) {
                                    const usherUrl = new URL(
                                        'https://usher.ttvnw.net/api/' +
                                            (streamInfo.IsV2 ? 'v2/' : '') +
                                            'channel/hls/' +
                                            streamInfo.ChannelName +
                                            '.m3u8' +
                                            streamInfo.UsherParams
                                    );
                                    usherUrl.searchParams.set('sig', tokenObj.signature);
                                    usherUrl.searchParams.set('token', tokenObj.value);
                                    usherUrl.searchParams.delete('parent_domains');

                                    const encRes = await prevFetch(usherUrl.href);
                                    if (encRes.status === 200) {
                                        encodingsM3u8 = await encRes.text();
                                        streamInfo.BackupEncodingsCache.set(playerType, encodingsM3u8);
                                    }
                                }
                            }
                        } catch (_) {}
                    }

                    if (encodingsM3u8) {
                        try {
                            const variantUrl = getStreamUrlForResolution(encodingsM3u8, currentResolution);
                            if (variantUrl) {
                                const mediaRes = await prevFetch(variantUrl);
                                if (mediaRes.status === 200) {
                                    const mediaText = await mediaRes.text();
                                    if (mediaText) {
                                        if (playerType === FALLBACK_PLAYER_TYPE) {
                                            fallbackM3u8 = mediaText;
                                        }
                                        if (
                                            !mediaText.includes(AD_SIGNIFIER) ||
                                            (!fallbackM3u8 && idx >= BACKUP_PLAYER_TYPES.length - 1)
                                        ) {
                                            backupPlayerType = playerType;
                                            backupM3u8 = mediaText;
                                            break;
                                        }
                                        if (isMinimalMode) {
                                            backupPlayerType = playerType;
                                            backupM3u8 = mediaText;
                                            break;
                                        }
                                    }
                                }
                            }
                        } catch (_) {}
                    }

                    streamInfo.BackupEncodingsCache.delete(playerType);
                    if (isFresh) break;
                }
            }

            if (!backupM3u8 && fallbackM3u8) {
                backupPlayerType = FALLBACK_PLAYER_TYPE;
                backupM3u8 = fallbackM3u8;
            }

            if (backupM3u8) {
                textStr = backupM3u8;
                if (streamInfo.ActiveBackupPlayerType !== backupPlayerType) {
                    streamInfo.ActiveBackupPlayerType = backupPlayerType;
                    console.log(
                        '[NoPreroll] Flux de secours actif (' +
                            backupPlayerType +
                            ') pendant le ' +
                            (isMidroll ? 'mid-roll' : 'pré-roll')
                    );
                }
            }

            const stripHevc = isHevc && Boolean(streamInfo.ModifiedM3U8);
            textStr = stripAdSegments(textStr, stripHevc, streamInfo);

            self.postMessage({
                key: 'NoPreroll:Banner',
                active: config.showBanner !== false,
                isMidroll: isMidroll,
                playerType: backupPlayerType,
                isStripping: streamInfo.IsStrippingSegments
            });

            return textStr;
        }

        const prevFetch = self.fetch.bind(self);

        self.fetch = async function (input, options) {
            const rawUrl = input instanceof Request ? input.url : String(input);
            const cleanUrl = rawUrl.trim();

            // 1. Segment vidéo publicitaire précédemment neutralisé -> renvoie un micro-segment MP4 vide
            if (config.enabled && adSegmentCache.has(cleanUrl)) {
                return prevFetch(BLANK_MP4_DATA_URI);
            }

            // 2. Playlist média live connue (.m3u8 d'une qualité d'un stream en direct)
            if (streamInfosByUrl.has(cleanUrl)) {
                const response = await prevFetch(input, options);
                if (response.status === 200) {
                    const body = await response.text();
                    const patched = await processLiveM3U8(cleanUrl, body, prevFetch);
                    return new Response(patched, {
                        status: 200,
                        statusText: response.statusText,
                        headers: response.headers
                    });
                }
                return response;
            }

            // 3. Master playlist live Usher (/api/channel/hls/<channel>.m3u8 ou /api/v2/channel/hls/<channel>.m3u8)
            if (cleanUrl.includes('/channel/hls/') && !cleanUrl.includes('picture-by-picture')) {
                const isV2 = cleanUrl.includes('/api/v2/');
                let parsedUrl;
                try {
                    parsedUrl = new URL(cleanUrl);
                } catch (_) {
                    return prevFetch(input, options);
                }

                const match = parsedUrl.pathname.match(/([^/]+)(?=\.\w+$)/);
                const channelName = match ? match[1].toLowerCase() : null;
                if (!channelName) {
                    return prevFetch(input, options);
                }

                if (config.enabled && config.forcePopoutToken) {
                    parsedUrl.searchParams.delete('parent_domains');
                }

                const fetchTarget =
                    input instanceof Request ? new Request(parsedUrl.toString(), input) : parsedUrl.toString();
                const response = await prevFetch(fetchTarget, options);

                if (response.status !== 200) {
                    return response;
                }

                const encodingsM3u8 = await response.text();
                const serverTime = getServerTimeFromM3u8(encodingsM3u8, isV2);
                let streamInfo = streamInfos.get(channelName);

                // Vérifie si le cache existant pointe vers un stream redémarré
                if (streamInfo && streamInfo.EncodingsM3U8) {
                    const firstUrlMatch = streamInfo.EncodingsM3U8.match(/^https:.*\.m3u8$/m);
                    if (firstUrlMatch) {
                        try {
                            const probe = await prevFetch(firstUrlMatch[0].trim());
                            if (probe.status !== 200) streamInfo = null;
                        } catch (_) {
                            streamInfo = null;
                        }
                    }
                }

                if (!streamInfo || !streamInfo.EncodingsM3U8) {
                    streamInfo = {
                        ChannelName: channelName,
                        IsV2: isV2,
                        IsBlockingAd: false,
                        IsMidroll: false,
                        LoggedMidrollPass: false,
                        FirstCleanLiveAt: 0,
                        LastPlayerReload: 0,
                        EncodingsM3U8: encodingsM3u8,
                        ModifiedM3U8: null,
                        IsUsingModifiedM3U8: false,
                        UsherParams: parsedUrl.search,
                        RequestedAds: new Set(),
                        Urls: new Map(),
                        ResolutionList: [],
                        BackupEncodingsCache: new Map(),
                        ActiveBackupPlayerType: null,
                        IsStrippingSegments: false,
                        NumStrippedSegments: 0
                    };
                    streamInfos.set(channelName, streamInfo);

                    const lines = encodingsM3u8.replaceAll('\r', '').split('\n');
                    for (let i = 0; i < lines.length - 1; i++) {
                        const variantUrl = lines[i + 1].trim();
                        if (lines[i].startsWith('#EXT-X-STREAM-INF') && variantUrl.includes('.m3u8')) {
                            const attrs = parseAttributes(lines[i]);
                            const resolution = attrs['RESOLUTION'];
                            const resInfo = {
                                Resolution: resolution || '1920x1080',
                                FrameRate: attrs['FRAME-RATE'] || 60,
                                Codecs: String(attrs['CODECS'] || ''),
                                Url: variantUrl
                            };
                            streamInfo.Urls.set(variantUrl, resInfo);
                            if (resolution) {
                                streamInfo.ResolutionList.push(resInfo);
                            }
                            streamInfosByUrl.set(variantUrl, streamInfo);
                        }
                    }

                    // Prépare une playlist AVC de repli si le stream utilise HEVC (1440p/4K) pendant un contournement
                    const avcList = streamInfo.ResolutionList.filter(function (el) {
                        return el.Codecs.startsWith('avc') || el.Codecs.startsWith('av0');
                    });
                    const hasHevc = streamInfo.ResolutionList.some(function (el) {
                        return el.Codecs.startsWith('hev') || el.Codecs.startsWith('hvc');
                    });

                    if (avcList.length > 0 && hasHevc) {
                        const modLines = lines.slice();
                        for (let i = 0; i < modLines.length - 1; i++) {
                            if (modLines[i].startsWith('#EXT-X-STREAM-INF')) {
                                const attrs = parseAttributes(modLines[i]);
                                const c = String(attrs['CODECS'] || '');
                                if (c.startsWith('hev') || c.startsWith('hvc')) {
                                    const oldParts = String(attrs['RESOLUTION'] || '1920x1080')
                                        .split('x')
                                        .map(Number);
                                    const targetPx = (oldParts[0] || 1920) * (oldParts[1] || 1080);
                                    const bestAvc = avcList
                                        .slice()
                                        .sort(function (a, b) {
                                            const aParts = a.Resolution.split('x').map(Number);
                                            const bParts = b.Resolution.split('x').map(Number);
                                            return (
                                                Math.abs(aParts[0] * aParts[1] - targetPx) -
                                                Math.abs(bParts[0] * bParts[1] - targetPx)
                                            );
                                        })[0];
                                    modLines[i] = modLines[i].replace(/CODECS="[^"]+"/, 'CODECS="' + bestAvc.Codecs + '"');
                                    modLines[i + 1] = bestAvc.Url + ' '.repeat(i + 1);
                                }
                            }
                        }
                        streamInfo.ModifiedM3U8 = modLines.join('\n');
                    }
                }

                const activeMaster =
                    streamInfo.IsUsingModifiedM3U8 && streamInfo.ModifiedM3U8
                        ? streamInfo.ModifiedM3U8
                        : streamInfo.EncodingsM3U8;

                return new Response(replaceServerTimeInM3u8(activeMaster, serverTime, isV2), {
                    status: 200,
                    statusText: response.statusText,
                    headers: response.headers
                });
            }

            // 4. Toute autre requête (VODs, segments vidéo normaux, TwitchNoSub...) passe sans modification
            return prevFetch(input, options);
        };

        console.log('[NoPreroll] Worker HLS initialisé (pré-roll actif, mid-roll: ' + (config.blockMidroll ? 'bloqué' : 'conservé') + ')');
    }

    window.__NOPREROLL_WORKER_BOOTSTRAP__ = noPrerollWorkerBootstrap;
})();

/**
 * NoPreroll - Main-World Twitch Hook (GQL PlaybackAccessToken + Web Worker + Player UI)
 *
 * Fonctionne à la fois dans l'extension Chrome (world: MAIN) et dans le Userscript autonome.
 * Compatible avec TwitchNoSub (préserve la chaîne d'héritage de window.Worker et n'altère aucune VOD).
 */
(function () {
    'use strict';

    if (window.__NOPREROLL_INITIALIZED__) {
        return;
    }
    window.__NOPREROLL_INITIALIZED__ = true;

    const STORAGE_KEY = 'nopreroll_config';

    const config = {
        enabled: true,
        blockMidroll: false,
        forcePopoutToken: true,
        showBanner: true
    };

    // Lecture synchrone immédiate depuis localStorage dès document_start
    try {
        const cached = window.localStorage.getItem(STORAGE_KEY);
        if (cached) {
            const parsed = JSON.parse(cached);
            if (parsed && typeof parsed === 'object') {
                Object.assign(config, parsed);
            }
        }
    } catch (_) {}

    function getCookie(name) {
        try {
            const match = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
            return match ? decodeURIComponent(match[1]) : null;
        } catch (_) {
            return null;
        }
    }

    const gqlMeta = {
        clientId: 'kimne78kx3ncx6brgo4mv6wki5h1ko',
        deviceId: getCookie('unique_id') || null,
        clientVersion: null,
        clientSession: null,
        clientIntegrity: null,
        authorization: undefined
    };

    const activeWorkers = new Set();

    function broadcastToWorkers(key, value) {
        activeWorkers.forEach(function (worker) {
            try {
                worker.postMessage({ key: key, value: value });
            } catch (_) {}
        });
    }

    // Synchronisation temps réel avec la popup de l'extension Chrome (via src/bridge.js)
    window.addEventListener('nopreroll:config', function (e) {
        const nextConfig = e && e.detail;
        if (!nextConfig || typeof nextConfig !== 'object') return;

        Object.assign(config, nextConfig);
        try {
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
        } catch (_) {}

        if (!config.enabled || !config.showBanner) {
            updateOverlayBanner({ active: false });
        }

        broadcastToWorkers('NoPreroll:UpdateConfig', config);
    });

    function readHeader(headers, targetName) {
        if (!headers) return null;
        if (typeof Headers !== 'undefined' && headers instanceof Headers) {
            return headers.get(targetName);
        }
        if (Array.isArray(headers)) {
            const lower = targetName.toLowerCase();
            for (let i = 0; i < headers.length; i++) {
                if (headers[i] && String(headers[i][0]).toLowerCase() === lower) {
                    return headers[i][1];
                }
            }
            return null;
        }
        if (typeof headers === 'object') {
            if (typeof headers[targetName] === 'string') return headers[targetName];
            const lower = targetName.toLowerCase();
            const keys = Object.keys(headers);
            for (let i = 0; i < keys.length; i++) {
                if (keys[i].toLowerCase() === lower) {
                    return headers[keys[i]];
                }
            }
        }
        return null;
    }

    // 1. Interception de window.fetch pour capturer les en-têtes GQL et remplacer le playerType initial
    const realFetch = window.fetch.bind(window);

    window.fetch = function (input, init) {
        try {
            const url = input instanceof Request ? input.url : typeof input === 'string' ? input : String(input);

            if (url.includes('gql.twitch.tv/gql')) {
                const headersSource = (init && init.headers) || (input instanceof Request ? input.headers : null);
                if (headersSource) {
                    let metaChanged = false;
                    const deviceId = readHeader(headersSource, 'X-Device-Id') || readHeader(headersSource, 'Device-ID');
                    const clientId = readHeader(headersSource, 'Client-ID');
                    const clientVersion = readHeader(headersSource, 'Client-Version');
                    const clientSession = readHeader(headersSource, 'Client-Session-Id');
                    const clientIntegrity = readHeader(headersSource, 'Client-Integrity');
                    const authorization = readHeader(headersSource, 'Authorization');

                    if (deviceId && deviceId !== gqlMeta.deviceId) {
                        gqlMeta.deviceId = deviceId;
                        metaChanged = true;
                    }
                    if (clientId && clientId !== gqlMeta.clientId) {
                        gqlMeta.clientId = clientId;
                        metaChanged = true;
                    }
                    if (clientVersion && clientVersion !== gqlMeta.clientVersion) {
                        gqlMeta.clientVersion = clientVersion;
                        metaChanged = true;
                    }
                    if (clientSession && clientSession !== gqlMeta.clientSession) {
                        gqlMeta.clientSession = clientSession;
                        metaChanged = true;
                    }
                    if (clientIntegrity && clientIntegrity !== gqlMeta.clientIntegrity) {
                        gqlMeta.clientIntegrity = clientIntegrity;
                        metaChanged = true;
                    }
                    if (authorization && authorization !== gqlMeta.authorization) {
                        gqlMeta.authorization = authorization;
                        metaChanged = true;
                    }
                    if (metaChanged) {
                        broadcastToWorkers('NoPreroll:UpdateGqlMeta', gqlMeta);
                    }
                }

                // Remplacement préventif du token live initial ("site" -> "popout") pour éviter le pré-roll dès le clic
                if (
                    config.enabled &&
                    config.forcePopoutToken &&
                    init &&
                    typeof init.body === 'string' &&
                    init.body.includes('PlaybackAccessToken')
                ) {
                    const parsed = JSON.parse(init.body);
                    let modified = false;

                    const patchOperation = function (op) {
                        if (
                            op &&
                            op.variables &&
                            op.variables.isLive === true &&
                            !op.variables.isVod &&
                            typeof op.variables.playerType === 'string'
                        ) {
                            const pt = op.variables.playerType;
                            if (pt === 'site' || pt === 'frontpage' || pt === 'theatre') {
                                op.variables.playerType = 'popout';
                                modified = true;
                                console.log(
                                    '[NoPreroll] Token live pré-roll neutralisé (' + pt + ' -> popout) pour ' +
                                        (op.variables.login || 'stream')
                                );
                            }
                        }
                    };

                    if (Array.isArray(parsed)) {
                        parsed.forEach(patchOperation);
                    } else {
                        patchOperation(parsed);
                    }

                    if (modified) {
                        init = Object.assign({}, init, { body: JSON.stringify(parsed) });
                        return realFetch(input, init);
                    }
                }
            }
        } catch (_) {}

        return realFetch.apply(this, arguments);
    };

    // 2. Relais des requêtes GQL émises depuis le Web Worker (conserve les cookies et le contexte page)
    async function handleWorkerFetchRequest(fetchRequest) {
        try {
            const response = await realFetch(fetchRequest.url, fetchRequest.options);
            const body = await response.text();
            return {
                id: fetchRequest.id,
                status: response.status,
                statusText: response.statusText,
                headers: Object.fromEntries(response.headers.entries()),
                body: body
            };
        } catch (err) {
            return {
                id: fetchRequest.id,
                error: err && err.message ? err.message : String(err)
            };
        }
    }

    // 3. Badge discret dans le lecteur Twitch pendant le contournement d'un pré-roll
    function updateOverlayBanner(state) {
        const playerRoot = document.querySelector('.video-player');
        if (!playerRoot) return;

        let badge = playerRoot.querySelector('.nopreroll-overlay-badge');
        if (!state || !state.active || !config.enabled || !config.showBanner) {
            if (badge) badge.style.display = 'none';
            return;
        }

        if (!badge) {
            badge = document.createElement('div');
            badge.className = 'nopreroll-overlay-badge';
            badge.style.cssText = [
                'position: absolute',
                'top: 12px',
                'left: 12px',
                'z-index: 9999',
                'display: flex',
                'align-items: center',
                'gap: 8px',
                'padding: 6px 12px',
                'border-radius: 999px',
                'background: rgba(14, 14, 16, 0.85)',
                'backdrop-filter: blur(6px)',
                'border: 1px solid rgba(145, 71, 255, 0.55)',
                'color: #efeff1',
                'font-family: Inter, Roobert, "Helvetica Neue", Arial, sans-serif',
                'font-size: 12px',
                'font-weight: 600',
                'pointer-events: none',
                'box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4)'
            ].join(';');

            const dot = document.createElement('span');
            dot.style.cssText =
                'width: 8px; height: 8px; border-radius: 50%; background: #9147ff; box-shadow: 0 0 8px #9147ff; flex-shrink: 0;';
            const label = document.createElement('span');
            label.className = 'nopreroll-badge-text';
            badge.appendChild(dot);
            badge.appendChild(label);
            playerRoot.appendChild(badge);
        }

        const textNode = badge.querySelector('.nopreroll-badge-text');
        if (textNode) {
            const kindLabel = state.isMidroll ? 'Pub mid-roll bloquée' : 'Pub pré-roll bloquée';
            const modeSuffix = state.playerType ? ' (' + state.playerType + ')' : '';
            textNode.textContent = 'NoPreroll • ' + kindLabel + modeSuffix;
        }
        badge.style.display = 'flex';
    }

    // 4. Accès à l'instance React du lecteur vidéo Twitch pour reprise fluide après contournement
    function getTwitchPlayerAndState() {
        function findReactNode(root, predicate) {
            if (!root) return null;
            if (root.stateNode && predicate(root.stateNode)) {
                return root.stateNode;
            }
            let child = root.child;
            while (child) {
                const found = findReactNode(child, predicate);
                if (found) return found;
                child = child.sibling;
            }
            return null;
        }

        const rootEl = document.querySelector('#root');
        if (!rootEl) return null;

        let reactRoot =
            rootEl._reactRootContainer &&
            rootEl._reactRootContainer._internalRoot &&
            rootEl._reactRootContainer._internalRoot.current;

        if (!reactRoot) {
            const containerKey = Object.keys(rootEl).find(function (k) {
                return k.startsWith('__reactContainer');
            });
            if (containerKey) {
                reactRoot = rootEl[containerKey];
            }
        }
        if (!reactRoot) return null;

        let playerNode = findReactNode(reactRoot, function (node) {
            return node.setPlayerActive && node.props && node.props.mediaPlayerInstance;
        });
        let player = playerNode && playerNode.props ? playerNode.props.mediaPlayerInstance : null;
        if (player && player.playerInstance) {
            player = player.playerInstance;
        }

        const playerState = findReactNode(reactRoot, function (node) {
            return node.setSrc && node.setInitialPlaybackSettings;
        });

        return { player: player, state: playerState };
    }

    function controlTwitchPlayer(isPauseResume, isReload) {
        try {
            const found = getTwitchPlayerAndState();
            if (!found || !found.player) return;

            const player = found.player;
            const playerState = found.state;

            if (typeof player.isPaused === 'function' && player.isPaused()) return;
            if (player.core && player.core.paused) return;

            if (isPauseResume) {
                player.pause();
                player.play();
                return;
            }

            if (isReload && playerState) {
                console.log('[NoPreroll] Rafraîchissement du lecteur Twitch vers la qualité source');
                playerState.setSrc({ isNewMediaPlayerInstance: true, refreshAccessToken: true });
                broadcastToWorkers('NoPreroll:TriggeredPlayerReload', true);
                player.play();
            }
        } catch (_) {}
    }

    // 5. Injection dans le Web Worker Amazon IVS de Twitch (compatible avec TwitchNoSub)
    function fetchWorkerSourceSync(blobUrl) {
        const req = new XMLHttpRequest();
        req.open('GET', blobUrl, false);
        req.overrideMimeType('text/javascript');
        req.send();
        return req.responseText;
    }

    function hookTwitchWorker() {
        const BaseWorker = window.Worker;
        const workerBootstrap = window.__NOPREROLL_WORKER_BOOTSTRAP__;

        if (typeof BaseWorker !== 'function' || typeof workerBootstrap !== 'function') {
            console.warn('[NoPreroll] Impossible d’initialiser le hook Worker');
            return;
        }

        const NoPrerollWorker = class Worker extends BaseWorker {
            constructor(scriptURL, options) {
                const urlStr = String(scriptURL || '');
                let isTwitchBlobWorker = false;

                if (urlStr.startsWith('blob:')) {
                    try {
                        isTwitchBlobWorker = new URL(urlStr).origin.endsWith('.twitch.tv');
                    } catch (_) {}
                }

                if (!isTwitchBlobWorker) {
                    super(scriptURL, options);
                    return;
                }

                let patchedBlobUrl = scriptURL;
                try {
                    const originalCode = fetchWorkerSourceSync(urlStr.replaceAll("'", '%27'));
                    const injectedSource =
                        '(' +
                        workerBootstrap.toString() +
                        ')(' +
                        JSON.stringify(config) +
                        ',' +
                        JSON.stringify(gqlMeta) +
                        ');\n' +
                        originalCode;

                    patchedBlobUrl = URL.createObjectURL(
                        new Blob([injectedSource], { type: 'text/javascript' })
                    );
                } catch (err) {
                    console.error('[NoPreroll] Erreur lors du patch Worker:', err);
                }

                super(patchedBlobUrl, options);
                activeWorkers.add(this);

                const workerRef = this;
                this.addEventListener('message', function (e) {
                    const data = e && e.data;
                    if (!data || typeof data.key !== 'string') return;

                    if (data.key === 'NoPreroll:Banner') {
                        updateOverlayBanner(data);
                    } else if (data.key === 'NoPreroll:AdBlocked') {
                        window.dispatchEvent(
                            new CustomEvent('nopreroll:adblocked', {
                                detail: {
                                    kind: data.kind || 'preroll',
                                    channel: data.channel || ''
                                }
                            })
                        );
                    } else if (data.key === 'NoPreroll:PauseResumePlayer') {
                        controlTwitchPlayer(true, false);
                    } else if (data.key === 'NoPreroll:ReloadPlayer') {
                        controlTwitchPlayer(false, true);
                    } else if (data.key === 'NoPreroll:FetchRequest' && data.value) {
                        handleWorkerFetchRequest(data.value).then(function (responseData) {
                            try {
                                workerRef.postMessage({
                                    key: 'NoPreroll:FetchResponse',
                                    value: responseData
                                });
                            } catch (_) {}
                        });
                    }
                });
            }
        };

        // Permet à TwitchNoSub (qui fait `class Worker extends window.Worker`) de s'enchaîner sans conflit
        let currentWorkerClass = NoPrerollWorker;
        Object.defineProperty(window, 'Worker', {
            configurable: true,
            enumerable: true,
            get: function () {
                return currentWorkerClass;
            },
            set: function (NewWorker) {
                if (typeof NewWorker === 'function') {
                    // Autorise les sous-classes légitimes (comme TwitchNoSub) qui étendent notre Worker
                    if (
                        NewWorker.prototype instanceof NoPrerollWorker ||
                        String(NewWorker).includes('tnsPatchUrl') ||
                        String(NewWorker).includes('patch_url')
                    ) {
                        currentWorkerClass = NewWorker;
                    } else {
                        console.log('[NoPreroll] Remplacement direct de window.Worker ignoré pour préserver le patch');
                    }
                }
            }
        });
    }

    // 6. Empêche Twitch de mettre le pré-roll en pause quand un live est ouvert dans un onglet en arrière-plan
    function setupVisibilityGuard() {
        try {
            const origVisibility = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
            const origHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');

            Object.defineProperty(document, 'visibilityState', {
                configurable: true,
                get: function () {
                    if (config.enabled) return 'visible';
                    return origVisibility && origVisibility.get ? origVisibility.get.call(document) : 'visible';
                }
            });

            Object.defineProperty(document, 'hidden', {
                configurable: true,
                get: function () {
                    if (config.enabled) return false;
                    return origHidden && origHidden.get ? origHidden.get.call(document) : false;
                }
            });

            document.addEventListener(
                'visibilitychange',
                function (e) {
                    if (config.enabled) {
                        e.stopImmediatePropagation();
                    }
                },
                true
            );
        } catch (_) {}
    }

    hookTwitchWorker();

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setupVisibilityGuard, { once: true });
    } else {
        setupVisibilityGuard();
    }

    console.log('[NoPreroll] Chargé sur Twitch (actif: ' + config.enabled + ', mid-rolls préservés: ' + !config.blockMidroll + ')');
})();


(function () {
    'use strict';
    window.NoPrerollSetConfig = function (partial) {
        try {
            const current = JSON.parse(localStorage.getItem('nopreroll_config') || '{}');
            const updated = Object.assign(
                { enabled: true, blockMidroll: false, forcePopoutToken: true, showBanner: true },
                current,
                partial || {}
            );
            window.dispatchEvent(new CustomEvent('nopreroll:config', { detail: updated }));
            console.log('[NoPreroll] Configuration mise à jour :', updated);
            return updated;
        } catch (err) {
            console.error('[NoPreroll] Erreur de configuration :', err);
        }
    };
})();
