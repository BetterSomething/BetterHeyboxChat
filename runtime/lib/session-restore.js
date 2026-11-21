/**
 * installer / 设置页重启后，回到原来的页面和语音频道。
 * 普通点图标启动不恢复。逻辑函数可在 Node 里单独测。
 */
(function (root) {
  'use strict';

  var TTL_MS = 15 * 60 * 1000;
  var SNAPSHOT_KEY = 'bhchat.session.last';
  var INTENT_KEY = 'bhchat.session.intent';
  var INTENT_FILE = 'session-restore.intent';
  var SAVE_DEBOUNCE_MS = 300;
  var JUMP_WAIT_MS = 20000;
  var SAME_ROOM_TEXT_WAIT_MS = 3000;
  var JUMP_POLL_MS = 250;
  var SKIP_ROUTE_NAMES = { room: 1, home: 1, main: 1 };

  function isFresh(snapshot, now) {
    if (!snapshot || typeof snapshot.savedAt !== 'number') return false;
    now = typeof now === 'number' ? now : Date.now();
    var age = now - snapshot.savedAt;
    return age >= 0 && age <= TTL_MS;
  }

  function collectSnapshot(input) {
    input = input || {};
    var voiceId = input.voiceChannelId ? String(input.voiceChannelId) : '';
    var voiceRoom = input.voiceRoomId ? String(input.voiceRoomId) : '';
    return {
      v: 1,
      savedAt: typeof input.now === 'number' ? input.now : Date.now(),
      view: {
        name: input.routeName ? String(input.routeName) : '',
        path: input.routePath ? String(input.routePath) : '',
        roomId: input.roomId ? String(input.roomId) : '',
        textChannelId: input.textChannelId ? String(input.textChannelId) : '',
      },
      voice: voiceId
        ? { roomId: voiceRoom || (input.roomId ? String(input.roomId) : ''), channelId: voiceId }
        : null,
    };
  }

  function isDefaultPath(path) {
    return !path || path === '/' || path === '/app' || path === '/app/' || path === '/home';
  }

  function isNavigationDuplicated(err) {
    if (!err) return false;
    if (err.name === 'NavigationDuplicated') return true;
    var msg = String(err.message || err || '');
    return (
      msg.indexOf('Avoided redundant navigation') !== -1 ||
      msg.indexOf('NavigationDuplicated') !== -1
    );
  }

  function buildPlan(snapshot) {
    var steps = [];
    if (!snapshot) return steps;
    var view = snapshot.view || {};
    var voice = snapshot.voice;
    var hasVoice = !!(voice && voice.roomId && voice.channelId);
    var sameRoom = !!(
      hasVoice &&
      view.roomId &&
      String(voice.roomId) === String(view.roomId)
    );

    if (hasVoice) {
      steps.push({
        type: 'voice',
        roomId: String(voice.roomId),
        channelId: String(voice.channelId),
      });
    }

    if (view.roomId && view.textChannelId) {
      if (sameRoom && String(view.textChannelId) === String(voice.channelId)) {
        // 同房间且文字视图就是该语音频道本身：单次语音进房即可，避免重复跳转互顶
      } else if (sameRoom) {
        steps.push({
          type: 'text',
          roomId: String(view.roomId),
          channelId: String(view.textChannelId),
          sameRoomWithVoice: true,
        });
      } else {
        steps.push({
          type: 'text',
          roomId: String(view.roomId),
          channelId: String(view.textChannelId),
        });
      }
    } else if (view.roomId && !sameRoom) {
      steps.push({ type: 'room', roomId: String(view.roomId) });
    }

    if (view.name && !SKIP_ROUTE_NAMES[view.name]) {
      steps.push({
        type: 'route',
        name: String(view.name),
        path: view.path ? String(view.path) : '',
      });
    } else if (!view.roomId && view.path && !isDefaultPath(view.path) && !SKIP_ROUTE_NAMES[view.name]) {
      steps.push({
        type: 'route',
        name: view.name ? String(view.name) : '',
        path: String(view.path),
      });
    }
    return steps;
  }

  function shouldRestore(hasIntent, snapshot, now) {
    return !!hasIntent && isFresh(snapshot, now);
  }

  var exported = {
    TTL_MS: TTL_MS,
    SNAPSHOT_KEY: SNAPSHOT_KEY,
    INTENT_FILE: INTENT_FILE,
    isFresh: isFresh,
    collectSnapshot: collectSnapshot,
    buildPlan: buildPlan,
    shouldRestore: shouldRestore,
    isNavigationDuplicated: isNavigationDuplicated,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }

  if (typeof window === 'undefined' || !window.BHChat) {
    return;
  }

  var saveTimer = null;
  var restoring = false;
  var originalRestart = window.BHChat.restart;

  function safeRequire(modName) {
    if (typeof require !== 'function') return null;
    try {
      return require(modName);
    } catch (err) {
      return null;
    }
  }

  function getAppVue() {
    var app = document.getElementById('app');
    return (app && app.__vue__) || null;
  }

  function walkVue(vm, depth, visit) {
    if (!vm || depth > 8) return null;
    var hit = visit(vm);
    if (hit) return hit;
    var kids = vm.$children || [];
    for (var i = 0; i < kids.length; i++) {
      var found = walkVue(kids[i], depth + 1, visit);
      if (found) return found;
    }
    return null;
  }

  function getRouter() {
    return walkVue(getAppVue(), 0, function (vm) {
      return vm.$router || null;
    });
  }

  function readRoute() {
    var fromRouter = walkVue(getAppVue(), 0, function (vm) {
      return vm.$route || null;
    });
    if (fromRouter) {
      return { name: fromRouter.name || '', path: fromRouter.path || fromRouter.fullPath || '' };
    }
    var hash = (window.location && window.location.hash) || '';
    return { name: '', path: hash.replace(/^#/, '') };
  }

  function getterValue(key) {
    var store = window.BHChat.getStore && window.BHChat.getStore();
    if (!store) return null;
    if (store.getters && store.getters[key] !== undefined) return store.getters[key];
    return null;
  }

  function idOf(obj, key) {
    if (!obj || obj[key] == null || obj[key] === '') return '';
    return String(obj[key]);
  }

  function readLiveInput() {
    var route = readRoute();
    var room = getterValue('cur_room_data') || {};
    var text = getterValue('cur_text_channel_data') || {};
    var voice = getterValue('cur_channel_data') || {};
    return {
      now: Date.now(),
      routeName: route.name,
      routePath: route.path,
      roomId: idOf(room, 'room_id'),
      textChannelId: idOf(text, 'channel_id'),
      voiceRoomId: idOf(voice, 'room_id'),
      voiceChannelId: idOf(voice, 'channel_id'),
    };
  }

  function dataRoot() {
    try {
      var plugins = window.BHChat && window.BHChat.plugins;
      if (plugins && typeof plugins.dataRoot === 'function') {
        return plugins.dataRoot() || '';
      }
      var preload = window.bhchatPreload && window.bhchatPreload.plugins;
      if (preload && typeof preload.dataRoot === 'function') {
        return preload.dataRoot() || '';
      }
    } catch (err) {}
    return '';
  }

  function intentPath() {
    var rootDir = dataRoot();
    if (!rootDir) return '';
    try {
      var pathMod = safeRequire('path');
      if (!pathMod) return '';
      return pathMod.join(rootDir, INTENT_FILE);
    } catch (err) {
      return '';
    }
  }

  function writeIntentFile() {
    try {
      var fs = safeRequire('fs');
      var pathMod = safeRequire('path');
      if (!fs || !pathMod) return false;
      var p = intentPath();
      if (!p) return false;
      fs.mkdirSync(pathMod.dirname(p), { recursive: true });
      fs.writeFileSync(p, String(Date.now()));
      return true;
    } catch (err) {
      return false;
    }
  }

  function hasIntentFile() {
    try {
      var fs = safeRequire('fs');
      if (!fs) return false;
      var p = intentPath();
      return !!(p && fs.existsSync(p));
    } catch (err) {
      return false;
    }
  }

  function clearIntentFile() {
    try {
      var fs = safeRequire('fs');
      if (!fs) return false;
      var p = intentPath();
      if (!p || !fs.existsSync(p)) return false;
      fs.unlinkSync(p);
      return true;
    } catch (err) {
      return false;
    }
  }

  function storageGet(key) {
    var storage = window.BHChat && window.BHChat.storage;
    if (!storage || typeof storage.get !== 'function') return Promise.resolve(null);
    return Promise.resolve(storage.get(key)).catch(function () {
      return null;
    });
  }

  function storageSet(key, value) {
    var storage = window.BHChat && window.BHChat.storage;
    if (!storage || typeof storage.set !== 'function') return Promise.resolve();
    return Promise.resolve(storage.set(key, value)).catch(function () {});
  }

  function storageDel(key) {
    var storage = window.BHChat && window.BHChat.storage;
    if (!storage || typeof storage.del !== 'function') return Promise.resolve();
    return Promise.resolve(storage.del(key)).catch(function () {});
  }

  function persistLive() {
    if (restoring) return Promise.resolve();
    return storageSet(SNAPSHOT_KEY, collectSnapshot(readLiveInput()));
  }

  function scheduleSave() {
    if (restoring) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      saveTimer = null;
      persistLive();
    }, SAVE_DEBOUNCE_MS);
  }

  function markRestart() {
    writeIntentFile();
    return persistLive().then(function () {
      return storageSet(INTENT_KEY, Date.now());
    });
  }

  function peekIntent() {
    var fromFile = hasIntentFile();
    return storageGet(INTENT_KEY).then(function (value) {
      return fromFile || value != null;
    });
  }

  function clearIntent() {
    clearIntentFile();
    return storageDel(INTENT_KEY);
  }

  function getOfficialBus() {
    var req = window.__bhchat_require__;
    if (typeof req !== 'function') return null;
    var id =
      typeof window.__bhchat_resolve_id__ === 'function'
        ? window.__bhchat_resolve_id__('EVENT_BUS')
        : '';
    if (!id) return null;
    try {
      var mod = req(id);
      var bus = mod && (mod.A || mod.default || mod);
      if (bus && (typeof bus.$jump === 'function' || typeof bus.$emit === 'function')) return bus;
    } catch (err) {
      return null;
    }
    return null;
  }

  function toastError(message) {
    var vm = walkVue(getAppVue(), 0, function (node) {
      return node.$toast ? node : null;
    });
    if (vm && vm.$toast && typeof vm.$toast.error === 'function') {
      try {
        vm.$toast.error(message);
        return;
      } catch (err) {
        /* ignore */
      }
    }
    console.warn('[BetterHeyboxChat]', message);
  }

  function waitFor(pred, timeout) {
    return new Promise(function (resolve) {
      if (pred()) {
        resolve(true);
        return;
      }
      var startedAt = Date.now();
      var timer = setInterval(function () {
        if (pred()) {
          clearInterval(timer);
          resolve(true);
        } else if (Date.now() - startedAt >= timeout) {
          clearInterval(timer);
          resolve(false);
        }
      }, JUMP_POLL_MS);
    });
  }

  function canJump() {
    var bus = getOfficialBus();
    if (!bus || typeof bus.$jump !== 'function') return false;
    var store = window.BHChat.getStore && window.BHChat.getStore();
    if (!store || !store.getters) return false;
    if (!store.getters.is_login) return false;
    if (!store.getters.ws_id) return false;
    return true;
  }

  function jumpTo(roomId, channelId) {
    var bus = getOfficialBus();
    if (!bus || typeof bus.$jump !== 'function') return false;
    var payload = { room_id: roomId };
    if (channelId) payload.channel_id = channelId;
    bus.$jump(payload, 'bhchat-restore');
    return true;
  }

  function joinChannel(roomId, channelId) {
    var bus = getOfficialBus();
    if (!bus || typeof bus.$emit !== 'function') return false;
    bus.$emit('Join_Room_Or_Channel', { room_id: roomId, channel_id: channelId || '' });
    return true;
  }

  function pushSingleTarget(router, target) {
    try {
      return Promise.resolve(router.push(target)).then(
        function () {
          return true;
        },
        function (err) {
          return isNavigationDuplicated(err);
        },
      );
    } catch (err) {
      return Promise.resolve(isNavigationDuplicated(err));
    }
  }

  function pushRoute(step) {
    var router = getRouter();
    if (!router || typeof router.push !== 'function') return Promise.resolve(false);
    var target =
      step.name && router.hasRoute && router.hasRoute(step.name)
        ? { name: step.name }
        : step.path
          ? step.path
          : null;
    if (!target) return Promise.resolve(false);
    return pushSingleTarget(router, target).then(function (ok) {
      if (ok) return true;
      if (step.path && target !== step.path) {
        return pushSingleTarget(router, step.path);
      }
      return false;
    });
  }

  function isAtTargetState(snapshot) {
    if (!snapshot) return false;
    var voice = snapshot.voice;
    var view = snapshot.view || {};
    var curVoice = getterValue('cur_channel_data') || {};
    var curRoom = getterValue('cur_room_data') || {};
    var curText = getterValue('cur_text_channel_data') || {};
    var curVoiceId = idOf(curVoice, 'channel_id');
    var curRoomId = idOf(curRoom, 'room_id');
    var curTextId = idOf(curText, 'channel_id');

    if (voice && voice.channelId && curVoiceId === String(voice.channelId)) {
      return true;
    }
    if (view.textChannelId && curTextId === String(view.textChannelId)) {
      return true;
    }
    if (view.roomId && curRoomId === String(view.roomId)) {
      return true;
    }
    if (voice && voice.roomId && curRoomId === String(voice.roomId)) {
      return true;
    }
    if (!voice && !view.roomId && (view.name || view.path)) {
      var curRoute = readRoute();
      if (view.name && curRoute.name === String(view.name)) return true;
      if (view.path && curRoute.path === String(view.path)) return true;
    }
    return false;
  }

  function applyPlan(steps, snapshot) {
    var chain = Promise.resolve(true);
    steps.forEach(function (step) {
      chain = chain.then(function (ok) {
        if (!ok && !isAtTargetState(snapshot)) return false;
        if (step.type === 'voice') {
          if (idOf(getterValue('cur_channel_data'), 'channel_id') === step.channelId) {
            return true;
          }
          if (!jumpTo(step.roomId, step.channelId)) return false;
          return waitFor(function () {
            return idOf(getterValue('cur_channel_data'), 'channel_id') === step.channelId;
          }, JUMP_WAIT_MS);
        }
        if (step.type === 'text') {
          if (idOf(getterValue('cur_text_channel_data'), 'channel_id') === step.channelId) {
            return true;
          }
          var curVoice = getterValue('cur_channel_data') || {};
          var voiceInSameRoom =
            !!idOf(curVoice, 'channel_id') &&
            (step.sameRoomWithVoice || idOf(curVoice, 'room_id') === step.roomId);
          var alreadyInRoom = idOf(getterValue('cur_room_data'), 'room_id') === step.roomId;

          if (voiceInSameRoom) {
            // 语音频道已就位时绝不再次调用 $jump 以免把刚连上的语音顶断
            if (alreadyInRoom && idOf(curVoice, 'channel_id') !== step.channelId) {
              joinChannel(step.roomId, step.channelId);
              return waitFor(function () {
                return idOf(getterValue('cur_text_channel_data'), 'channel_id') === step.channelId;
              }, SAME_ROOM_TEXT_WAIT_MS).then(function () {
                return true;
              });
            }
            return true;
          }

          if (alreadyInRoom) {
            if (!joinChannel(step.roomId, step.channelId)) return false;
          } else if (!jumpTo(step.roomId, step.channelId)) {
            return false;
          }
          return waitFor(function () {
            return (
              idOf(getterValue('cur_text_channel_data'), 'channel_id') === step.channelId ||
              idOf(getterValue('cur_room_data'), 'room_id') === step.roomId
            );
          }, JUMP_WAIT_MS);
        }
        if (step.type === 'room') {
          if (idOf(getterValue('cur_room_data'), 'room_id') === step.roomId) {
            return true;
          }
          if (!jumpTo(step.roomId, '')) return false;
          return waitFor(function () {
            return idOf(getterValue('cur_room_data'), 'room_id') === step.roomId;
          }, JUMP_WAIT_MS);
        }
        if (step.type === 'route') {
          return waitFor(function () {
            var router = getRouter();
            return !!(
              router &&
              (!step.name || !router.hasRoute || router.hasRoute(step.name) || step.path)
            );
          }, 5000).then(function () {
            return pushRoute(step);
          });
        }
        return true;
      });
    });
    return chain.then(function (ok) {
      if (ok) return true;
      return isAtTargetState(snapshot);
    });
  }

  function tryRestore() {
    var activeSnapshot = null;
    var hadIntent = false;
    return peekIntent()
      .then(function (hasIntent) {
        hadIntent = !!hasIntent;
        return storageGet(SNAPSHOT_KEY).then(function (snapshot) {
          activeSnapshot = snapshot;
          if (!shouldRestore(hasIntent, snapshot, Date.now())) {
            console.log(
              '[BetterHeyboxChat] session restore skipped:',
              hasIntent ? 'stale-or-missing' : 'no-intent',
            );
            return null;
          }
          var steps = buildPlan(snapshot);
          if (!steps.length) {
            console.log('[BetterHeyboxChat] session restore skipped: empty-plan');
            return null;
          }
          console.log('[BetterHeyboxChat] session restore', steps);
          if (isAtTargetState(snapshot)) {
            return true;
          }
          return waitFor(canJump, JUMP_WAIT_MS).then(function (ready) {
            if (!ready) return isAtTargetState(snapshot);
            return applyPlan(steps, snapshot);
          });
        });
      })
      .then(
        function (ok) {
          var finalize = hadIntent ? clearIntent() : Promise.resolve();
          return finalize.then(function () {
            if (ok === false && !isAtTargetState(activeSnapshot)) {
              toastError('未能回到原来的频道');
              return false;
            }
            return ok === false ? true : ok;
          });
        },
        function (err) {
          console.warn('[BetterHeyboxChat] session restore failed:', err);
          var finalize = hadIntent ? clearIntent() : Promise.resolve();
          return finalize.then(function () {
            if (isAtTargetState(activeSnapshot)) return true;
            toastError('未能回到原来的频道');
            return false;
          });
        },
      );
  }

  function startWatch() {
    window.addEventListener('hashchange', scheduleSave);
    var router = getRouter();
    if (router && typeof router.afterEach === 'function') {
      router.afterEach(function () {
        scheduleSave();
      });
    }
    if (window.BHChat.watch) {
      window.BHChat.watch(function () {
        var room = getterValue('cur_room_data') || {};
        var text = getterValue('cur_text_channel_data') || {};
        var voice = getterValue('cur_channel_data') || {};
        return [
          idOf(room, 'room_id'),
          idOf(text, 'channel_id'),
          idOf(voice, 'room_id'),
          idOf(voice, 'channel_id'),
        ].join('|');
      }, scheduleSave);
    }
    persistLive();
  }

  function wrappedRestart() {
    return markRestart().then(function () {
      if (typeof originalRestart === 'function') return originalRestart();
      if (window.electronAPI && typeof window.electronAPI.restartApp === 'function') {
        return window.electronAPI.restartApp();
      }
      return Promise.reject(new Error('electronAPI.restartApp 不可用'));
    });
  }

  window.BHChat.restart = wrappedRestart;
  window.BHChat.session = {
    capture: persistLive,
    restore: tryRestore,
    markRestart: markRestart,
    isRestoring: function () {
      return !!restoring;
    },
  };

  function beginRestoreOnReady() {
    if (restoring) return;
    restoring = true;
    tryRestore().then(function () {
      restoring = false;
      startWatch();
      window.BHChat.emit('session-ready');
    });
  }

  window.BHChat.on('ready', beginRestoreOnReady);
})(typeof window !== 'undefined' ? window : this);
