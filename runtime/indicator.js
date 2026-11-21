/**
 * 注入成功指示角标（右下角小标记）
 */
(function () {
  'use strict';

  var INDICATOR_ID = 'bhchat-indicator';
  var STORAGE_KEY = 'bhchat.indicator.visible';
  var MAX_POLL_COUNT = 150;
  var visible = true;
  var prefLoaded = false;
  var manualOverride = false;
  var styleMounted = false;

  function resolveVersion() {
    if (window.BHChat && window.BHChat.version) return window.BHChat.version;
    if (typeof BHC_BUILD !== 'undefined' && BHC_BUILD && BHC_BUILD.version) return BHC_BUILD.version;
    return 'dev';
  }

  function formatBadge(ver) {
    return /^\d+\.\d+\.\d+/.test(ver) ? 'BHC v' + ver : 'BHC ' + ver;
  }

  function versionLabel() {
    return formatBadge(resolveVersion());
  }

  function ensureStyle() {
    if (styleMounted) return;
    styleMounted = true;
    var style = document.createElement('style');
    style.setAttribute('data-bhchat', 'indicator');
    style.textContent =
      '#' +
      INDICATOR_ID +
      '{' +
      'position:fixed;right:5px;bottom:5px;z-index:2147483646;' +
      'padding:0 4px;height:13px;line-height:13px;' +
      'border-radius:3px;text-align:center;' +
      'font:8px/13px system-ui,sans-serif;font-weight:600;letter-spacing:.2px;' +
      'color:#134e3a;background:#6ee7b7;' +
      'opacity:.65;pointer-events:none;user-select:none;' +
      'box-shadow:0 0 0 1px rgba(0,0,0,.15);' +
      '}';
    document.head.appendChild(style);
  }

  function applyLabel() {
    var el = document.getElementById(INDICATOR_ID);
    if (!el) return;
    var ver = resolveVersion();
    el.textContent = versionLabel();
    el.title = 'BetterHeyboxChat ' + ver + ' 已加载';
  }

  function renderBadge() {
    if (!prefLoaded) return;
    var el = document.getElementById(INDICATOR_ID);
    if (!visible) {
      if (el) el.style.display = 'none';
      return;
    }
    ensureStyle();
    if (!el) {
      el = document.createElement('div');
      el.id = INDICATOR_ID;
      var ver = resolveVersion();
      el.textContent = versionLabel();
      el.title = 'BetterHeyboxChat ' + ver + ' 已加载';
      (document.documentElement || document.body).appendChild(el);
    }
    el.style.display = '';
    applyLabel();
  }

  function persistVisible() {
    if (window.BHChatStorage && typeof window.BHChatStorage.set === 'function') {
      return Promise.resolve(window.BHChatStorage.set(STORAGE_KEY, visible)).catch(function () {});
    }
    return Promise.resolve();
  }

  function setVisible(next) {
    manualOverride = true;
    prefLoaded = true;
    visible = !!next;
    renderBadge();
    return persistVisible();
  }

  function loadVisible() {
    if (!window.BHChatStorage || typeof window.BHChatStorage.get !== 'function') {
      prefLoaded = true;
      renderBadge();
      return Promise.resolve();
    }
    return Promise.resolve(window.BHChatStorage.get(STORAGE_KEY))
      .then(function (saved) {
        if (!manualOverride && saved === false) {
          visible = false;
        }
      })
      .catch(function () {})
      .then(function () {
        prefLoaded = true;
        renderBadge();
      });
  }

  function attachApi() {
    if (!window.BHChat) return false;
    window.BHChat.indicator = {
      isVisible: function () {
        return visible;
      },
      setVisible: function (next) {
        return Promise.resolve(setVisible(next)).then(function () {
          return { visible: visible };
        });
      },
    };
    return true;
  }

  function mount() {
    loadVisible();
  }

  function onRuntimeReady() {
    attachApi();
    renderBadge();
  }

  if (document.body) {
    mount();
  } else {
    document.addEventListener('DOMContentLoaded', mount);
  }

  if (window.BHChat) {
    window.BHChat.onReady(onRuntimeReady);
    onRuntimeReady();
  } else {
    var pollCount = 0;
    var timer = setInterval(function () {
      pollCount += 1;
      if (window.BHChat) {
        clearInterval(timer);
        window.BHChat.onReady(onRuntimeReady);
        onRuntimeReady();
      } else if (pollCount >= MAX_POLL_COUNT) {
        clearInterval(timer);
      }
    }, 200);
  }
})();
