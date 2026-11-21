(function () {
  'use strict';

  var PLUGIN_ID = 'marketplace';
  var STORAGE_KEY = 'settings';
  var DEFAULT_MIRROR = 'https://gh.qmqaq.top/';
  var PLUGIN_CONCURRENCY = 4;

  // 组件外非响应式缓存：按 manifest.id 存放含 previewToken 或原始 Buffer 的预览上下文，绝不进入 Vue 响应式对象。
  var rawPreviewCache = typeof Map === 'function' ? new Map() : null;
  var rawPreviewFallback = {};

  function putRawPending(id, entry) {
    if (!id) return;
    if (rawPreviewCache) rawPreviewCache.set(id, entry);
    else rawPreviewFallback[id] = entry;
  }

  function getRawPending(id) {
    if (!id) return null;
    if (rawPreviewCache) return rawPreviewCache.get(id) || null;
    return rawPreviewFallback[id] || null;
  }

  function delRawPending(id) {
    if (!id) return;
    if (rawPreviewCache) rawPreviewCache.delete(id);
    else delete rawPreviewFallback[id];
  }

  function clearRawPending() {
    if (rawPreviewCache) rawPreviewCache.clear();
    rawPreviewFallback = {};
  }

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

  var pendingOnboardIds = null;
  var marketplaceVm = null;

  function pluginsApi() {
    return (window.BHChat && window.BHChat.plugins) || {};
  }

  function sanitize(value, max) {
    var text = value == null ? '' : String(value);
    text = text.replace(/<[^>]*>/g, '').replace(/[<>]/g, '');
    text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
    text = text.replace(/\s+/g, ' ').trim();
    if (max && text.length > max) text = text.slice(0, max);
    return text;
  }

  function stripLeadingV(ver) {
    return String(ver == null ? '' : ver).trim().replace(/^[vV]/, '');
  }

  function rawClientVersion() {
    var fromBhc = window.BHChat && window.BHChat.clientVersion;
    var v = (fromBhc && fromBhc !== 'unknown' ? fromBhc : window.asar_version) || '';
    return stripLeadingV(v);
  }

  function clientVersion() {
    var v = rawClientVersion();
    return /^\d+(?:\.\d+)+/.test(v) ? v : '1.56.0';
  }

  function parseStrictTriplet(ver) {
    var clean = stripLeadingV(ver);
    var m = /^(\d+)\.(\d+)\.(\d+)$/.exec(clean);
    if (!m) return null;
    return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
  }

  function versionNewer(remoteVer, localVer) {
    var r = parseStrictTriplet(remoteVer);
    var l = parseStrictTriplet(localVer);
    if (!r || !l) return false;
    for (var i = 0; i < 3; i++) {
      if (r[i] > l[i]) return true;
      if (r[i] < l[i]) return false;
    }
    return false;
  }

  function parseNumericSegments(ver) {
    var clean = stripLeadingV(ver);
    var m = /^(\d+(?:\.\d+)*)/.exec(clean);
    if (!m) return null;
    return m[1].split('.').map(function (n) {
      return parseInt(n, 10) || 0;
    });
  }

  function isClientVersionSatisfied(currentVer, minRequired) {
    if (!minRequired) return true;
    var minSegs = parseNumericSegments(minRequired);
    if (!minSegs) return true;
    var curSegs = parseNumericSegments(currentVer);
    if (!curSegs) return true;
    var len = Math.max(curSegs.length, minSegs.length);
    for (var i = 0; i < len; i++) {
      var a = curSegs[i] || 0;
      var b = minSegs[i] || 0;
      if (a > b) return true;
      if (a < b) return false;
    }
    return true;
  }

  function toSafeDialogPreview(rawPreview, fallbackUpgrade) {
    if (!rawPreview || !rawPreview.manifest) return null;
    var man = rawPreview.manifest;
    var safeManifest = Object.freeze({
      id: String(man.id || ''),
      name: String(man.name || man.id || ''),
      version: String(man.version || '0.0.0'),
      author: String(man.author || ''),
      repository: String(man.repository || ''),
      desc: String(man.desc || ''),
      minClientVersion: String(man.minClientVersion || ''),
    });
    var fileCount = typeof rawPreview.fileCount === 'number' ? rawPreview.fileCount : 0;
    var totalBytes = typeof rawPreview.totalBytes === 'number' ? rawPreview.totalBytes : 0;
    if ((!fileCount || !totalBytes) && rawPreview.files && typeof rawPreview.files === 'object') {
      var keys = Object.keys(rawPreview.files);
      if (!fileCount) fileCount = keys.length;
      if (!totalBytes) {
        for (var i = 0; i < keys.length; i++) {
          var buf = rawPreview.files[keys[i]];
          if (buf && typeof buf.byteLength === 'number') totalBytes += buf.byteLength;
          else if (buf && typeof buf.length === 'number') totalBytes += buf.length;
        }
      }
    }
    return Object.freeze({
      manifest: safeManifest,
      fileCount: fileCount,
      totalBytes: totalBytes,
      source: String(rawPreview.source || ''),
      previewToken: rawPreview.previewToken ? String(rawPreview.previewToken) : '',
      upgrade: rawPreview.upgrade != null ? !!rawPreview.upgrade : !!fallbackUpgrade,
    });
  }

  function filePathOf(file) {
    if (!file) return '';
    if (file.path) return String(file.path);
    var api = pluginsApi();
    if (!api.getPathForFile) return '';
    try {
      var resolved = api.getPathForFile(file);
      return typeof resolved === 'string' ? resolved : '';
    } catch (err) {
      return '';
    }
  }

  function isZipFile(file) {
    return !!(file && /\.zip$/i.test(file.name || file.path || ''));
  }

  function readZipBuffer(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve(reader.result);
      };
      reader.onerror = function () {
        reject(new Error('读取 zip 失败'));
      };
      reader.readAsArrayBuffer(file);
    });
  }

  function inspectAndPending(file) {
    var api = pluginsApi();
    var osPath = filePathOf(file);
    if (isZipFile(file) && osPath && api.inspectZipPath) {
      return Promise.resolve(api.inspectZipPath(osPath)).then(function (preview) {
        return { preview: preview, zipPath: osPath };
      });
    }
    if (isZipFile(file) && api.inspectZipBuffer) {
      return readZipBuffer(file).then(function (buf) {
        return Promise.resolve(api.inspectZipBuffer(buf)).then(function (preview) {
          return { preview: preview, zipBuffer: buf };
        });
      });
    }
    if (osPath && api.inspectFolderPath) {
      return Promise.resolve(api.inspectFolderPath(osPath)).then(function (preview) {
        return { preview: preview, folderPath: osPath };
      });
    }
    return Promise.resolve({
      preview: { ok: false, error: '无法识别该文件，请选择 zip 或插件文件夹' },
    });
  }

  function fallbackInstallFromPending(pending, opts) {
    var api = pluginsApi();
    opts = opts || {};
    var rawPreview = pending && pending.preview;
    if (pending.remoteId && api.installRemote) {
      return Promise.resolve(
        api.installRemote({
          id: pending.remoteId,
          mirror: opts.mirror,
          clientVersion: clientVersion(),
          localDebug: !!opts.localDebug,
          localRoot: opts.localRoot || '',
          preview: rawPreview || undefined,
        }),
      );
    }
    if (pending.zipPath && api.installZipPath) return Promise.resolve(api.installZipPath(pending.zipPath));
    if (pending.zipBuffer && api.installZipBuffer) return Promise.resolve(api.installZipBuffer(pending.zipBuffer));
    if (pending.folderPath && api.installFolderPath) return Promise.resolve(api.installFolderPath(pending.folderPath));
    if (rawPreview && api.installPreview) return Promise.resolve(api.installPreview(rawPreview));
    return Promise.resolve({ ok: false, error: '安装数据不完整' });
  }

  function installPending(pending, opts) {
    if (!pending) return Promise.resolve({ ok: false, error: '安装数据不完整' });
    var api = pluginsApi();
    opts = opts || {};
    var rawPreview = pending.preview;
    if (rawPreview && rawPreview.previewToken && api.installPreview) {
      return Promise.resolve(api.installPreview(rawPreview)).then(function (res) {
        if (res && res.ok) return res;
        var errMsg = String((res && res.error) || '');
        if (/token|预览|过期|不存在|完整/i.test(errMsg)) {
          return fallbackInstallFromPending(pending, opts);
        }
        return res;
      });
    }
    if (rawPreview && rawPreview.files) {
      if (api.installPreview) return Promise.resolve(api.installPreview(rawPreview));
      if (pending.remoteId && api.installRemote) {
        return Promise.resolve(
          api.installRemote({
            id: pending.remoteId,
            mirror: opts.mirror,
            clientVersion: clientVersion(),
            localDebug: !!opts.localDebug,
            localRoot: opts.localRoot || '',
            preview: rawPreview,
          }),
        );
      }
    }
    return fallbackInstallFromPending(pending, opts);
  }

  function streamInstallRemoteItem(id, opts) {
    var api = pluginsApi();
    opts = opts || {};
    var reqOpts = {
      id: id,
      mirror: opts.mirror,
      clientVersion: clientVersion(),
      localDebug: !!opts.localDebug,
      localRoot: opts.localRoot || '',
    };
    if (api.installRemote) {
      return Promise.resolve(api.installRemote(reqOpts));
    }
    if (api.inspectRemote && api.installPreview) {
      return Promise.resolve(api.inspectRemote(reqOpts)).then(function (rawPreview) {
        if (!rawPreview || !rawPreview.ok) {
          return rawPreview || { ok: false, error: '无法下载插件' };
        }
        return Promise.resolve(api.installPreview(rawPreview));
      });
    }
    return Promise.resolve({ ok: false, error: '在线安装接口不可用' });
  }

  function getNs() {
    if (window.BHChat && window.BHChat.storage && window.BHChat.storage.ns) {
      return window.BHChat.storage.ns(PLUGIN_ID);
    }
    return null;
  }

  function loadSettings() {
    var ns = getNs();
    if (!ns) return Promise.resolve({ mirror: DEFAULT_MIRROR, localDebug: false, localRoot: '' });
    return ns.get(STORAGE_KEY).then(function (saved) {
      saved = saved && typeof saved === 'object' ? saved : {};
      return {
        mirror: typeof saved.mirror === 'string' && saved.mirror.trim() ? saved.mirror.trim() : DEFAULT_MIRROR,
        localDebug: !!saved.localDebug,
        localRoot: typeof saved.localRoot === 'string' ? saved.localRoot.trim() : '',
      };
    });
  }

  function saveSettings(settings) {
    var ns = getNs();
    if (!ns) return Promise.resolve();
    return ns.set(STORAGE_KEY, {
      mirror: (settings.mirror || '').trim() || DEFAULT_MIRROR,
      localDebug: !!settings.localDebug,
      localRoot: (settings.localRoot || '').trim(),
    });
  }

  function cloneMap(src) {
    var next = {};
    Object.keys(src || {}).forEach(function (key) {
      next[key] = src[key];
    });
    return next;
  }

  function hCheck(h, on, disabled) {
    return h('span', { class: { 'bhchat-check': true, on: !!on, 'is-disabled': !!disabled } });
  }

  function buildPanelComponent() {
    return {
      data: function () {
        return {
          status: '',
          error: '',
          dialog: null,
          busy: false,
          catalogSelected: {},
          userSelected: {},
          userPlugins: [],
          catalog: [],
          mirror: DEFAULT_MIRROR,
          localDebug: false,
          localRoot: '',
          loadingCatalog: false,
          progress: null,
          activeTab: 'catalog',
          localDebugExpanded: false,
        };
      },
      created: function () {
        var self = this;
        marketplaceVm = this;
        this.refreshInstalled();
        loadSettings().then(function (settings) {
          self.mirror = settings.mirror || DEFAULT_MIRROR;
          self.localDebug = !!settings.localDebug;
          self.localRoot = settings.localRoot || '';
          self.refreshCatalog();
        });
      },
      mounted: function () {
        var self = this;
        this._onDialogKey = function (e) {
          if (e && e.key === 'Escape') self.onCancelDialog();
        };
        document.addEventListener('keydown', this._onDialogKey);
        if (window.BHChat && window.BHChat.on) {
          this._onPluginChanged = function () {
            self.syncUserPluginsFromRuntime();
          };
          window.BHChat.on('plugin-enabled-changed', this._onPluginChanged);
        }
      },
      beforeDestroy: function () {
        if (this._onDialogKey) document.removeEventListener('keydown', this._onDialogKey);
        if (this._onPluginChanged && window.BHChat && window.BHChat.off) {
          window.BHChat.off('plugin-enabled-changed', this._onPluginChanged);
        }
        clearRawPending();
        if (marketplaceVm === this) marketplaceVm = null;
      },
      methods: {
        progressPercent: function () {
          var p = this.progress;
          if (!p || !p.total) return 0;
          var pct = Math.round((Number(p.current) / Number(p.total)) * 100);
          if (pct < 0) return 0;
          if (pct > 100) return 100;
          return pct;
        },
        setProgress: function (current, total, status) {
          this.progress = { current: current || 0, total: total || 0 };
          if (status != null) this.status = status;
        },
        clearProgress: function (status) {
          this.progress = null;
          if (arguments.length) this.status = status || '';
        },
        renderProgress: function (h) {
          if (!this.progress || !this.progress.total) return null;
          return h('div', { class: 'bhchat-progress' }, [
            h('div', {
              class: 'bhchat-progress-bar',
              style: { width: this.progressPercent() + '%' },
            }),
          ]);
        },
        renderStatus: function (h) {
          if (!this.status && !this.progress) return null;
          var children = [];
          if (this.status) children.push(h('p', { class: 'bhchat-status-text' }, this.status));
          var bar = this.renderProgress(h);
          if (bar) {
            children.push(bar);
            children.push(
              h(
                'div',
                { class: 'bhchat-progress-meta' },
                this.progress.current + ' / ' + this.progress.total,
              ),
            );
          }
          return h(
            'div',
            { class: { 'bhchat-status': true, 'bhchat-status-busy': !!(this.progress && this.progress.total) } },
            children,
          );
        },
        syncUserPluginsFromRuntime: function () {
          var list = (window.BHChat && window.BHChat.listPlugins && window.BHChat.listPlugins()) || [];
          this.userPlugins = list.filter(function (item) {
            return item && item.source === 'user';
          });
        },
        refreshInstalled: function () {
          var list;
          if (window.BHChat && typeof window.BHChat.refreshUserPlugins === 'function') {
            list = window.BHChat.refreshUserPlugins();
          } else if (window.BHChat && typeof window.BHChat.listPlugins === 'function') {
            list = window.BHChat.listPlugins();
          } else {
            list = [];
          }
          this.userPlugins = (list || []).filter(function (item) {
            return item && item.source === 'user';
          });
        },
        refreshUserPlugins: function () {
          this.refreshInstalled();
        },
        installedMap: function () {
          var map = {};
          this.userPlugins.forEach(function (item) {
            map[item.id] = item;
          });
          return map;
        },
        isItemCompatible: function (item) {
          if (!item || !item.minClientVersion) return true;
          return isClientVersionSatisfied(rawClientVersion(), item.minClientVersion);
        },
        compatibleCatalogItems: function () {
          var self = this;
          return (this.catalog || []).filter(function (item) {
            return self.isItemCompatible(item);
          });
        },
        catalogLocalRoot: function () {
          return this.localDebug ? String(this.localRoot || '').trim() : '';
        },
        persistSettings: function (status) {
          var self = this;
          return saveSettings({
            mirror: this.mirror,
            localDebug: this.localDebug,
            localRoot: this.localRoot,
          })
            .then(function () {
              self.clearProgress(status || '');
              self.refreshCatalog();
            })
            .catch(function (err) {
              self.error = (err && err.message) || '保存设置失败';
            });
        },
        refreshCatalog: function () {
          var self = this;
          var api = pluginsApi();
          if (!api.fetchRegistry) {
            this.error = '在线货架接口不可用，请用 Debug 安装器重装';
            return;
          }
          this.loadingCatalog = true;
          this.error = '';
          this.clearProgress(this.catalogLocalRoot() ? '正在读取本地货架…' : '正在拉取货架…');
          Promise.resolve(
            api.fetchRegistry({
              mirror: this.mirror,
              localDebug: this.localDebug,
              localRoot: this.catalogLocalRoot(),
            }),
          )
            .then(function (result) {
              self.loadingCatalog = false;
              if (!result || !result.ok) {
                self.catalog = [];
                self.clearProgress('');
                self.error = (result && result.error) || '拉取货架失败';
                return;
              }
              self.catalog = result.plugins || [];
              self.clearProgress(
                self.catalog.length
                  ? self.localDebug
                    ? '本地货架已更新'
                    : '货架已更新'
                  : '货架是空的',
              );
              self.error = '';
              if (pendingOnboardIds) {
                var toSelect = pendingOnboardIds;
                pendingOnboardIds = null;
                self.applyOnboardSelect(toSelect);
              }
            })
            .catch(function (err) {
              self.loadingCatalog = false;
              self.catalog = [];
              self.clearProgress('');
              self.error = (err && err.message) || '拉取货架失败';
            });
        },
        onSaveMirror: function () {
          this.mirror = sanitize(this.mirror, 300) || DEFAULT_MIRROR;
          this.persistSettings('已保存加速源');
        },
        onToggleLocalDebug: function () {
          this.localDebug = !this.localDebug;
          this.persistSettings(this.localDebug ? '已开启本地调试' : '已关闭本地调试');
        },
        onLocalRootInput: function (e) {
          this.localRoot = e && e.target ? e.target.value : '';
        },
        onPickLocalRoot: function () {
          if (this.$refs.localRootInput) this.$refs.localRootInput.click();
        },
        onSaveLocalRoot: function () {
          this.localRoot = sanitize(this.localRoot, 500);
          this.persistSettings('已保存本地仓路径');
        },
        onLocalRootFolderChange: function (e) {
          var files = e && e.target && e.target.files;
          if (e && e.target) e.target.value = '';
          if (!files || !files.length) return;
          var api = pluginsApi();
          var resolved = api.resolveLocalRoot && api.resolveLocalRoot(filePathOf(files[0]));
          if (!resolved || !resolved.ok) {
            this.error = (resolved && resolved.error) || '无法解析本地插件仓路径';
            this.clearProgress('');
            return;
          }
          this.localRoot = resolved.root;
          this.error = '';
          this.persistSettings('已保存本地仓路径');
        },
        onPickZip: function () {
          if (this.$refs.zipInput) this.$refs.zipInput.click();
        },
        onPickFolder: function () {
          if (this.$refs.folderInput) this.$refs.folderInput.click();
        },
        onZipChange: function (e) {
          var file = e && e.target && e.target.files && e.target.files[0];
          if (e && e.target) e.target.value = '';
          if (file) this.beginInspect(file);
        },
        onFolderChange: function (e) {
          var files = e && e.target && e.target.files;
          if (e && e.target) e.target.value = '';
          if (files && files.length) this.beginInspect(files[0]);
        },
        selectedCatalogIds: function () {
          var self = this;
          var selected = this.catalogSelected || {};
          return (this.catalog || [])
            .filter(function (item) {
              return item && !!selected[item.id] && self.isItemCompatible(item);
            })
            .map(function (item) {
              return item.id;
            });
        },
        selectedUserPlugins: function () {
          var selected = this.userSelected || {};
          return this.userPlugins.filter(function (plugin) {
            return !!selected[plugin.id];
          });
        },
        toggleSelected: function (mapName, id) {
          var next = cloneMap(this[mapName]);
          if (next[id]) delete next[id];
          else next[id] = true;
          this[mapName] = next;
        },
        applyOnboardSelect: function (ids) {
          var self = this;
          var installed = this.installedMap();
          var catalog = this.catalog || [];
          var compatMap = {};
          catalog.forEach(function (item) {
            if (item && item.id && self.isItemCompatible(item)) {
              compatMap[item.id] = true;
            }
          });
          var next = {};
          (ids || []).forEach(function (id) {
            if (installed[id] || !compatMap[id]) return;
            next[id] = true;
          });
          this.catalogSelected = next;
        },
        onToggleCatalog: function (id) {
          var catalog = this.catalog || [];
          for (var i = 0; i < catalog.length; i++) {
            if (catalog[i] && catalog[i].id === id) {
              if (!this.isItemCompatible(catalog[i])) return;
              break;
            }
          }
          this.toggleSelected('catalogSelected', id);
        },
        onToggleUser: function (id) {
          this.toggleSelected('userSelected', id);
        },
        onSelectAllCatalog: function () {
          var compatItems = this.compatibleCatalogItems();
          var ids = compatItems.map(function (item) {
            return item.id;
          });
          var allOn = ids.length > 0 && this.selectedCatalogIds().length === ids.length;
          var next = {};
          if (!allOn) {
            ids.forEach(function (id) {
              next[id] = true;
            });
          }
          this.catalogSelected = next;
        },
        onSelectAllUser: function () {
          var ids = this.userPlugins.map(function (plugin) {
            return plugin.id;
          });
          var allOn = ids.length > 0 && this.selectedUserPlugins().length === ids.length;
          var next = {};
          if (!allOn) {
            ids.forEach(function (id) {
              next[id] = true;
            });
          }
          this.userSelected = next;
        },
        openInstallDialog: function (dialogItems) {
          var frozenList = Object.freeze((dialogItems || []).slice());
          this.dialog = { mode: 'install', items: frozenList };
        },
        stageSinglePreview: function (rawPending) {
          var rawPreview = rawPending && rawPending.preview;
          var safePreview = toSafeDialogPreview(rawPreview, false);
          if (!safePreview || !safePreview.manifest.id) return null;
          var id = safePreview.manifest.id;
          putRawPending(id, rawPending);
          return Object.freeze({
            id: id,
            remoteId: rawPending.remoteId || '',
            preview: safePreview,
          });
        },
        inspectRemoteItem: function (id) {
          var api = pluginsApi();
          return Promise.resolve(
            api.inspectRemote({
              id: id,
              mirror: this.mirror,
              clientVersion: clientVersion(),
              localDebug: this.localDebug,
              localRoot: this.catalogLocalRoot(),
            }),
          ).then(function (rawPreview) {
            if (!rawPreview || !rawPreview.ok) {
              return { ok: false, id: id, error: (rawPreview && rawPreview.error) || '无法下载插件' };
            }
            return {
              ok: true,
              rawPending: { preview: rawPreview, remoteId: id },
            };
          });
        },
        beginInspect: function (file) {
          var self = this;
          this.error = '';
          this.setProgress(0, 1, '正在读取插件信息…');
          inspectAndPending(file)
            .then(function (rawPending) {
              var rawPreview = rawPending && rawPending.preview;
              if (!rawPreview || !rawPreview.ok) {
                self.clearProgress('');
                self.error = (rawPreview && rawPreview.error) || '无法解析插件包';
                return;
              }
              clearRawPending();
              var dialogItem = self.stageSinglePreview(rawPending);
              if (!dialogItem) {
                self.clearProgress('');
                self.error = '无法解析插件清单';
                return;
              }
              self.clearProgress('');
              self.error = '';
              self.openInstallDialog([dialogItem]);
            })
            .catch(function (err) {
              self.clearProgress('');
              self.error = (err && err.message) || '读取失败';
            });
        },
        onInstallRemote: function (item) {
          var self = this;
          if (!this.isItemCompatible(item)) {
            this.error = '当前客户端版本过低，需要 ' + stripLeadingV(item.minClientVersion) + ' 及以上';
            return;
          }
          var api = pluginsApi();
          if (!api.inspectRemote) {
            this.error = '在线安装接口不可用';
            return;
          }
          this.error = '';
          this.setProgress(0, 1, '正在读取 ' + item.id + '…');
          this.inspectRemoteItem(item.id)
            .then(function (result) {
              self.clearProgress('');
              if (!result.ok) {
                self.error = result.error || '无法下载插件';
                return;
              }
              clearRawPending();
              var dialogItem = self.stageSinglePreview(result.rawPending);
              if (!dialogItem) {
                self.error = '无法解析插件清单';
                return;
              }
              self.error = '';
              self.openInstallDialog([dialogItem]);
            })
            .catch(function (err) {
              self.clearProgress('');
              self.error = (err && err.message) || '下载失败';
            });
        },
        onBatchInstall: function () {
          var ids = this.selectedCatalogIds();
          if (!ids.length) {
            this.error = '请先勾选要安装的插件';
            this.clearProgress('');
            return;
          }
          var api = pluginsApi();
          if (!api.installRemote && !api.inspectRemote) {
            this.error = '在线安装接口不可用';
            return;
          }
          var installed = this.installedMap();
          var catalogMap = {};
          (this.catalog || []).forEach(function (entry) {
            if (entry && entry.id) catalogMap[entry.id] = entry;
          });
          clearRawPending();
          var dialogItems = [];
          for (var i = 0; i < ids.length; i++) {
            var entry = catalogMap[ids[i]];
            if (!entry) continue;
            var safePreview = toSafeDialogPreview(
              {
                manifest: entry,
                fileCount: 0,
                totalBytes: 0,
                source: this.localDebug ? 'local' : 'remote',
                previewToken: '',
              },
              !!installed[entry.id],
            );
            if (!safePreview) continue;
            dialogItems.push(
              Object.freeze({
                id: entry.id,
                remoteId: entry.id,
                streamInstall: true,
                preview: safePreview,
              }),
            );
          }
          if (!dialogItems.length) {
            this.error = '没有可安装的已选插件';
            return;
          }
          this.error = '';
          this.clearProgress('');
          this.openInstallDialog(dialogItems);
        },
        onCancelDialog: function () {
          if (this.busy) return;
          clearRawPending();
          this.dialog = null;
        },
        onConfirmInstall: function () {
          var self = this;
          var dialog = this.dialog;
          if (!dialog || dialog.mode !== 'install' || this.busy) return;
          var items = dialog.items || [];
          this.busy = true;
          this.error = '';
          this.setProgress(0, items.length, '正在并发安装 0/' + items.length);
          var okIds = [];
          var errors = [];
          var done = 0;
          var installOpts = {
            mirror: this.mirror,
            localDebug: this.localDebug,
            localRoot: this.catalogLocalRoot(),
          };
          runPool(items, PLUGIN_CONCURRENCY, function (item) {
            var man = item.preview && item.preview.manifest;
            var id = (man && man.id) || item.id || item.remoteId || '';
            var label = sanitize((man && man.name) || id || '插件', 40);
            var cached = getRawPending(id);
            delRawPending(id);
            var task = cached
              ? installPending(cached, installOpts)
              : item.remoteId
                ? streamInstallRemoteItem(item.remoteId, installOpts)
                : Promise.resolve({ ok: false, error: '安装数据不完整' });
            return Promise.resolve(task)
              .catch(function (err) {
                return { ok: false, error: (err && err.message) || '安装失败' };
              })
              .then(function (result) {
                done += 1;
                self.setProgress(
                  done,
                  items.length,
                  '正在并发安装 ' + done + '/' + items.length + '：' + label,
                );
                if (!result || !result.ok) {
                  errors.push(id || '插件');
                  return result;
                }
                okIds.push(result.id || id);
                return result;
              });
          })
            .then(function () {
              clearRawPending();
              self.busy = false;
              if (window.BHChat && typeof window.BHChat.refreshUserPlugins === 'function') {
                window.BHChat.refreshUserPlugins();
              }
              self.refreshInstalled();
              if (!okIds.length) {
                self.error = errors.length ? '安装失败：' + errors.join('、') : '安装失败';
                self.clearProgress('');
                return;
              }
              self.catalogSelected = {};
              self.clearProgress(
                '已安装 ' +
                  okIds.join('、') +
                  '，重启客户端后生效。' +
                  (errors.length ? ' 失败：' + errors.join('、') : ''),
              );
              self.error = errors.length ? '部分插件安装失败：' + errors.join('、') : '';
              self.dialog = { mode: 'restart', afterInstall: true, names: okIds };
            })
            .catch(function (err) {
              clearRawPending();
              self.busy = false;
              self.clearProgress('');
              self.error = (err && err.message) || '安装失败';
            });
        },
        onConfirmUninstall: function () {
          var dialog = this.dialog;
          if (!dialog || dialog.mode !== 'uninstall' || this.busy) return;
          var api = pluginsApi();
          var items = dialog.items || [];
          var okIds = [];
          var errors = [];
          items.forEach(function (item) {
            var plugin = item.plugin;
            if (!plugin) return;
            var result = api.uninstall && api.uninstall(plugin.id);
            if (!result || !result.ok) {
              errors.push(plugin.id);
              return;
            }
            okIds.push(plugin.id);
          });
          if (window.BHChat && typeof window.BHChat.refreshUserPlugins === 'function') {
            window.BHChat.refreshUserPlugins();
          }
          this.refreshInstalled();
          if (!okIds.length) {
            this.error = (errors.length ? '删除失败：' + errors.join('、') : '') || '卸载失败';
            this.clearProgress('');
            return;
          }
          this.dialog = null;
          this.userSelected = {};
          this.clearProgress(
            '已删除 ' +
              okIds.join('、') +
              '，重启客户端后生效。' +
              (errors.length ? ' 失败：' + errors.join('、') : ''),
          );
          this.error = errors.length ? '部分插件删除失败：' + errors.join('、') : '';
        },
        onUninstall: function (plugin) {
          this.dialog = { mode: 'uninstall', items: [{ plugin: plugin }] };
        },
        onBatchDelete: function () {
          var list = this.selectedUserPlugins();
          if (!list.length) {
            this.error = '请先勾选要删除的插件';
            this.clearProgress('');
            return;
          }
          this.error = '';
          this.dialog = {
            mode: 'uninstall',
            items: list.map(function (plugin) {
              return { plugin: plugin };
            }),
          };
        },
        onRestart: function () {
          this.dialog = { mode: 'restart' };
        },
        onConfirmRestart: function () {
          if (!this.dialog || this.dialog.mode !== 'restart') return;
          this.dialog = null;
          if (window.BHChat && window.BHChat.restart) window.BHChat.restart();
        },
        onMirrorInput: function (e) {
          this.mirror = e && e.target ? e.target.value : '';
        },
        onDialogMaskClick: function (e) {
          if (e && e.target === e.currentTarget) this.onCancelDialog();
        },
        stopBubble: function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
        },
        setActiveTab: function (tab) {
          this.activeTab = tab === 'installed' ? 'installed' : 'catalog';
          if (this.activeTab === 'installed') {
            this.refreshInstalled();
          }
        },
        toggleLocalDebug: function () {
          this.localDebugExpanded = !this.localDebugExpanded;
        },
      },
      render: function (h) {
        var self = this;
        var installed = this.installedMap();
        var catalogIds = this.selectedCatalogIds();
        var compatItems = this.compatibleCatalogItems();
        var userSelected = this.selectedUserPlugins();
        var children = [
          h('div', { class: 'bhchat-market-tabs', attrs: { role: 'tablist' } }, [
            h(
              'button',
              {
                class: { 'bhchat-market-tab': true, active: this.activeTab === 'catalog' },
                attrs: {
                  type: 'button',
                  role: 'tab',
                  'aria-selected': this.activeTab === 'catalog' ? 'true' : 'false',
                },
                on: {
                  click: function () {
                    self.setActiveTab('catalog');
                  },
                },
              },
              '在线插件',
            ),
            h(
              'button',
              {
                class: { 'bhchat-market-tab': true, active: this.activeTab === 'installed' },
                attrs: {
                  type: 'button',
                  role: 'tab',
                  'aria-selected': this.activeTab === 'installed' ? 'true' : 'false',
                },
                on: {
                  click: function () {
                    self.setActiveTab('installed');
                  },
                },
              },
              '已安装',
            ),
          ]),
        ];
        var catalogView = [
          h('div', { class: 'cell-title' }, '在线货架'),
          h('input', {
            class: 'bhchat-input',
            attrs: {
              type: 'text',
              placeholder: '加速源 URL 前缀（默认 https://gh.qmqaq.top/）',
              value: this.mirror,
            },
            on: { input: this.onMirrorInput },
          }),
          h('div', { class: 'bhchat-actions' }, [
            h(
              'button',
              {
                class: 'bhchat-btn bhchat-btn-secondary',
                attrs: { type: 'button', disabled: this.loadingCatalog ? 'disabled' : undefined },
                on: { click: this.onSaveMirror },
              },
              '保存加速源',
            ),
            h(
              'button',
              {
                class: 'bhchat-btn bhchat-btn-primary',
                attrs: { type: 'button', disabled: this.loadingCatalog ? 'disabled' : undefined },
                on: { click: this.refreshCatalog },
              },
              this.loadingCatalog ? '拉取中…' : '刷新货架',
            ),
          ]),
          h('div', { class: 'bhchat-market-section-title' }, [
            h('div', { class: 'cell-title' }, '本地调试'),
            h(
              'button',
              {
                class: 'bhchat-btn bhchat-btn-secondary bhchat-debug-toggle',
                attrs: { type: 'button', 'aria-expanded': this.localDebugExpanded ? 'true' : 'false' },
                on: { click: this.toggleLocalDebug },
              },
              this.localDebugExpanded ? '收起' : '展开',
            ),
          ]),
          h('p', { class: 'bhchat-debug-hint' }, '调试用，请勿乱填'),
        ];
        if (this.localDebugExpanded) {
          catalogView.push(
            h(
              'div',
              {
                class: 'row bhchat-row-click',
                on: { click: this.onToggleLocalDebug },
              },
              [
                h('span', '从本地仓读取货架'),
                h('span', { class: { 'bhchat-switch': true, on: !!this.localDebug } }, [
                  h('span', { class: 'bhchat-switch-core' }),
                ]),
              ],
            ),
            h('input', {
              class: 'bhchat-input',
              attrs: {
                type: 'text',
                placeholder: '本地插件仓绝对路径',
                value: this.localRoot,
              },
              on: { input: this.onLocalRootInput },
            }),
            h('div', { class: 'bhchat-actions' }, [
              h(
                'button',
                {
                  class: 'bhchat-btn bhchat-btn-secondary',
                  attrs: { type: 'button' },
                  on: { click: this.onPickLocalRoot },
                },
                '选择目录',
              ),
              h(
                'button',
                {
                  class: 'bhchat-btn bhchat-btn-secondary',
                  attrs: { type: 'button', disabled: this.loadingCatalog ? 'disabled' : undefined },
                  on: { click: this.onSaveLocalRoot },
                },
                '保存本地路径',
              ),
            ]),
            h('input', {
              ref: 'localRootInput',
              class: 'bhchat-file-hidden',
              attrs: {
                type: 'file',
                webkitdirectory: 'webkitdirectory',
                directory: 'directory',
                multiple: 'multiple',
              },
              on: { change: this.onLocalRootFolderChange },
            }),
          );
        }
        var installedView = [];
        if (this.error) catalogView.push(h('p', { class: 'bhchat-warn' }, this.error));
        var catalogStatusNode = this.renderStatus(h);
        if (catalogStatusNode) catalogView.push(catalogStatusNode);
        if (this.catalog.length) {
          var allCompatSelected =
            compatItems.length > 0 && catalogIds.length === compatItems.length;
          catalogView.push(
            h('div', { class: 'bhchat-actions' }, [
              h(
                'button',
                {
                  class: 'bhchat-btn bhchat-btn-secondary',
                  attrs: {
                    type: 'button',
                    disabled: this.busy || !compatItems.length ? 'disabled' : undefined,
                  },
                  on: { click: this.onSelectAllCatalog },
                },
                allCompatSelected ? '取消全选' : '全选',
              ),
              h(
                'button',
                {
                  class: 'bhchat-btn bhchat-btn-primary',
                  attrs: {
                    type: 'button',
                    disabled: this.busy || !catalogIds.length ? 'disabled' : undefined,
                  },
                  on: { click: this.onBatchInstall },
                },
                catalogIds.length ? '批量安装（' + catalogIds.length + '）' : '批量安装',
              ),
            ]),
          );
        }
        var catalogRows = this.catalog.map(function (item) {
          var local = installed[item.id];
          var compat = self.isItemCompatible(item);
          var checked = compat && !!self.catalogSelected[item.id];
          var sub = sanitize(item.author, 40);
          if (item.version) {
            var dispVer = stripLeadingV(item.version);
            sub = (sub ? sub + ' · ' : '') + (/^\d/.test(dispVer) ? 'v' + dispVer : dispVer);
          }
          if (local) {
            sub += versionNewer(item.version, local.version) ? ' · 可更新' : ' · 已安装';
          }
          var textChildren = [
            h('div', sanitize(item.name, 80)),
            h('div', { class: 'bhchat-row-sub' }, sanitize(sub, 100)),
          ];
          if (item.desc) {
            textChildren.push(h('div', { class: 'bhchat-row-desc' }, sanitize(item.desc, 100)));
          }
          if (!compat && item.minClientVersion) {
            textChildren.push(
              h(
                'div',
                { class: 'bhchat-row-incompat' },
                '需要黑盒语音 v' + sanitize(stripLeadingV(item.minClientVersion), 32) + ' 及以上',
              ),
            );
          }
          return h(
            'div',
            {
              class: { row: true, 'bhchat-row-click': compat, 'bhchat-row-disabled': !compat },
              on: compat
                ? {
                    click: function () {
                      self.onToggleCatalog(item.id);
                    },
                  }
                : {},
            },
            [
              hCheck(h, checked, !compat),
              h('div', { class: 'bhchat-row-text' }, textChildren),
              h(
                'button',
                {
                  class: {
                    'bhchat-btn': true,
                    'bhchat-btn-secondary': true,
                    'is-disabled': !compat,
                  },
                  attrs: {
                    type: 'button',
                    disabled: !compat ? 'disabled' : undefined,
                  },
                  on: {
                    click: function (e) {
                      self.stopBubble(e);
                      if (!compat) return;
                      self.onInstallRemote(item);
                    },
                  },
                },
                !compat
                  ? '版本过低'
                  : local
                    ? versionNewer(item.version, local.version)
                      ? '更新'
                      : '重装'
                    : '安装',
              ),
            ],
          );
        });
        catalogView.push(
          h('div', { class: 'bhchat-list bhchat-plugin-list no-reset-scrollbar' }, catalogRows),
        );
        var localInstallView = [
          h('div', { class: 'cell-title' }, '本地安装'),
          h('div', { class: 'bhchat-actions' }, [
            h(
              'button',
              {
                class: 'bhchat-btn bhchat-btn-secondary',
                attrs: { type: 'button' },
                on: { click: this.onPickZip },
              },
              '选择 zip',
            ),
            h(
              'button',
              {
                class: 'bhchat-btn bhchat-btn-secondary',
                attrs: { type: 'button' },
                on: { click: this.onPickFolder },
              },
              '选择文件夹',
            ),
          ]),
        ];
        localInstallView.push(
          h('input', {
            ref: 'zipInput',
            class: 'bhchat-file-hidden',
            attrs: { type: 'file', accept: '.zip,application/zip' },
            on: { change: this.onZipChange },
          }),
        );
        localInstallView.push(
          h('input', {
            ref: 'folderInput',
            class: 'bhchat-file-hidden',
            attrs: {
              type: 'file',
              webkitdirectory: 'webkitdirectory',
              directory: 'directory',
              multiple: 'multiple',
            },
            on: { change: this.onFolderChange },
          }),
        );
        if (this.error) installedView.push(h('p', { class: 'bhchat-warn' }, this.error));
        var installedStatusNode = this.renderStatus(h);
        if (installedStatusNode) installedView.push(installedStatusNode);
        installedView.push(h('div', { class: 'cell-title' }, '用户插件'));
        if (this.userPlugins.length) {
          installedView.push(
            h('div', { class: 'bhchat-actions' }, [
              h(
                'button',
                {
                  class: 'bhchat-btn bhchat-btn-secondary',
                  attrs: { type: 'button' },
                  on: { click: this.onSelectAllUser },
                },
                userSelected.length === this.userPlugins.length ? '取消全选' : '全选',
              ),
              h(
                'button',
                {
                  class: 'bhchat-btn bhchat-btn-danger',
                  attrs: { type: 'button', disabled: !userSelected.length ? 'disabled' : undefined },
                  on: { click: this.onBatchDelete },
                },
                userSelected.length ? '批量删除（' + userSelected.length + '）' : '批量删除',
              ),
            ]),
          );
        }
        var userRows = this.userPlugins.map(function (plugin) {
          var checked = !!self.userSelected[plugin.id];
          return h(
            'div',
            {
              class: 'row bhchat-row-click',
              on: {
                click: function () {
                  self.onToggleUser(plugin.id);
                },
              },
            },
            [
              hCheck(h, checked, false),
              h('div', { class: 'bhchat-row-text' }, [
                h('div', sanitize(plugin.name, 80)),
                h('div', { class: 'bhchat-row-sub' }, sanitize(plugin.id + ' · v' + plugin.version, 80)),
              ]),
              h(
                'button',
                {
                  class: 'bhchat-btn bhchat-btn-danger',
                  attrs: { type: 'button' },
                  on: {
                    click: function (e) {
                      self.stopBubble(e);
                      self.onUninstall(plugin);
                    },
                  },
                },
                '卸载',
              ),
            ],
          );
        });
        installedView.push(
          h(
            'div',
            { class: 'bhchat-list bhchat-plugin-list no-reset-scrollbar' },
            userRows.length ? userRows : [h('p', { class: 'bhchat-hint' }, '还没有安装的用户插件。')],
          ),
        );
        var restartView = h('div', { class: 'bhchat-actions' }, [
          h(
            'button',
            {
              class: 'bhchat-btn bhchat-btn-danger',
              attrs: { type: 'button' },
              on: { click: this.onRestart },
            },
            '立即重启客户端',
          ),
        ]);
        children.push.apply(
          children,
          this.activeTab === 'installed' ? installedView.concat(localInstallView, restartView) : catalogView,
        );
        var dialogNode = this.renderDialog(h);
        if (dialogNode) children.push(dialogNode);
        return h('div', children);
      },
    };
  }

  function attachDialogRender(component) {
    component.methods.renderDialog = function (h) {
      var dialog = this.dialog;
      if (!dialog) return null;
      if (dialog.mode === 'restart') {
        var afterInstall = !!dialog.afterInstall;
        var installed = (dialog.names || [])
          .map(function (id) {
            return sanitize(id, 64);
          })
          .filter(Boolean);
        var restartDesc = afterInstall
          ? (installed.length ? '已安装 ' + installed.join('、') + '，' : '插件已安装，') +
            '重启后才会生效。是否立即重启黑盒语音？通话会先断开，重启后会尽量回到原来的页面和语音频道。'
          : '将立即重启黑盒语音。通话会先断开，重启后会尽量回到原来的页面和语音频道。';
        return h(
          'div',
          { class: 'bhchat-dialog-mask', on: { click: this.onDialogMaskClick } },
          [
            h(
              'div',
              { class: 'bhchat-dialog', on: { click: this.stopBubble } },
              [
                h(
                  'div',
                  { class: 'bhchat-dialog-title' },
                  afterInstall ? '是否立即重启黑盒语音' : '确认重启客户端',
                ),
                h('div', { class: 'bhchat-dialog-body' }, [
                  h('div', { class: 'bhchat-dialog-desc' }, restartDesc),
                ]),
                h('div', { class: 'bhchat-dialog-actions' }, [
                  h(
                    'button',
                    {
                      class: { 'bhchat-btn': true, 'bhchat-btn-danger': true },
                      attrs: { type: 'button' },
                      on: { click: this.onConfirmRestart },
                    },
                    afterInstall ? '立即重启' : '确认重启',
                  ),
                  h(
                    'button',
                    {
                      class: 'bhchat-btn bhchat-btn-secondary',
                      attrs: { type: 'button' },
                      on: { click: this.onCancelDialog },
                    },
                    afterInstall ? '稍后' : '取消',
                  ),
                ]),
              ],
            ),
          ],
        );
      }
      if (!dialog.items || !dialog.items.length) return null;
      var isInstall = dialog.mode === 'install';
      var items = dialog.items;
      var single = items.length === 1;
      var preview = single ? items[0].preview : null;
      var manifest = preview && preview.manifest;
      var plugin = single ? items[0].plugin : null;
      var title = isInstall
        ? single
          ? preview && preview.upgrade
            ? '确认升级插件'
            : '确认安装插件'
          : '确认批量安装（' + items.length + '）'
        : single
          ? '确认删除插件'
          : '确认批量删除（' + items.length + '）';
      var body = [];
      if (isInstall && single && manifest) {
        body.push(
          h('div', { class: 'bhchat-dialog-row' }, [
            h('span', { class: 'bhchat-dialog-label' }, '名称'),
            h('span', { class: 'bhchat-dialog-value' }, sanitize(manifest.name, 80)),
          ]),
        );
        body.push(
          h('div', { class: 'bhchat-dialog-row' }, [
            h('span', { class: 'bhchat-dialog-label' }, 'ID'),
            h('span', { class: 'bhchat-dialog-value' }, sanitize(manifest.id, 64)),
          ]),
        );
        body.push(
          h('div', { class: 'bhchat-dialog-row' }, [
            h('span', { class: 'bhchat-dialog-label' }, '版本'),
            h('span', { class: 'bhchat-dialog-value' }, sanitize(manifest.version, 32)),
          ]),
        );
        body.push(
          h('div', { class: 'bhchat-dialog-row' }, [
            h('span', { class: 'bhchat-dialog-label' }, '作者'),
            h('span', { class: 'bhchat-dialog-value' }, sanitize(manifest.author, 80) || '未知'),
          ]),
        );
        body.push(
          h('div', { class: 'bhchat-dialog-desc' }, sanitize(manifest.desc, 100) || '（无描述）'),
        );
      } else if (isInstall) {
        items.forEach(function (item) {
          var man = item.preview && item.preview.manifest;
          if (!man) return;
          var line =
            sanitize(man.name, 80) +
            ' · ' +
            sanitize(man.id, 64) +
            ' · v' +
            sanitize(stripLeadingV(man.version) || man.version, 32);
          if (item.preview.upgrade) line += ' · 升级';
          body.push(h('div', { class: 'bhchat-dialog-item' }, line));
        });
      } else if (single && plugin) {
        body.push(
          h('div', { class: 'bhchat-dialog-row' }, [
            h('span', { class: 'bhchat-dialog-label' }, '名称'),
            h('span', { class: 'bhchat-dialog-value' }, sanitize(plugin.name, 80)),
          ]),
        );
        body.push(
          h('div', { class: 'bhchat-dialog-row' }, [
            h('span', { class: 'bhchat-dialog-label' }, 'ID'),
            h('span', { class: 'bhchat-dialog-value' }, sanitize(plugin.id, 64)),
          ]),
        );
        body.push(h('div', { class: 'bhchat-dialog-desc' }, '删除后需重启客户端才会从运行中卸下。'));
      } else {
        items.forEach(function (item) {
          var p = item.plugin;
          if (!p) return;
          body.push(
            h('div', { class: 'bhchat-dialog-item' }, sanitize(p.name, 80) + ' · ' + sanitize(p.id, 64)),
          );
        });
      }
      var confirmLabel = isInstall
        ? single
          ? preview && preview.upgrade
            ? '确认升级'
            : '确认安装'
          : '确认安装'
        : '确认删除';
      if (this.busy && isInstall) {
        var progressBar = this.renderProgress(h);
        body.push(
          h('div', { class: 'bhchat-dialog-progress' }, [
            h('div', { class: 'bhchat-dialog-progress-text' }, this.status || '处理中…'),
            progressBar,
            this.progress
              ? h(
                  'div',
                  { class: 'bhchat-progress-meta' },
                  this.progress.current + ' / ' + this.progress.total,
                )
              : null,
          ]),
        );
      }
      var busyLabel =
        this.busy && isInstall && this.progress
          ? '安装中 ' + this.progress.current + '/' + this.progress.total
          : '处理中…';
      return h(
        'div',
        { class: 'bhchat-dialog-mask', on: { click: this.onDialogMaskClick } },
        [
          h(
            'div',
            { class: 'bhchat-dialog', on: { click: this.stopBubble } },
            [
              h('div', { class: 'bhchat-dialog-title' }, title),
              h('div', { class: 'bhchat-dialog-body' }, body),
              h('div', { class: 'bhchat-dialog-actions' }, [
                h(
                  'button',
                  {
                    class: {
                      'bhchat-btn': true,
                      'bhchat-btn-primary': isInstall,
                      'bhchat-btn-danger': !isInstall,
                    },
                    attrs: { type: 'button', disabled: this.busy ? 'disabled' : undefined },
                    on: { click: isInstall ? this.onConfirmInstall : this.onConfirmUninstall },
                  },
                  this.busy ? busyLabel : confirmLabel,
                ),
                h(
                  'button',
                  {
                    class: 'bhchat-btn bhchat-btn-secondary',
                    attrs: { type: 'button', disabled: this.busy ? 'disabled' : undefined },
                    on: { click: this.onCancelDialog },
                  },
                  '取消',
                ),
              ]),
            ],
          ),
        ],
      );
    };
    return component;
  }

  function injectMarketplaceStyle() {
    if (!window.BHChat || !window.BHChat.injectCSS) return;
    window.BHChat.injectCSS(
      [
        '.betterheyboxchat-setting-block .bhchat-input{width:100%;margin:8px 0;padding:6px 8px;border:1px solid var(--opacity-2,rgba(255,255,255,.18));border-radius:6px;background:var(--fill-input,#1f2225);color:var(--text-1,#fff);box-sizing:border-box}',
        '.betterheyboxchat-setting-block .bhchat-market-tabs{display:flex;gap:20px;margin:0 0 18px;border-bottom:1px solid var(--opacity-2,rgba(255,255,255,.12))}',
        '.betterheyboxchat-setting-block .bhchat-market-tab{position:relative;padding:0 0 10px;border:0;background:transparent;color:var(--text-2,#b7bac2);font-size:14px;font-weight:700;cursor:pointer}',
        '.betterheyboxchat-setting-block .bhchat-market-tab.active{color:var(--text-1,#fff)}',
        '.betterheyboxchat-setting-block .bhchat-market-tab.active:after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:2px;border-radius:1px;background:var(--brand-fill,#2d7d46)}',
        '.betterheyboxchat-setting-block .bhchat-market-section-title{display:flex;align-items:center;justify-content:space-between;margin-top:18px}',
        '.betterheyboxchat-setting-block .bhchat-market-section-title .cell-title{margin:0}',
        '.betterheyboxchat-setting-block .bhchat-debug-toggle{padding:4px 8px;font-size:12px}',
        '.betterheyboxchat-setting-block .bhchat-debug-hint{margin:4px 0 8px;color:var(--text-3,#9da2aa);font-size:12px;line-height:18px}',
        '.betterheyboxchat-setting-block .bhchat-market-tabs + .cell-title{margin-top:0}',
        'html[theme=light] .betterheyboxchat-setting-block .bhchat-market-tabs,body[theme=light] .betterheyboxchat-setting-block .bhchat-market-tabs{border-bottom-color:var(--opacity-2,#00000014)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhchat-market-tab,body[theme=light] .betterheyboxchat-setting-block .bhchat-market-tab{color:var(--text-2,#5d626a)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhchat-market-tab.active,body[theme=light] .betterheyboxchat-setting-block .bhchat-market-tab.active{color:var(--text-1,#000)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhchat-input,body[theme=light] .betterheyboxchat-setting-block .bhchat-input{background:var(--fill-input,#e4e6eb);color:var(--text-1,#000);border-color:var(--opacity-2,#00000014)}',
        '.betterheyboxchat-setting-block .bhchat-check{width:16px;height:16px;margin-right:10px;flex-shrink:0;box-sizing:border-box;border-radius:4px;border:1.5px solid var(--text-3,#8b8d94);background:transparent}',
        '.betterheyboxchat-setting-block .bhchat-check.is-disabled{opacity:.35;cursor:not-allowed}',
        '.betterheyboxchat-setting-block .bhchat-check.on{background:var(--brand-fill,#2d7d46);border-color:var(--brand-fill,#2d7d46);box-shadow:inset 0 0 0 2px var(--fill-1,#36393e)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhchat-check.on,body[theme=light] .betterheyboxchat-setting-block .bhchat-check.on{box-shadow:inset 0 0 0 2px var(--fill-1,#fff)}',
        '.betterheyboxchat-setting-block .bhchat-row-disabled{opacity:.65}',
        '.betterheyboxchat-setting-block .bhchat-row-incompat{font-size:12px;line-height:18px;color:var(--f-error-text,#f64e54)}',
        '.bhchat-dialog-mask{position:fixed;inset:0;z-index:12000;display:flex;align-items:center;justify-content:center;background:var(--opacity-s5,rgba(0,0,0,.7))}',
        '.bhchat-dialog{width:min(420px,calc(100vw - 48px));max-height:min(70vh,520px);overflow:auto;padding:20px 20px 16px;border-radius:12px;background:var(--fill-1,#36393e);color:var(--text-1,#fff);box-shadow:0 12px 40px rgba(0,0,0,.4)}',
        'html[theme=light] .bhchat-dialog,body[theme=light] .bhchat-dialog{background:var(--fill-1,#fff);color:var(--text-1,#000);box-shadow:0 12px 40px rgba(0,0,0,.18)}',
        '.bhchat-dialog-title{font-size:16px;font-weight:700;line-height:22px;margin:0 0 14px;color:var(--text-1,#fff)}',
        'html[theme=light] .bhchat-dialog-title,body[theme=light] .bhchat-dialog-title{color:var(--text-1,#000)}',
        '.bhchat-dialog-body{display:flex;flex-direction:column;gap:8px}',
        '.bhchat-dialog-row{display:flex;justify-content:space-between;gap:12px;font-size:13px;line-height:22px}',
        '.bhchat-dialog-label{color:var(--text-2,#d2d3d7);flex-shrink:0}',
        'html[theme=light] .bhchat-dialog-label,body[theme=light] .bhchat-dialog-label{color:var(--text-2,#32373c)}',
        '.bhchat-dialog-value{color:var(--text-1,#fff);text-align:right;word-break:break-all}',
        'html[theme=light] .bhchat-dialog-value,body[theme=light] .bhchat-dialog-value{color:var(--text-1,#000)}',
        '.bhchat-dialog-desc,.bhchat-dialog-item{margin:4px 0 0;font-size:13px;line-height:20px;color:var(--text-2,#d2d3d7);white-space:pre-wrap;word-break:break-word}',
        'html[theme=light] .bhchat-dialog-desc,html[theme=light] .bhchat-dialog-item,body[theme=light] .bhchat-dialog-desc,body[theme=light] .bhchat-dialog-item{color:var(--text-2,#32373c)}',
        '.bhchat-dialog-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:16px 0 0}',
        '.betterheyboxchat-setting-block .bhchat-status{margin:8px 0;padding:10px 12px;border-radius:8px;background:var(--opacity-1,rgba(255,255,255,.06));border:1px solid var(--opacity-2,rgba(255,255,255,.12));box-sizing:border-box}',
        'html[theme=light] .betterheyboxchat-setting-block .bhchat-status,body[theme=light] .betterheyboxchat-setting-block .bhchat-status{background:var(--opacity-1,#0000000a);border-color:var(--opacity-2,#00000014)}',
        '.betterheyboxchat-setting-block .bhchat-status-busy{background:rgba(45,125,70,.18);border-color:var(--brand-fill,#2d7d46)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhchat-status-busy,body[theme=light] .betterheyboxchat-setting-block .bhchat-status-busy{background:rgba(45,125,70,.1)}',
        '.betterheyboxchat-setting-block .bhchat-status-text{margin:0;font-size:13px;font-weight:700;line-height:20px;color:var(--text-1,#fff)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhchat-status-text,body[theme=light] .bhchat-dialog-progress-text,body[theme=light] .betterheyboxchat-setting-block .bhchat-status-text{color:var(--text-1,#000)}',
        '.betterheyboxchat-setting-block .bhchat-progress,.bhchat-dialog .bhchat-progress{margin-top:8px;height:6px;border-radius:3px;overflow:hidden;background:var(--opacity-2,rgba(255,255,255,.14))}',
        'html[theme=light] .betterheyboxchat-setting-block .bhchat-progress,html[theme=light] .bhchat-dialog .bhchat-progress,body[theme=light] .betterheyboxchat-setting-block .bhchat-progress,body[theme=light] .bhchat-dialog .bhchat-progress{background:var(--opacity-2,#00000014)}',
        '.betterheyboxchat-setting-block .bhchat-progress-bar,.bhchat-dialog .bhchat-progress-bar{height:100%;border-radius:3px;background:var(--brand-text,#7dd95e);transition:width .2s ease}',
        '.betterheyboxchat-setting-block .bhchat-progress-meta,.bhchat-dialog .bhchat-progress-meta{margin-top:6px;font-size:12px;line-height:16px;color:var(--text-2,#d2d3d7)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhchat-progress-meta,html[theme=light] .bhchat-dialog .bhchat-progress-meta,body[theme=light] .betterheyboxchat-setting-block .bhchat-progress-meta,body[theme=light] .bhchat-dialog .bhchat-progress-meta{color:var(--text-2,#32373c)}',
        '.bhchat-dialog-progress{margin-top:10px;padding-top:10px;border-top:1px solid var(--opacity-2,rgba(255,255,255,.12))}',
        'html[theme=light] .bhchat-dialog-progress,body[theme=light] .bhchat-dialog-progress{border-top-color:var(--opacity-2,#00000014)}',
        '.bhchat-dialog-progress-text{margin:0 0 8px;font-size:13px;font-weight:700;line-height:20px;color:var(--text-1,#fff)}',
        'html[theme=light] .bhchat-dialog-progress-text,body[theme=light] .bhchat-dialog-progress-text{color:var(--text-1,#000)}',
      ].join(''),
      PLUGIN_ID,
    );
  }

  function activate() {
    injectMarketplaceStyle();
    if (!window.BHChat || !window.BHChat.registerPanel) return;
    if (window.BHChat.on) {
      window.BHChat.on('onboard-select-catalog', function (ids) {
        if (
          marketplaceVm &&
          marketplaceVm.applyOnboardSelect &&
          marketplaceVm.catalog &&
          marketplaceVm.catalog.length &&
          !marketplaceVm.loadingCatalog
        ) {
          pendingOnboardIds = null;
          marketplaceVm.applyOnboardSelect(ids);
        } else {
          pendingOnboardIds = ids || null;
        }
      });
    }
    window.BHChat.registerPanel({
      id: PLUGIN_ID,
      title: '插件市场',
      component: attachDialogRender(buildPanelComponent()),
    });
  }

  if (window.BHChat) {
    window.BHChat.onReady(activate);
  }
})();
