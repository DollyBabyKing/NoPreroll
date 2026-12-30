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
