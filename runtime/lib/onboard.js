/**
 * 首次用户 6 步聚光灯新手引导。
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'bhchat.onboard';
  var HOST_ID = 'bhchat-onboard-host';
  var STYLE_ID = 'bhchat-onboard-style';
  var PLUGIN_CONCURRENCY = 4;

  function runPool(items, limit, worker) {
    var list = items || [];
    var cap = Math.max(1, limit || 1);
    var out = new Array(list.length);
    var cursor = 0;
    var active = 0;
    return new Promise(function (resolve) {
      function next() {
        if (cursor >= list.length && active === 0) {
          resolve(out);
          return;
        }
        while (active < cap && cursor < list.length) {
          (function (index) {
            active += 1;
            var task;
            try {
              task = Promise.resolve(worker(list[index], index));
            } catch (syncErr) {
              task = Promise.reject(syncErr);
            }
            task.then(
              function (value) {
                out[index] = value;
                active -= 1;
                next();
              },
              function (err) {
                out[index] = {
                  ok: false,
                  error: (err && err.message) || String(err || '任务失败'),
                };
                active -= 1;
                next();
              },
            );
          })(cursor++);
        }
      }
      if (!list.length) resolve(out);
      else next();
    });
  }

  var RECOMMENDED = [
    {
      id: 'heybox-bbs',
      name: '社区功能补全',
      usage: '左侧会多社区入口，电脑上也能刷帖',
    },
    {
      id: 'screen-share-danmaku',
      name: '屏幕共享增强',
      usage: '开始共享后，操作栏会出现弹幕和 P2P/中转',
    },
    {
      id: 'custom-room-bg',
      name: '自定义房间背景',
      usage: '进房间后可给自己换背景（仅自己看见）',
    },
    {
      id: 'misc-fix',
      name: '杂项修复',
      usage: '语音包收藏、设备列表、评论签名，装上即可',
    },
    {
      id: 'perf-tune',
      name: '内存优化',
      usage: '设置里三档，默认就能用',
    },
    {
      id: 'channel-tts',
      name: '频道文字消息 TTS',
      usage: '朗读当前正在看的频道里的新文字消息',
    },
    {
      id: 'block-update',
      name: '屏蔽客户端更新',
      usage: '不再弹出官方客户端更新',
    },
  ];

  var state = {
    active: false,
    replay: false,
    aborted: false,
    step: 'welcome',
    installing: false,
    installError: '',
    installStatus: '',
    installedIds: [],
    lastInstallIds: [],
    percent: 0,
  };

  var bootStarted = false;
  var autoStartChecking = false;
  var hasStartedOnce = false;
  var installSeq = 0;

  var tourDom = null;
  var lastRenderedStep = '';
  var lastScrolledStep = '';
  var trackingAttached = false;
  var mutationObserver = null;
  var rafId = 0;

  function requestFrame(fn) {
    if (typeof window.requestAnimationFrame === 'function') {
      return window.requestAnimationFrame(fn);
    }
    return setTimeout(fn, 16);
  }

  function cancelFrame(id) {
    if (!id) return;
    if (typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(id);
    } else {
      clearTimeout(id);
    }
  }

  function storage() {
    return window.BHChat && window.BHChat.storage;
  }

  function loadRecord() {
    var api = storage();
    if (!api) return Promise.resolve(null);
    return Promise.resolve(api.get(STORAGE_KEY)).then(
      function (saved) {
        return saved && typeof saved === 'object' ? saved : null;
      },
      function () {
        return null;
      },
    );
  }

  function saveRecord(status) {
    var api = storage();
    if (!api) return Promise.resolve();
    return Promise.resolve(api.set(STORAGE_KEY, { version: 1, status: status })).catch(function () {});
  }

  function userPlugins() {
    var list = (window.BHChat && window.BHChat.listPlugins && window.BHChat.listPlugins()) || [];
    return list.filter(function (item) {
      return item && item.source === 'user';
    });
  }

  function installedIdMap() {
    var map = {};
    userPlugins().forEach(function (item) {
      map[item.id] = true;
    });
    var preload = window.bhchatPreload && window.bhchatPreload.plugins;
    if (preload && typeof preload.listUserPlugins === 'function') {
      try {
        (preload.listUserPlugins() || []).forEach(function (item) {
          if (item && item.id) map[item.id] = true;
        });
      } catch (err) {}
    }
    return map;
  }

  function shouldAutoStart(record, userCount) {
    if (record && (record.status === 'done' || record.status === 'skipped')) return false;
    return !(userCount > 0);
  }

  function isLoggedIn() {
    var store = window.BHChat && window.BHChat.getStore && window.BHChat.getStore();
    return !!(store && store.getters && store.getters.is_login);
  }

  function isScreenSharing() {
    var store = window.BHChat && window.BHChat.getStore && window.BHChat.getStore();
    if (!store || !store.getters) return false;
    if (store.getters.my_screen_sharing) return true;
    var info = store.getters.screen_sharing_info;
    return !!(info && info.user_id);
  }

  function isRestoring() {
    var session = window.BHChat && window.BHChat.session;
    return !!(session && typeof session.isRestoring === 'function' && session.isRestoring());
  }

  function hasPendingRestart() {
    return !!(
      window.BHChat &&
      typeof window.BHChat.hasPendingRestart === 'function' &&
      window.BHChat.hasPendingRestart()
    );
  }

  function waitFor(pred, timeout) {
    return new Promise(function (resolve) {
      if (pred()) {
        resolve(true);
        return;
      }
      var started = Date.now();
      var timer = setInterval(function () {
        if (pred()) {
          clearInterval(timer);
          resolve(true);
        } else if (Date.now() - started >= timeout) {
          clearInterval(timer);
          resolve(false);
        }
      }, 120);
    });
  }

  function stripLeadingV(ver) {
    return String(ver == null ? '' : ver).trim().replace(/^[vV]/, '');
  }

  function clientVersion() {
    var fromBhc = window.BHChat && window.BHChat.clientVersion;
    var raw = (fromBhc && fromBhc !== 'unknown' ? fromBhc : window.asar_version) || '1.56.0';
    var clean = stripLeadingV(raw);
    return /^\d+(?:\.\d+)+/.test(clean) ? clean : '1.56.0';
  }

  function loadMarketSettings() {
    var ns = window.BHChat && window.BHChat.storage && window.BHChat.storage.ns('marketplace');
    if (!ns) {
      return Promise.resolve({ mirror: 'https://gh.qmqaq.top/', localDebug: false, localRoot: '' });
    }
    return Promise.resolve(ns.get('settings')).then(
      function (saved) {
        saved = saved && typeof saved === 'object' ? saved : {};
        return {
          mirror:
            typeof saved.mirror === 'string' && saved.mirror.trim()
              ? saved.mirror.trim()
              : 'https://gh.qmqaq.top/',
          localDebug: !!saved.localDebug,
          localRoot: typeof saved.localRoot === 'string' ? saved.localRoot.trim() : '',
        };
      },
      function () {
        return { mirror: 'https://gh.qmqaq.top/', localDebug: false, localRoot: '' };
      },
    );
  }

  function recommendIds() {
    return RECOMMENDED.map(function (item) {
      return item.id;
    });
  }

  function getUninstalledRecommendedIds() {
    var installed = installedIdMap();
    return recommendIds().filter(function (id) {
      return !installed[id];
    });
  }

  function emitMarketBatchSetup() {
    if (!window.BHChat || !window.BHChat.emit) return;
    window.BHChat.emit('onboard-set-batch-mode', true);
    window.BHChat.emit('onboard-select-catalog', recommendIds());
  }

  function openSettingsHome() {
    if (!window.BHChat) return Promise.resolve(false);
    if (typeof window.BHChat.openSettings === 'function') {
      window.BHChat.openSettings('betterheyboxchat');
    }
    if (window.BHChat.emit) window.BHChat.emit('open-panel', '');
    return waitFor(function () {
      return !!document.querySelector('.betterheyboxchat-setting-block');
    }, 4000);
  }

  function switchToMarketTab() {
    var tabEl = document.querySelector('[data-tour="tab-market"]');
    if (tabEl && typeof tabEl.click === 'function') {
      tabEl.click();
      return;
    }
    if (window.BHChat) {
      if (window.BHChat.emit) window.BHChat.emit('open-panel', 'marketplace');
      if (typeof window.BHChat.openPanel === 'function') {
        window.BHChat.openPanel('marketplace');
      }
    }
  }

  function switchToInstalledTab() {
    if (!window.BHChat) return;
    if (window.BHChat.emit) window.BHChat.emit('onboard-set-batch-mode', false);
    if (typeof window.BHChat.openPanel === 'function') {
      window.BHChat.openPanel('');
    }
    if (window.BHChat.emit) window.BHChat.emit('open-panel', '');
  }

  function setStep(step) {
    state.step = step;
    render();
  }

  function setInactive(status) {
    state.active = false;
    state.installing = false;
    detachTracking();
    render();
    if (status) saveRecord(status);
    if (window.BHChat && window.BHChat.emit) window.BHChat.emit('onboard-inactive');
  }

  function skip() {
    hasStartedOnce = true;
    state.aborted = true;
    installSeq += 1;
    if (!state.replay) saveRecord('skipped');
    setInactive('');
  }

  function finish(status) {
    hasStartedOnce = true;
    state.aborted = true;
    installSeq += 1;
    setInactive(state.replay ? '' : status || 'done');
  }

  function start(opts) {
    opts = opts || {};
    hasStartedOnce = true;
    installSeq += 1;
    state.active = true;
    state.aborted = false;
    state.replay = !!opts.replay;
    state.step = 'welcome';
    state.installing = false;
    state.installError = '';
    state.installStatus = '';
    state.installedIds = [];
    state.lastInstallIds = [];
    state.percent = 0;
    lastRenderedStep = '';
    lastScrolledStep = '';
    if (window.BHChat && window.BHChat.emit) window.BHChat.emit('onboard-active');
    attachTracking();
    render();
  }

  function replay() {
    start({ replay: true });
  }

  function beginGuide() {
    setStep('sidebar');
    openSettingsHome().then(function () {
      scheduleReposition();
    });
  }

  function enterPickPlugins() {
    if (!state.active || state.aborted) return;
    if (state.step === 'pick-plugins') return;
    emitMarketBatchSetup();
    setStep('pick-plugins');
  }

  function enterClickInstall() {
    if (!state.active || state.aborted) return;
    var domIds = readSelectedFromMarketDom();
    if (!domIds.length && getUninstalledRecommendedIds().length === 0) {
      state.installError = '';
      state.installStatus = '推荐插件已经装好了';
      switchToInstalledTab();
      setStep('installed-card');
      return;
    }
    state.installError = '';
    state.installStatus = '';
    setStep('click-install');
  }

  function enterInstalledCard() {
    if (!state.active || state.aborted) return;
    switchToInstalledTab();
    setStep('installed-card');
  }

  function assistGotoMarket() {
    if (!state.active || state.aborted || state.step !== 'goto-market') return;
    switchToMarketTab();
    if (state.step === 'goto-market') {
      enterPickPlugins();
    }
  }

  function dedupeIds(list) {
    var seen = {};
    var out = [];
    (list || []).forEach(function (item) {
      var id = String(item || '').trim();
      if (!id || seen[id]) return;
      seen[id] = true;
      out.push(id);
    });
    return out;
  }

  function extractCardId(node) {
    if (!node || typeof node.getAttribute !== 'function') return '';
    return (
      node.getAttribute('data-id') ||
      node.getAttribute('data-plugin-id') ||
      node.value ||
      ''
    );
  }

  function readSelectedFromMarketDom() {
    var listEl = document.querySelector('[data-tour="market-list"]');
    if (!listEl || typeof listEl.querySelectorAll !== 'function') return [];
    var ids = [];
    var selectedCards = listEl.querySelectorAll('.is-selected');
    for (var i = 0; i < selectedCards.length; i++) {
      var cardId = extractCardId(selectedCards[i]);
      if (cardId) ids.push(cardId);
    }
    if (!ids.length) {
      var checked = listEl.querySelectorAll('input[type="checkbox"]:checked');
      for (var j = 0; j < checked.length; j++) {
        var cur = checked[j];
        var foundId = extractCardId(cur);
        while (!foundId && cur && cur !== listEl) {
          cur = cur.parentNode;
          foundId = extractCardId(cur);
        }
        if (foundId) ids.push(foundId);
      }
    }
    return dedupeIds(ids);
  }

  function assistClickInstall() {
    if (!state.active || state.aborted || state.step !== 'click-install' || state.installing) return;
    var domIds = readSelectedFromMarketDom();
    if (domIds.length) {
      runBatchInstall(domIds, false);
    } else {
      runBatchInstall(recommendIds(), true);
    }
  }

  function retryInstall() {
    if (!state.active || state.aborted || state.installing) return;
    var ids = state.lastInstallIds && state.lastInstallIds.length ? state.lastInstallIds : recommendIds();
    runBatchInstall(ids, !state.lastInstallIds || !state.lastInstallIds.length);
  }

  function runBatchInstall(rawIds, filterInstalled) {
    if (state.installing || !state.active || state.aborted) return;
    var installed = installedIdMap();
    var ids = dedupeIds(rawIds);
    if (filterInstalled || !ids.length) {
      var sourceIds = ids.length ? ids : recommendIds();
      ids = sourceIds.filter(function (id) {
        return !installed[id];
      });
    }
    if (!ids.length) {
      state.installing = false;
      state.installError = '';
      state.installStatus = '推荐插件已经装好了';
      enterInstalledCard();
      return;
    }

    var api = window.BHChat && window.BHChat.plugins;
    if (!api || typeof api.installRemote !== 'function') {
      state.lastInstallIds = ids.slice();
      state.installError = '在线安装接口不可用，请用 Debug 安装器重装';
      state.installStatus = '';
      render();
      return;
    }

    var currentSeq = ++installSeq;
    state.aborted = false;
    state.installing = true;
    state.lastInstallIds = ids.slice();
    state.installError = '';
    state.installStatus = '正在准备安装…';
    state.percent = 0;
    render();

    loadMarketSettings()
      .then(function (settings) {
        if (state.aborted || currentSeq !== installSeq || !state.active) return null;
        var okIds = [];
        var errors = [];
        var done = 0;
        return runPool(ids, PLUGIN_CONCURRENCY, function (id) {
          if (state.aborted || currentSeq !== installSeq) {
            return Promise.resolve({ ok: false, aborted: true });
          }
          return Promise.resolve(
            api.installRemote({
              id: id,
              mirror: settings.mirror,
              clientVersion: clientVersion(),
              localDebug: !!settings.localDebug,
              localRoot: settings.localDebug ? settings.localRoot : '',
            }),
          )
            .catch(function (err) {
              return { ok: false, error: (err && err.message) || String(err || '安装失败') };
            })
            .then(function (result) {
              done += 1;
              if (result && result.ok) okIds.push(result.id || id);
              else if (!result || !result.aborted) errors.push(id);
              if (!state.aborted && currentSeq === installSeq && state.active) {
                state.installStatus = '正在并发安装 ' + done + '/' + ids.length + '：' + id;
                state.percent = Math.round((done / ids.length) * 100);
                render();
              }
              return result;
            });
        }).then(function () {
          if (okIds.length && window.BHChat && typeof window.BHChat.refreshUserPlugins === 'function') {
            window.BHChat.refreshUserPlugins();
          }
          if (state.aborted || currentSeq !== installSeq || !state.active) {
            state.installing = false;
            return;
          }
          state.installing = false;
          state.installedIds = okIds;
          state.percent = 100;
          if (!okIds.length) {
            state.installError = errors.length ? '安装失败：' + errors.join('、') : '安装失败';
            state.installStatus = '';
            render();
            return;
          }
          state.installError = errors.length ? '部分失败：' + errors.join('、') : '';
          state.installStatus = '已安装 ' + okIds.join('、');
          enterInstalledCard();
        });
      })
      .catch(function (err) {
        if (state.aborted || currentSeq !== installSeq || !state.active) {
          state.installing = false;
          return;
        }
        state.installing = false;
        state.installError = (err && err.message) || '安装失败';
        render();
      });
  }

  function onRunInstallEvent(ids) {
    if (!state.active || state.aborted) return;
    if (state.step === 'pick-plugins') {
      state.step = 'click-install';
    }
    if (state.step !== 'click-install') return;
    runBatchInstall(Array.isArray(ids) ? ids : [], false);
  }

  function goNext() {
    if (state.step === 'welcome') {
      beginGuide();
      return;
    }
    if (state.step === 'sidebar') {
      setStep('goto-market');
      return;
    }
    if (state.step === 'goto-market') {
      assistGotoMarket();
      return;
    }
    if (state.step === 'pick-plugins') {
      enterClickInstall();
      return;
    }
    if (state.step === 'click-install') {
      assistClickInstall();
      return;
    }
    if (state.step === 'installed-card') {
      if (hasPendingRestart()) {
        setStep('restart-banner');
      } else {
        finish('done');
      }
    }
  }

  function restartNow() {
    finish('done');
    if (window.BHChat && window.BHChat.restart) window.BHChat.restart();
  }

  function later() {
    finish('done');
  }

  function findSidebarTarget() {
    var rows = document.querySelectorAll('.cpt-layout-config-content .left-side .row');
    var fallbackMatch = null;
    for (var i = 0; i < rows.length; i++) {
      var text = String(rows[i].textContent || '').trim();
      if (text === 'BetterHeyboxChat') return rows[i];
      if (!fallbackMatch && text.indexOf('BetterHeyboxChat') !== -1) {
        fallbackMatch = rows[i];
      }
    }
    if (fallbackMatch) return fallbackMatch;
    return document.querySelector('.betterheyboxchat-setting-block');
  }

  function findStepTarget(step) {
    if (step === 'sidebar') return findSidebarTarget();
    if (step === 'goto-market') return document.querySelector('[data-tour="tab-market"]');
    if (step === 'pick-plugins') return document.querySelector('[data-tour="market-list"]');
    if (step === 'click-install') return document.querySelector('[data-tour="batch-install-btn"]');
    if (step === 'installed-card') return document.querySelector('[data-tour="first-plugin-card"]');
    if (step === 'restart-banner') return document.querySelector('[data-tour="restart-banner"]');
    return null;
  }

  function getStepSpec(step) {
    if (step === 'welcome') {
      return {
        title: '欢迎使用 BetterHeyboxChat',
        badge: '1 / 6',
        center: true,
        nextLabel: '开始',
      };
    }
    if (step === 'sidebar') {
      return {
        title: 'BHC 设置入口',
        badge: '2 / 6',
        nextLabel: '下一步',
      };
    }
    if (step === 'goto-market') {
      return {
        title: '打开插件市场',
        badge: '3 / 6',
        actionTip: '点一下高亮的「插件市场」继续',
        waitAction: true,
      };
    }
    if (step === 'pick-plugins') {
      return {
        title: '勾选常用插件',
        badge: '4 / 6',
        nextLabel: '选好了，下一步',
      };
    }
    if (step === 'click-install') {
      return {
        title: '开始批量安装',
        badge: '5 / 6',
        actionTip: '点一下高亮的「批量安装」',
        waitAction: true,
      };
    }
    if (step === 'installed-card') {
      return {
        title: '管理已安装插件',
        badge: '6 / 6',
        nextLabel: '下一步',
      };
    }
    if (step === 'restart-banner') {
      return {
        title: '重启后生效',
        badge: '完成',
        isFinalRestart: true,
      };
    }
    return null;
  }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '#bhchat-onboard-host{position:fixed;inset:0;pointer-events:none;z-index:14000;opacity:0;transition:opacity .24s ease}',
      '#bhchat-onboard-host.is-visible{opacity:1}',
      '.bhc-tour-mask-piece{position:fixed;z-index:14001;background:var(--opacity-s5,rgba(0,0,0,.68));pointer-events:auto;transition:top .36s cubic-bezier(.22,1,.36,1),left .36s cubic-bezier(.22,1,.36,1),width .36s cubic-bezier(.22,1,.36,1),height .36s cubic-bezier(.22,1,.36,1)}',
      'html[theme=light] .bhc-tour-mask-piece,body[theme=light] .bhc-tour-mask-piece{background:var(--opacity-s5,rgba(0,0,0,.56))}',
      '.bhc-tour-ring{position:fixed;z-index:14005;box-sizing:border-box;border-radius:10px;border:2px solid var(--brand-text,#7dd95e);box-shadow:0 0 0 4px rgba(125,217,94,.22);pointer-events:none;opacity:1;transition:top .36s cubic-bezier(.22,1,.36,1),left .36s cubic-bezier(.22,1,.36,1),width .36s cubic-bezier(.22,1,.36,1),height .36s cubic-bezier(.22,1,.36,1),opacity .22s ease;animation:bhc-tour-pulse 1.8s infinite}',
      'html[theme=light] .bhc-tour-ring,body[theme=light] .bhc-tour-ring{border-color:var(--brand-text,#1c7c3e)}',
      '.bhc-tour-ring.is-hidden{opacity:0}',
      '@keyframes bhc-tour-pulse{0%,100%{box-shadow:0 0 0 3px rgba(125,217,94,.25)}50%{box-shadow:0 0 0 7px rgba(125,217,94,.08)}}',
      '.bhc-tour-popover{position:fixed;z-index:14020;width:344px;max-width:calc(100vw - 24px);border-radius:12px;background:var(--fill-1,#2b2d31);color:var(--text-1,#f2f3f5);border:1px solid var(--border-2,rgba(255,255,255,.14));box-shadow:0 18px 48px rgba(0,0,0,.48);overflow:hidden;pointer-events:auto;transition:top .36s cubic-bezier(.22,1,.36,1),left .36s cubic-bezier(.22,1,.36,1),width .36s cubic-bezier(.22,1,.36,1)}',
      'html[theme=light] .bhc-tour-popover,body[theme=light] .bhc-tour-popover{background:var(--fill-1,#fff);color:var(--text-1,#1e2124);border-color:var(--border-2,rgba(0,0,0,.13));box-shadow:0 18px 48px rgba(0,0,0,.18)}',
      '.bhc-tour-popover.is-center{width:410px}',
      '@keyframes bhc-tour-step-fade{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:translateY(0)}}',
      '.bhc-tour-inner.is-swapping{animation:bhc-tour-step-fade .24s cubic-bezier(.22,1,.36,1) both}',
      '.bhc-tour-head{padding:13px 16px;background:var(--brand-fill,#248046);color:#fff;display:flex;align-items:center;justify-content:space-between;gap:10px}',
      '.bhc-tour-title{font-size:14.5px;font-weight:800;line-height:20px;color:#fff}',
      '.bhc-tour-step{font-size:11.5px;font-weight:700;padding:2px 8px;border-radius:999px;background:rgba(255,255,255,.18);color:#fff;flex-shrink:0}',
      '.bhc-tour-body{padding:14px 16px 6px;font-size:13px;line-height:1.6;color:var(--text-2,#b5bac1);max-height:50vh;overflow-y:auto;scrollbar-width:thin}',
      'html[theme=light] .bhc-tour-body,body[theme=light] .bhc-tour-body{color:var(--text-2,#4e5058)}',
      '.bhc-tour-body p{margin:0 0 8px}',
      '.bhc-tour-body p:last-child{margin-bottom:0}',
      '.bhc-tour-body strong{color:var(--text-1,#f2f3f5);font-weight:700}',
      'html[theme=light] .bhc-tour-body strong,body[theme=light] .bhc-tour-body strong{color:var(--text-1,#1e2124)}',
      '.bhc-tour-action-tip{margin-top:10px;padding:7px 10px;border-radius:7px;background:var(--fill-select,rgba(125,217,94,.14));color:var(--brand-text,#7dd95e);font-size:12px;font-weight:700;line-height:1.45}',
      'html[theme=light] .bhc-tour-action-tip,body[theme=light] .bhc-tour-action-tip{background:var(--fill-select,rgba(36,128,70,.1));color:var(--brand-text,#1c7c3e)}',
      '.bhc-tour-status{margin-top:8px;font-size:12px;line-height:1.5;color:var(--text-2,#b5bac1)}',
      'html[theme=light] .bhc-tour-status,body[theme=light] .bhc-tour-status{color:var(--text-2,#4e5058)}',
      '.bhc-tour-error{margin-top:8px;font-size:12.5px;line-height:1.5;color:var(--f-error-text,#f64e54)}',
      '.bhc-tour-progress{margin-top:8px;height:6px;border-radius:999px;overflow:hidden;background:var(--opacity-2,rgba(255,255,255,.14))}',
      'html[theme=light] .bhc-tour-progress,body[theme=light] .bhc-tour-progress{background:var(--opacity-2,rgba(0,0,0,.1))}',
      '.bhc-tour-progress-bar{height:100%;border-radius:999px;background:var(--brand-text,#7dd95e);transition:width .2s ease}',
      'html[theme=light] .bhc-tour-progress-bar,body[theme=light] .bhc-tour-progress-bar{background:var(--brand-text,#1c7c3e)}',
      '.bhc-tour-foot{padding:10px 16px 14px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.bhc-tour-foot-right{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '#bhchat-onboard-host .bhchat-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;height:30px;padding:0 12px;border:none;border-radius:6px;font-family:inherit;font-size:12.5px;font-weight:700;line-height:16px;cursor:pointer;user-select:none;white-space:nowrap;transition:filter .14s ease,opacity .14s ease}',
      '#bhchat-onboard-host .bhchat-btn:hover:not(:disabled){filter:brightness(1.08)}',
      '#bhchat-onboard-host .bhchat-btn:disabled{opacity:.45;cursor:not-allowed;filter:none}',
      '#bhchat-onboard-host .bhchat-btn-primary{background:var(--brand-fill,#248046);color:#fff}',
      '#bhchat-onboard-host .bhchat-btn-secondary{background:var(--fill-button,#43464d);color:var(--text-1,#f2f3f5)}',
      'html[theme=light] #bhchat-onboard-host .bhchat-btn-secondary,body[theme=light] #bhchat-onboard-host .bhchat-btn-secondary{background:var(--fill-button,#e3e5e8);color:var(--text-1,#1e2124)}',
      '#bhchat-onboard-host .bhchat-btn-ghost{background:transparent;color:var(--text-2,#b5bac1);border:1px solid var(--border-2,rgba(255,255,255,.14))}',
      'html[theme=light] #bhchat-onboard-host .bhchat-btn-ghost,body[theme=light] #bhchat-onboard-host .bhchat-btn-ghost{color:var(--text-2,#4e5058);border-color:var(--border-2,rgba(0,0,0,.13))}',
      '#bhchat-onboard-host .bhchat-btn-warn{background:#d98200;color:#fff}',
      '#bhchat-onboard-host .bhchat-btn-danger{background:var(--f-error-fill,#d83c3e);color:#fff}',
    ].join('');
    document.head.appendChild(style);
  }

  function host() {
    var el = document.getElementById(HOST_ID);
    if (el) return el;
    el = document.createElement('div');
    el.id = HOST_ID;
    el.style.display = 'none';
    (document.body || document.documentElement).appendChild(el);
    return el;
  }

  function ensureTourDom(root) {
    if (tourDom && tourDom.root === root && tourDom.popover && tourDom.popover.parentNode === root) {
      return tourDom;
    }
    root.innerHTML = '';

    function makeMask() {
      var piece = document.createElement('div');
      piece.className = 'bhc-tour-mask-piece';
      root.appendChild(piece);
      return piece;
    }

    var topM = makeMask();
    var bottomM = makeMask();
    var leftM = makeMask();
    var rightM = makeMask();

    var ring = document.createElement('div');
    ring.className = 'bhc-tour-ring is-hidden';
    root.appendChild(ring);

    var popover = document.createElement('div');
    popover.className = 'bhc-tour-popover';
    var inner = document.createElement('div');
    inner.className = 'bhc-tour-inner';
    popover.appendChild(inner);
    root.appendChild(popover);

    tourDom = {
      root: root,
      top: topM,
      bottom: bottomM,
      left: leftM,
      right: rightM,
      ring: ring,
      popover: popover,
      inner: inner,
    };
    return tourDom;
  }

  function makeBtn(label, kind, onClick, disabled) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'bhchat-btn bhchat-btn-' + kind;
    btn.textContent = label;
    btn.disabled = !!disabled;
    btn.addEventListener('click', function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      if (disabled) return;
      onClick();
    });
    return btn;
  }

  function appendParagraph(parent, parts) {
    var p = document.createElement('p');
    parts.forEach(function (part) {
      if (typeof part === 'string') {
        p.appendChild(document.createTextNode(part));
      } else if (part && part.strong) {
        var strong = document.createElement('strong');
        strong.textContent = part.strong;
        p.appendChild(strong);
      }
    });
    parent.appendChild(p);
  }

  function buildStepBody(step, spec) {
    var body = document.createElement('div');
    body.className = 'bhc-tour-body';

    if (step === 'welcome') {
      appendParagraph(body, ['欢迎使用 BetterHeyboxChat（下面简称 BHC）。']);
      appendParagraph(body, [
        'BHC 本身只是一个插件框架，各种功能都靠装插件实现。接下来带你认一下设置入口，再把常用插件装上，半分钟就能搞定。',
      ]);
    } else if (step === 'sidebar') {
      appendParagraph(body, [
        '以后打开黑盒语音设置，点左边这里的 ',
        { strong: 'BetterHeyboxChat' },
        ' 就能进来管插件和更新。',
      ]);
    } else if (step === 'goto-market') {
      appendParagraph(body, [
        '插件都在顶部的 ',
        { strong: '插件市场' },
        ' 里，想装什么直接去那儿找。',
      ]);
    } else if (step === 'pick-plugins') {
      appendParagraph(body, [
        '我先帮你勾了几款大家常用的插件（社区主页、屏幕共享弹幕、自定义房间背景等）。不想要的可以直接点掉，想多装也可以自己勾。',
      ]);
    } else if (step === 'click-install') {
      appendParagraph(body, ['选好后点下面这个按钮就能开始安装，装完不会直接重启打断你。']);
      if (state.installing || state.installStatus) {
        var statusEl = document.createElement('div');
        statusEl.className = 'bhc-tour-status';
        statusEl.textContent = state.installStatus || '正在安装…';
        body.appendChild(statusEl);
      }
      if (state.installing) {
        var track = document.createElement('div');
        track.className = 'bhc-tour-progress';
        var bar = document.createElement('div');
        bar.className = 'bhc-tour-progress-bar';
        bar.style.width = state.percent + '%';
        track.appendChild(bar);
        body.appendChild(track);
      }
      if (state.installError) {
        var errEl = document.createElement('div');
        errEl.className = 'bhc-tour-error';
        errEl.textContent = state.installError;
        body.appendChild(errEl);
      }
    } else if (step === 'installed-card') {
      appendParagraph(body, [
        '装好的插件都在这一页管。右边有启停开关，带独立设置的插件会有「设置」按钮，更新和卸载也都在同一行里。',
      ]);
      if (state.installStatus) {
        var doneTip = document.createElement('div');
        doneTip.className = 'bhc-tour-action-tip';
        doneTip.textContent = state.installStatus;
        body.appendChild(doneTip);
      }
      if (state.installError) {
        var partErr = document.createElement('div');
        partErr.className = 'bhc-tour-error';
        partErr.textContent = state.installError;
        body.appendChild(partErr);
      }
    } else if (step === 'restart-banner') {
      appendParagraph(body, [
        '装、卸或者开关插件之后，上面都会出现这个提示条。等手里事忙完再点 ',
        { strong: '立即重启客户端' },
        ' 就行，重启后会自动回到刚才的频道和页面。',
      ]);
    }

    if (spec.actionTip && !(step === 'click-install' && (state.installing || state.installError))) {
      var tip = document.createElement('div');
      tip.className = 'bhc-tour-action-tip';
      tip.textContent = spec.actionTip;
      body.appendChild(tip);
    }

    return body;
  }

  function buildStepFooter(step, spec) {
    var foot = document.createElement('div');
    foot.className = 'bhc-tour-foot';
    foot.appendChild(makeBtn('跳过', 'ghost', skip));

    var right = document.createElement('div');
    right.className = 'bhc-tour-foot-right';

    if (spec.isFinalRestart) {
      right.appendChild(makeBtn('稍后重启', 'secondary', later));
      right.appendChild(makeBtn('立即重启', 'warn', restartNow));
    } else if (step === 'click-install') {
      if (state.installing) {
        right.appendChild(makeBtn('安装中…', 'primary', function () {}, true));
      } else if (state.installError) {
        right.appendChild(makeBtn('重试', 'primary', retryInstall));
      } else {
        right.appendChild(makeBtn('帮我点', 'secondary', assistClickInstall));
      }
    } else if (spec.waitAction) {
      right.appendChild(makeBtn('帮我点', 'secondary', goNext));
    } else {
      right.appendChild(makeBtn(spec.nextLabel || '下一步', 'primary', goNext));
    }

    foot.appendChild(right);
    return foot;
  }

  function setMaskHole(dom, x1, y1, x2, y2, vw, vh) {
    var h = Math.max(0, y2 - y1);
    dom.top.style.top = '0px';
    dom.top.style.left = '0px';
    dom.top.style.width = vw + 'px';
    dom.top.style.height = y1 + 'px';

    dom.bottom.style.top = y2 + 'px';
    dom.bottom.style.left = '0px';
    dom.bottom.style.width = vw + 'px';
    dom.bottom.style.height = Math.max(0, vh - y2) + 'px';

    dom.left.style.top = y1 + 'px';
    dom.left.style.left = '0px';
    dom.left.style.width = x1 + 'px';
    dom.left.style.height = h + 'px';

    dom.right.style.top = y1 + 'px';
    dom.right.style.left = x2 + 'px';
    dom.right.style.width = Math.max(0, vw - x2) + 'px';
    dom.right.style.height = h + 'px';
  }

  function computePopoverPos(rect, popW, popH) {
    var vw = window.innerWidth || 1024;
    var vh = window.innerHeight || 768;
    var gap = 14;
    var margin = 12;
    var top = rect.bottom + gap;
    var left = rect.left;
    if (top + popH > vh - margin) {
      if (rect.right + gap + popW <= vw - margin) {
        left = rect.right + gap;
        top = Math.max(margin, Math.min(rect.top, vh - popH - margin));
      } else if (rect.top - gap - popH >= margin) {
        top = rect.top - gap - popH;
        left = Math.max(margin, Math.min(rect.left, vw - popW - margin));
      } else {
        top = Math.max(margin, vh - popH - margin);
      }
    }
    if (left + popW > vw - margin) left = Math.max(margin, vw - popW - margin);
    if (left < margin) left = margin;
    if (top + popH > vh - margin) top = Math.max(margin, vh - popH - margin);
    if (top < margin) top = margin;
    return { top: Math.round(top), left: Math.round(left) };
  }

  function applyGeometry(allowScrollIntoView) {
    if (!state.active || !tourDom) return;
    var spec = getStepSpec(state.step);
    if (!spec) return;

    var dom = tourDom;
    var vw = window.innerWidth || 1024;
    var vh = window.innerHeight || 768;
    var targetEl = spec.center ? null : findStepTarget(state.step);
    var rect = targetEl && typeof targetEl.getBoundingClientRect === 'function'
      ? targetEl.getBoundingClientRect()
      : null;

    if (spec.center || !rect || !rect.width || !rect.height) {
      dom.popover.classList.add('is-center');
      var popRect = typeof dom.popover.getBoundingClientRect === 'function'
        ? dom.popover.getBoundingClientRect()
        : { height: 200 };
      var popW = Math.min(410, Math.max(240, vw - 24));
      var popH = popRect.height || 200;
      var cx = Math.round(vw / 2);
      var cy = Math.round(vh / 2);
      setMaskHole(dom, cx, cy, cx, cy, vw, vh);
      dom.ring.classList.add('is-hidden');
      dom.ring.style.top = cy + 'px';
      dom.ring.style.left = cx + 'px';
      dom.ring.style.width = '0px';
      dom.ring.style.height = '0px';
      dom.popover.style.top = Math.max(12, Math.round((vh - popH) / 2)) + 'px';
      dom.popover.style.left = Math.max(12, Math.round((vw - popW) / 2)) + 'px';
      return;
    }

    if (
      allowScrollIntoView &&
      state.step === 'pick-plugins' &&
      lastScrolledStep !== 'pick-plugins' &&
      typeof targetEl.scrollIntoView === 'function'
    ) {
      lastScrolledStep = 'pick-plugins';
      try {
        targetEl.scrollIntoView({ block: 'nearest' });
        rect = targetEl.getBoundingClientRect();
      } catch (err) {}
    }

    var pad = 6;
    var x1 = Math.max(0, Math.round(rect.left - pad));
    var y1 = Math.max(0, Math.round(rect.top - pad));
    var x2 = Math.min(vw, Math.round(rect.right + pad));
    var y2 = Math.min(vh, Math.round(rect.bottom + pad));
    if (state.step === 'pick-plugins') {
      var maxY2 = Math.min(y2, vh - 110);
      if (maxY2 > y1 + 80) y2 = maxY2;
    }
    var w = Math.max(0, x2 - x1);
    var h = Math.max(0, y2 - y1);

    setMaskHole(dom, x1, y1, x2, y2, vw, vh);
    dom.ring.classList.remove('is-hidden');
    dom.ring.style.top = y1 + 'px';
    dom.ring.style.left = x1 + 'px';
    dom.ring.style.width = w + 'px';
    dom.ring.style.height = h + 'px';

    dom.popover.classList.remove('is-center');
    var measuredRect = typeof dom.popover.getBoundingClientRect === 'function'
      ? dom.popover.getBoundingClientRect()
      : { width: 344, height: 185 };
    var measuredW = Math.min(344, Math.max(240, vw - 24));
    var measuredH = measuredRect.height || 185;
    var popPos = computePopoverPos({ top: y1, left: x1, right: x2, bottom: y2 }, measuredW, measuredH);
    dom.popover.style.top = popPos.top + 'px';
    dom.popover.style.left = popPos.left + 'px';
  }

  function applyCurrentGeometry(allowScrollIntoView) {
    applyGeometry(allowScrollIntoView);
  }

  function setInstantTransitions(dom, instant) {
    var val = instant ? 'none' : '';
    dom.top.style.transition = val;
    dom.bottom.style.transition = val;
    dom.left.style.transition = val;
    dom.right.style.transition = val;
    dom.ring.style.transition = val;
    dom.popover.style.transition = val;
  }

  function renderStepInner(dom, step, spec, stepChanged) {
    if (stepChanged) {
      dom.inner.classList.remove('is-swapping');
      void dom.inner.offsetWidth;
    }

    dom.inner.innerHTML = '';

    var head = document.createElement('div');
    head.className = 'bhc-tour-head';
    var title = document.createElement('span');
    title.className = 'bhc-tour-title';
    title.textContent = spec.title;
    var badge = document.createElement('span');
    badge.className = 'bhc-tour-step';
    badge.textContent = spec.badge;
    head.appendChild(title);
    head.appendChild(badge);

    dom.inner.appendChild(head);
    dom.inner.appendChild(buildStepBody(step, spec));
    dom.inner.appendChild(buildStepFooter(step, spec));

    if (stepChanged) {
      dom.inner.classList.add('is-swapping');
    }
  }

  function render() {
    injectStyle();
    var root = host();
    if (!state.active) {
      root.classList.remove('is-visible');
      root.style.display = 'none';
      lastRenderedStep = '';
      lastScrolledStep = '';
      return;
    }

    var spec = getStepSpec(state.step);
    if (!spec) {
      finish('done');
      return;
    }

    var wasHidden = root.style.display === 'none' || !root.style.display;
    root.style.display = 'block';
    var dom = ensureTourDom(root);
    var stepChanged = lastRenderedStep !== state.step;
    lastRenderedStep = state.step;

    renderStepInner(dom, state.step, spec, stepChanged);

    if (wasHidden) {
      setInstantTransitions(dom, true);
      applyGeometry(true);
      void dom.popover.offsetWidth;
      setInstantTransitions(dom, false);
      requestFrame(function () {
        if (state.active) root.classList.add('is-visible');
      });
    } else {
      requestFrame(function () {
        applyGeometry(stepChanged);
      });
    }
  }

  function scheduleReposition() {
    if (!state.active || rafId) return;
    rafId = requestFrame(function () {
      rafId = 0;
      if (!state.active) return;
      applyGeometry(false);
    });
  }

  function matchesSelector(el, selector) {
    if (!el || el.nodeType !== 1) return false;
    var fn = el.matches || el.matchesSelector || el.webkitMatchesSelector;
    if (typeof fn === 'function') return fn.call(el, selector);
    if (selector === '[data-tour="tab-market"]') {
      return typeof el.getAttribute === 'function' && el.getAttribute('data-tour') === 'tab-market';
    }
    return false;
  }

  function closestBySelector(el, selector) {
    var cur = el;
    while (cur && cur.nodeType === 1) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  function onDocumentClickCapture(e) {
    if (!state.active || state.aborted) return;
    if (state.step === 'goto-market') {
      var tabEl = closestBySelector(e && e.target, '[data-tour="tab-market"]');
      if (tabEl) {
        enterPickPlugins();
      }
    }
  }

  function isWithinHost(node) {
    var root = document.getElementById(HOST_ID);
    if (!root || !node) return false;
    if (node === root) return true;
    if (typeof root.contains === 'function') return root.contains(node);
    return false;
  }

  function onMutations(mutations) {
    if (!state.active) return;
    for (var i = 0; i < mutations.length; i++) {
      if (!isWithinHost(mutations[i].target)) {
        scheduleReposition();
        return;
      }
    }
  }

  function attachTracking() {
    if (trackingAttached) return;
    trackingAttached = true;
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('resize', scheduleReposition);
      window.addEventListener('scroll', scheduleReposition, true);
    }
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('click', onDocumentClickCapture, true);
    }
    var observeTarget = document.body || document.documentElement;
    if (typeof MutationObserver === 'function' && observeTarget) {
      mutationObserver = new MutationObserver(onMutations);
      try {
        mutationObserver.observe(observeTarget, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'hidden', 'disabled'],
        });
      } catch (err) {
        mutationObserver = null;
      }
    }
  }

  function detachTracking() {
    if (!trackingAttached) return;
    trackingAttached = false;
    if (rafId) {
      cancelFrame(rafId);
      rafId = 0;
    }
    if (typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', scheduleReposition);
      window.removeEventListener('scroll', scheduleReposition, true);
    }
    if (typeof document.removeEventListener === 'function') {
      document.removeEventListener('click', onDocumentClickCapture, true);
    }
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
  }

  function waitSessionReady() {
    return new Promise(function (resolve) {
      if (!window.BHChat.session || typeof window.BHChat.session.restore !== 'function') {
        resolve();
        return;
      }
      if (!isRestoring()) {
        resolve();
        return;
      }
      var done = false;
      function finishWait() {
        if (done) return;
        done = true;
        resolve();
      }
      window.BHChat.on('session-ready', finishWait);
      setTimeout(finishWait, 8000);
    });
  }

  function maybeAutoStart() {
    if (state.active || hasStartedOnce || autoStartChecking) {
      return Promise.resolve();
    }
    autoStartChecking = true;
    return loadRecord()
      .then(function (record) {
        if (state.active || hasStartedOnce) return;
        if (!shouldAutoStart(record, Object.keys(installedIdMap()).length)) return;
        return waitFor(isLoggedIn, 30000).then(function (loggedIn) {
          if (!loggedIn || state.active || hasStartedOnce) return;
          return waitFor(function () {
            return !isScreenSharing();
          }, 120000).then(function (idle) {
            if (!idle || state.active || hasStartedOnce) return;
            return loadRecord().then(function (again) {
              if (state.active || hasStartedOnce) return;
              if (!shouldAutoStart(again, Object.keys(installedIdMap()).length)) return;
              start({ replay: false });
            });
          });
        });
      })
      .then(
        function () {
          autoStartChecking = false;
        },
        function (err) {
          autoStartChecking = false;
          console.warn('[BetterHeyboxChat] onboard autoStart failed:', err);
        },
      );
  }

  function boot() {
    if (bootStarted || !window.BHChat) return;
    bootStarted = true;
    waitSessionReady()
      .then(maybeAutoStart)
      .catch(function (err) {
        console.warn('[BetterHeyboxChat] onboard boot failed:', err);
      });
  }

  function attach() {
    window.BHChat.onboard = {
      recommend: RECOMMENDED.slice(),
      isActive: function () {
        return !!state.active;
      },
      getStep: function () {
        return state.step;
      },
      start: start,
      replay: replay,
      skip: skip,
      finish: finish,
    };
    window.BHChat.on('onboard-run-install', onRunInstallEvent);
    window.BHChat.on('ready', boot);
    if (typeof window.BHChat.onReady === 'function') {
      window.BHChat.onReady(boot);
    }
    window.BHChat.on('session-ready', function () {
      if (bootStarted) maybeAutoStart();
      else boot();
    });
  }

  if (window.BHChat) {
    attach();
    if (document.body) injectStyle();
  }
})();
