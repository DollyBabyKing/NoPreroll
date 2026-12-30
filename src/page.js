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
