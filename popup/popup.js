(function () {
    'use strict';

    const DEFAULT_STATE = {
        enabled: true,
        blockMidroll: false,
        forcePopoutToken: true,
        showBanner: true,
        statsPrerollsBlocked: 0,
        statsMidrollsBlocked: 0,
        lastBlockedChannel: ''
    };

    const toggleEnabled = document.getElementById('toggleEnabled');
    const toggleMidroll = document.getElementById('toggleMidroll');
    const togglePopoutToken = document.getElementById('togglePopoutToken');
    const toggleBanner = document.getElementById('toggleBanner');
    const statusBadge = document.getElementById('statusBadge');
    const subSettings = document.getElementById('subSettings');
    const statPrerolls = document.getElementById('statPrerolls');
    const statMidrolls = document.getElementById('statMidrolls');
    const lastChannel = document.getElementById('lastChannel');
    const resetStatsBtn = document.getElementById('resetStatsBtn');

    function renderState(state) {
        const enabled = Boolean(state.enabled);
        toggleEnabled.checked = enabled;
        toggleMidroll.checked = Boolean(state.blockMidroll);
        togglePopoutToken.checked = Boolean(state.forcePopoutToken);
        toggleBanner.checked = Boolean(state.showBanner);

        statusBadge.textContent = enabled ? 'Actif' : 'Désactivé';
        statusBadge.className = 'status-pill ' + (enabled ? 'active' : 'inactive');
        subSettings.classList.toggle('disabled', !enabled);

        statPrerolls.textContent = String(state.statsPrerollsBlocked || 0);
        statMidrolls.textContent = String(state.statsMidrollsBlocked || 0);

        if (state.lastBlockedChannel) {
            lastChannel.textContent = 'Dernier live : ' + state.lastBlockedChannel;
        } else {
            lastChannel.textContent = 'Compatible avec TwitchNoSub';
        }
    }

    chrome.storage.local.get(DEFAULT_STATE, function (items) {
        renderState(items || DEFAULT_STATE);
    });

    chrome.storage.onChanged.addListener(function (changes, areaName) {
        if (areaName !== 'local') return;
        chrome.storage.local.get(DEFAULT_STATE, function (items) {
            renderState(items || DEFAULT_STATE);
        });
    });

    toggleEnabled.addEventListener('change', function () {
        chrome.storage.local.set({ enabled: toggleEnabled.checked });
    });

    toggleMidroll.addEventListener('change', function () {
        chrome.storage.local.set({ blockMidroll: toggleMidroll.checked });
    });

    togglePopoutToken.addEventListener('change', function () {
        chrome.storage.local.set({ forcePopoutToken: togglePopoutToken.checked });
    });

    toggleBanner.addEventListener('change', function () {
        chrome.storage.local.set({ showBanner: toggleBanner.checked });
    });

    resetStatsBtn.addEventListener('click', function () {
        chrome.storage.local.set({
            statsPrerollsBlocked: 0,
            statsMidrollsBlocked: 0,
            lastBlockedChannel: ''
        });
    });
})();
