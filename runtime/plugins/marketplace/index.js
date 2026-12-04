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
  var pendingBatchMode = null;
  var pendingUpgradeIds = null;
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

  function safeHttpUrl(value) {
    if (!value || typeof value !== 'string') return '';
    try {
      var parsed = new URL(value);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href;
    } catch (err) {
      return '';
    }
    return '';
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
    if (!ns) return Promise.resolve({ mirror: '', localDebug: false, localRoot: '' });
    return ns.get(STORAGE_KEY).then(function (saved) {
      saved = saved && typeof saved === 'object' ? saved : {};
      return {
        mirror: typeof saved.mirror === 'string' ? saved.mirror.trim() : '',
        localDebug: !!saved.localDebug,
        localRoot: typeof saved.localRoot === 'string' ? saved.localRoot.trim() : '',
      };
    });
  }

  function saveSettings(settings) {
    var ns = getNs();
    if (!ns) return Promise.resolve();
    return ns.set(STORAGE_KEY, {
      mirror: (settings.mirror || '').trim(),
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

  function hMarketCheckbox(h, checked, disabled) {
    return h(
      'span',
      {
        class: {
          'bhc-checkbox': true,
          checked: !!checked,
          'is-disabled': !!disabled,
        },
        attrs: { 'aria-hidden': 'true' },
      },
      checked ? '✓' : '',
    );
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
          userPlugins: [],
          catalog: [],
          mirror: '',
          localDebug: false,
          localRoot: '',
          loadingCatalog: false,
          sourceReport: null,
          probingSources: false,
          progress: null,
          searchQuery: '',
          filterMode: 'all',
          sourceDrawerOpen: false,
          batchMode: false,
          panelIds: [],
        };
      },
      created: function () {
        var self = this;
        marketplaceVm = this;
        this.refreshInstalled();
        this.syncPanels();
        if (pendingBatchMode !== null) {
          this.setBatchMode(pendingBatchMode);
          pendingBatchMode = null;
        }
        loadSettings().then(function (settings) {
          self.mirror = settings.mirror || '';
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
          this._onPanelRegistered = function () {
            self.syncPanels();
          };
          window.BHChat.on('plugin-enabled-changed', this._onPluginChanged);
          window.BHChat.on('panel-registered', this._onPanelRegistered);
        }
      },
      activated: function () {
        this.syncUserPluginsFromRuntime();
        this.syncPanels();
      },
      beforeDestroy: function () {
        if (this._onDialogKey) document.removeEventListener('keydown', this._onDialogKey);
        if (window.BHChat && window.BHChat.off) {
          if (this._onPluginChanged) {
            window.BHChat.off('plugin-enabled-changed', this._onPluginChanged);
          }
          if (this._onPanelRegistered) {
            window.BHChat.off('panel-registered', this._onPanelRegistered);
          }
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
        syncPanels: function () {
          var list = (window.BHChat && window.BHChat.listPanels && window.BHChat.listPanels()) || [];
          this.panelIds = list
            .map(function (p) {
              return p && p.id ? String(p.id) : '';
            })
            .filter(Boolean);
        },
        hasPluginPanel: function (id) {
          if (!id) return false;
          if (window.BHChat && typeof window.BHChat.listPanels === 'function') {
            var panels = window.BHChat.listPanels() || [];
            for (var i = 0; i < panels.length; i++) {
              if (panels[i] && panels[i].id === id) return true;
            }
            return false;
          }
          return this.panelIds.indexOf(id) !== -1;
        },
        onOpenPluginPanel: function (id) {
          if (!id || !window.BHChat || typeof window.BHChat.openPanel !== 'function') return;
          window.BHChat.openPanel(id);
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
        filteredCatalogItems: function () {
          var q = String(this.searchQuery || '').trim().toLowerCase();
          var installed = this.installedMap();
          var mode = this.filterMode;
          return (this.catalog || []).filter(function (item) {
            if (!item || !item.id) return false;
            var local = installed[item.id];
            var hasUpdate = !!(local && versionNewer(item.version, local.version));
            if (mode === 'uninstalled' && local) return false;
            if (mode === 'updatable' && !hasUpdate) return false;
            if (!q) return true;
            var name = String(item.name || '').toLowerCase();
            var id = String(item.id || '').toLowerCase();
            var desc = String(item.desc || '').toLowerCase();
            return name.indexOf(q) !== -1 || id.indexOf(q) !== -1 || desc.indexOf(q) !== -1;
          });
        },
        catalogLocalRoot: function () {
          return this.localDebug ? String(this.localRoot || '').trim() : '';
        },
        emitCatalogSync: function () {
          if (!window.BHChat) return;
          var snapshot = (this.catalog || []).slice();
          window.BHChat._marketplaceCatalog = snapshot;
          if (typeof window.BHChat.emit === 'function') {
            window.BHChat.emit('marketplace-catalog', {
              catalog: snapshot,
              settings: {
                mirror: this.mirror,
                localDebug: !!this.localDebug,
                localRoot: this.localRoot || '',
              },
            });
          }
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
              self.emitCatalogSync();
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
              self.syncSourceReport();
              if (!result || !result.ok) {
                self.catalog = [];
                self.emitCatalogSync();
                self.clearProgress('');
                self.error = (result && result.error) || '拉取货架失败';
                return;
              }
              self.catalog = result.plugins || [];
              self.emitCatalogSync();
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
              if (pendingUpgradeIds) {
                var toUpgrade = pendingUpgradeIds;
                pendingUpgradeIds = null;
                self.handleUpgradeRequest(toUpgrade);
              }
            })
            .catch(function (err) {
              self.loadingCatalog = false;
              self.syncSourceReport();
              self.catalog = [];
              self.emitCatalogSync();
              self.clearProgress('');
              self.error = (err && err.message) || '拉取货架失败';
            });
        },
        onSearchInput: function (e) {
          this.searchQuery = e && e.target ? e.target.value : '';
        },
        setFilterMode: function (mode) {
          this.filterMode = mode === 'uninstalled' || mode === 'updatable' ? mode : 'all';
        },
        syncSourceReport: function () {
          var api = pluginsApi();
          if (api && typeof api.getSourceReport === 'function') {
            this.sourceReport = api.getSourceReport({ mirror: this.mirror });
          }
        },
        needsFullSourceProbe: function (report) {
          if (!report || !Array.isArray(report.results) || !report.results.length) {
            return true;
          }
          if (report.scope !== 'probe') {
            return true;
          }
          if (report.hasAllSources === false) {
            return true;
          }
          var expected = Number(report.expectedCount) || 7;
          return report.results.length < expected;
        },
        onProbeSources: function () {
          var self = this;
          var api = pluginsApi();
          if (this.probingSources) return;
          if (!api || typeof api.probeSources !== 'function') {
            this.error = '测速接口未就绪，请重启或重装客户端后再试';
            return;
          }
          this.probingSources = true;
          Promise.resolve(api.probeSources({ mirror: this.mirror }))
            .then(function (report) {
              self.probingSources = false;
              if (report && report.results) {
                self.sourceReport = report;
              } else {
                self.syncSourceReport();
              }
            })
            .catch(function (err) {
              self.probingSources = false;
              self.error = (err && err.message) || '多源测速失败';
              self.syncSourceReport();
            });
        },
        toggleSourceDrawer: function () {
          this.sourceDrawerOpen = !this.sourceDrawerOpen;
          if (this.sourceDrawerOpen) {
            this.syncSourceReport();
            if (this.needsFullSourceProbe(this.sourceReport)) {
              this.onProbeSources();
            }
          }
        },
        setBatchMode: function (on) {
          this.batchMode = !!on;
          if (!this.batchMode) {
            this.catalogSelected = {};
          }
        },
        onToggleBatchMode: function () {
          this.setBatchMode(!this.batchMode);
        },
        onMirrorInput: function (e) {
          this.mirror = e && e.target ? e.target.value : '';
        },
        onSaveMirror: function () {
          this.mirror = sanitize(this.mirror, 300);
          this.persistSettings(this.mirror ? '已保存自定义附加加速源' : '已切换为纯自动多源优选');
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
        toggleSelected: function (mapName, id) {
          var next = cloneMap(this[mapName]);
          if (next[id]) delete next[id];
          else next[id] = true;
          this[mapName] = next;
        },
        applyOnboardSelect: function (ids) {
          var self = this;
          this.batchMode = true;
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
          if (!this.batchMode) return;
          var catalog = this.catalog || [];
          for (var i = 0; i < catalog.length; i++) {
            if (catalog[i] && catalog[i].id === id) {
              if (!this.isItemCompatible(catalog[i])) return;
              break;
            }
          }
          this.toggleSelected('catalogSelected', id);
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
        openInstallDialog: function (dialogItems) {
          var frozenList = Object.freeze((dialogItems || []).slice());
          this.dialog = { mode: 'install', items: frozenList };
        },
        stageSinglePreview: function (rawPending) {
          var rawPreview = rawPending && rawPending.preview;
          var safePreview = toSafeDialogPreview(rawPreview, !!(rawPending && rawPending.upgrade));
          if (!safePreview || !safePreview.manifest.id) return null;
          var id = safePreview.manifest.id;
          putRawPending(id, rawPending);
          return Object.freeze({
            id: id,
            remoteId: rawPending.remoteId || '',
            preview: safePreview,
          });
        },
        inspectRemoteItem: function (id, isUpgrade) {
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
              rawPending: { preview: rawPreview, remoteId: id, upgrade: !!isUpgrade },
            };
          });
        },
        onInstallRemote: function (item) {
          var self = this;
          if (!item || !item.id) return;
          if (!this.isItemCompatible(item)) {
            this.error = '当前客户端版本过低，需要 ' + stripLeadingV(item.minClientVersion) + ' 及以上';
            return;
          }
          var api = pluginsApi();
          if (!api.inspectRemote) {
            if (api.installRemote) {
              this.openStreamInstallDialog([item.id]);
              return;
            }
            this.error = '在线安装接口不可用';
            return;
          }
          var local = this.installedMap()[item.id];
          var isUpgrade = !!(local && versionNewer(item.version, local.version));
          this.error = '';
          this.setProgress(0, 1, '正在读取 ' + sanitize(item.name || item.id, 40) + '…');
          this.inspectRemoteItem(item.id, isUpgrade)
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
        openStreamInstallDialog: function (ids) {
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
          for (var i = 0; i < (ids || []).length; i++) {
            var entry = catalogMap[ids[i]];
            if (!entry || !this.isItemCompatible(entry)) continue;
            var local = installed[entry.id];
            var isUpgrade = !!(local && versionNewer(entry.version, local.version));
            var safePreview = toSafeDialogPreview(
              {
                manifest: entry,
                fileCount: 0,
                totalBytes: 0,
                source: this.localDebug ? 'local' : 'remote',
                previewToken: '',
              },
              isUpgrade,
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
        handleUpgradeRequest: function (ids) {
          var list = (ids || []).filter(Boolean);
          if (!list.length) return;
          if (list.length === 1) {
            var targetId = list[0];
            var catalog = this.catalog || [];
            for (var i = 0; i < catalog.length; i++) {
              if (catalog[i] && catalog[i].id === targetId) {
                this.onInstallRemote(catalog[i]);
                return;
              }
            }
          }
          this.openStreamInstallDialog(list);
        },
        onBatchInstall: function () {
          var ids = this.selectedCatalogIds();
          if (!ids.length) {
            this.error = '请先勾选要安装的插件';
            this.clearProgress('');
            return;
          }
          if (
            window.BHChat &&
            window.BHChat.onboard &&
            typeof window.BHChat.onboard.isActive === 'function' &&
            window.BHChat.onboard.isActive()
          ) {
            this.error = '';
            this.clearProgress('');
            if (typeof window.BHChat.emit === 'function') {
              window.BHChat.emit('onboard-run-install', ids.slice());
            }
            return;
          }
          this.openStreamInstallDialog(ids);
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
              self.refreshInstalled();
              if (!okIds.length) {
                self.error = errors.length ? '安装失败：' + errors.join('、') : '安装失败';
                self.clearProgress('');
                return;
              }
              self.catalogSelected = {};
              self.batchMode = false;
              self.dialog = null;
              self.clearProgress(
                '已安装 ' +
                  okIds.join('、') +
                  '，重启客户端后生效。' +
                  (errors.length ? ' 失败：' + errors.join('、') : ''),
              );
              self.error = errors.length ? '部分插件安装失败：' + errors.join('、') : '';
            })
            .catch(function (err) {
              clearRawPending();
              self.busy = false;
              self.clearProgress('');
              self.error = (err && err.message) || '安装失败';
            });
        },
        onDialogMaskClick: function (e) {
          if (e && e.target === e.currentTarget) this.onCancelDialog();
        },
        stopBubble: function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
        },
      },
      render: function (h) {
        var self = this;
        var installed = this.installedMap();
        var filteredItems = this.filteredCatalogItems();
        var compatItems = this.compatibleCatalogItems();
        var catalogIds = this.selectedCatalogIds();
        var allCompatSelected =
          compatItems.length > 0 && catalogIds.length === compatItems.length;

        var leftControls = [
          h('input', {
            class: 'bhc-input bhc-search',
            attrs: {
              type: 'text',
              placeholder: '搜索插件市场…',
              value: this.searchQuery,
            },
            domProps: { value: this.searchQuery },
            on: { input: this.onSearchInput },
          }),
          h('div', { class: 'bhc-filter-pills' }, [
            h(
              'button',
              {
                class: { 'bhc-filter-pill': true, active: this.filterMode === 'all' },
                attrs: { type: 'button' },
                on: {
                  click: function () {
                    self.setFilterMode('all');
                  },
                },
              },
              this.catalog.length ? '全部 (' + this.catalog.length + ')' : '全部',
            ),
            h(
              'button',
              {
                class: { 'bhc-filter-pill': true, active: this.filterMode === 'uninstalled' },
                attrs: { type: 'button' },
                on: {
                  click: function () {
                    self.setFilterMode('uninstalled');
                  },
                },
              },
              '未安装',
            ),
            h(
              'button',
              {
                class: { 'bhc-filter-pill': true, active: this.filterMode === 'updatable' },
                attrs: { type: 'button' },
                on: {
                  click: function () {
                    self.setFilterMode('updatable');
                  },
                },
              },
              '可更新',
            ),
          ]),
        ];
        if (this.localDebug) {
          leftControls.push(
            h('span', { class: 'bhc-status-tag pending' }, '本地调试源已开启'),
          );
        }

        var toolbar = h('div', { class: 'bhc-toolbar' }, [
          h('div', { class: 'bhc-toolbar-left' }, leftControls),
          h('div', { class: 'bhc-toolbar-right' }, [
            h(
              'button',
              {
                class: {
                  btn: true,
                  'btn-sm': true,
                  'btn-primary': this.batchMode,
                  'btn-ghost': !this.batchMode,
                },
                attrs: { type: 'button' },
                on: { click: this.onToggleBatchMode },
              },
              this.batchMode ? '退出多选' : '批量安装',
            ),
            h(
              'button',
              {
                class: 'btn btn-sm btn-secondary',
                attrs: { type: 'button', disabled: this.loadingCatalog ? 'disabled' : undefined },
                on: { click: this.refreshCatalog },
              },
              this.loadingCatalog ? '拉取中…' : '刷新',
            ),
            h(
              'button',
              {
                class: {
                  btn: true,
                  'btn-sm': true,
                  'btn-primary': this.sourceDrawerOpen,
                  'btn-secondary': !this.sourceDrawerOpen,
                },
                attrs: {
                  type: 'button',
                  'aria-expanded': this.sourceDrawerOpen ? 'true' : 'false',
                },
                on: { click: this.toggleSourceDrawer },
              },
              '源与本地调试 ' + (this.sourceDrawerOpen ? '▴' : '▾'),
            ),
          ]),
        ]);

        var children = [toolbar];

        if (this.sourceDrawerOpen) {
          var report = this.sourceReport || {};
          var reportResults = Array.isArray(report.results) ? report.results : [];
          var winnerItem = reportResults.find(function (item) {
            return report.winner && item.name === report.winner && item.ok;
          });
          var winnerSummary = this.probingSources
            ? '正在并发测速中…'
            : report.winnerLabel
              ? '当前自动选优：' +
                report.winnerLabel +
                (winnerItem && winnerItem.latencyMs ? ' · ' + winnerItem.latencyMs + 'ms' : '')
              : '尚未测速（点击右侧按钮开始）';

          children.push(
            h('div', { class: 'bhc-drawer' }, [
              h('div', { class: 'bhc-drawer-row' }, [
                h('div', [
                  h('div', { class: 'bhc-drawer-label' }, '自定义附加加速源（可选）'),
                  h(
                    'div',
                    { class: 'bhc-drawer-sub' },
                    '留空时自动并发测速优选 BHC 主站和 GitHub 镜像源, 填写后将额外加入候选池',
                  ),
                ]),
                h('div', { class: 'bhc-drawer-controls' }, [
                  h('input', {
                    class: 'bhc-input bhc-drawer-input',
                    attrs: {
                      type: 'text',
                      placeholder: '例如 https://gh-proxy.com/（可留空）',
                      value: this.mirror,
                    },
                    domProps: { value: this.mirror },
                    on: { input: this.onMirrorInput },
                  }),
                  h(
                    'button',
                    {
                      class: 'btn btn-sm btn-primary',
                      attrs: { type: 'button', disabled: this.loadingCatalog ? 'disabled' : undefined },
                      on: { click: this.onSaveMirror },
                    },
                    '保存',
                  ),
                ]),
              ]),
              h('div', { class: 'bhc-drawer-row bhc-drawer-divider' }, [
                h('div', [
                  h('div', { class: 'bhc-drawer-label' }, '多源测速状态'),
                  h('div', { class: 'bhc-drawer-sub' }, winnerSummary),
                ]),
                h(
                  'button',
                  {
                    class: 'btn btn-sm btn-secondary',
                    attrs: { type: 'button', disabled: this.probingSources ? 'disabled' : undefined },
                    on: { click: this.onProbeSources },
                  },
                  this.probingSources ? '测速中…' : '立即测速',
                ),
              ]),
              reportResults.length
                ? h(
                    'div',
                    { class: 'bhc-source-list' },
                    reportResults.map(function (item) {
                      var isWinner = report.winner && item.name === report.winner && item.ok;
                      var cls = {
                        'bhc-source-chip': true,
                        'is-winner': !!isWinner,
                        'is-ok': !!item.ok && !isWinner,
                        'is-fail': !item.ok,
                      };
                      var text = item.ok
                        ? (item.label || item.name) + ' · ' + item.latencyMs + 'ms' + (isWinner ? '（已选优）' : '')
                        : (item.label || item.name) + ' · 不可达';
                      return h(
                        'span',
                        {
                          class: cls,
                          attrs: { title: item.error || item.name || '' },
                        },
                        text,
                      );
                    }),
                  )
                : null,
              h('div', { class: 'bhc-drawer-row bhc-drawer-divider' }, [
                h('div', [
                  h('div', { class: 'bhc-drawer-label' }, '本地插件仓调试（开发者用）'),
                  h(
                    'div',
                    { class: 'bhc-drawer-sub' },
                    '打开后只从本地文件夹读插件，不会再去网上拉',
                  ),
                ]),
                h('button', {
                  class: { 'bhc-switch': true, on: !!this.localDebug },
                  attrs: {
                    type: 'button',
                    role: 'switch',
                    'aria-checked': this.localDebug ? 'true' : 'false',
                  },
                  on: { click: this.onToggleLocalDebug },
                }),
              ]),
              h('div', { class: 'bhc-drawer-row' }, [
                h('input', {
                  class: 'bhc-input bhc-drawer-input',
                  attrs: {
                    type: 'text',
                    placeholder: '本地插件仓绝对路径，例如 G:\\DevProject\\BetterHeyboxChat-plugins',
                    value: this.localRoot,
                  },
                  domProps: { value: this.localRoot },
                  on: { input: this.onLocalRootInput },
                }),
                h(
                  'button',
                  {
                    class: 'btn btn-sm btn-secondary',
                    attrs: { type: 'button' },
                    on: { click: this.onPickLocalRoot },
                  },
                  '选择目录',
                ),
                h(
                  'button',
                  {
                    class: 'btn btn-sm btn-primary',
                    attrs: { type: 'button', disabled: this.loadingCatalog ? 'disabled' : undefined },
                    on: { click: this.onSaveLocalRoot },
                  },
                  '保存',
                ),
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
              ]),
            ]),
          );
        }

        if (this.error) {
          children.push(h('p', { class: 'bhchat-warn' }, this.error));
        }

        var statusNode = this.renderStatus(h);
        if (statusNode) children.push(statusNode);

        if (!filteredItems.length) {
          var emptyMsg = this.loadingCatalog
            ? '正在加载插件市场…'
            : !this.catalog.length
              ? '暂无可显示的货架插件，点击「刷新」重试。'
              : '当前筛选条件下没有可显示的插件。';
          children.push(
            h(
              'div',
              { class: 'empty-state', attrs: { 'data-tour': 'market-list' } },
              emptyMsg,
            ),
          );
        } else {
          var catalogRows = filteredItems.map(function (item) {
            var local = installed[item.id];
            var compat = self.isItemCompatible(item);
            var hasUpdate = !!(local && versionNewer(item.version, local.version));
            var checked = self.batchMode && compat && !!self.catalogSelected[item.id];
            var selectable = self.batchMode && compat;

            var titleRow = [
              h('span', { class: 'bhc-plugin-name' }, sanitize(item.name || item.id, 80)),
            ];
            if (item.version) {
              var dispVer = stripLeadingV(item.version);
              titleRow.push(
                h(
                  'span',
                  { class: 'bhc-plugin-ver' },
                  sanitize(/^\d/.test(dispVer) ? 'v' + dispVer : dispVer, 32),
                ),
              );
            }
            if (!compat && item.minClientVersion) {
              titleRow.push(
                h(
                  'span',
                  { class: 'bhc-status-tag danger' },
                  '需黑盒语音 v' + sanitize(stripLeadingV(item.minClientVersion), 32) + '+',
                ),
              );
            } else if (hasUpdate) {
              titleRow.push(
                h(
                  'span',
                  { class: 'bhc-status-tag update' },
                  '可更新（当前 v' + sanitize(stripLeadingV(local.version) || local.version, 32) + '）',
                ),
              );
            } else if (local) {
              titleRow.push(h('span', { class: 'bhc-status-tag running' }, '已安装'));
            }

            var metaChildren = [
              h('span', '作者：' + (sanitize(item.author, 40) || '未知')),
              h('span', 'ID：' + sanitize(item.id, 64)),
            ];
            var repoUrl = safeHttpUrl(item.repository || item.repo);
            if (repoUrl) {
              metaChildren.push(
                h(
                  'a',
                  {
                    class: 'bhc-link',
                    attrs: { href: repoUrl, target: '_blank', rel: 'noopener noreferrer' },
                    on: {
                      click: function (e) {
                        if (e && e.preventDefault) e.preventDefault();
                        self.stopBubble(e);
                        window.open(repoUrl, '_blank');
                      },
                    },
                  },
                  '仓库主页',
                ),
              );
            }

            var mainChildren = [
              h('div', { class: 'bhc-plugin-title-row' }, titleRow),
            ];
            if (item.desc) {
              mainChildren.push(
                h('div', { class: 'bhc-plugin-desc' }, sanitize(item.desc, 140)),
              );
            }
            mainChildren.push(h('div', { class: 'bhc-plugin-meta' }, metaChildren));

            var actionNodes = [];
            if (!compat) {
              actionNodes.push(
                h(
                  'button',
                  {
                    class: 'btn btn-sm btn-secondary',
                    attrs: { type: 'button', disabled: 'disabled' },
                    on: { click: self.stopBubble },
                  },
                  '版本过低',
                ),
              );
            } else {
              if (local && local.loaded && self.hasPluginPanel(item.id)) {
                actionNodes.push(
                  h(
                    'button',
                    {
                      class: 'btn btn-sm btn-secondary',
                      attrs: { type: 'button' },
                      on: {
                        click: function (e) {
                          self.stopBubble(e);
                          self.onOpenPluginPanel(item.id);
                        },
                      },
                    },
                    '设置 ›',
                  ),
                );
              }
              var btnLabel = hasUpdate ? '更新' : local ? '重装' : '安装';
              var btnClass = hasUpdate || !local ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-ghost';
              actionNodes.push(
                h(
                  'button',
                  {
                    class: btnClass,
                    attrs: { type: 'button' },
                    on: {
                      click: function (e) {
                        self.stopBubble(e);
                        self.onInstallRemote(item);
                      },
                    },
                  },
                  btnLabel,
                ),
              );
            }

            var cardChildren = [];
            if (self.batchMode) {
              cardChildren.push(hMarketCheckbox(h, checked, !compat));
            }
            cardChildren.push(h('div', { class: 'bhc-plugin-main' }, mainChildren));
            cardChildren.push(h('div', { class: 'bhc-plugin-actions' }, actionNodes));

            return h(
              'div',
              {
                key: item.id,
                attrs: { 'data-id': item.id },
                class: {
                  'bhc-plugin-card': true,
                  'is-disabled-card': !compat,
                  'is-selectable': selectable,
                  'is-selected': checked,
                },
                on: selectable
                  ? {
                      click: function () {
                        self.onToggleCatalog(item.id);
                      },
                    }
                  : {},
              },
              cardChildren,
            );
          });

          children.push(
            h(
              'div',
              {
                class: 'bhc-plugin-grid',
                attrs: { 'data-tour': 'market-list' },
              },
              catalogRows,
            ),
          );
        }

        if (this.batchMode) {
          children.push(
            h('div', { class: 'bhc-batch-bar' }, [
              h(
                'span',
                { class: 'bhc-batch-summary' },
                '已勾选 ' + catalogIds.length + ' 个插件',
              ),
              h('div', { class: 'bhc-batch-actions' }, [
                h(
                  'button',
                  {
                    class: 'btn btn-sm btn-secondary',
                    attrs: {
                      type: 'button',
                      disabled: this.busy || !compatItems.length ? 'disabled' : undefined,
                    },
                    on: { click: this.onSelectAllCatalog },
                  },
                  allCompatSelected ? '取消全选' : '全选兼容项',
                ),
                h(
                  'button',
                  {
                    class: 'btn btn-sm btn-primary',
                    attrs: {
                      type: 'button',
                      'data-tour': 'batch-install-btn',
                      disabled: this.busy || !catalogIds.length ? 'disabled' : undefined,
                    },
                    on: { click: this.onBatchInstall },
                  },
                  '批量安装 (' + catalogIds.length + ')',
                ),
              ]),
            ]),
          );
        }

        var dialogNode = this.renderDialog(h);
        if (dialogNode) children.push(dialogNode);
        return h('div', { class: 'bhc-market-root' }, children);
      },
    };
  }

  function attachDialogRender(component) {
    component.methods.renderDialog = function (h) {
      var dialog = this.dialog;
      if (!dialog || dialog.mode !== 'install') return null;
      if (!dialog.items || !dialog.items.length) return null;
      var items = dialog.items;
      var single = items.length === 1;
      var preview = single ? items[0].preview : null;
      var manifest = preview && preview.manifest;
      var title = single
        ? preview && preview.upgrade
          ? '确认升级插件'
          : '确认安装插件'
        : '确认批量安装（' + items.length + '）';
      var body = [];
      if (single && manifest) {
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
          h('div', { class: 'bhchat-dialog-desc' }, sanitize(manifest.desc, 140) || '（无描述）'),
        );
      } else {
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
      }
      if (this.error) {
        body.push(h('p', { class: 'bhchat-warn' }, this.error));
      }
      if (this.busy) {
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
      var confirmLabel = single
        ? preview && preview.upgrade
          ? '确认升级'
          : '确认安装'
        : '确认安装';
      var busyLabel =
        this.busy && this.progress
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
                    class: 'bhchat-btn bhchat-btn-primary',
                    attrs: { type: 'button', disabled: this.busy ? 'disabled' : undefined },
                    on: { click: this.onConfirmInstall },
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
        '.betterheyboxchat-setting-block .bhc-market-root{position:relative}',
        '.betterheyboxchat-setting-block .bhc-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:14px}',
        '.betterheyboxchat-setting-block .bhc-toolbar-left{display:flex;align-items:center;gap:8px;flex:1;min-width:220px;flex-wrap:wrap}',
        '.betterheyboxchat-setting-block .bhc-toolbar-right{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
        '.betterheyboxchat-setting-block .bhc-input{height:33px;padding:0 11px;border-radius:7px;border:1px solid var(--border-2,var(--opacity-2,rgba(255,255,255,.14)));background:var(--fill-input,#1e1f22);color:var(--text-1,#f2f3f5);font-family:inherit;font-size:13px;outline:none;box-sizing:border-box;transition:border-color .15s}',
        '.betterheyboxchat-setting-block .bhc-input:focus{border-color:var(--brand-text,#7dd95e)}',
        '.betterheyboxchat-setting-block .bhc-search{width:220px;max-width:100%}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-input,body[theme=light] .betterheyboxchat-setting-block .bhc-input{background:var(--fill-input,#ebedef);color:var(--text-1,#1e2124);border-color:var(--border-2,var(--opacity-2,rgba(0,0,0,.13)))}',
        '.betterheyboxchat-setting-block .bhc-filter-pills{display:inline-flex;background:var(--fill-2,#232428);padding:3px;border-radius:7px;border:1px solid var(--border-1,var(--opacity-1,rgba(255,255,255,.08)));gap:2px}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-filter-pills,body[theme=light] .betterheyboxchat-setting-block .bhc-filter-pills{background:var(--fill-2,#f2f3f5);border-color:var(--border-1,var(--opacity-1,rgba(0,0,0,.07)))}',
        '.betterheyboxchat-setting-block .bhc-filter-pill{border:none;background:transparent;color:var(--text-2,#b5bac1);font-family:inherit;font-size:12px;font-weight:600;padding:4px 10px;border-radius:5px;cursor:pointer}',
        '.betterheyboxchat-setting-block .bhc-filter-pill.active{background:var(--fill-card,#313338);color:var(--text-1,#f2f3f5);box-shadow:0 1px 2px rgba(0,0,0,.12)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-filter-pill,body[theme=light] .betterheyboxchat-setting-block .bhc-filter-pill{color:var(--text-2,#4e5058)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-filter-pill.active,body[theme=light] .betterheyboxchat-setting-block .bhc-filter-pill.active{background:var(--fill-card,#fff);color:var(--text-1,#1e2124)}',
        '.betterheyboxchat-setting-block .btn{appearance:none;-webkit-appearance:none;border:none;border-radius:6px;height:32px;padding:0 13px;font-family:inherit;font-size:12.5px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;transition:filter .14s,background .14s,opacity .14s;user-select:none;white-space:nowrap}',
        '.betterheyboxchat-setting-block .btn:hover:not(:disabled){filter:brightness(1.08)}',
        '.betterheyboxchat-setting-block .btn:disabled{opacity:.45;cursor:not-allowed}',
        '.betterheyboxchat-setting-block .btn-sm{height:28px;padding:0 10px;font-size:12px}',
        '.betterheyboxchat-setting-block .btn-primary{background:var(--brand-fill,#248046);color:#fff}',
        '.betterheyboxchat-setting-block .btn-secondary{background:var(--fill-button,#43464d);color:var(--text-1,#f2f3f5)}',
        'html[theme=light] .betterheyboxchat-setting-block .btn-secondary,body[theme=light] .betterheyboxchat-setting-block .btn-secondary{background:var(--fill-button,#e3e5e8);color:var(--text-1,#1e2124)}',
        '.betterheyboxchat-setting-block .btn-ghost{background:transparent;color:var(--text-2,#b5bac1);border:1px solid var(--border-2,var(--opacity-2,rgba(255,255,255,.14)))}',
        'html[theme=light] .betterheyboxchat-setting-block .btn-ghost,body[theme=light] .betterheyboxchat-setting-block .btn-ghost{color:var(--text-2,#4e5058);border-color:var(--border-2,var(--opacity-2,rgba(0,0,0,.13)))}',
        '.betterheyboxchat-setting-block .bhc-drawer{margin-bottom:14px;padding:14px 16px;border-radius:10px;background:var(--fill-2,#232428);border:1px solid var(--border-2,var(--opacity-2,rgba(255,255,255,.14)));display:flex;flex-direction:column;gap:12px}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-drawer,body[theme=light] .betterheyboxchat-setting-block .bhc-drawer{background:var(--fill-2,#f2f3f5);border-color:var(--border-2,var(--opacity-2,rgba(0,0,0,.13)))}',
        '.betterheyboxchat-setting-block .bhc-drawer-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}',
        '.betterheyboxchat-setting-block .bhc-drawer-divider{padding-top:10px;border-top:1px solid var(--border-1,var(--opacity-1,rgba(255,255,255,.08)))}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-drawer-divider,body[theme=light] .betterheyboxchat-setting-block .bhc-drawer-divider{border-top-color:var(--border-1,var(--opacity-1,rgba(0,0,0,.07)))}',
        '.betterheyboxchat-setting-block .bhc-drawer-controls{display:flex;gap:8px;align-items:center;flex:1;max-width:420px}',
        '.betterheyboxchat-setting-block .bhc-drawer-input{flex:1;min-width:180px}',
        '.betterheyboxchat-setting-block .bhc-drawer-label{font-size:13px;font-weight:700;color:var(--text-1,#f2f3f5)}',
        '.betterheyboxchat-setting-block .bhc-drawer-sub{font-size:12px;color:var(--text-3,#80848e);margin-top:2px}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-drawer-label,body[theme=light] .betterheyboxchat-setting-block .bhc-drawer-label{color:var(--text-1,#1e2124)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-drawer-sub,body[theme=light] .betterheyboxchat-setting-block .bhc-drawer-sub{color:var(--text-3,#6d717a)}',
        '.betterheyboxchat-setting-block .bhc-source-list{display:flex;flex-wrap:wrap;gap:6px}',
        '.betterheyboxchat-setting-block .bhc-source-chip{display:inline-flex;align-items:center;padding:3px 9px;border-radius:999px;font-size:11.5px;font-weight:600;border:1px solid var(--border-1,rgba(255,255,255,.1));background:var(--fill-card,#313338);color:var(--text-2,#b5bac1)}',
        '.betterheyboxchat-setting-block .bhc-source-chip.is-winner{background:rgba(36,128,70,.2);border-color:rgba(125,217,94,.45);color:var(--brand-text,#7dd95e)}',
        '.betterheyboxchat-setting-block .bhc-source-chip.is-fail{opacity:.65;color:#f28b82}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-source-chip,body[theme=light] .betterheyboxchat-setting-block .bhc-source-chip{background:#fff;border-color:rgba(0,0,0,.1);color:#4e5058}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-source-chip.is-winner,body[theme=light] .betterheyboxchat-setting-block .bhc-source-chip.is-winner{background:rgba(36,128,70,.12);border-color:rgba(28,124,62,.35);color:#1c7c3e}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-source-chip.is-fail,body[theme=light] .betterheyboxchat-setting-block .bhc-source-chip.is-fail{color:#c5221f}',
        '.betterheyboxchat-setting-block .bhc-switch{width:34px;height:20px;border-radius:999px;background:var(--fill-button,#43464d);position:relative;cursor:pointer;flex-shrink:0;transition:background .18s;border:none;padding:0}',
        '.betterheyboxchat-setting-block .bhc-switch::after{content:"";position:absolute;width:14px;height:14px;border-radius:50%;top:3px;left:3px;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.28);transition:transform .18s}',
        '.betterheyboxchat-setting-block .bhc-switch.on{background:var(--brand-fill,#248046)}',
        '.betterheyboxchat-setting-block .bhc-switch.on::after{transform:translateX(14px)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-switch,body[theme=light] .betterheyboxchat-setting-block .bhc-switch{background:var(--fill-button,#d1d5db)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-switch.on,body[theme=light] .betterheyboxchat-setting-block .bhc-switch.on{background:var(--brand-fill,#248046)}',
        '.betterheyboxchat-setting-block .bhc-plugin-grid{display:flex;flex-direction:column;gap:8px}',
        '.betterheyboxchat-setting-block .bhc-plugin-card{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:13px 15px;border-radius:10px;background:var(--fill-card,#313338);border:1px solid var(--border-1,var(--opacity-1,rgba(255,255,255,.08)));transition:border-color .15s,background .15s}',
        '.betterheyboxchat-setting-block .bhc-plugin-card:hover{background:var(--fill-card-hover,#383a40);border-color:var(--border-2,var(--opacity-2,rgba(255,255,255,.14)))}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-plugin-card,body[theme=light] .betterheyboxchat-setting-block .bhc-plugin-card{background:var(--fill-card,#f7f8fa);border-color:var(--border-1,var(--opacity-1,rgba(0,0,0,.07)))}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-plugin-card:hover,body[theme=light] .betterheyboxchat-setting-block .bhc-plugin-card:hover{background:var(--fill-card-hover,#eef0f3);border-color:var(--border-2,var(--opacity-2,rgba(0,0,0,.13)))}',
        '.betterheyboxchat-setting-block .bhc-plugin-card.is-disabled-card{opacity:.72}',
        '.betterheyboxchat-setting-block .bhc-plugin-card.is-selectable{cursor:pointer}',
        '.betterheyboxchat-setting-block .bhc-plugin-card.is-selected{border-color:var(--brand-text,#7dd95e);background:var(--fill-select,rgba(125,217,94,.14))}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-plugin-card.is-selected,body[theme=light] .betterheyboxchat-setting-block .bhc-plugin-card.is-selected{border-color:var(--brand-text,#1c7c3e);background:var(--fill-select,rgba(36,128,70,.1))}',
        '.betterheyboxchat-setting-block .bhc-plugin-main{min-width:0;flex:1;display:flex;flex-direction:column;gap:4px}',
        '.betterheyboxchat-setting-block .bhc-plugin-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
        '.betterheyboxchat-setting-block .bhc-plugin-name{font-size:14.5px;font-weight:700;color:var(--text-1,#f2f3f5)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-plugin-name,body[theme=light] .betterheyboxchat-setting-block .bhc-plugin-name{color:var(--text-1,#1e2124)}',
        '.betterheyboxchat-setting-block .bhc-plugin-ver{font-size:11.5px;color:var(--text-3,#80848e);font-weight:600}',
        '.betterheyboxchat-setting-block .bhc-status-tag{padding:1px 7px;border-radius:999px;font-size:11px;font-weight:700}',
        '.betterheyboxchat-setting-block .bhc-status-tag.running{background:rgba(36,128,70,.18);color:var(--brand-text,#7dd95e)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-status-tag.running,body[theme=light] .betterheyboxchat-setting-block .bhc-status-tag.running{color:var(--brand-text,#1c7c3e)}',
        '.betterheyboxchat-setting-block .bhc-status-tag.pending{background:var(--warn-fill,rgba(240,178,50,.14));color:var(--warn-text,#f0b232)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-status-tag.pending,body[theme=light] .betterheyboxchat-setting-block .bhc-status-tag.pending{color:var(--warn-text,#b26a00)}',
        '.betterheyboxchat-setting-block .bhc-status-tag.update{background:rgba(59,130,246,.18);color:#60a5fa}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-status-tag.update,body[theme=light] .betterheyboxchat-setting-block .bhc-status-tag.update{color:#2563eb}',
        '.betterheyboxchat-setting-block .bhc-status-tag.danger{background:var(--danger-soft,rgba(218,55,60,.14));color:var(--danger-text,#fa777c)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-status-tag.danger,body[theme=light] .betterheyboxchat-setting-block .bhc-status-tag.danger{color:var(--danger-text,#c62828)}',
        '.betterheyboxchat-setting-block .bhc-plugin-desc{font-size:12.5px;line-height:1.45;color:var(--text-2,#b5bac1);word-break:break-word}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-plugin-desc,body[theme=light] .betterheyboxchat-setting-block .bhc-plugin-desc{color:var(--text-2,#4e5058)}',
        '.betterheyboxchat-setting-block .bhc-plugin-meta{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11.5px;color:var(--text-3,#80848e)}',
        '.betterheyboxchat-setting-block .bhc-plugin-actions{display:flex;align-items:center;gap:8px;flex-shrink:0}',
        '.betterheyboxchat-setting-block .bhc-checkbox{width:17px;height:17px;border-radius:5px;border:1.5px solid var(--text-3,#80848e);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;font-size:11px;font-weight:700;color:#fff;transition:all .12s}',
        '.betterheyboxchat-setting-block .bhc-checkbox.checked{background:var(--brand-fill,#248046);border-color:var(--brand-fill,#248046)}',
        '.betterheyboxchat-setting-block .bhc-checkbox.is-disabled{opacity:.35;cursor:not-allowed}',
        '.betterheyboxchat-setting-block .bhc-batch-bar{position:sticky;bottom:0;margin-top:12px;padding:10px 14px;border-radius:10px;background:var(--fill-2,#232428);border:1px solid var(--brand-text,#7dd95e);display:flex;align-items:center;justify-content:space-between;gap:12px;box-shadow:0 8px 24px rgba(0,0,0,.28);z-index:10}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-batch-bar,body[theme=light] .betterheyboxchat-setting-block .bhc-batch-bar{background:var(--fill-2,#f2f3f5);border-color:var(--brand-text,#1c7c3e)}',
        '.betterheyboxchat-setting-block .bhc-batch-summary{font-size:13px;font-weight:700;color:var(--text-1,#f2f3f5)}',
        'html[theme=light] .betterheyboxchat-setting-block .bhc-batch-summary,body[theme=light] .betterheyboxchat-setting-block .bhc-batch-summary{color:var(--text-1,#1e2124)}',
        '.betterheyboxchat-setting-block .bhc-batch-actions{display:flex;gap:8px;align-items:center}',
        '.betterheyboxchat-setting-block .empty-state{text-align:center;padding:40px 20px;color:var(--text-3,#80848e);font-size:13px;border-radius:10px;border:1px dashed var(--border-2,var(--opacity-2,rgba(255,255,255,.14)))}',
        'html[theme=light] .betterheyboxchat-setting-block .empty-state,body[theme=light] .betterheyboxchat-setting-block .empty-state{border-color:var(--border-2,var(--opacity-2,rgba(0,0,0,.13)))}',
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

  function prefetchCatalog() {
    var api = pluginsApi();
    if (!api.fetchRegistry || !window.BHChat) return;
    loadSettings()
      .then(function (settings) {
        return Promise.resolve(
          api.fetchRegistry({
            mirror: settings.mirror || DEFAULT_MIRROR,
            localDebug: !!settings.localDebug,
            localRoot: settings.localDebug ? settings.localRoot : '',
          }),
        ).then(function (result) {
          if (!result || !result.ok || !Array.isArray(result.plugins)) return;
          var snapshot = result.plugins.slice();
          window.BHChat._marketplaceCatalog = snapshot;
          if (typeof window.BHChat.emit === 'function') {
            window.BHChat.emit('marketplace-catalog', {
              catalog: snapshot,
              settings: settings,
            });
          }
        });
      })
      .catch(function () {});
  }

  function activate() {
    injectMarketplaceStyle();
    if (!window.BHChat || !window.BHChat.registerPanel) return;
    if (window.BHChat.on) {
      window.BHChat.on('onboard-set-batch-mode', function (on) {
        var next = !!on;
        if (marketplaceVm && marketplaceVm.setBatchMode) {
          pendingBatchMode = null;
          marketplaceVm.setBatchMode(next);
        } else {
          pendingBatchMode = next;
        }
      });
      window.BHChat.on('onboard-select-catalog', function (ids) {
        var list = Array.isArray(ids) ? ids.slice() : [];
        if (
          marketplaceVm &&
          marketplaceVm.applyOnboardSelect &&
          marketplaceVm.catalog &&
          marketplaceVm.catalog.length &&
          !marketplaceVm.loadingCatalog
        ) {
          pendingOnboardIds = null;
          marketplaceVm.applyOnboardSelect(list);
        } else {
          pendingOnboardIds = list;
          pendingBatchMode = true;
          if (marketplaceVm && marketplaceVm.setBatchMode) {
            marketplaceVm.setBatchMode(true);
          }
        }
      });
      window.BHChat.on('marketplace-upgrade', function (payload) {
        var rawIds =
          payload && Array.isArray(payload.ids)
            ? payload.ids
            : Array.isArray(payload)
              ? payload
              : [];
        var ids = rawIds.filter(Boolean);
        if (!ids.length) return;
        if (
          marketplaceVm &&
          marketplaceVm.handleUpgradeRequest &&
          marketplaceVm.catalog &&
          marketplaceVm.catalog.length &&
          !marketplaceVm.loadingCatalog
        ) {
          pendingUpgradeIds = null;
          marketplaceVm.handleUpgradeRequest(ids);
        } else {
          pendingUpgradeIds = ids;
        }
      });
    }
    window.BHChat.registerPanel({
      id: PLUGIN_ID,
      title: '插件市场',
      component: attachDialogRender(buildPanelComponent()),
    });
    prefetchCatalog();
  }

  if (window.BHChat) {
    window.BHChat.onReady(activate);
  }
})();
