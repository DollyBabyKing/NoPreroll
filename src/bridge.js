/**
 * NoPreroll - Content Script Bridge (ISOLATED world)
 *
 * Fait le pont entre chrome.storage.local (popup de l'extension) et le contexte MAIN
 * de la page Twitch via des CustomEvents, sans nécessiter de rechargement d'onglet.
 */
(function () {
    'use strict';

    const DEFAULT_SETTINGS = {
        enabled: true,
        blockMidroll: false,
        forcePopoutToken: true,
        showBanner: true
    };

    function pushConfigToMainWorld(settings) {
        const payload = {
            enabled: settings.enabled !== undefined ? Boolean(settings.enabled) : DEFAULT_SETTINGS.enabled,
            blockMidroll:
                settings.blockMidroll !== undefined ? Boolean(settings.blockMidroll) : DEFAULT_SETTINGS.blockMidroll,
            forcePopoutToken:
                settings.forcePopoutToken !== undefined
                    ? Boolean(settings.forcePopoutToken)
                    : DEFAULT_SETTINGS.forcePopoutToken,
            showBanner: settings.showBanner !== undefined ? Boolean(settings.showBanner) : DEFAULT_SETTINGS.showBanner
        };

        window.dispatchEvent(new CustomEvent('nopreroll:config', { detail: payload }));
    }

    // Chargement initial de la configuration stockée dans l'extension
    chrome.storage.local.get(DEFAULT_SETTINGS, function (items) {
        if (chrome.runtime.lastError) return;
        pushConfigToMainWorld(items || DEFAULT_SETTINGS);
    });

    // Mise à jour instantanée dès que l'utilisateur modifie une option dans la popup
    chrome.storage.onChanged.addListener(function (changes, areaName) {
        if (areaName !== 'local') return;
        const relevant = ['enabled', 'blockMidroll', 'forcePopoutToken', 'showBanner'];
        const hasConfigChange = relevant.some(function (k) {
            return Object.prototype.hasOwnProperty.call(changes, k);
        });
        if (!hasConfigChange) return;

        chrome.storage.local.get(DEFAULT_SETTINGS, function (items) {
            if (chrome.runtime.lastError) return;
            pushConfigToMainWorld(items || DEFAULT_SETTINGS);
        });
    });

    // Comptabilise les pré-rolls (et mid-rolls éventuels) contournés pour l'affichage dans la popup
    window.addEventListener('nopreroll:adblocked', function (e) {
        const detail = (e && e.detail) || {};
        const isMidroll = detail.kind === 'midroll';

        chrome.storage.local.get(
            {
                statsPrerollsBlocked: 0,
                statsMidrollsBlocked: 0,
                lastBlockedChannel: ''
            },
            function (stats) {
                if (chrome.runtime.lastError) return;
                const update = {
                    lastBlockedChannel: detail.channel || stats.lastBlockedChannel || ''
                };
                if (isMidroll) {
                    update.statsMidrollsBlocked = (stats.statsMidrollsBlocked || 0) + 1;
                } else {
                    update.statsPrerollsBlocked = (stats.statsPrerollsBlocked || 0) + 1;
                }
                chrome.storage.local.set(update);
            }
        );
    });
})();
