/**
 * BetterHeyboxChat Webpack Hook
 * 必须在 webpack 主包之前同步加载；并处理主包覆盖 push 的情况。
 *
 * 官方模块 ID 是内部实现，换版本会变（例：设置页组件 1.58.0 及以前的 93509 在 1.59.0
 * 换成了 53971），所以这里**不把数字 ID 当入口**：按工厂源码里的稳定标记逐个探测。
 * - 设置页组件：config-content-wrapper + switchToBlock + prevent-hide-user-card + cpt-layout-config-content
 * - 设置菜单项数组：about_heychat + feedback_history + InviteSetting + AboutHeychat
 * - 更新弹窗：cpt-update-dialog + (setUpdateConfig | initDialog)
 * 上述标记在 1.56.0 及之后的已实测版本上各自唯一命中（新版未命中会重扫降级）。
 */
(function () {
  'use strict';

  var PATCHED_MENU = '__bhchat_menu_patched';
  var PATCHED_CONFIG = '__bhchat_config_patched';
  var MENU_KEY = 'betterheyboxchat';
  var MENU_LABEL = 'BetterHeyboxChat';
  var COMPONENT_NAME = 'BetterHeyboxChatSetting';
  var QQ_GROUP_ID = '1085416242';

  // 探测标记：命中即认，不看 ID。
  var USER_CONFIG_MARKERS = [
    'config-content-wrapper',
    'switchToBlock',
    'prevent-hide-user-card',
    'cpt-layout-config-content',
  ];
  var SETTINGS_BLOCKS_MARKERS = [
    'about_heychat',
    'feedback_history',
    'InviteSetting',
    'AboutHeychat',
  ];
  var EVENT_BUS_MARKERS = ['$dynamic', '$jump', 'show-dynamic-dialog', 'timing_collector'];
  var VUEX_STORE_MARKERS = [
    'cur_private_user',
    'reply_list_params',
    'feedback_reply_params',
    'timing_msg_list',
  ];

  // 起始为空：全部靠特征探测并验证导出结构后填入。探测不到时运行时的调用点各自有兜底。
  var MODULE_MAP = {
    SETTINGS_BLOCKS: '',
    USER_CONFIG: '',
    EVENT_BUS: '',
    VUEX_STORE: '',
  };

  window.__bhchat_module_map__ = MODULE_MAP;
  var pendingPanelId = null;
  var mountedSettingsCount = 0;

  var rawLocalImportPending = null;

  function stripLeadingV(ver) {
    return String(ver == null ? '' : ver).trim().replace(/^[vV]/, '');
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

  function extractCatalogArray(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && Array.isArray(payload.catalog)) return payload.catalog;
    if (payload && Array.isArray(payload.plugins)) return payload.plugins;
    return [];
  }

  function normalizePendingReason(reason) {
    if (!reason) return '';
    var key = String(reason).toLowerCase();
    if (key === 'installed' || key === 'install' || key === 'new') return '新安装';
    if (key === 'upgraded' || key === 'upgrade' || key === 'updated') return '已更新';
    if (key === 'uninstalled' || key === 'uninstall') return '已卸载';
    if (key === 'enabled' || key === 'enable') return '已启用';
    if (key === 'disabled' || key === 'disable') return '已禁用';
    return String(reason);
  }

  function formatPendingDetailItem(item) {
    if (typeof item === 'string') {
      return { id: '', name: item, reason: '', reasonText: '', text: item };
    }
    if (!item || typeof item !== 'object') return null;
    var name = item.name || item.title || item.id || '未知插件';
    var rawReason = item.reason || item.type || item.status || item.change || '';
    var reasonText = item.reasonText || item.reasonLabel || normalizePendingReason(rawReason);
    var text = item.label || (reasonText ? name + '（' + reasonText + '）' : name);
    return {
      id: item.id || '',
      name: name,
      reason: String(rawReason || '').toLowerCase(),
      reasonText: reasonText,
      text: text,
    };
  }

  function isZipFile(file) {
    return !!(file && /\.zip$/i.test(file.name || file.path || ''));
  }

  function getImportFilePath(file) {
    if (!file) return '';
    if (file.path) return String(file.path);
    var api = window.BHChat && window.BHChat.plugins;
    if (api && typeof api.getPathForFile === 'function') {
      try {
        return api.getPathForFile(file) || '';
      } catch (err) {
        return '';
      }
    }
    return '';
  }

  function readZipBuffer(file) {
    return new Promise(function (resolve, reject) {
      if (typeof FileReader !== 'function') {
        reject(new Error('当前环境不支持读取文件'));
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        resolve(reader.result);
      };
      reader.onerror = function () {
        reject(new Error('读取压缩包失败'));
      };
      reader.readAsArrayBuffer(file);
    });
  }

  function formatBytes(bytes) {
    var num = Number(bytes) || 0;
    if (num <= 0) return '';
    if (num < 1024) return num + ' B';
    if (num < 1024 * 1024) return (num / 1024).toFixed(1) + ' KB';
    return (num / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function hSwitch(h, on, onClick) {
    var data = { class: { 'bhchat-switch': true, on: !!on } };
    if (typeof onClick === 'function') {
      data.attrs = {
        role: 'switch',
        tabindex: '0',
        'aria-checked': on ? 'true' : 'false',
      };
      data.on = {
        click: function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
          onClick(e);
        },
        keydown: function (e) {
          if (e && (e.key === 'Enter' || e.key === ' ')) {
            if (e.preventDefault) e.preventDefault();
            if (e.stopPropagation) e.stopPropagation();
            onClick(e);
          }
        },
      };
    }
    return h('span', data, [h('span', { class: 'bhchat-switch-core' })]);
  }

  function hSelect(h, value, options, onChange, extraClass) {
    return h(
      'select',
      {
        class: extraClass || 'bhchat-native-select',
        domProps: { value: value },
        on: {
          click: function (e) {
            if (e && e.stopPropagation) e.stopPropagation();
          },
          change: function (e) {
            onChange(e && e.target ? e.target.value : value);
          },
        },
      },
      (options || []).map(function (opt) {
        return h('option', { attrs: { value: opt.id } }, opt.label);
      }),
    );
  }

  function hBtn(h, text, kind, onClick, disabled, opts) {
    opts = opts || {};
    var cls = {
      'bhchat-btn': true,
      'bhchat-btn-primary': kind === 'primary',
      'bhchat-btn-secondary': kind === 'secondary',
      'bhchat-btn-danger': kind === 'danger',
      'bhc-btn-danger-soft': kind === 'danger-soft',
      'bhc-btn-warn': kind === 'warn',
      'bhc-btn-ghost': kind === 'ghost',
      'bhc-btn-sm': !!opts.sm,
      'is-disabled': !!disabled,
    };
    var attrs = { type: 'button', disabled: !!disabled };
    if (opts.title) attrs.title = opts.title;
    return h(
      'button',
      {
        class: cls,
        attrs: attrs,
        on: {
          click: function (e) {
            if (opts.stop && e && e.stopPropagation) e.stopPropagation();
            if (!disabled && typeof onClick === 'function') onClick(e);
          },
        },
      },
      text,
    );
  }

  function hRestartDialog(h, onConfirm, onCancel, onMaskClick, detailText) {
    var bodyNodes = [];
    if (detailText) {
      bodyNodes.push(
        h('div', { class: 'bhchat-dialog-desc' }, '以下变更将在重启后生效：' + detailText),
      );
    }
    bodyNodes.push(
      h(
        'div',
        { class: 'bhchat-dialog-desc' },
        '将立即重启黑盒语音。通话会先断开，重启后会尽量回到原来的页面和语音频道。',
      ),
    );
    return h(
      'div',
      { class: 'bhchat-dialog-mask', on: { click: onMaskClick || onCancel } },
      [
        h(
          'div',
          {
            class: 'bhchat-dialog',
            on: {
              click: function (e) {
                if (e && e.stopPropagation) e.stopPropagation();
              },
            },
          },
          [
            h('div', { class: 'bhchat-dialog-title' }, '确认重启客户端'),
            h('div', { class: 'bhchat-dialog-body' }, bodyNodes),
            h('div', { class: 'bhchat-dialog-actions' }, [
              hBtn(h, '确认重启', 'danger', onConfirm),
              hBtn(h, '取消', 'secondary', onCancel),
            ]),
          ],
        ),
      ],
    );
  }

  function findPanel(panels, id) {
    if (!id || !panels || !panels.length) return null;
    for (var i = 0; i < panels.length; i++) {
      if (panels[i].id === id) return panels[i];
    }
    return null;
  }

  function downloadPercent(progress) {
    var received = progress && progress.received ? progress.received : 0;
    var total = progress && progress.total ? progress.total : 0;
    return total ? Math.min(100, Math.round((received / total) * 100)) : 0;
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

  function buildSettingsComponent() {
    return {
      name: COMPONENT_NAME,
      data: function () {
        return {
          mainTab: 'installed',
          plugins: [],
          panels: [],
          activePanelId: '',
          installedSearch: '',
          installedFilter: 'all',
          marketCatalog: [],
          restartStatus: '',
          restartDialog: false,
          uninstallDialog: null,
          uninstallError: '',
          localImportMenuOpen: false,
          localImportDialog: null,
          localImportBusy: false,
          localImportError: '',
          localImportNotice: '',
          localImportNoticeError: false,
          devToolsEnabled: true,
          devToolsStatus: '',
          devExpanded: false,
          dataRootPath: '',
          indicatorVisible: true,
          updateMode: 'notify',
          updateChannel: 'dev',
          updateStatus: '',
          updateRemote: null,
          updateAvailable: false,
          updateIgnored: false,
          updateChecking: false,
          updateDownloading: false,
          updatePercent: 0,
          qqGroupCopied: false,
        };
      },
      computed: {
        frameworkVersion: function () {
          return (
            (window.BHChat && window.BHChat.version) ||
            (typeof BHC_BUILD !== 'undefined' && BHC_BUILD && BHC_BUILD.version) ||
            'dev'
          );
        },
        frameworkChannelLabel: function () {
          var ch = (window.BHChat && window.BHChat.channel) || this.updateChannel || 'dev';
          return ch === 'release' ? 'Release' : 'Dev';
        },
        clientVersionLabel: function () {
          var raw = (window.BHChat && window.BHChat.clientVersion) || window.asar_version || '';
          var clean = stripLeadingV(raw);
          return clean && clean !== 'unknown' ? '客户端 v' + clean : '客户端 unknown';
        },
        visiblePlugins: function () {
          return (this.plugins || []).filter(function (plugin) {
            return plugin && plugin.id !== 'marketplace';
          });
        },
        marketCatalogMap: function () {
          var map = {};
          (this.marketCatalog || []).forEach(function (item) {
            if (item && item.id) map[item.id] = item;
          });
          return map;
        },
        pendingRestartDetails: function () {
          var formatted = [];
          if (window.BHChat && typeof window.BHChat.getPendingRestartDetails === 'function') {
            try {
              var raw = window.BHChat.getPendingRestartDetails() || [];
              if (Array.isArray(raw)) {
                raw.forEach(function (item) {
                  var parsed = formatPendingDetailItem(item);
                  if (parsed && parsed.text) formatted.push(parsed);
                });
              }
            } catch (err) {}
          }
          if (!formatted.length) {
            this.visiblePlugins.forEach(function (plugin) {
              if (plugin.enabled !== plugin.loaded) {
                var reason = plugin.enabled
                  ? !plugin.loaded && plugin.source === 'user'
                    ? 'enabled'
                    : 'enabled'
                  : 'disabled';
                var reasonText = plugin.enabled ? '已启用' : '已禁用';
                formatted.push({
                  id: plugin.id,
                  name: plugin.name || plugin.id,
                  reason: reason,
                  reasonText: reasonText,
                  text: (plugin.name || plugin.id) + '（' + reasonText + '）',
                });
              }
            });
          }
          return formatted;
        },
        pendingRestartById: function () {
          var map = {};
          this.pendingRestartDetails.forEach(function (item) {
            if (item && item.id) map[item.id] = item;
          });
          return map;
        },
        pendingRestartSummaryText: function () {
          var items = this.pendingRestartDetails;
          if (!items.length) return '';
          return items
            .map(function (item) {
              return item.text;
            })
            .join('、');
        },
        pendingRestart: function () {
          var fromPlugins = this.visiblePlugins.some(function (plugin) {
            return plugin.enabled !== plugin.loaded;
          });
          var fromRuntime = !!(
            window.BHChat &&
            typeof window.BHChat.hasPendingRestart === 'function' &&
            window.BHChat.hasPendingRestart()
          );
          return fromRuntime || fromPlugins;
        },
        updatablePlugins: function () {
          var catalogMap = this.marketCatalogMap;
          return this.visiblePlugins.filter(function (plugin) {
            var remote = catalogMap[plugin.id];
            return !!(remote && versionNewer(remote.version, plugin.version));
          });
        },
        filteredPlugins: function () {
          var q = String(this.installedSearch || '')
            .trim()
            .toLowerCase();
          var filter = this.installedFilter || 'all';
          var catalogMap = this.marketCatalogMap;
          var pendingMap = this.pendingRestartById;
          return this.visiblePlugins.filter(function (plugin) {
            var remote = catalogMap[plugin.id];
            var hasUpdate = !!(remote && versionNewer(remote.version, plugin.version));
            var isPending = plugin.enabled !== plugin.loaded || !!pendingMap[plugin.id];
            if (filter === 'enabled' && !plugin.enabled) return false;
            if (filter === 'updatable' && !hasUpdate) return false;
            if (filter === 'pending' && !isPending) return false;
            if (!q) return true;
            return (
              String(plugin.name || '')
                .toLowerCase()
                .indexOf(q) !== -1 ||
              String(plugin.id || '')
                .toLowerCase()
                .indexOf(q) !== -1 ||
              String(plugin.desc || '')
                .toLowerCase()
                .indexOf(q) !== -1 ||
              String(plugin.author || '')
                .toLowerCase()
                .indexOf(q) !== -1
            );
          });
        },
        switchablePanelPlugins: function () {
          var self = this;
          var list = this.visiblePlugins.filter(function (plugin) {
            return plugin.loaded && !!findPanel(self.panels, plugin.id);
          });
          if (this.activePanelId && this.activePanelId !== 'marketplace') {
            var exists = list.some(function (p) {
              return p.id === self.activePanelId;
            });
            if (!exists) {
              var activePanel = findPanel(this.panels, this.activePanelId);
              if (activePanel) {
                list.push({ id: activePanel.id, name: activePanel.title || activePanel.id });
              }
            }
          }
          return list;
        },
      },
      mounted: function () {
        var self = this;
        mountedSettingsCount += 1;
        this.refresh();
        this.refreshDevTools();
        this.refreshIndicator();
        this.refreshUpdate();
        if (window.BHChat && window.BHChat.on) {
          this._onPanelRegistered = function () {
            self.refreshPanels();
          };
          this._onPluginEnabledChanged = function () {
            self.refreshPlugins();
          };
          this._onSelfUpdate = function (result) {
            self.onSelfUpdateResult(result);
          };
          this._onUpdateProgress = function (progress) {
            self.onSelfUpdateProgress(progress);
          };
          this._onOpenPanel = function (id) {
            self.onOpenPanelEvent(id);
          };
          this._onMarketplaceCatalog = function (payload) {
            self.onMarketplaceCatalog(payload);
          };
          window.BHChat.on('panel-registered', this._onPanelRegistered);
          window.BHChat.on('plugin-enabled-changed', this._onPluginEnabledChanged);
          window.BHChat.on('self-update', this._onSelfUpdate);
          window.BHChat.on('self-update-progress', this._onUpdateProgress);
          window.BHChat.on('open-panel', this._onOpenPanel);
          window.BHChat.on('marketplace-catalog', this._onMarketplaceCatalog);
        }
        if (pendingPanelId !== null) this.onOpenPanelEvent(pendingPanelId);
        this._onDialogKey = function (e) {
          if (!e || e.key !== 'Escape') return;
          if (self.restartDialog) self.onCancelRestart();
          else if (self.uninstallDialog) self.onCancelUninstall();
          else if (self.localImportMenuOpen) self.localImportMenuOpen = false;
          else if (self.localImportDialog && !self.localImportBusy) self.onCancelLocalImport();
        };
        document.addEventListener('keydown', this._onDialogKey);
      },
      activated: function () {
        this.refresh();
        this.refreshDevTools();
        this.refreshIndicator();
        this.refreshUpdate();
        if (pendingPanelId !== null) this.onOpenPanelEvent(pendingPanelId);
      },
      beforeDestroy: function () {
        mountedSettingsCount = Math.max(0, mountedSettingsCount - 1);
        rawLocalImportPending = null;
        if (window.BHChat && window.BHChat.off) {
          if (this._onPanelRegistered) window.BHChat.off('panel-registered', this._onPanelRegistered);
          if (this._onPluginEnabledChanged) {
            window.BHChat.off('plugin-enabled-changed', this._onPluginEnabledChanged);
          }
          if (this._onSelfUpdate) window.BHChat.off('self-update', this._onSelfUpdate);
          if (this._onUpdateProgress) window.BHChat.off('self-update-progress', this._onUpdateProgress);
          if (this._onOpenPanel) window.BHChat.off('open-panel', this._onOpenPanel);
          if (this._onMarketplaceCatalog) {
            window.BHChat.off('marketplace-catalog', this._onMarketplaceCatalog);
          }
        }
        if (this._onDialogKey) document.removeEventListener('keydown', this._onDialogKey);
        if (this._qqCopyTimer) {
          clearTimeout(this._qqCopyTimer);
          this._qqCopyTimer = null;
        }
      },
      methods: {
        refresh: function () {
          this.refreshPlugins();
          this.refreshPanels();
          this.refreshMarketCatalog();
          this.refreshDataRoot();
        },
        refreshPlugins: function () {
          this.plugins =
            (window.BHChat && window.BHChat.listPlugins && window.BHChat.listPlugins()) || [];
        },
        refreshPanels: function () {
          this.panels =
            (window.BHChat && window.BHChat.listPanels && window.BHChat.listPanels()) || [];
          if (
            pendingPanelId &&
            pendingPanelId !== 'marketplace' &&
            findPanel(this.panels, pendingPanelId)
          ) {
            this.mainTab = 'installed';
            this.activePanelId = pendingPanelId;
            pendingPanelId = null;
          } else if (this.activePanelId && !findPanel(this.panels, this.activePanelId)) {
            this.activePanelId = '';
          }
        },
        refreshMarketCatalog: function () {
          if (window.BHChat && window.BHChat._marketplaceCatalog) {
            this.marketCatalog = extractCatalogArray(window.BHChat._marketplaceCatalog);
          }
        },
        onMarketplaceCatalog: function (payload) {
          var next = extractCatalogArray(payload);
          if (next.length || (payload && Array.isArray(payload.catalog))) {
            this.marketCatalog = next;
          }
        },
        refreshDataRoot: function () {
          var api = window.BHChat && window.BHChat.plugins;
          if (!api || typeof api.dataRoot !== 'function') return;
          try {
            this.dataRootPath = api.dataRoot() || '';
          } catch (err) {}
        },
        refreshDevTools: function () {
          var devtools = window.BHChat && window.BHChat.devtools;
          if (!devtools) {
            this.devToolsEnabled = false;
            this.devToolsStatus = '';
            return;
          }
          var self = this;
          Promise.resolve(devtools.isEnabled())
            .then(function (enabled) {
              self.devToolsEnabled = !!enabled;
            })
            .catch(function (err) {
              self.devToolsStatus = (err && err.message) || '读取 DevTools 状态失败';
            });
          Promise.resolve(devtools.getStatus())
            .then(function (status) {
              self.devToolsStatus = status || '';
            })
            .catch(function (err) {
              self.devToolsStatus = (err && err.message) || '读取 DevTools 状态失败';
            });
        },
        switchMainTab: function (tab) {
          this.mainTab = tab;
          this.activePanelId = '';
          pendingPanelId = null;
          if (tab === 'installed') {
            this.refreshPlugins();
            this.refreshMarketCatalog();
          }
        },
        onOpenPluginSettings: function (plugin) {
          if (!plugin || !plugin.loaded || plugin.id === 'marketplace') return;
          if (!findPanel(this.panels, plugin.id)) return;
          this.mainTab = 'installed';
          this.activePanelId = plugin.id;
          pendingPanelId = null;
        },
        onOpenPanelEvent: function (id) {
          var targetId = id == null ? '' : String(id);
          pendingPanelId = null;
          this.refreshPanels();
          if (targetId === 'marketplace') {
            this.mainTab = 'market';
            this.activePanelId = '';
            return;
          }
          if (!targetId) {
            this.mainTab = 'installed';
            this.activePanelId = '';
            return;
          }
          this.mainTab = 'installed';
          if (findPanel(this.panels, targetId)) {
            this.activePanelId = targetId;
          } else {
            this.activePanelId = '';
            pendingPanelId = targetId;
          }
        },
        onSwitchSubpanel: function (nextId) {
          if (!nextId || !findPanel(this.panels, nextId)) return;
          this.activePanelId = nextId;
          pendingPanelId = null;
        },
        onReplayOnboard: function () {
          if (window.BHChat && window.BHChat.onboard && window.BHChat.onboard.replay) {
            window.BHChat.onboard.replay();
          }
        },
        onCopyQqGroup: function () {
          var self = this;
          function markCopied() {
            self.qqGroupCopied = true;
            if (self._qqCopyTimer) clearTimeout(self._qqCopyTimer);
            self._qqCopyTimer = setTimeout(function () {
              self.qqGroupCopied = false;
              self._qqCopyTimer = null;
            }, 1800);
          }
          function fallbackCopy() {
            try {
              var ta = document.createElement('textarea');
              ta.value = QQ_GROUP_ID;
              ta.setAttribute('readonly', '');
              ta.style.position = 'fixed';
              ta.style.opacity = '0';
              document.body.appendChild(ta);
              ta.select();
              var ok = document.execCommand('copy');
              document.body.removeChild(ta);
              if (ok) markCopied();
            } catch (err) {}
          }
          if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(QQ_GROUP_ID).then(markCopied, fallbackCopy);
          } else {
            fallbackCopy();
          }
        },
        onBackFromSettings: function () {
          this.activePanelId = '';
          pendingPanelId = null;
        },
        onTogglePlugin: function (plugin) {
          if (!window.BHChat || !window.BHChat.setPluginEnabled) return;
          var self = this;
          Promise.resolve(window.BHChat.setPluginEnabled(plugin.id, !plugin.enabled))
            .then(function () {
              self.refreshPlugins();
            })
            .catch(function (err) {
              self.restartStatus = (err && err.message) || '保存插件开关失败';
              self.refreshPlugins();
            });
        },
        onUpgradePlugin: function (plugin) {
          if (!plugin || !window.BHChat || typeof window.BHChat.emit !== 'function') return;
          this.mainTab = 'market';
          this.activePanelId = '';
          window.BHChat.emit('marketplace-upgrade', { ids: [plugin.id] });
        },
        onUpgradeAllPlugins: function () {
          if (!window.BHChat || typeof window.BHChat.emit !== 'function') return;
          var ids = this.updatablePlugins.map(function (plugin) {
            return plugin.id;
          });
          if (!ids.length) return;
          this.mainTab = 'market';
          this.activePanelId = '';
          window.BHChat.emit('marketplace-upgrade', { ids: ids });
        },
        onAskUninstall: function (plugin) {
          if (!plugin || plugin.source !== 'user') return;
          this.uninstallError = '';
          this.uninstallDialog = plugin;
        },
        onCancelUninstall: function () {
          this.uninstallDialog = null;
          this.uninstallError = '';
        },
        onConfirmUninstall: function () {
          var plugin = this.uninstallDialog;
          if (!plugin) return;
          var api = window.BHChat && window.BHChat.plugins;
          if (!api || typeof api.uninstall !== 'function') {
            this.uninstallError = '卸载接口不可用';
            return;
          }
          var self = this;
          Promise.resolve(api.uninstall(plugin.id))
            .then(function (res) {
              if (!res || !res.ok) {
                self.uninstallError = (res && res.error) || '卸载失败';
                return;
              }
              self.uninstallDialog = null;
              self.uninstallError = '';
              if (window.BHChat && typeof window.BHChat.refreshUserPlugins === 'function') {
                window.BHChat.refreshUserPlugins();
              }
              self.refreshPlugins();
              self.refreshPanels();
              if (self.activePanelId === plugin.id) {
                self.activePanelId = '';
              }
              self.localImportNotice = '已卸载 ' + (plugin.name || plugin.id) + '，重启客户端后生效。';
              self.localImportNoticeError = false;
            })
            .catch(function (err) {
              self.uninstallError = (err && err.message) || '卸载失败';
            });
        },
        onOpenLocalImportMenu: function () {
          this.localImportError = '';
          this.localImportMenuOpen = true;
        },
        onPickLocalZip: function () {
          this.localImportMenuOpen = false;
          if (this.$refs.localZipInput) this.$refs.localZipInput.click();
        },
        onPickLocalFolder: function () {
          this.localImportMenuOpen = false;
          if (this.$refs.localFolderInput) this.$refs.localFolderInput.click();
        },
        onLocalZipChange: function (e) {
          var file = e && e.target && e.target.files && e.target.files[0];
          if (e && e.target) e.target.value = '';
          if (file) this.beginInspectLocal(file, 'zip');
        },
        onLocalFolderChange: function (e) {
          var files = e && e.target && e.target.files;
          if (e && e.target) e.target.value = '';
          if (files && files.length) this.beginInspectLocal(files[0], 'folder');
        },
        beginInspectLocal: function (file, kind) {
          var api = window.BHChat && window.BHChat.plugins;
          if (!api) {
            this.localImportNotice = '本地插件接口不可用';
            this.localImportNoticeError = true;
            return;
          }
          var self = this;
          var osPath = getImportFilePath(file);
          var inspectPromise;
          if (kind === 'zip' || isZipFile(file)) {
            if (osPath && typeof api.inspectZipPath === 'function') {
              inspectPromise = Promise.resolve(api.inspectZipPath(osPath)).then(function (preview) {
                return { preview: preview, zipPath: osPath };
              });
            } else if (typeof api.inspectZipBuffer === 'function') {
              inspectPromise = readZipBuffer(file).then(function (buf) {
                return Promise.resolve(api.inspectZipBuffer(buf)).then(function (preview) {
                  return { preview: preview, zipBuffer: buf };
                });
              });
            } else {
              inspectPromise = Promise.resolve({
                preview: { ok: false, error: '当前环境不支持解析 zip 插件包' },
              });
            }
          } else if (osPath && typeof api.inspectFolderPath === 'function') {
            inspectPromise = Promise.resolve(api.inspectFolderPath(osPath)).then(function (preview) {
              return { preview: preview, folderPath: osPath };
            });
          } else {
            inspectPromise = Promise.resolve({
              preview: { ok: false, error: '无法获取文件夹路径，请改用 .zip 安装包' },
            });
          }
          this.localImportNotice = '正在解析本地插件包…';
          this.localImportNoticeError = false;
          inspectPromise
            .then(function (pending) {
              var preview = pending && pending.preview;
              if (!preview || !preview.ok || !preview.manifest) {
                rawLocalImportPending = null;
                self.localImportNotice = (preview && preview.error) || '无法解析插件包';
                self.localImportNoticeError = true;
                return;
              }
              rawLocalImportPending = pending;
              var man = preview.manifest;
              self.localImportNotice = '';
              self.localImportNoticeError = false;
              self.localImportError = '';
              self.localImportBusy = false;
              self.localImportDialog = Object.freeze({
                id: String(man.id || ''),
                name: String(man.name || man.id || ''),
                version: String(man.version || '0.0.0'),
                author: String(man.author || ''),
                desc: String(man.desc || ''),
                fileCount: typeof preview.fileCount === 'number' ? preview.fileCount : 0,
                totalBytes: typeof preview.totalBytes === 'number' ? preview.totalBytes : 0,
                upgrade: !!preview.upgrade,
              });
            })
            .catch(function (err) {
              rawLocalImportPending = null;
              self.localImportNotice = (err && err.message) || '解析本地插件包失败';
              self.localImportNoticeError = true;
            });
        },
        onCancelLocalImport: function () {
          if (this.localImportBusy) return;
          rawLocalImportPending = null;
          this.localImportDialog = null;
          this.localImportError = '';
        },
        onConfirmLocalImport: function () {
          var pending = rawLocalImportPending;
          var dialog = this.localImportDialog;
          if (!pending || !pending.preview || !dialog || this.localImportBusy) return;
          var api = window.BHChat && window.BHChat.plugins;
          if (!api || typeof api.installPreview !== 'function') {
            this.localImportError = '插件安装接口不可用';
            return;
          }
          var self = this;
          this.localImportBusy = true;
          this.localImportError = '';
          Promise.resolve(api.installPreview(pending.preview))
            .then(function (res) {
              if (res && res.ok) return res;
              var msg = String((res && res.error) || '');
              if (/token|预览|过期|不存在|完整/i.test(msg)) {
                if (pending.zipPath && typeof api.installZipPath === 'function') {
                  return api.installZipPath(pending.zipPath);
                }
                if (pending.zipBuffer && typeof api.installZipBuffer === 'function') {
                  return api.installZipBuffer(pending.zipBuffer);
                }
                if (pending.folderPath && typeof api.installFolderPath === 'function') {
                  return api.installFolderPath(pending.folderPath);
                }
              }
              return res;
            })
            .then(function (res) {
              self.localImportBusy = false;
              if (!res || !res.ok) {
                self.localImportError = (res && res.error) || '导入插件失败';
                return;
              }
              rawLocalImportPending = null;
              self.localImportDialog = null;
              self.localImportError = '';
              if (window.BHChat && typeof window.BHChat.refreshUserPlugins === 'function') {
                window.BHChat.refreshUserPlugins();
              }
              self.refreshPlugins();
              self.refreshPanels();
              self.localImportNotice =
                '已导入 ' + (dialog.name || dialog.id) + '，重启客户端后生效。';
              self.localImportNoticeError = false;
            })
            .catch(function (err) {
              self.localImportBusy = false;
              self.localImportError = (err && err.message) || '导入插件失败';
            });
        },
        onRestart: function () {
          this.restartDialog = true;
        },
        onCancelRestart: function () {
          this.restartDialog = false;
        },
        onRestartDialogMaskClick: function (e) {
          if (e && e.target === e.currentTarget) this.onCancelRestart();
        },
        onConfirmRestart: function () {
          var self = this;
          this.restartDialog = false;
          if (!window.BHChat || !window.BHChat.restart) {
            this.restartStatus = '重启接口不可用，请手动重启黑盒语音。';
            return;
          }
          this.restartStatus = '正在重启…';
          try {
            var result = window.BHChat.restart();
            Promise.resolve(result).catch(function () {
              self.restartStatus = '重启失败，请手动重启黑盒语音。';
            });
          } catch (err) {
            this.restartStatus = '重启失败，请手动重启黑盒语音。';
          }
        },
        refreshIndicator: function () {
          var api = window.BHChat && window.BHChat.indicator;
          if (!api || typeof api.isVisible !== 'function') return;
          this.indicatorVisible = !!api.isVisible();
        },
        refreshUpdate: function () {
          var api = window.BHChat && window.BHChat.update;
          var self = this;
          if (!api || typeof api.getSettings !== 'function') return;
          Promise.resolve(api.getSettings())
            .then(function (settings) {
              self.updateMode = settings && settings.mode ? settings.mode : 'notify';
              self.updateChannel =
                settings && settings.channel === 'release' ? 'release' : 'dev';
            })
            .catch(function (err) {
              self.updateStatus = (err && err.message) || '读取更新设置失败';
            });
          var last = api.lastResult && api.lastResult();
          if (last) this.onSelfUpdateResult(last);
        },
        onSelfUpdateProgress: function (progress) {
          this.updatePercent = downloadPercent(progress);
        },
        onSelfUpdateResult: function (result) {
          if (!result) return;
          this.updateAvailable = !!result.available;
          this.updateIgnored = !!result.ignored;
          this.updateRemote = result.remote || null;
          this.updateChecking = false;
          if (!result.ok) {
            this.updateStatus = result.error || '检查更新失败';
            return;
          }
          if (!result.available) {
            this.updateStatus = '已是最新';
            return;
          }
          var ver = result.remote && result.remote.version ? result.remote.version : '';
          this.updateStatus = result.ignored ? '已忽略 ' + ver : '有更新 ' + ver;
        },
        onSetUpdateMode: function (mode) {
          if (mode === this.updateMode) return;
          var api = window.BHChat && window.BHChat.update;
          if (!api || typeof api.setMode !== 'function') return;
          var self = this;
          Promise.resolve(api.setMode(mode))
            .then(function (settings) {
              self.updateMode = settings && settings.mode ? settings.mode : mode;
            })
            .catch(function (err) {
              self.updateStatus = (err && err.message) || '保存检查更新模式失败';
            });
        },
        onSetUpdateChannel: function (channel) {
          if (channel === this.updateChannel) return;
          var api = window.BHChat && window.BHChat.update;
          if (!api || typeof api.setChannel !== 'function') return;
          var self = this;
          this.updateChecking = true;
          this.updateStatus = '正在检查…';
          Promise.resolve(api.setChannel(channel))
            .then(function (settings) {
              self.updateChannel = settings && settings.channel === 'release' ? 'release' : 'dev';
              return api.check({ manual: true });
            })
            .then(function (result) {
              self.updateChecking = false;
              if (result) self.onSelfUpdateResult(result);
            })
            .catch(function (err) {
              self.updateChecking = false;
              self.updateStatus = (err && err.message) || '切换更新通道失败';
            });
        },
        onCheckUpdate: function () {
          var api = window.BHChat && window.BHChat.update;
          if (!api) return;
          var self = this;
          this.updateChecking = true;
          this.updateStatus = '正在检查…';
          Promise.resolve(api.check({ manual: true }))
            .then(function (result) {
              self.onSelfUpdateResult(result);
            })
            .catch(function (err) {
              self.updateChecking = false;
              self.updateStatus = (err && err.message) || '检查更新失败';
            });
        },
        onApplyUpdate: function () {
          var api = window.BHChat && window.BHChat.update;
          if (!api || !this.updateRemote) return;
          var self = this;
          this.updateDownloading = true;
          this.updatePercent = 0;
          this.updateStatus = '正在下载…';
          Promise.resolve(api.apply(this.updateRemote))
            .then(function () {
              self.updateDownloading = false;
              self.updateStatus = '已开始安装';
            })
            .catch(function (err) {
              self.updateDownloading = false;
              self.updateStatus = (err && err.message) || '下载失败';
            });
        },
        onToggleIndicator: function () {
          var api = window.BHChat && window.BHChat.indicator;
          if (!api || typeof api.setVisible !== 'function') return;
          var self = this;
          var next = !this.indicatorVisible;
          Promise.resolve(api.setVisible(next))
            .then(function (result) {
              self.indicatorVisible =
                result && typeof result.visible === 'boolean' ? result.visible : next;
            })
            .catch(function (err) {
              self.restartStatus = (err && err.message) || '保存角标设置失败';
            });
        },
        onToggleDevTools: function () {
          var self = this;
          var devtools = window.BHChat && window.BHChat.devtools;
          if (!devtools) return;
          var next = !this.devToolsEnabled;
          this.devToolsStatus = '正在保存…';
          Promise.resolve(devtools.setEnabled(next))
            .then(function (result) {
              self.devToolsEnabled = !!(result && result.enabled);
              self.devToolsStatus = (result && result.message) || '';
            })
            .catch(function (err) {
              self.devToolsStatus = (err && err.message) || '保存 DevTools 设置失败';
            });
        },
        onOpenDevTools: function () {
          var self = this;
          var devtools = window.BHChat && window.BHChat.devtools;
          if (!devtools) return;
          this.devToolsStatus = '正在尝试打开…';
          Promise.resolve(devtools.open())
            .then(function (result) {
              self.devToolsStatus = (result && result.message) || '';
            })
            .catch(function (err) {
              self.devToolsStatus = (err && err.message) || '打开 DevTools 失败';
            });
        },
        resolvePluginStatusTag: function (plugin) {
          var detail = this.pendingRestartById[plugin.id];
          if (detail) {
            if (detail.reason === 'uninstalled' || detail.reason === 'uninstall') {
              return { text: '待卸载 · 重启生效', cls: 'danger' };
            }
            if (detail.reason === 'installed' || detail.reason === 'install' || detail.reason === 'new') {
              return { text: '新安装 · 重启生效', cls: 'pending' };
            }
            if (detail.reason === 'upgraded' || detail.reason === 'upgrade' || detail.reason === 'updated') {
              return { text: '已更新 · 重启生效', cls: 'pending' };
            }
            if (detail.reason === 'enabled' || detail.reason === 'enable') {
              return { text: '已启用 · 重启生效', cls: 'pending' };
            }
            if (detail.reason === 'disabled' || detail.reason === 'disable') {
              return { text: '已禁用 · 重启生效', cls: 'pending' };
            }
            if (detail.reasonText) {
              return { text: detail.reasonText + ' · 重启生效', cls: 'pending' };
            }
          }
          if (plugin.enabled !== plugin.loaded) {
            return plugin.enabled
              ? { text: '已启用 · 重启生效', cls: 'pending' }
              : { text: '已禁用 · 重启生效', cls: 'pending' };
          }
          if (plugin.enabled && plugin.loaded) {
            return { text: '运行中', cls: 'running' };
          }
          return { text: '已禁用', cls: 'off' };
        },
        renderTopChrome: function (h) {
          var self = this;
          var updatableCount = this.updatablePlugins.length;
          var installedBadgeText =
            this.visiblePlugins.length + (updatableCount ? ' · ' + updatableCount + ' 更新' : '');
          var brandChips = [
            h('h2', { class: 'bhc-brand-title' }, 'BetterHeyboxChat'),
            h(
              'span',
              { class: 'bhc-meta-chip' },
              '框架 v' + stripLeadingV(this.frameworkVersion) + ' · ' + this.frameworkChannelLabel,
            ),
            h('span', { class: 'bhc-meta-chip' }, this.clientVersionLabel),
            h(
              'button',
              {
                class: {
                  'bhc-meta-chip': true,
                  'is-copyable': true,
                  'is-copied': this.qqGroupCopied,
                },
                attrs: { type: 'button', title: '点击复制用户交流 QQ 群号' },
                on: { click: this.onCopyQqGroup },
              },
              this.qqGroupCopied ? '已复制 QQ 群 ' + QQ_GROUP_ID : 'QQ 群 ' + QQ_GROUP_ID,
            ),
          ];
          if (this.updateAvailable && !this.updateIgnored) {
            var remoteVer =
              this.updateRemote && this.updateRemote.version
                ? stripLeadingV(this.updateRemote.version)
                : '';
            brandChips.push(
              h(
                'button',
                {
                  class: 'bhc-meta-chip has-update',
                  attrs: { type: 'button' },
                  on: {
                    click: function () {
                      self.switchMainTab('general');
                    },
                  },
                },
                remoteVer ? '新版本 v' + remoteVer + ' 可用 ›' : '发现新版本可用 ›',
              ),
            );
          }

          var marketCount = (this.marketCatalog || []).length;
          var tabs = [
            h(
              'button',
              {
                class: { 'bhc-nav-tab': true, active: this.mainTab === 'installed' },
                attrs: { type: 'button' },
                on: {
                  click: function () {
                    self.switchMainTab('installed');
                  },
                },
              },
              [
                h('span', '已安装插件'),
                h(
                  'span',
                  { class: { 'bhc-tab-badge': true, accent: updatableCount > 0 } },
                  installedBadgeText,
                ),
              ],
            ),
            h(
              'button',
              {
                class: { 'bhc-nav-tab': true, active: this.mainTab === 'market' },
                attrs: { type: 'button', 'data-tour': 'tab-market' },
                on: {
                  click: function () {
                    self.switchMainTab('market');
                  },
                },
              },
              [
                h('span', '插件市场'),
                marketCount ? h('span', { class: 'bhc-tab-badge' }, String(marketCount)) : null,
              ],
            ),
            h(
              'button',
              {
                class: { 'bhc-nav-tab': true, active: this.mainTab === 'general' },
                attrs: { type: 'button' },
                on: {
                  click: function () {
                    self.switchMainTab('general');
                  },
                },
              },
              [h('span', '常规与更新')],
            ),
          ];

          return h('div', { class: 'bhc-top-chrome' }, [
            h('div', { class: 'bhc-header-row' }, [
              h('div', { class: 'bhc-brand' }, brandChips),
            ]),
            h('div', { class: 'bhc-nav-tabs' }, tabs),
          ]);
        },
        renderRestartBanner: function (h) {
          if (!this.pendingRestart) return null;
          var details = this.pendingRestartDetails;
          var titleText = details.length
            ? '有 ' + details.length + ' 项插件变更需重启客户端后生效'
            : '插件或设置状态已更改，重启客户端后生效';
          var detailText = this.pendingRestartSummaryText;
          return h(
            'div',
            { class: 'bhc-restart-banner', attrs: { 'data-tour': 'restart-banner' } },
            [
              h('div', { class: 'bhc-restart-banner-text' }, [
                h('div', [h('strong', titleText)]),
                detailText ? h('div', { class: 'bhc-restart-banner-detail' }, detailText) : null,
              ]),
              hBtn(h, '立即重启客户端', 'warn', this.onRestart, false, { sm: true }),
            ],
          );
        },
        renderInstalledTab: function (h) {
          var self = this;
          var updatableCount = this.updatablePlugins.length;
          var filterItems = [
            { id: 'all', label: '全部 (' + this.visiblePlugins.length + ')' },
            { id: 'enabled', label: '已启用' },
            {
              id: 'updatable',
              label: '可更新' + (updatableCount ? ' (' + updatableCount + ')' : ''),
            },
            { id: 'pending', label: '待重启' },
          ];

          var toolbar = h('div', { class: 'bhc-toolbar' }, [
            h('div', { class: 'bhc-toolbar-left' }, [
              h('input', {
                class: 'bhc-input bhc-search',
                attrs: { type: 'text', placeholder: '搜索已安装插件…' },
                domProps: { value: this.installedSearch },
                on: {
                  input: function (e) {
                    self.installedSearch = e && e.target ? e.target.value : '';
                  },
                },
              }),
              h(
                'div',
                { class: 'bhc-filter-pills' },
                filterItems.map(function (item) {
                  return h(
                    'button',
                    {
                      class: {
                        'bhc-filter-pill': true,
                        active: self.installedFilter === item.id,
                      },
                      attrs: { type: 'button' },
                      on: {
                        click: function () {
                          self.installedFilter = item.id;
                        },
                      },
                    },
                    item.label,
                  );
                }),
              ),
            ]),
            h('div', { class: 'bhc-toolbar-right' }, [
              updatableCount > 0
                ? hBtn(
                    h,
                    '全部更新 (' + updatableCount + ')',
                    'primary',
                    this.onUpgradeAllPlugins,
                    false,
                    { sm: true },
                  )
                : null,
              hBtn(h, '导入本地包…', 'secondary', this.onOpenLocalImportMenu, false, { sm: true }),
            ]),
          ]);

          var children = [toolbar];
          if (this.localImportNotice) {
            children.push(
              h(
                'div',
                {
                  class: {
                    'bhc-notice-bar': true,
                    'is-error': !!this.localImportNoticeError,
                  },
                },
                [
                  h('span', this.localImportNotice),
                  h(
                    'button',
                    {
                      class: 'bhc-notice-close',
                      attrs: { type: 'button' },
                      on: {
                        click: function () {
                          self.localImportNotice = '';
                          self.localImportNoticeError = false;
                        },
                      },
                    },
                    '关闭',
                  ),
                ],
              ),
            );
          }
          if (this.restartStatus) {
            children.push(h('p', { class: 'bhchat-hint' }, this.restartStatus));
          }

          var list = this.filteredPlugins;
          if (!list.length) {
            children.push(
              h(
                'div',
                { class: 'bhc-empty-state' },
                this.visiblePlugins.length
                  ? '没有符合当前搜索或筛选条件的插件。'
                  : '还没有安装插件。你可以去「插件市场」浏览或安装新插件。',
              ),
            );
          } else {
            var catalogMap = this.marketCatalogMap;
            var cards = list.map(function (plugin, idx) {
              var remote = catalogMap[plugin.id];
              var hasUpdate = !!(remote && versionNewer(remote.version, plugin.version));
              var statusTag = self.resolvePluginStatusTag(plugin);
              var titleRow = [
                h('span', { class: 'bhc-plugin-name' }, plugin.name || plugin.id),
                h('span', { class: 'bhc-plugin-ver' }, 'v' + stripLeadingV(plugin.version)),
                h('span', { class: 'bhc-status-tag ' + statusTag.cls }, statusTag.text),
              ];
              if (hasUpdate) {
                titleRow.push(
                  h(
                    'span',
                    { class: 'bhc-status-tag update' },
                    '新版 v' + stripLeadingV(remote.version),
                  ),
                );
              }

              var metaNodes = [
                h('span', '作者：' + (plugin.author || '未知')),
                h('span', 'ID：' + plugin.id),
              ];
              var repoUrl = plugin.repository ? safeHttpUrl(plugin.repository) : '';
              if (repoUrl) {
                metaNodes.push(
                  h(
                    'a',
                    {
                      class: 'bhc-link',
                      attrs: { href: repoUrl, target: '_blank' },
                      on: {
                        click: function (e) {
                          if (e && e.preventDefault) e.preventDefault();
                          if (e && e.stopPropagation) e.stopPropagation();
                          window.open(repoUrl, '_blank');
                        },
                      },
                    },
                    '仓库主页',
                  ),
                );
              }

              var mainCol = h('div', { class: 'bhc-plugin-main' }, [
                h('div', { class: 'bhc-plugin-title-row' }, titleRow),
                plugin.desc ? h('div', { class: 'bhc-plugin-desc' }, plugin.desc) : null,
                h('div', { class: 'bhc-plugin-meta' }, metaNodes),
              ]);

              var actions = [];
              if (hasUpdate) {
                actions.push(
                  hBtn(
                    h,
                    '更新',
                    'primary',
                    function () {
                      self.onUpgradePlugin(plugin);
                    },
                    false,
                    { sm: true, stop: true },
                  ),
                );
              }
              if (findPanel(self.panels, plugin.id)) {
                var canOpen = !!plugin.loaded;
                actions.push(
                  hBtn(
                    h,
                    '设置 ›',
                    'secondary',
                    function () {
                      self.onOpenPluginSettings(plugin);
                    },
                    !canOpen,
                    {
                      sm: true,
                      stop: true,
                      title: canOpen
                        ? '打开插件设置'
                        : '插件本次未加载，需重启启用后再打开设置',
                    },
                  ),
                );
              }
              if (plugin.source === 'user') {
                actions.push(
                  hBtn(
                    h,
                    '卸载',
                    'danger-soft',
                    function () {
                      self.onAskUninstall(plugin);
                    },
                    false,
                    { sm: true, stop: true },
                  ),
                );
              }
              actions.push(
                hSwitch(h, plugin.enabled, function () {
                  self.onTogglePlugin(plugin);
                }),
              );

              var cardData = {
                key: plugin.id,
                class: {
                  'bhc-plugin-card': true,
                  'is-disabled-card': !plugin.enabled,
                },
              };
              if (idx === 0) {
                cardData.attrs = { 'data-tour': 'first-plugin-card' };
              }
              return h('div', cardData, [
                mainCol,
                h('div', { class: 'bhc-plugin-actions' }, actions),
              ]);
            });
            children.push(h('div', { class: 'bhc-plugin-grid' }, cards));
          }

          return h('div', { key: 'view:installed', class: 'bhc-view-panel' }, children);
        },
        renderSubpanel: function (h, activePanel) {
          var self = this;
          var plugin = null;
          for (var i = 0; i < this.visiblePlugins.length; i++) {
            if (this.visiblePlugins[i].id === activePanel.id) {
              plugin = this.visiblePlugins[i];
              break;
            }
          }
          var displayName = (plugin && plugin.name) || activePanel.title || activePanel.id;
          var displayVer = plugin && plugin.version ? 'v' + stripLeadingV(plugin.version) : '';
          var switchOptions = this.switchablePanelPlugins.map(function (item) {
            return { id: item.id, label: item.name || item.id };
          });

          var bar = h('div', { class: 'bhc-subpanel-bar' }, [
            h('div', { class: 'bhc-breadcrumb' }, [
              hBtn(h, '← 返回插件列表', 'secondary', this.onBackFromSettings, false, { sm: true }),
              h('span', { class: 'bhc-crumb-sep' }, '/'),
              h('span', { class: 'bhc-crumb-title' }, displayName),
              displayVer ? h('span', { class: 'bhc-plugin-ver' }, displayVer) : null,
            ]),
            switchOptions.length > 0
              ? h('div', { class: 'bhc-subpanel-switch' }, [
                  h('span', { class: 'bhc-subpanel-switch-label' }, '快速切换：'),
                  hSelect(
                    h,
                    activePanel.id,
                    switchOptions,
                    function (nextId) {
                      self.onSwitchSubpanel(nextId);
                    },
                    'bhc-select',
                  ),
                ])
              : null,
          ]);

          return h('div', { key: 'view:sub:' + activePanel.id, class: 'bhc-view-panel' }, [
            bar,
            h('div', { class: 'cell bhc-subpanel-host' }, [
              h(activePanel.component, { key: activePanel.id }),
            ]),
          ]);
        },
        renderMarketTab: function (h) {
          var marketPanel = findPanel(this.panels, 'marketplace');
          if (!marketPanel) {
            return h(
              'div',
              { key: 'view:market-loading', class: 'bhc-view-panel' },
              [h('div', { class: 'bhc-empty-state' }, '插件市场正在加载…')],
            );
          }
          return h('div', { key: 'view:market', class: 'bhc-view-panel' }, [
            h(marketPanel.component),
          ]);
        },
        renderGeneralTab: function (h) {
          var self = this;
          var remoteVer =
            this.updateRemote && this.updateRemote.version
              ? stripLeadingV(this.updateRemote.version)
              : '';

          var updateSectionRows = [
            h('div', { class: 'bhc-setting-row' }, [
              h('div', { class: 'bhc-setting-info' }, [
                h('div', { class: 'bhc-setting-label' }, '当前版本与更新通道'),
                h('div', { class: 'bhc-setting-hint' }, this.updateStatus || '未检查'),
              ]),
              h('div', { class: 'bhc-segmented' }, [
                h(
                  'button',
                  {
                    class: { 'bhc-seg-btn': true, active: this.updateChannel === 'dev' },
                    attrs: { type: 'button' },
                    on: {
                      click: function () {
                        self.onSetUpdateChannel('dev');
                      },
                    },
                  },
                  '开发版 Dev',
                ),
                h(
                  'button',
                  {
                    class: { 'bhc-seg-btn': true, active: this.updateChannel === 'release' },
                    attrs: { type: 'button' },
                    on: {
                      click: function () {
                        self.onSetUpdateChannel('release');
                      },
                    },
                  },
                  '正式版 Release',
                ),
              ]),
            ]),
            h('div', { class: 'bhc-setting-row' }, [
              h('div', { class: 'bhc-setting-info' }, [
                h('div', { class: 'bhc-setting-label' }, '自动检查策略'),
                h(
                  'div',
                  { class: 'bhc-setting-hint' },
                  '正在语音或共享屏幕时不会直接自动安装，会改为弹窗询问',
                ),
              ]),
              h('div', { class: 'bhc-segmented' }, [
                h(
                  'button',
                  {
                    class: { 'bhc-seg-btn': true, active: this.updateMode === 'notify' },
                    attrs: { type: 'button' },
                    on: {
                      click: function () {
                        self.onSetUpdateMode('notify');
                      },
                    },
                  },
                  '检查并弹窗',
                ),
                h(
                  'button',
                  {
                    class: { 'bhc-seg-btn': true, active: this.updateMode === 'quiet' },
                    attrs: { type: 'button' },
                    on: {
                      click: function () {
                        self.onSetUpdateMode('quiet');
                      },
                    },
                  },
                  '静默不弹窗',
                ),
                h(
                  'button',
                  {
                    class: { 'bhc-seg-btn': true, active: this.updateMode === 'auto' },
                    attrs: { type: 'button' },
                    on: {
                      click: function () {
                        self.onSetUpdateMode('auto');
                      },
                    },
                  },
                  '自动安装',
                ),
              ]),
            ]),
            h('div', { class: 'bhc-setting-row' }, [
              h('div', { class: 'bhc-setting-info' }, [
                h('div', { class: 'bhc-setting-label' }, '检查与安装'),
                h(
                  'div',
                  { class: 'bhc-setting-hint' },
                  '校验安装包后拉起安装器自动覆盖更新',
                ),
              ]),
              h('div', { class: 'bhc-row-inline-actions' }, [
                hBtn(
                  h,
                  this.updateChecking ? '检查中…' : '立即检查',
                  'secondary',
                  this.onCheckUpdate,
                  this.updateChecking,
                  { sm: true },
                ),
                this.updateAvailable
                  ? hBtn(
                      h,
                      this.updateDownloading
                        ? '下载中…'
                        : remoteVer
                          ? '下载并安装 v' + remoteVer
                          : '下载并安装',
                      'primary',
                      this.onApplyUpdate,
                      this.updateDownloading,
                      { sm: true },
                    )
                  : null,
              ]),
            ]),
          ];
          if (this.updateDownloading) {
            updateSectionRows.push(
              h('div', { class: 'bhc-setting-row bhc-setting-row-block' }, [
                h('div', { class: 'bhc-progress-wrap' }, [
                  h('div', { class: 'bhc-progress-track' }, [
                    h('div', {
                      class: 'bhc-progress-bar',
                      style: { width: this.updatePercent + '%' },
                    }),
                  ]),
                  h('span', { class: 'bhc-progress-pct' }, this.updatePercent + '%'),
                ]),
              ]),
            );
          }

          var uiSection = h('div', { class: 'bhc-section' }, [
            h('h3', { class: 'bhc-section-title' }, '界面与引导'),
            h('div', { class: 'bhc-card-group' }, [
              h(
                'div',
                { class: 'bhc-setting-row clickable', on: { click: this.onToggleIndicator } },
                [
                  h('div', { class: 'bhc-setting-info' }, [
                    h('div', { class: 'bhc-setting-label' }, '显示右下角注入角标'),
                    h(
                      'div',
                      { class: 'bhc-setting-hint' },
                      '在窗口右下角显示 BHC 版本小标，方便确认框架已经加载',
                    ),
                  ]),
                  hSwitch(h, this.indicatorVisible, this.onToggleIndicator),
                ],
              ),
              h('div', { class: 'bhc-setting-row' }, [
                h('div', { class: 'bhc-setting-info' }, [
                  h('div', { class: 'bhc-setting-label' }, '新手引导'),
                  h('div', { class: 'bhc-setting-hint' }, '再走一遍首次使用引导和常用插件推荐'),
                ]),
                hBtn(h, '重看引导', 'secondary', this.onReplayOnboard, false, { sm: true }),
              ]),
            ]),
          ]);

          var communitySection = h('div', { class: 'bhc-section' }, [
            h('h3', { class: 'bhc-section-title' }, '社区与交流'),
            h('div', { class: 'bhc-card-group' }, [
              h('div', { class: 'bhc-setting-row' }, [
                h('div', { class: 'bhc-setting-info' }, [
                  h('div', { class: 'bhc-setting-label' }, '用户交流 QQ 群'),
                  h(
                    'div',
                    { class: 'bhc-setting-hint' },
                    '群号：' + QQ_GROUP_ID + '（问题反馈、插件交流与更新通知）',
                  ),
                ]),
                hBtn(
                  h,
                  this.qqGroupCopied ? '已复制' : '复制群号',
                  'secondary',
                  this.onCopyQqGroup,
                  false,
                  { sm: true },
                ),
              ]),
            ]),
          ]);

          var devSectionChildren = [
            h('div', { class: 'bhc-section-head' }, [
              h('h3', { class: 'bhc-section-title' }, '开发者与高级诊断'),
              hBtn(
                h,
                this.devExpanded ? '收起' : '展开',
                'ghost',
                function () {
                  self.devExpanded = !self.devExpanded;
                  if (self.devExpanded) self.refreshDataRoot();
                },
                false,
                { sm: true },
              ),
            ]),
          ];
          if (this.devExpanded) {
            devSectionChildren.push(
              h('div', { class: 'bhc-card-group bhc-drawer' }, [
                h(
                  'div',
                  { class: 'bhc-setting-row clickable', on: { click: this.onToggleDevTools } },
                  [
                    h('div', { class: 'bhc-setting-info' }, [
                      h('div', { class: 'bhc-setting-label' }, '启用原生 DevTools'),
                      h(
                        'div',
                        { class: 'bhc-setting-hint' },
                        this.devToolsStatus || '允许使用快捷键或下方按钮打开 Electron 开发者工具',
                      ),
                    ]),
                    hSwitch(h, this.devToolsEnabled, this.onToggleDevTools),
                  ],
                ),
                h('div', { class: 'bhc-setting-row' }, [
                  h('div', { class: 'bhc-setting-info' }, [
                    h('div', { class: 'bhc-setting-label' }, '调试操作'),
                    h(
                      'div',
                      { class: 'bhc-setting-hint bhc-path-hint' },
                      '数据目录：' + (this.dataRootPath || '未知'),
                    ),
                  ]),
                  h('div', { class: 'bhc-row-inline-actions' }, [
                    hBtn(
                      h,
                      '打开 DevTools',
                      'secondary',
                      this.onOpenDevTools,
                      !this.devToolsEnabled,
                      { sm: true },
                    ),
                    hBtn(h, '重启客户端', 'danger-soft', this.onRestart, false, { sm: true }),
                  ]),
                ]),
              ]),
            );
          }

          return h('div', { key: 'view:general', class: 'bhc-view-panel' }, [
            h('div', { class: 'bhc-section' }, [
              h('h3', { class: 'bhc-section-title' }, '框架与更新'),
              h('div', { class: 'bhc-card-group' }, updateSectionRows),
            ]),
            uiSection,
            communitySection,
            h('div', { class: 'bhc-section' }, devSectionChildren),
          ]);
        },
        renderDialogs: function (h) {
          var self = this;
          var nodes = [];
          if (this.restartDialog) {
            nodes.push(
              hRestartDialog(
                h,
                this.onConfirmRestart,
                this.onCancelRestart,
                this.onRestartDialogMaskClick,
                this.pendingRestartSummaryText,
              ),
            );
          }
          if (this.uninstallDialog) {
            var uPlugin = this.uninstallDialog;
            nodes.push(
              h(
                'div',
                {
                  class: 'bhchat-dialog-mask',
                  on: {
                    click: function (e) {
                      if (e && e.target === e.currentTarget) self.onCancelUninstall();
                    },
                  },
                },
                [
                  h(
                    'div',
                    {
                      class: 'bhchat-dialog',
                      on: {
                        click: function (e) {
                          if (e && e.stopPropagation) e.stopPropagation();
                        },
                      },
                    },
                    [
                      h('div', { class: 'bhchat-dialog-title' }, '确认卸载插件'),
                      h('div', { class: 'bhchat-dialog-body' }, [
                        h(
                          'div',
                          { class: 'bhchat-dialog-desc' },
                          '确定要卸载「' +
                            (uPlugin.name || uPlugin.id) +
                            '」（' +
                            uPlugin.id +
                            '）吗？卸载后需要重启客户端才会从运行中完全卸下。',
                        ),
                        this.uninstallError
                          ? h('div', { class: 'bhchat-warn' }, this.uninstallError)
                          : null,
                      ]),
                      h('div', { class: 'bhchat-dialog-actions' }, [
                        hBtn(h, '确认卸载', 'danger', this.onConfirmUninstall),
                        hBtn(h, '取消', 'secondary', this.onCancelUninstall),
                      ]),
                    ],
                  ),
                ],
              ),
            );
          }
          if (this.localImportMenuOpen) {
            nodes.push(
              h(
                'div',
                {
                  class: 'bhchat-dialog-mask',
                  on: {
                    click: function (e) {
                      if (e && e.target === e.currentTarget) self.localImportMenuOpen = false;
                    },
                  },
                },
                [
                  h(
                    'div',
                    {
                      class: 'bhchat-dialog',
                      on: {
                        click: function (e) {
                          if (e && e.stopPropagation) e.stopPropagation();
                        },
                      },
                    },
                    [
                      h('div', { class: 'bhchat-dialog-title' }, '导入本地插件包'),
                      h('div', { class: 'bhchat-dialog-body' }, [
                        h(
                          'div',
                          { class: 'bhchat-dialog-desc' },
                          '请选择要导入的本地插件格式：支持 .zip 压缩包或包含 manifest.json 的插件文件夹。',
                        ),
                      ]),
                      h('div', { class: 'bhchat-dialog-actions' }, [
                        hBtn(h, '选择 .zip 压缩包', 'primary', this.onPickLocalZip),
                        hBtn(h, '选择插件文件夹', 'secondary', this.onPickLocalFolder),
                        hBtn(h, '取消', 'secondary', function () {
                          self.localImportMenuOpen = false;
                        }),
                      ]),
                    ],
                  ),
                ],
              ),
            );
          }
          if (this.localImportDialog) {
            var preview = this.localImportDialog;
            var metaSize = formatBytes(preview.totalBytes);
            var fileSummary =
              (preview.fileCount ? preview.fileCount + ' 个文件' : '') +
              (metaSize ? (preview.fileCount ? ' · ' : '') + metaSize : '');
            var bodyRows = [
              h('div', { class: 'bhchat-dialog-row' }, [
                h('span', { class: 'bhchat-dialog-label' }, '名称'),
                h('span', { class: 'bhchat-dialog-value' }, preview.name),
              ]),
              h('div', { class: 'bhchat-dialog-row' }, [
                h('span', { class: 'bhchat-dialog-label' }, 'ID'),
                h('span', { class: 'bhchat-dialog-value' }, preview.id),
              ]),
              h('div', { class: 'bhchat-dialog-row' }, [
                h('span', { class: 'bhchat-dialog-label' }, '版本'),
                h('span', { class: 'bhchat-dialog-value' }, 'v' + stripLeadingV(preview.version)),
              ]),
              h('div', { class: 'bhchat-dialog-row' }, [
                h('span', { class: 'bhchat-dialog-label' }, '作者'),
                h('span', { class: 'bhchat-dialog-value' }, preview.author || '未知'),
              ]),
            ];
            if (fileSummary) {
              bodyRows.push(
                h('div', { class: 'bhchat-dialog-row' }, [
                  h('span', { class: 'bhchat-dialog-label' }, '内容'),
                  h('span', { class: 'bhchat-dialog-value' }, fileSummary),
                ]),
              );
            }
            bodyRows.push(
              h('div', { class: 'bhchat-dialog-desc' }, preview.desc || '（无描述）'),
            );
            if (this.localImportError) {
              bodyRows.push(h('div', { class: 'bhchat-warn' }, this.localImportError));
            }
            nodes.push(
              h(
                'div',
                {
                  class: 'bhchat-dialog-mask',
                  on: {
                    click: function (e) {
                      if (e && e.target === e.currentTarget) self.onCancelLocalImport();
                    },
                  },
                },
                [
                  h(
                    'div',
                    {
                      class: 'bhchat-dialog',
                      on: {
                        click: function (e) {
                          if (e && e.stopPropagation) e.stopPropagation();
                        },
                      },
                    },
                    [
                      h(
                        'div',
                        { class: 'bhchat-dialog-title' },
                        preview.upgrade ? '确认升级本地插件' : '确认导入本地插件',
                      ),
                      h('div', { class: 'bhchat-dialog-body' }, bodyRows),
                      h('div', { class: 'bhchat-dialog-actions' }, [
                        hBtn(
                          h,
                          this.localImportBusy
                            ? '导入中…'
                            : preview.upgrade
                              ? '确认升级'
                              : '确认安装',
                          'primary',
                          this.onConfirmLocalImport,
                          this.localImportBusy,
                        ),
                        hBtn(
                          h,
                          '取消',
                          'secondary',
                          this.onCancelLocalImport,
                          this.localImportBusy,
                        ),
                      ]),
                    ],
                  ),
                ],
              ),
            );
          }
          return nodes;
        },
      },
      render: function (h) {
        var activePanel =
          this.mainTab === 'installed' &&
          this.activePanelId &&
          this.activePanelId !== 'marketplace'
            ? findPanel(this.panels, this.activePanelId)
            : null;

        var bodyNode;
        if (this.mainTab === 'market') {
          bodyNode = this.renderMarketTab(h);
        } else if (this.mainTab === 'general') {
          bodyNode = this.renderGeneralTab(h);
        } else if (activePanel) {
          bodyNode = this.renderSubpanel(h, activePanel);
        } else {
          bodyNode = this.renderInstalledTab(h);
        }

        var rootChildren = [
          h('div', { class: 'bhc-sticky-top' }, [
            this.renderTopChrome(h),
            this.renderRestartBanner(h),
          ]),
          h('div', { class: 'bhc-scroll-body' }, [bodyNode]),
          h('input', {
            ref: 'localZipInput',
            class: 'bhchat-file-hidden',
            attrs: { type: 'file', accept: '.zip,application/zip' },
            on: { change: this.onLocalZipChange },
          }),
          h('input', {
            ref: 'localFolderInput',
            class: 'bhchat-file-hidden',
            attrs: {
              type: 'file',
              webkitdirectory: 'webkitdirectory',
              directory: 'directory',
              multiple: 'multiple',
            },
            on: { change: this.onLocalFolderChange },
          }),
        ];
        rootChildren.push.apply(rootChildren, this.renderDialogs(h));
        return h('div', { class: 'block betterheyboxchat-setting-block' }, rootChildren);
      },
    };
  }

  function injectNativeStyles() {
    if (document.getElementById('bhchat-native-settings-style')) return;
    var style = document.createElement('style');
    style.id = 'bhchat-native-settings-style';
    style.textContent = [
      '.cpt-update-dialog .bhchat-update-notice{margin:0 0 8px;padding:6px 10px;border-radius:6px;background:var(--opacity-1,rgba(255,170,0,.12));color:var(--tx-2,inherit);font-size:13px}',
      '.betterheyboxchat-setting-block{--bhc-bg-1:var(--fill-1,#2b2d31);--bhc-bg-2:var(--fill-2,#232428);--bhc-bg-3:var(--fill-3,#1e1f22);--bhc-card:var(--opacity-1,rgba(255,255,255,.045));--bhc-card-hover:var(--opacity-2,rgba(255,255,255,.08));--bhc-border-1:var(--opacity-1,rgba(255,255,255,.08));--bhc-border-2:var(--opacity-2,rgba(255,255,255,.14));--bhc-select-bg:rgba(125,217,94,.14);--bhc-warn-bg:rgba(240,178,50,.14);--bhc-warn-border:rgba(240,178,50,.38);--bhc-warn-text:#f0b232;--bhc-danger-soft:rgba(218,55,60,.14);--bhc-danger-text:#fa777c;--bhc-update-bg:rgba(59,130,246,.18);--bhc-update-text:#60a5fa;text-align:left;color:var(--text-1,#f2f3f5)}',
      'html[theme=light] .betterheyboxchat-setting-block,body[theme=light] .betterheyboxchat-setting-block{--bhc-bg-1:var(--fill-1,#fff);--bhc-bg-2:var(--fill-2,#f2f3f5);--bhc-bg-3:var(--fill-3,#e3e5e8);--bhc-card:var(--opacity-1,rgba(0,0,0,.03));--bhc-card-hover:var(--opacity-2,rgba(0,0,0,.06));--bhc-border-1:var(--opacity-1,rgba(0,0,0,.08));--bhc-border-2:var(--opacity-2,rgba(0,0,0,.14));--bhc-select-bg:rgba(36,128,70,.1);--bhc-warn-bg:rgba(217,130,0,.1);--bhc-warn-border:rgba(217,130,0,.35);--bhc-warn-text:#b26a00;--bhc-danger-soft:rgba(216,60,62,.1);--bhc-danger-text:#c62828;--bhc-update-bg:rgba(37,99,235,.12);--bhc-update-text:#2563eb;color:var(--text-1,#1e2124)}',
      '.betterheyboxchat-setting-block .bhc-sticky-top{position:sticky;top:0;z-index:6;background:var(--bhc-bg-1);padding:2px 0 12px;margin:0 0 4px}',
      '.betterheyboxchat-setting-block .bhc-top-chrome{border-bottom:1px solid var(--bhc-border-1);background:var(--bhc-bg-1)}',
      '.betterheyboxchat-setting-block .bhc-header-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.betterheyboxchat-setting-block .bhc-brand{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.betterheyboxchat-setting-block .bhc-brand-title{font-size:18px;font-weight:800;letter-spacing:-.01em;margin:0;color:var(--text-1,#f2f3f5)}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-brand-title,body[theme=light] .betterheyboxchat-setting-block .bhc-brand-title{color:var(--text-1,#1e2124)}',
      '.betterheyboxchat-setting-block .bhc-meta-chip{display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:6px;background:var(--bhc-bg-2);border:1px solid var(--bhc-border-1);font-size:11.5px;line-height:16px;color:var(--text-2,#b5bac1);font-weight:600}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-meta-chip,body[theme=light] .betterheyboxchat-setting-block .bhc-meta-chip{color:var(--text-2,#4e5058)}',
      '.betterheyboxchat-setting-block .bhc-meta-chip.has-update{background:var(--bhc-select-bg);border-color:rgba(125,217,94,.35);color:var(--brand-text,#7dd95e);cursor:pointer;font-family:inherit}',
      '.betterheyboxchat-setting-block .bhc-meta-chip.has-update:hover{filter:brightness(1.08)}',
      '.betterheyboxchat-setting-block .bhc-meta-chip.is-copyable{cursor:pointer;font-family:inherit;transition:border-color .15s,color .15s,background .15s}',
      '.betterheyboxchat-setting-block .bhc-meta-chip.is-copyable:hover{border-color:var(--bhc-border-2);color:var(--text-1,#f2f3f5)}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-meta-chip.is-copyable:hover,body[theme=light] .betterheyboxchat-setting-block .bhc-meta-chip.is-copyable:hover{color:var(--text-1,#1e2124)}',
      '.betterheyboxchat-setting-block .bhc-meta-chip.is-copied{background:var(--bhc-select-bg);border-color:rgba(125,217,94,.35);color:var(--brand-text,#7dd95e)}',
      '.betterheyboxchat-setting-block .bhc-nav-tabs{display:flex;align-items:center;gap:20px;margin-top:14px}',
      '.betterheyboxchat-setting-block .bhc-nav-tab{position:relative;display:inline-flex;align-items:center;gap:7px;padding:0 2px 11px;border:none;background:transparent;color:var(--text-2,#b5bac1);font-family:inherit;font-size:14px;font-weight:700;cursor:pointer;transition:color .15s}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-nav-tab,body[theme=light] .betterheyboxchat-setting-block .bhc-nav-tab{color:var(--text-2,#4e5058)}',
      '.betterheyboxchat-setting-block .bhc-nav-tab:hover,.betterheyboxchat-setting-block .bhc-nav-tab.active{color:var(--text-1,#f2f3f5)}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-nav-tab:hover,html[theme=light] .betterheyboxchat-setting-block .bhc-nav-tab.active,body[theme=light] .betterheyboxchat-setting-block .bhc-nav-tab:hover,body[theme=light] .betterheyboxchat-setting-block .bhc-nav-tab.active{color:var(--text-1,#1e2124)}',
      '.betterheyboxchat-setting-block .bhc-nav-tab.active:after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:2.5px;border-radius:2px;background:var(--brand-text,#7dd95e)}',
      '.betterheyboxchat-setting-block .bhc-tab-badge{padding:1px 6px;border-radius:999px;font-size:11px;line-height:15px;font-weight:700;background:var(--bhc-bg-3);color:var(--text-2,#b5bac1)}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-tab-badge,body[theme=light] .betterheyboxchat-setting-block .bhc-tab-badge{color:var(--text-2,#4e5058)}',
      '.betterheyboxchat-setting-block .bhc-tab-badge.accent{background:var(--bhc-select-bg);color:var(--brand-text,#7dd95e)}',
      '.betterheyboxchat-setting-block .bhc-restart-banner{margin:12px 0 0;padding:10px 14px;border-radius:9px;background:var(--bhc-warn-bg);border:1px solid var(--bhc-warn-border);display:flex;align-items:center;justify-content:space-between;gap:12px;animation:bhc-drawer-in .2s cubic-bezier(.22,1,.36,1) both}',
      '.betterheyboxchat-setting-block .bhc-restart-banner-text{min-width:0;flex:1;font-size:12.5px;line-height:1.5;color:var(--text-1,#f2f3f5)}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-restart-banner-text,body[theme=light] .betterheyboxchat-setting-block .bhc-restart-banner-text{color:var(--text-1,#1e2124)}',
      '.betterheyboxchat-setting-block .bhc-restart-banner-text strong{color:var(--bhc-warn-text)}',
      '.betterheyboxchat-setting-block .bhc-restart-banner-detail{color:var(--text-2,#b5bac1);font-size:12px;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-restart-banner-detail,body[theme=light] .betterheyboxchat-setting-block .bhc-restart-banner-detail{color:var(--text-2,#4e5058)}',
      '.betterheyboxchat-setting-block .bhc-scroll-body{min-width:0;padding:2px 0 18px}',
      '.betterheyboxchat-setting-block .bhc-view-panel{animation:bhc-view-in .22s cubic-bezier(.22,1,.36,1) both}',
      '.betterheyboxchat-setting-block .bhc-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:14px}',
      '.betterheyboxchat-setting-block .bhc-toolbar-left{display:flex;align-items:center;gap:8px;flex:1;min-width:220px;flex-wrap:wrap}',
      '.betterheyboxchat-setting-block .bhc-toolbar-right{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.betterheyboxchat-setting-block .bhc-input{height:33px;padding:0 11px;border-radius:7px;border:1px solid var(--bhc-border-2);background:var(--fill-input,#1e1f22);color:var(--text-1,#f2f3f5);font-family:inherit;font-size:13px;outline:none;box-sizing:border-box;transition:border-color .15s}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-input,body[theme=light] .betterheyboxchat-setting-block .bhc-input{background:var(--fill-input,#ebedef);color:var(--text-1,#1e2124)}',
      '.betterheyboxchat-setting-block .bhc-input:focus{border-color:var(--brand-text,#7dd95e)}',
      '.betterheyboxchat-setting-block .bhc-search{width:205px;max-width:100%}',
      '.betterheyboxchat-setting-block .bhc-filter-pills{display:inline-flex;background:var(--bhc-bg-2);padding:3px;border-radius:7px;border:1px solid var(--bhc-border-1);gap:2px;flex-wrap:wrap}',
      '.betterheyboxchat-setting-block .bhc-filter-pill{border:none;background:transparent;color:var(--text-2,#b5bac1);font-family:inherit;font-size:12px;font-weight:600;padding:4px 10px;border-radius:5px;cursor:pointer;transition:background .14s,color .14s}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-filter-pill,body[theme=light] .betterheyboxchat-setting-block .bhc-filter-pill{color:var(--text-2,#4e5058)}',
      '.betterheyboxchat-setting-block .bhc-filter-pill.active{background:var(--bhc-card-hover);color:var(--text-1,#f2f3f5);box-shadow:0 1px 2px rgba(0,0,0,.14)}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-filter-pill.active,body[theme=light] .betterheyboxchat-setting-block .bhc-filter-pill.active{background:var(--bhc-bg-1);color:var(--text-1,#1e2124)}',
      '.betterheyboxchat-setting-block .bhc-notice-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:0 0 12px;padding:8px 12px;border-radius:8px;background:var(--bhc-select-bg);border:1px solid rgba(125,217,94,.28);color:var(--brand-text,#7dd95e);font-size:12.5px;font-weight:600}',
      '.betterheyboxchat-setting-block .bhc-notice-bar.is-error{background:var(--bhc-danger-soft);border-color:rgba(218,55,60,.32);color:var(--bhc-danger-text)}',
      '.betterheyboxchat-setting-block .bhc-notice-close{border:none;background:transparent;color:inherit;font-family:inherit;font-size:12px;font-weight:700;cursor:pointer;opacity:.85}',
      '.betterheyboxchat-setting-block .bhc-notice-close:hover{opacity:1;text-decoration:underline}',
      '.betterheyboxchat-setting-block .bhc-plugin-grid{display:flex;flex-direction:column;gap:8px}',
      '.betterheyboxchat-setting-block .bhc-plugin-card{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:13px 15px;border-radius:10px;background:var(--bhc-card);border:1px solid var(--bhc-border-1);transition:border-color .15s,background .15s}',
      '.betterheyboxchat-setting-block .bhc-plugin-card:hover{background:var(--bhc-card-hover);border-color:var(--bhc-border-2)}',
      '.betterheyboxchat-setting-block .bhc-plugin-card.is-disabled-card{opacity:.78}',
      '.betterheyboxchat-setting-block .bhc-plugin-card.is-selectable{cursor:pointer}',
      '.betterheyboxchat-setting-block .bhc-plugin-card.is-selected{border-color:var(--brand-text,#7dd95e);background:var(--bhc-select-bg)}',
      '.betterheyboxchat-setting-block .bhc-plugin-main{min-width:0;flex:1;display:flex;flex-direction:column;gap:4px}',
      '.betterheyboxchat-setting-block .bhc-plugin-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.betterheyboxchat-setting-block .bhc-plugin-name{font-size:14.5px;font-weight:700;color:var(--text-1,#f2f3f5)}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-plugin-name,body[theme=light] .betterheyboxchat-setting-block .bhc-plugin-name{color:var(--text-1,#1e2124)}',
      '.betterheyboxchat-setting-block .bhc-plugin-ver{font-size:11.5px;color:var(--text-3,#80848e);font-weight:600}',
      '.betterheyboxchat-setting-block .bhc-status-tag{padding:1px 7px;border-radius:999px;font-size:11px;line-height:16px;font-weight:700}',
      '.betterheyboxchat-setting-block .bhc-status-tag.running{background:rgba(36,128,70,.18);color:var(--brand-text,#7dd95e)}',
      '.betterheyboxchat-setting-block .bhc-status-tag.pending{background:var(--bhc-warn-bg);color:var(--bhc-warn-text)}',
      '.betterheyboxchat-setting-block .bhc-status-tag.off{background:var(--bhc-bg-3);color:var(--text-3,#80848e)}',
      '.betterheyboxchat-setting-block .bhc-status-tag.update{background:var(--bhc-update-bg);color:var(--bhc-update-text)}',
      '.betterheyboxchat-setting-block .bhc-status-tag.danger{background:var(--bhc-danger-soft);color:var(--bhc-danger-text)}',
      '.betterheyboxchat-setting-block .bhc-plugin-desc{font-size:12.5px;line-height:1.45;color:var(--text-2,#b5bac1);white-space:pre-wrap;word-break:break-word}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-plugin-desc,body[theme=light] .betterheyboxchat-setting-block .bhc-plugin-desc{color:var(--text-2,#4e5058)}',
      '.betterheyboxchat-setting-block .bhc-plugin-meta{display:flex;align-items:center;flex-wrap:wrap;gap:10px;font-size:11.5px;color:var(--text-3,#80848e)}',
      '.betterheyboxchat-setting-block .bhc-plugin-actions{display:flex;align-items:center;gap:8px;flex-shrink:0}',
      '.betterheyboxchat-setting-block .bhc-empty-state{text-align:center;padding:36px 20px;color:var(--text-3,#80848e);font-size:13px;border-radius:10px;border:1px dashed var(--bhc-border-2)}',
      '.betterheyboxchat-setting-block .bhc-subpanel-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:14px;margin-bottom:16px;border-bottom:1px solid var(--bhc-border-1);flex-wrap:wrap}',
      '.betterheyboxchat-setting-block .bhc-breadcrumb{display:flex;align-items:center;gap:8px;font-size:13.5px;font-weight:700;min-width:0;flex-wrap:wrap}',
      '.betterheyboxchat-setting-block .bhc-crumb-sep{color:var(--text-3,#80848e)}',
      '.betterheyboxchat-setting-block .bhc-crumb-title{color:var(--text-1,#f2f3f5)}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-crumb-title,body[theme=light] .betterheyboxchat-setting-block .bhc-crumb-title{color:var(--text-1,#1e2124)}',
      '.betterheyboxchat-setting-block .bhc-subpanel-switch{display:flex;align-items:center;gap:8px}',
      '.betterheyboxchat-setting-block .bhc-subpanel-switch-label{font-size:12px;color:var(--text-3,#80848e)}',
      '.betterheyboxchat-setting-block .bhc-select{height:30px;padding:0 26px 0 10px;border-radius:6px;border:1px solid var(--bhc-border-2);background:var(--bhc-bg-2);color:var(--text-1,#f2f3f5);font-family:inherit;font-size:12.5px;font-weight:600;outline:none;cursor:pointer;color-scheme:dark}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-select,body[theme=light] .betterheyboxchat-setting-block .bhc-select{color:var(--text-1,#1e2124);color-scheme:light}',
      '.betterheyboxchat-setting-block .bhc-select:focus{border-color:var(--brand-text,#7dd95e)}',
      '.betterheyboxchat-setting-block .bhc-select option{color:CanvasText;background-color:Canvas}',
      '.betterheyboxchat-setting-block .bhc-section{margin-bottom:20px}',
      '.betterheyboxchat-setting-block .bhc-section-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px}',
      '.betterheyboxchat-setting-block .bhc-section-head .bhc-section-title{margin:0}',
      '.betterheyboxchat-setting-block .bhc-section-title{font-size:12px;font-weight:800;letter-spacing:.04em;color:var(--text-3,#80848e);margin:0 0 8px}',
      '.betterheyboxchat-setting-block .bhc-card-group{border-radius:10px;background:var(--bhc-card);border:1px solid var(--bhc-border-1);overflow:hidden}',
      '.betterheyboxchat-setting-block .bhc-setting-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:13px 16px}',
      '.betterheyboxchat-setting-block .bhc-setting-row.bhc-setting-row-block{display:block}',
      '.betterheyboxchat-setting-block .bhc-setting-row+.bhc-setting-row{border-top:1px solid var(--bhc-border-1)}',
      '.betterheyboxchat-setting-block .bhc-setting-row.clickable{cursor:pointer;transition:background .14s}',
      '.betterheyboxchat-setting-block .bhc-setting-row.clickable:hover{background:var(--bhc-card-hover)}',
      '.betterheyboxchat-setting-block .bhc-setting-info{min-width:0;flex:1}',
      '.betterheyboxchat-setting-block .bhc-setting-label{font-size:13.5px;font-weight:600;color:var(--text-1,#f2f3f5)}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-setting-label,body[theme=light] .betterheyboxchat-setting-block .bhc-setting-label{color:var(--text-1,#1e2124)}',
      '.betterheyboxchat-setting-block .bhc-setting-hint{font-size:12px;color:var(--text-3,#80848e);margin-top:3px;line-height:1.45}',
      '.betterheyboxchat-setting-block .bhc-path-hint{word-break:break-all}',
      '.betterheyboxchat-setting-block .bhc-row-inline-actions{display:flex;align-items:center;gap:8px;flex-shrink:0}',
      '.betterheyboxchat-setting-block .bhc-segmented{display:inline-flex;background:var(--bhc-bg-2);border:1px solid var(--bhc-border-1);padding:3px;border-radius:8px;gap:3px;flex-shrink:0}',
      '.betterheyboxchat-setting-block .bhc-seg-btn{border:none;background:transparent;color:var(--text-2,#b5bac1);font-family:inherit;font-size:12px;font-weight:700;padding:5px 11px;border-radius:6px;cursor:pointer;transition:all .14s}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-seg-btn,body[theme=light] .betterheyboxchat-setting-block .bhc-seg-btn{color:var(--text-2,#4e5058)}',
      '.betterheyboxchat-setting-block .bhc-seg-btn.active{background:var(--brand-fill,#248046);color:#fff}',
      '.betterheyboxchat-setting-block .bhc-progress-wrap{display:flex;align-items:center;gap:10px}',
      '.betterheyboxchat-setting-block .bhc-progress-track{flex:1;height:6px;border-radius:999px;background:var(--bhc-bg-3);overflow:hidden}',
      '.betterheyboxchat-setting-block .bhc-progress-bar{height:100%;background:var(--brand-text,#7dd95e);transition:width .2s ease}',
      '.betterheyboxchat-setting-block .bhc-progress-pct{font-size:12px;color:var(--text-2,#b5bac1);min-width:34px;text-align:right}',
      '.betterheyboxchat-setting-block .bhc-drawer{margin-bottom:14px;animation:bhc-drawer-in .2s cubic-bezier(.22,1,.36,1) both}',
      '.betterheyboxchat-setting-block .bhc-drawer-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.betterheyboxchat-setting-block .bhc-drawer-label{font-size:13px;font-weight:700;color:var(--text-1,#f2f3f5)}',
      '.betterheyboxchat-setting-block .bhc-drawer-sub{font-size:12px;color:var(--text-3,#80848e);margin-top:2px}',
      '.betterheyboxchat-setting-block .bhc-checkbox{width:17px;height:17px;border-radius:5px;border:1.5px solid var(--text-3,#80848e);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;font-size:11px;color:#fff;transition:all .12s}',
      '.betterheyboxchat-setting-block .bhc-checkbox.checked{background:var(--brand-fill,#248046);border-color:var(--brand-fill,#248046)}',
      '.betterheyboxchat-setting-block .bhc-batch-bar{position:sticky;bottom:0;margin-top:12px;padding:10px 14px;border-radius:10px;background:var(--bhc-bg-2);border:1px solid var(--brand-text,#7dd95e);display:flex;align-items:center;justify-content:space-between;gap:12px;box-shadow:0 8px 24px rgba(0,0,0,.28)}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-list{border-radius:5px;overflow:hidden}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-list.bhchat-plugin-list{max-height:min(42vh,360px);overflow-x:hidden;overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--opacity-3,rgba(255,255,255,.35)) transparent}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list::-webkit-scrollbar{width:8px;height:8px}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list::-webkit-scrollbar-track{background:transparent}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list::-webkit-scrollbar-thumb{background:var(--opacity-3,rgba(255,255,255,.35));border-radius:8px}',
      'html[theme=light] .cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list,body[theme=light] .cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list{scrollbar-color:var(--opacity-3,rgba(0,0,0,.28)) transparent}',
      'html[theme=light] .cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list::-webkit-scrollbar-thumb,body[theme=light] .cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list::-webkit-scrollbar-thumb{background:var(--opacity-3,rgba(0,0,0,.28))}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-list .row{text-align:left;box-sizing:border-box}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-list .row+.row{box-shadow:inset 0 1px 0 var(--opacity-1,rgba(255,255,255,.06))}',
      '.betterheyboxchat-setting-block .bhc-subpanel-host{margin-bottom:0}',
      '.betterheyboxchat-setting-block .bhc-subpanel-host .row{box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;min-height:42px;padding:12px;width:100%;background:var(--fill-2,#232428);color:var(--text-1,#f2f3f5);text-align:left}',
      'html[theme=light] .betterheyboxchat-setting-block .bhc-subpanel-host .row,body[theme=light] .betterheyboxchat-setting-block .bhc-subpanel-host .row{background:var(--fill-2,#f2f3f5);color:var(--text-1,#1e2124)}',
      '.betterheyboxchat-setting-block .bhc-subpanel-host .cell-title{display:flex;align-items:center;margin:10px 0 6px;font-size:12px;line-height:20px;letter-spacing:.04em;color:var(--text-3,#8b8e93)}',
      '.betterheyboxchat-setting-block .bhc-subpanel-host .cell-title:first-child{margin-top:0}',
      '.betterheyboxchat-setting-block .bhc-subpanel-host .bhchat-list{margin-bottom:8px}',
      '.betterheyboxchat-setting-block .bhchat-row-click{cursor:pointer}',
      '.betterheyboxchat-setting-block .bhchat-row-click:hover{filter:brightness(1.08)}',
      '.betterheyboxchat-setting-block .bhchat-row-text{display:flex;flex-direction:column;align-items:flex-start;gap:2px;min-width:0;flex:1;padding-right:12px}',
      '.betterheyboxchat-setting-block .bhchat-row-actions{display:flex;align-items:center;gap:10px;flex-shrink:0}',
      '.betterheyboxchat-setting-block .bhchat-btn-compact{height:28px;padding:0 10px;font-size:12px;line-height:16px}',
      '.betterheyboxchat-setting-block .bhchat-panel-nav{display:flex;align-items:center;gap:8px;margin:0 0 8px}',
      '.betterheyboxchat-setting-block .bhchat-row-sub{font-size:12px;line-height:16px;color:var(--text-3,#8b8e93);display:flex;align-items:center;flex-wrap:wrap;gap:6px}',
      '.betterheyboxchat-setting-block .bhchat-row-desc{font-size:12px;line-height:18px;color:var(--text-3,#8b8e93);white-space:pre-wrap;word-break:break-word}',
      '.betterheyboxchat-setting-block .bhchat-row-value{color:var(--text-3,#8b8e93);font-size:13px}',
      '.betterheyboxchat-setting-block .bhchat-link{color:var(--brand-text,#7dd95e);text-decoration:none;cursor:pointer}',
      '.betterheyboxchat-setting-block .bhchat-link:hover{text-decoration:underline}',
      '.betterheyboxchat-setting-block .bhchat-hint{color:var(--text-3,#8b8e93);font-size:12px;line-height:20px;letter-spacing:.04em;margin:0 0 8px}',
      '.betterheyboxchat-setting-block .bhchat-admin-tip{margin:8px 0 0;font-size:13px;font-weight:700;line-height:20px;background-image:linear-gradient(90deg,#ed286b 0%,#e69e23 100%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent}',
      '.betterheyboxchat-setting-block .bhchat-hint+.bhchat-list,.betterheyboxchat-setting-block .cell-title+.bhchat-list{margin-top:0}',
      '.betterheyboxchat-setting-block .bhchat-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:12px 0 4px}',
      '.bhchat-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 16px;border:none;border-radius:6px;font-family:inherit;font-size:14px;font-weight:700;line-height:18px;letter-spacing:.01em;cursor:pointer;user-select:none;white-space:nowrap;transition:filter .14s,opacity .14s}',
      '.bhchat-btn.bhc-btn-sm{height:28px;padding:0 10px;font-size:12px;line-height:16px}',
      '.bhchat-btn-primary{background:var(--brand-fill,#2d7d46);color:#fff}',
      '.bhchat-btn-primary:hover{filter:brightness(1.08)}',
      '.bhchat-btn-secondary{background:var(--fill-button,#4f545c);color:var(--text-1,#f2f3f5)}',
      'html[theme=light] .bhchat-btn-secondary,body[theme=light] .bhchat-btn-secondary{background:var(--fill-button,#e4e6eb);color:var(--text-1,#32373c)}',
      '.bhchat-btn-secondary:hover{filter:brightness(1.08)}',
      '.bhchat-btn-danger{background:var(--f-error-fill,#d83c3f);color:#fff}',
      '.bhchat-btn-danger:hover{filter:brightness(1.08)}',
      '.bhchat-btn.bhc-btn-danger-soft{background:rgba(218,55,60,.14);color:#fa777c}',
      'html[theme=light] .bhchat-btn.bhc-btn-danger-soft,body[theme=light] .bhchat-btn.bhc-btn-danger-soft{background:rgba(216,60,62,.1);color:#c62828}',
      '.bhchat-btn.bhc-btn-danger-soft:hover{filter:brightness(1.08)}',
      '.bhchat-btn.bhc-btn-warn{background:#d98200;color:#fff}',
      '.bhchat-btn.bhc-btn-warn:hover{filter:brightness(1.08)}',
      '.bhchat-btn.bhc-btn-ghost{background:transparent;color:var(--text-2,#b5bac1);border:1px solid var(--opacity-2,rgba(255,255,255,.14))}',
      'html[theme=light] .bhchat-btn.bhc-btn-ghost,body[theme=light] .bhchat-btn.bhc-btn-ghost{color:var(--text-2,#4e5058);border-color:var(--opacity-2,rgba(0,0,0,.14))}',
      '.bhchat-btn.bhc-btn-ghost:hover{filter:brightness(1.08)}',
      '.bhchat-btn.is-disabled,.bhchat-btn:disabled{opacity:.42;cursor:not-allowed;filter:none}',
      '.betterheyboxchat-setting-block .bhchat-switch{width:28px;height:17px;flex-shrink:0;display:inline-block;position:relative;cursor:pointer}',
      '.betterheyboxchat-setting-block .bhchat-switch-core{display:block;width:100%;height:100%;border-radius:11px;background:rgba(0,0,0,.28);position:relative;transition:background-color .2s}',
      '.betterheyboxchat-setting-block .bhchat-switch-core:after{content:"";position:absolute;width:13px;height:13px;top:2px;left:2px;border-radius:50%;background:var(--text-3,#8b8e93);transition:left .2s,background-color .2s}',
      '.betterheyboxchat-setting-block .bhchat-switch.on .bhchat-switch-core{background:var(--brand-text,#7dd95e)}',
      '.betterheyboxchat-setting-block .bhchat-switch.on .bhchat-switch-core:after{left:13px;background:#fff}',
      '.betterheyboxchat-setting-block .bhchat-radio{width:16px;height:16px;flex-shrink:0;box-sizing:border-box;border:2px solid var(--opacity-2,rgba(255,255,255,.16));border-radius:50%;position:relative}',
      '.betterheyboxchat-setting-block .bhchat-radio.on{border-color:var(--brand-text,#7dd95e)}',
      '.betterheyboxchat-setting-block .bhchat-radio.on:after{content:"";position:absolute;width:8px;height:8px;left:2px;top:2px;background:var(--brand-text,#7dd95e);border-radius:50%}',
      '.betterheyboxchat-setting-block .bhchat-field{display:flex;flex-direction:column;align-items:stretch;gap:6px;margin:8px 0}',
      '.betterheyboxchat-setting-block .bhchat-field-label{font-size:12px;line-height:20px;color:var(--text-3,#8b8e93)}',
      '.betterheyboxchat-setting-block .bhchat-native-select{appearance:none;-webkit-appearance:none;height:28px;max-width:168px;padding:0 28px 0 10px;border:none;border-radius:5px;background:var(--opacity-1,rgba(0,0,0,.2)) url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'10\' height=\'6\' viewBox=\'0 0 10 6\'%3E%3Cpath fill=\'%238b8e93\' d=\'M1 1l4 4 4-4\'/%3E%3C/svg%3E") no-repeat right 10px center;color:var(--text-1,#f2f3f5);font-size:13px;line-height:28px;outline:none;cursor:pointer;color-scheme:dark}',
      '.betterheyboxchat-setting-block .bhchat-native-select option{color:CanvasText;background-color:Canvas}',
      'html[theme=light] .betterheyboxchat-setting-block .bhchat-native-select,body[theme=light] .betterheyboxchat-setting-block .bhchat-native-select{color:var(--text-1,#32373c);color-scheme:light}',
      '.betterheyboxchat-setting-block .bhchat-native-select:focus{box-shadow:0 0 0 1px var(--brand-text,#7dd95e)}',
      '.betterheyboxchat-setting-block .bhchat-native-input{width:100%;box-sizing:border-box;height:32px;padding:0 10px;border:none;border-radius:5px;background:var(--opacity-1,rgba(0,0,0,.2));color:var(--text-1,#f2f3f5);font-size:13px;outline:none;color-scheme:dark}',
      'html[theme=light] .betterheyboxchat-setting-block .bhchat-native-input,body[theme=light] .betterheyboxchat-setting-block .bhchat-native-input{color:var(--text-1,#32373c);color-scheme:light}',
      '.betterheyboxchat-setting-block .bhchat-native-input:focus{box-shadow:0 0 0 1px var(--brand-text,#7dd95e)}',
      '.betterheyboxchat-setting-block .bhchat-native-input:disabled{opacity:.5}',
      '.betterheyboxchat-setting-block .bhchat-input-compact{width:80px;flex:none;text-align:center;padding:0 8px}',
      '.betterheyboxchat-setting-block .bhchat-file-row{display:flex;gap:8px;align-items:center}',
      '.betterheyboxchat-setting-block .bhchat-file-row .bhchat-native-input{flex:1;min-width:0}',
      '.betterheyboxchat-setting-block .bhchat-file-hidden{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}',
      '.betterheyboxchat-setting-block .bhchat-native-range{-webkit-appearance:none;appearance:none;flex:1;max-width:180px;height:4px;border-radius:2px;outline:none;cursor:pointer}',
      '.betterheyboxchat-setting-block .bhchat-native-range::-webkit-slider-thumb{-webkit-appearance:none;width:14px;height:14px;border-radius:50%;background:#fff;border:none;box-shadow:0 1px 3px rgba(0,0,0,.35);cursor:pointer}',
      '.betterheyboxchat-setting-block .bhchat-native-range:disabled{opacity:.5;cursor:not-allowed}',
      '.betterheyboxchat-setting-block .bhchat-native-preview{height:120px;margin:8px 0;border-radius:8px;background:var(--opacity-1,rgba(0,0,0,.2)) center/cover no-repeat;border:1px solid var(--opacity-2,rgba(255,255,255,.08))}',
      '.betterheyboxchat-setting-block .bhchat-warn,.bhchat-dialog .bhchat-warn{color:var(--f-error-text,#f64e54);font-size:13px;line-height:20px;margin:0 0 8px}',
      '.bhchat-dialog-mask{position:fixed;inset:0;z-index:12000;display:flex;align-items:center;justify-content:center;background:var(--opacity-s5,rgba(0,0,0,.7))}',
      '.bhchat-dialog{width:min(430px,calc(100vw - 48px));max-height:min(72vh,540px);overflow:auto;padding:20px 20px 16px;border-radius:12px;background:var(--fill-1,#36393e);color:var(--text-1,#fff);box-shadow:0 12px 40px rgba(0,0,0,.4);animation:bhc-drawer-in .2s cubic-bezier(.22,1,.36,1) both}',
      'html[theme=light] .bhchat-dialog,body[theme=light] .bhchat-dialog{background:var(--fill-1,#fff);color:var(--text-1,#000);box-shadow:0 12px 40px rgba(0,0,0,.18)}',
      '.bhchat-dialog-title{font-size:16px;font-weight:700;line-height:22px;margin:0 0 14px;color:var(--text-1,#fff)}',
      'html[theme=light] .bhchat-dialog-title,body[theme=light] .bhchat-dialog-title{color:var(--text-1,#000)}',
      '.bhchat-dialog-body{display:flex;flex-direction:column;gap:8px}',
      '.bhchat-dialog-row{display:flex;justify-content:space-between;gap:12px;font-size:13px;line-height:22px}',
      '.bhchat-dialog-label{color:var(--text-2,#d2d3d7);flex-shrink:0}',
      'html[theme=light] .bhchat-dialog-label,body[theme=light] .bhchat-dialog-label{color:var(--text-2,#32373c)}',
      '.bhchat-dialog-value{color:var(--text-1,#fff);text-align:right;word-break:break-all}',
      'html[theme=light] .bhchat-dialog-value,body[theme=light] .bhchat-dialog-value{color:var(--text-1,#000)}',
      '.bhchat-dialog-desc{margin:4px 0 0;font-size:13px;line-height:20px;color:var(--text-2,#d2d3d7);white-space:pre-wrap;word-break:break-word}',
      'html[theme=light] .bhchat-dialog-desc,body[theme=light] .bhchat-dialog-desc{color:var(--text-2,#32373c)}',
      '.bhchat-dialog-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px;padding:16px 0 0}',
      '@keyframes bhc-view-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}',
      '@keyframes bhc-drawer-in{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:translateY(0)}}',
      '.bhchat-update-mask{position:fixed;inset:0;z-index:13000;display:flex;align-items:center;justify-content:center;background:var(--opacity-s5,rgba(0,0,0,.7))}',
      '.bhchat-update-dialog{width:460px;max-width:calc(100vw - 48px);max-height:min(620px,calc(100vh - 96px));padding:24px 0;border-radius:12px;background:var(--fill-1,#36393e);color:var(--text-1,#fff);display:flex;flex-direction:column}',
      'html[theme=light] .bhchat-update-dialog,body[theme=light] .bhchat-update-dialog{background:var(--fill-1,#fff);color:var(--text-1,#000)}',
      '.bhchat-update-dialog .dialog-title-group{margin-top:-24px;padding:24px 24px 12px;border-radius:12px 12px 0 0;background:var(--brand-h,#2d7d46);flex-shrink:0}',
      '.bhchat-update-dialog .dialog-title-group .title{font-weight:700;font-size:16px;line-height:22px;color:#fff}',
      '.bhchat-update-dialog .dialog-title-group .desc{margin-top:6px;font-size:13px;line-height:18px;color:hsla(0,0%,100%,.5)}',
      '.bhchat-update-dialog .slot-wrapper{padding:16px 20px 8px 24px;overflow-y:auto;min-height:0;flex:1;scrollbar-width:thin;scrollbar-color:var(--opacity-3,rgba(255,255,255,.28)) transparent}',
      '.bhchat-update-dialog .slot-wrapper::-webkit-scrollbar{display:block;width:6px}',
      '.bhchat-update-dialog .slot-wrapper::-webkit-scrollbar-track{background:transparent}',
      '.bhchat-update-dialog .slot-wrapper::-webkit-scrollbar-thumb{background:var(--opacity-3,rgba(255,255,255,.28));border-radius:3px}',
      'html[theme=light] .bhchat-update-dialog .slot-wrapper,body[theme=light] .bhchat-update-dialog .slot-wrapper{scrollbar-color:var(--opacity-3,rgba(0,0,0,.28)) transparent}',
      'html[theme=light] .bhchat-update-dialog .slot-wrapper::-webkit-scrollbar-thumb,body[theme=light] .bhchat-update-dialog .slot-wrapper::-webkit-scrollbar-thumb{background:var(--opacity-3,rgba(0,0,0,.28))}',
      '.bhchat-update-dialog .content{margin:0;font-weight:400;font-size:14px;line-height:22px;letter-spacing:.02em;color:var(--text-2,#d2d3d7);white-space:pre-wrap;word-break:break-word}',
      'html[theme=light] .bhchat-update-dialog .content,body[theme=light] .bhchat-update-dialog .content{color:var(--text-2,#32373c)}',
      '.bhchat-update-dialog .content.bhchat-update-md{white-space:normal}',
      '.bhchat-update-md>*:first-child{margin-top:0}',
      '.bhchat-update-md>*:last-child{margin-bottom:0}',
      '.bhchat-update-md h1,.bhchat-update-md h2,.bhchat-update-md h3,.bhchat-update-md h4{margin:14px 0 6px;font-weight:700;color:var(--text-1,#fff);line-height:1.4}',
      'html[theme=light] .bhchat-update-md h1,html[theme=light] .bhchat-update-md h2,html[theme=light] .bhchat-update-md h3,html[theme=light] .bhchat-update-md h4,body[theme=light] .bhchat-update-md h1,body[theme=light] .bhchat-update-md h2,body[theme=light] .bhchat-update-md h3,body[theme=light] .bhchat-update-md h4{color:var(--text-1,#000)}',
      '.bhchat-update-md h1{font-size:16px}',
      '.bhchat-update-md h2{font-size:15px;padding-bottom:4px;border-bottom:1px solid var(--opacity-2,rgba(255,255,255,.12))}',
      'html[theme=light] .bhchat-update-md h2,body[theme=light] .bhchat-update-md h2{border-bottom-color:var(--opacity-2,rgba(0,0,0,.1))}',
      '.bhchat-update-md h3,.bhchat-update-md h4{font-size:14px}',
      '.bhchat-update-md p{margin:6px 0}',
      '.bhchat-update-md ul,.bhchat-update-md ol{margin:6px 0;padding-left:20px}',
      '.bhchat-update-md li{margin:4px 0}',
      '.bhchat-update-md code{padding:1px 5px;border-radius:4px;font-family:Consolas,Monaco,monospace;font-size:12.5px;background:var(--opacity-2,rgba(255,255,255,.1));color:var(--text-1,#fff)}',
      'html[theme=light] .bhchat-update-md code,body[theme=light] .bhchat-update-md code{background:var(--opacity-2,rgba(0,0,0,.07));color:var(--text-1,#000)}',
      '.bhchat-update-md pre{margin:8px 0;padding:10px 12px;border-radius:6px;overflow-x:auto;background:var(--opacity-1,rgba(0,0,0,.28))}',
      'html[theme=light] .bhchat-update-md pre,body[theme=light] .bhchat-update-md pre{background:var(--opacity-1,rgba(0,0,0,.05))}',
      '.bhchat-update-md pre code{padding:0;background:transparent}',
      '.bhchat-update-md blockquote{margin:8px 0;padding:2px 0 2px 10px;border-left:3px solid var(--brand-h,#43b581);opacity:.9}',
      '.bhchat-update-md hr{margin:12px 0;border:none;border-top:1px solid var(--opacity-2,rgba(255,255,255,.12))}',
      'html[theme=light] .bhchat-update-md hr,body[theme=light] .bhchat-update-md hr{border-top-color:var(--opacity-2,rgba(0,0,0,.1))}',
      '.bhchat-update-md a{color:var(--brand-text,#7dd95e);text-decoration:none}',
      'html[theme=light] .bhchat-update-md a,body[theme=light] .bhchat-update-md a{color:var(--brand-h,#2d7d46)}',
      '.bhchat-update-md a:hover{text-decoration:underline}',
      '.bhchat-update-dialog .btn-wrapper{width:100%;min-height:42px;margin-top:20px;display:flex;justify-content:flex-end;align-items:center;gap:10px;padding:0 24px;flex-shrink:0;flex-wrap:wrap}',
      '.bhchat-update-dialog .btn-wrapper .bhchat-btn{min-width:96px}',
      '.bhchat-update-progress,.betterheyboxchat-setting-block .bhchat-update-progress{margin:10px 0 0;padding:0 0 2px}',
      '.bhchat-update-dialog .bhchat-update-progress{padding:0 24px}',
      '.bhchat-update-progress-bar-track{height:6px;border-radius:3px;overflow:hidden;background:var(--opacity-2,rgba(255,255,255,.14))}',
      'html[theme=light] .bhchat-update-progress-bar-track,body[theme=light] .bhchat-update-progress-bar-track{background:var(--opacity-2,#00000014)}',
      '.bhchat-update-progress-bar{height:6px;border-radius:3px;background:var(--brand-text,#7dd95e);transition:width .15s ease}',
      '.bhchat-update-progress-bar-track .bhchat-update-progress-bar{height:100%}',
      '.bhchat-update-progress{display:flex;align-items:center;gap:10px}',
      '.bhchat-update-progress-bar-track{flex:1;min-width:0}',
      '.bhchat-update-progress-pct{flex-shrink:0;font-size:12px;line-height:16px;color:var(--text-2,#d2d3d7);min-width:36px;text-align:right}',
      'html[theme=light] .bhchat-update-progress-pct,body[theme=light] .bhchat-update-progress-pct{color:var(--text-2,#32373c)}',
    ].join('');
    document.head.appendChild(style);
  }

  function isSettingsMenuItem(it) {
    return !!(
      it &&
      typeof it === 'object' &&
      (it.key === 'about_heychat' ||
        it.key === 'voice_and_video' ||
        it.type === 'about_heychat')
    );
  }

  function findSettingsMenuArray(exportsObj) {
    if (!exportsObj || (typeof exportsObj !== 'object' && typeof exportsObj !== 'function')) {
      return null;
    }
    try {
      if (Array.isArray(exportsObj.Q4)) return exportsObj.Q4;
    } catch (err) {
      /* ignore getter error */
    }
    if (Array.isArray(exportsObj) && exportsObj.some(isSettingsMenuItem)) {
      return exportsObj;
    }
    var keys = Object.keys(exportsObj);
    for (var i = 0; i < keys.length; i++) {
      var val;
      try {
        val = exportsObj[keys[i]];
      } catch (err) {
        continue;
      }
      if (Array.isArray(val) && val.some(isSettingsMenuItem)) {
        return val;
      }
    }
    return null;
  }

  function patchSettingsBlocks(blocks) {
    if (!blocks || !Array.isArray(blocks)) return false;
    if (blocks[PATCHED_MENU]) return true;

    var item = {
      key: MENU_KEY,
      label: MENU_LABEL,
      cpt: COMPONENT_NAME,
    };

    var audioIdx = -1;
    for (var i = 0; i < blocks.length; i++) {
      if (blocks[i] && blocks[i].key === 'audio') {
        audioIdx = i;
        break;
      }
    }

    blocks.splice(audioIdx >= 0 ? audioIdx : blocks.length, 0, item);
    blocks[PATCHED_MENU] = true;
    console.log('[BetterHeyboxChat] settings menu item injected');
    return true;
  }

  function getVueComponent(exports) {
    if (!exports) return null;
    var exp = exports.default || exports.A || exports;
    if (!exp) return null;
    if (exp.options || exp.cid !== undefined || exp.render || typeof exp === 'object') {
      return exp;
    }
    return null;
  }

  function registerGlobalVueComponent(definition) {
    try {
      var app = document.getElementById && document.getElementById('app');
      var vue = app && app.__vue__;
      var Vue = vue && ((vue.$root && vue.$root.constructor) || vue.constructor);
      if (
        Vue &&
        Vue.component &&
        !(Vue.options && Vue.options.components && Vue.options.components[COMPONENT_NAME])
      ) {
        Vue.component(COMPONENT_NAME, definition);
      }
    } catch (err) {
      /* ignore */
    }
  }

  function applyUserConfigPatch(comp) {
    if (!comp) return false;
    if (comp[PATCHED_CONFIG]) return true;

    var target = comp.options || comp;
    target.components = target.components || {};
    var definition = buildSettingsComponent();
    target.components[COMPONENT_NAME] = definition;
    registerGlobalVueComponent(definition);

    comp[PATCHED_CONFIG] = true;
    injectNativeStyles();
    console.log('[BetterHeyboxChat] UserConfig component registered');
    return true;
  }

  function patchUserConfig(exports) {
    if (!exports) return false;
    if (exports[PATCHED_CONFIG]) return true;

    var comp = getVueComponent(exports);
    if (!comp) return false;
    if (!applyUserConfigPatch(comp)) return false;

    exports[PATCHED_CONFIG] = true;
    return true;
  }

  function factorySource(factory) {
    try {
      return Function.prototype.toString.call(factory);
    } catch (err) {
      return '';
    }
  }

  function hasAllMarkers(src, markers) {
    if (!src) return false;
    for (var i = 0; i < markers.length; i++) {
      if (src.indexOf(markers[i]) === -1) return false;
    }
    return true;
  }

  function looksLikeSettingsBlocksFactory(factory) {
    if (typeof factory !== 'function') return false;
    return hasAllMarkers(factorySource(factory), SETTINGS_BLOCKS_MARKERS);
  }

  function looksLikeUserConfigFactory(factory) {
    if (typeof factory !== 'function') return false;
    return hasAllMarkers(factorySource(factory), USER_CONFIG_MARKERS);
  }

  function looksLikeEventBusFactory(factory) {
    if (typeof factory !== 'function') return false;
    return hasAllMarkers(factorySource(factory), EVENT_BUS_MARKERS);
  }

  function looksLikeVuexStoreFactory(factory) {
    if (typeof factory !== 'function') return false;
    return hasAllMarkers(factorySource(factory), VUEX_STORE_MARKERS);
  }

  function isValidEventBusExports(exp) {
    var bus = exp && (exp.A || exp.default || exp);
    return !!(
      bus &&
      (typeof bus.$dynamic === 'function' ||
        typeof bus.$jump === 'function' ||
        typeof bus.$emit === 'function')
    );
  }

  function isValidVuexStoreExports(exp) {
    var st = exp && (exp.A || exp.default || exp);
    return !!(st && (st.state || st.getters || typeof st.commit === 'function'));
  }

  /**
   * 按标记扫遍已注册工厂，返回候选模块 ID 列表。
   * 注意：不在此处盲目写 MODULE_MAP，必须等实际验证导出结构成功后再记录。
   */
  function findFactoryIds(requireFn, matcher) {
    var found = [];
    if (!requireFn || !requireFn.m) return found;
    var ids = Object.keys(requireFn.m);
    for (var i = 0; i < ids.length; i++) {
      if (!matcher(requireFn.m[ids[i]])) continue;
      found.push(ids[i]);
    }
    return found;
  }

  function probeExportedModuleId(requireFn, matcher, validator, allowRequire) {
    var ids = findFactoryIds(requireFn, matcher);
    var cache = (requireFn && requireFn.c) || {};
    var i, entry;
    for (i = 0; i < ids.length; i++) {
      entry = cache[ids[i]];
      if (entry && entry.exports && validator(entry.exports)) {
        return String(ids[i]);
      }
    }
    if (!allowRequire) return '';
    for (i = 0; i < ids.length; i++) {
      try {
        var mod = requireFn(ids[i]);
        if (mod && validator(mod)) {
          return String(ids[i]);
        }
      } catch (err) {
        continue;
      }
    }
    return '';
  }

  function applyKnownPatches(requireFn) {
    if (!requireFn) return;

    var blocksIds = findFactoryIds(requireFn, looksLikeSettingsBlocksFactory);
    try {
      for (var i = 0; i < blocksIds.length; i++) {
        var blocksMod = null;
        try {
          blocksMod = requireFn(blocksIds[i]) || null;
        } catch (err) {
          continue;
        }
        var menuArr = findSettingsMenuArray(blocksMod);
        if (menuArr && patchSettingsBlocks(menuArr)) {
          MODULE_MAP.SETTINGS_BLOCKS = String(blocksIds[i]);
          break;
        }
      }
    } catch (err) {
      console.warn('[BetterHeyboxChat] bootstrap settings menu patch failed:', err);
    }

    var userConfigIds = findFactoryIds(requireFn, looksLikeUserConfigFactory);
    try {
      for (var j = 0; j < userConfigIds.length; j++) {
        var userMod = null;
        try {
          userMod = requireFn(userConfigIds[j]) || null;
        } catch (err) {
          continue;
        }
        if (userMod && patchUserConfig(userMod)) {
          MODULE_MAP.USER_CONFIG = String(userConfigIds[j]);
          break;
        }
      }
    } catch (err) {
      console.warn('[BetterHeyboxChat] bootstrap UserConfig patch failed:', err);
    }

    try {
      patchLoadedUpdateDialog(requireFn);
    } catch (err) {
      console.warn('[BetterHeyboxChat] bootstrap UpdateDialog patch failed:', err);
    }

    // EventBus / Vuex store：优先检查已加载缓存，若未加载则安全试探导出结构，只记录真正匹配导出结构的 ID。
    try {
      if (!MODULE_MAP.EVENT_BUS) {
        var busId = probeExportedModuleId(requireFn, looksLikeEventBusFactory, isValidEventBusExports, false);
        if (busId) MODULE_MAP.EVENT_BUS = busId;
      }
      if (!MODULE_MAP.VUEX_STORE) {
        var storeId = probeExportedModuleId(requireFn, looksLikeVuexStoreFactory, isValidVuexStoreExports, false);
        if (storeId) MODULE_MAP.VUEX_STORE = storeId;
      }
    } catch (err) {
      console.warn('[BetterHeyboxChat] bootstrap bus/store probe failed:', err);
    }
  }

  /** kind 由 processChunk 在包装时算好，避免每次执行都重新读源码。 */
  function patchLoadedFactory(id, kind, exports) {
    if (kind === 'blocks') {
      var blocks = findSettingsMenuArray(exports);
      if (blocks && patchSettingsBlocks(blocks)) {
        MODULE_MAP.SETTINGS_BLOCKS = String(id);
        return true;
      }
      return false;
    }
    if (kind === 'userconfig') {
      if (patchUserConfig(exports)) {
        MODULE_MAP.USER_CONFIG = String(id);
        return true;
      }
      return false;
    }
    return false;
  }

  // 官方更新弹窗正文里追加的提示：整包热更新会替换 app 目录，BHC 安装可能失效需重装。
  var OFFICIAL_UPDATE_NOTICE_HTML =
    '<p class="bhchat-update-notice">注意：更新黑盒语音后，BetterHeyboxChat 可能需要重新安装。</p>';

  function injectOfficialUpdateNotice(vm) {
    if (!vm || vm.onlyShowLogs || !vm.dialogData || typeof vm.dialogData !== 'object') return false;
    var data = vm.dialogData;
    if (data.__bhchat_notice) return true;
    if (typeof data.version_content !== 'string') data.version_content = '';
    data.version_content = OFFICIAL_UPDATE_NOTICE_HTML + data.version_content;
    data.__bhchat_notice = true;
    return true;
  }

  function restoreOfficialUpdateCancel(vm) {
    if (!vm || !vm.updateConfig) return false;
    if (vm.isUpdating || vm.isExtracting || vm.installing) return false;
    if (vm.onlyShowLogs || vm.relaunchReady) return false;
    var cancel = vm.updateConfig.cancel;
    if (cancel && cancel.text) return false;
    if (typeof vm.$set === 'function') {
      vm.$set(vm.updateConfig, 'cancel', { text: '取消' });
    } else {
      vm.updateConfig.cancel = { text: '取消' };
    }
    if (typeof vm.$forceUpdate === 'function') vm.$forceUpdate();
    return true;
  }

  function findOfficialUpdateDialogVm(el) {
    var vm = el && el.__vue__;
    while (vm) {
      var name = vm.$options && vm.$options.name;
      if (name === 'UpdateDialog') return vm;
      if (
        vm.updateConfig &&
        (typeof vm.setUpdateConfig === 'function' || typeof vm.initDialog === 'function')
      ) {
        return vm;
      }
      vm = vm.$parent;
    }
    return null;
  }

  function unlockOfficialUpdateDialogEl(el) {
    var vm = findOfficialUpdateDialogVm(el);
    if (!vm) return false;
    try {
      injectOfficialUpdateNotice(vm);
    } catch (err) {}
    if (!restoreOfficialUpdateCancel(vm)) return false;
    if (!vm.__bhchat_update_unlocked) {
      vm.__bhchat_update_unlocked = true;
      console.log('[BetterHeyboxChat] official force-update dialog cancel restored');
    }
    return true;
  }

  function unlockOfficialUpdateDialogs(root) {
    if (!root) return;
    if (root.classList && root.classList.contains('cpt-update-dialog')) {
      unlockOfficialUpdateDialogEl(root);
    }
    if (!root.querySelectorAll) return;
    var nodes = root.querySelectorAll('.cpt-update-dialog');
    for (var i = 0; i < nodes.length; i++) {
      unlockOfficialUpdateDialogEl(nodes[i]);
    }
  }

  function looksLikeUpdateDialogFactory(factory) {
    if (typeof factory !== 'function' || factory.__bhchat_wrapped) return false;
    var src = factorySource(factory);
    return (
      src.indexOf('cpt-update-dialog') !== -1 &&
      (src.indexOf('setUpdateConfig') !== -1 || src.indexOf('initDialog') !== -1)
    );
  }

  function patchUpdateDialogExports(exports) {
    var comp = getVueComponent(exports);
    if (!comp) return false;
    var target = comp.options || comp;
    var methods = target.methods;
    if (!methods) return false;

    if (typeof methods.setUpdateConfig === 'function') {
      if (target.name && target.name !== 'UpdateDialog') return false;
      if (
        !target.name &&
        Function.prototype.toString.call(methods.setUpdateConfig).indexOf('force_update') === -1
      ) {
        return false;
      }
      if (methods.setUpdateConfig.__bhchat_closable) return true;
      var origSet = methods.setUpdateConfig;
      methods.setUpdateConfig = function () {
        try {
          // arguments[0] 即 dialogData，先注入再让官方渲染，首次渲染就带提示
          injectOfficialUpdateNotice(arguments[0] ? { dialogData: arguments[0] } : this);
        } catch (err) {}
        var result = origSet.apply(this, arguments);
        restoreOfficialUpdateCancel(this);
        return result;
      };
      methods.setUpdateConfig.__bhchat_closable = true;
      console.log('[BetterHeyboxChat] UpdateDialog setUpdateConfig patched');
      return true;
    }

    if (typeof methods.initDialog === 'function') {
      if (target.name && target.name !== 'UpdateDialog') return false;
      if (
        !target.name &&
        Function.prototype.toString.call(methods.initDialog).indexOf('onlyShowLogs') === -1
      ) {
        return false;
      }
      if (methods.initDialog.__bhchat_closable) return true;
      var origInit = methods.initDialog;
      methods.initDialog = function () {
        var opts = arguments[0];
        if (opts && typeof opts === 'object' && !opts.onlyShowLogs && opts.dialogData) {
          try {
            injectOfficialUpdateNotice({ dialogData: opts.dialogData, onlyShowLogs: false });
          } catch (err) {}
        }
        var result = origInit.apply(this, arguments);
        if (!this.onlyShowLogs) {
          try {
            injectOfficialUpdateNotice(this);
          } catch (err2) {}
          restoreOfficialUpdateCancel(this);
        }
        return result;
      };
      methods.initDialog.__bhchat_closable = true;
      console.log('[BetterHeyboxChat] UpdateDialog initDialog patched');
      return true;
    }

    return false;
  }

  function patchLoadedUpdateDialog(requireFn) {
    if (!requireFn) return;
    var factories = requireFn.m || {};
    var ids = Object.keys(factories);
    for (var i = 0; i < ids.length; i++) {
      if (!looksLikeUpdateDialogFactory(factories[ids[i]])) continue;
      try {
        patchUpdateDialogExports(requireFn(ids[i]));
      } catch (err) {}
    }
    var cache = requireFn.c || {};
    var cacheIds = Object.keys(cache);
    for (var j = 0; j < cacheIds.length; j++) {
      var entry = cache[cacheIds[j]];
      if (entry && entry.exports) patchUpdateDialogExports(entry.exports);
    }
  }

  function wrapFactory(id, factory, kind) {
    return function (module, exports, require) {
      if (!window.__bhchat_require__) window.__bhchat_require__ = require;
      factory(module, exports, require);
      try {
        if (kind) patchLoadedFactory(String(id), kind, exports);
        patchUpdateDialogExports(exports);
      } catch (err) {
        console.error('[BetterHeyboxChat] module patch failed:', id, err);
      }
    };
  }

  /** 工厂源码算一次，判定它属于哪一类；命中类别的才包装。 */
  function classifyFactory(factory) {
    if (typeof factory !== 'function' || factory.__bhchat_wrapped) return '';
    var src = factorySource(factory);
    if (hasAllMarkers(src, SETTINGS_BLOCKS_MARKERS)) return 'blocks';
    if (hasAllMarkers(src, USER_CONFIG_MARKERS)) return 'userconfig';
    if (
      src.indexOf('cpt-update-dialog') !== -1 &&
      (src.indexOf('setUpdateConfig') !== -1 || src.indexOf('initDialog') !== -1)
    ) {
      return 'updatedialog';
    }
    return '';
  }

  function processChunk(chunk) {
    if (!chunk || !chunk[1]) return;
    var modules = chunk[1];
    var keys = Object.keys(modules);
    for (var i = 0; i < keys.length; i++) {
      var kind = classifyFactory(modules[keys[i]]);
      if (!kind) continue;
      modules[keys[i]] = wrapFactory(keys[i], modules[keys[i]], kind);
      modules[keys[i]].__bhchat_wrapped = true;
    }
  }

  function wrapPush(originalPush) {
    var wrapped = function () {
      for (var i = 0; i < arguments.length; i++) {
        processChunk(arguments[i]);
      }
      return originalPush.apply(this, arguments);
    };
    wrapped.__bhchat_wrapped = true;
    return wrapped;
  }

  function installPushHook() {
    var chunks = (self.webpackChunkheybox_chat = self.webpackChunkheybox_chat || []);
    if (chunks.push && chunks.push.__bhchat_wrapped) return;
    chunks.push = wrapPush(chunks.push.bind(chunks));
  }

  function bootstrapPatch() {
    if (window.__bhchat_require__) {
      applyKnownPatches(window.__bhchat_require__);
      return;
    }

    var chunks = self.webpackChunkheybox_chat;
    if (!chunks || typeof chunks.push !== 'function') return;

    try {
      chunks.push([
        ['betterheyboxchat-bootstrap'],
        {},
        function (__webpack_require__) {
          window.__bhchat_require__ = __webpack_require__;
          applyKnownPatches(__webpack_require__);
        },
      ]);
      if (!window.__bhchat_settings_bootstrapped__) {
        window.__bhchat_settings_bootstrapped__ = true;
        console.log('[BetterHeyboxChat] settings bootstrap pushed');
      }
    } catch (err) {
      console.warn('[BetterHeyboxChat] bootstrap push failed:', err);
    }
  }

  window.__bhchat_bootstrap_patch__ = bootstrapPatch;

  /**
   * 供运行时按需取「探测到的官方模块 ID」，取不到返回空串，由调用方降级。
   * 这样调用点不必写死数字 ID；探测失败时还会重新扫一遍（每秒最多一次）。
   */
  var lastResolveProbeAt = 0;
  window.__bhchat_resolve_id__ = function (kind) {
    if (MODULE_MAP[kind]) return MODULE_MAP[kind];
    var req = window.__bhchat_require__;
    var now = Date.now();
    if (now - lastResolveProbeAt > 1000) {
      lastResolveProbeAt = now;
      if (req) {
        applyKnownPatches(req);
      } else {
        bootstrapPatch();
        req = window.__bhchat_require__;
      }
    }
    if (!MODULE_MAP[kind] && req) {
      if (kind === 'EVENT_BUS') {
        var busId = probeExportedModuleId(req, looksLikeEventBusFactory, isValidEventBusExports, true);
        if (busId) MODULE_MAP.EVENT_BUS = busId;
      } else if (kind === 'VUEX_STORE') {
        var storeId = probeExportedModuleId(req, looksLikeVuexStoreFactory, isValidVuexStoreExports, true);
        if (storeId) MODULE_MAP.VUEX_STORE = storeId;
      }
    }
    return MODULE_MAP[kind] || '';
  };

  // 1) 抢先 hook push
  installPushHook();

  // 2) 处理 hook 安装前已入队的 chunk
  var chunks = self.webpackChunkheybox_chat || [];
  for (var j = 0; j < chunks.length; j++) {
    processChunk(chunks[j]);
  }

  // 3) 主包会覆盖 push — 启动期 500ms 检查，主包就绪且已包好后退避到 5000ms 低频兜底
  var pushHookTimer = null;
  var pushHookIntervalMs = 500;
  function schedulePushHookTimer(ms) {
    if (pushHookTimer && pushHookIntervalMs === ms) return;
    if (pushHookTimer) clearInterval(pushHookTimer);
    pushHookIntervalMs = ms;
    pushHookTimer = setInterval(function () {
      installPushHook();
      var chunksNow = self.webpackChunkheybox_chat;
      if (
        pushHookIntervalMs < 5000 &&
        window.__bhchat_require__ &&
        chunksNow &&
        chunksNow.push &&
        chunksNow.push.__bhchat_wrapped
      ) {
        schedulePushHookTimer(5000);
      }
    }, ms);
  }
  schedulePushHookTimer(500);

  // 4) 主包就绪后通过 bootstrap chunk 直接 patch 设置菜单与组件
  function scheduleBootstrap() {
    bootstrapPatch();
    setTimeout(bootstrapPatch, 100);
    setTimeout(bootstrapPatch, 500);
    setTimeout(bootstrapPatch, 1500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleBootstrap);
  } else {
    scheduleBootstrap();
  }

  function getVueCtor() {
    var app = document.getElementById && document.getElementById('app');
    var vue = app && app.__vue__;
    if (!vue) return null;
    return (vue.$root && vue.$root.constructor) || vue.constructor;
  }

  var fallbackVm = null;
  var fallbackHost = null;

  function cleanupSettingsFallback() {
    if (fallbackVm) {
      try {
        if (typeof fallbackVm.$destroy === 'function') {
          fallbackVm.$destroy();
        }
      } catch (err) {}
      try {
        if (fallbackVm.$el && fallbackVm.$el.parentNode) {
          fallbackVm.$el.parentNode.removeChild(fallbackVm.$el);
        }
      } catch (err) {}
      fallbackVm = null;
    }
    fallbackHost = null;
  }

  function mountSettingsFallback() {
    if (fallbackVm && (!fallbackHost || !document.body || !document.body.contains(fallbackHost))) {
      cleanupSettingsFallback();
    }
    var configRoots =
      document.getElementsByClassName ? document.getElementsByClassName('cpt-layout-config-content') : null;
    if (configRoots && configRoots.length === 0) return;
    var root = configRoots ? configRoots[0] : document.querySelector('.cpt-layout-config-content');
    if (!root) return;
    var active = root.querySelector('.left-side .row.active span');
    if (!active || (active.textContent || '').trim() !== MENU_LABEL) {
      if (fallbackVm) cleanupSettingsFallback();
      return;
    }
    var host =
      root.querySelector('.config-content-wrapper') ||
      root.querySelector('.right-side .scroll-wrapper');
    if (!host || host.querySelector('.betterheyboxchat-setting-block')) return;
    cleanupSettingsFallback();
    var Vue = getVueCtor();
    if (!Vue) return;
    var mountPoint = document.createElement('div');
    host.appendChild(mountPoint);
    try {
      fallbackVm = new Vue(buildSettingsComponent()).$mount(mountPoint);
      fallbackHost = host;
      injectNativeStyles();
      console.log('[BetterHeyboxChat] settings panel mounted via fallback');
    } catch (err) {
      if (mountPoint.parentNode) mountPoint.parentNode.removeChild(mountPoint);
      fallbackVm = null;
      fallbackHost = null;
      console.warn('[BetterHeyboxChat] settings fallback mount failed:', err);
    }
  }

  var domCheckTimer = 0;
  function scheduleDomFallbackChecks() {
    if (domCheckTimer) return;
    domCheckTimer = setTimeout(function () {
      domCheckTimer = 0;
      try {
        mountSettingsFallback();
      } catch (err) {}
      try {
        if (window.__bhchat_unlockOfficialUpdateDialog) {
          window.__bhchat_unlockOfficialUpdateDialog();
        }
      } catch (err2) {}
    }, 120);
  }

  function startDomFallbackObserver() {
    if (typeof MutationObserver === 'function') {
      var root = document.documentElement || document.body;
      if (root) {
        var observer = new MutationObserver(scheduleDomFallbackChecks);
        observer.observe(root, { childList: true, subtree: true });
        return;
      }
    }
    setInterval(scheduleDomFallbackChecks, 2000);
  }

  if (typeof MutationObserver === 'function' && !document.documentElement) {
    document.addEventListener('DOMContentLoaded', startDomFallbackObserver, { once: true });
  } else {
    startDomFallbackObserver();
  }

  function injectUpdateDialogStyles() {
    injectNativeStyles();
  }

  function attachSelfUpdateUi() {
    if (window.__bhchat_update_ui__) return;
    if (!window.BHChat || typeof window.BHChat.on !== 'function') return;
    window.__bhchat_update_ui__ = true;
    injectUpdateDialogStyles();

    var state = { result: null, applying: false, percent: 0, error: '', queued: null };

    function onboardBlocksUpdate() {
      return !!(window.BHChat && window.BHChat.onboard && window.BHChat.onboard.isActive());
    }

    function host() {
      var el = document.getElementById('bhchat-update-host');
      if (el) return el;
      el = document.createElement('div');
      el.id = 'bhchat-update-host';
      document.body.appendChild(el);
      return el;
    }

    function closeDialog() {
      state.result = null;
      state.applying = false;
      state.percent = 0;
      state.error = '';
      var el = document.getElementById('bhchat-update-host');
      if (el) el.innerHTML = '';
    }

    function setDisabled(disabled) {
      var buttons = host().querySelectorAll('button');
      for (var i = 0; i < buttons.length; i++) buttons[i].disabled = !!disabled;
    }

    function escapeUpdateHtml(str) {
      return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function renderInlineMarkdown(escapedLine) {
      var codes = [];
      var text = escapedLine.replace(/`([^`\n]+)`/g, function (_m, code) {
        var idx = codes.length;
        codes.push('<code>' + code + '</code>');
        return '\x00INLINECODE' + idx + '\x00';
      });
      text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, function (_m, label, url) {
        return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
      });
      text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');
      text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>');
      text = text.replace(/(^|[^\*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
      return text.replace(/\x00INLINECODE(\d+)\x00/g, function (_m, idx) {
        return codes[Number(idx)] || '';
      });
    }

    function renderUpdateMarkdown(md) {
      var raw = String(md || '').replace(/\r\n/g, '\n').trim();
      if (!raw) return '';
      var fences = [];
      var stripped = raw.replace(/```[^\n]*\n([\s\S]*?)```/g, function (_m, body) {
        var idx = fences.length;
        fences.push('<pre><code>' + escapeUpdateHtml(body.replace(/\n$/, '')) + '</code></pre>');
        return '\n\x00FENCEBLOCK' + idx + '\x00\n';
      });
      var lines = stripped.split('\n');
      var out = [];
      var listType = '';
      var listItems = [];
      var quoteLines = [];
      var paraLines = [];

      function flushList() {
        if (!listType || !listItems.length) return;
        out.push('<' + listType + '>' + listItems.join('') + '</' + listType + '>');
        listType = '';
        listItems = [];
      }

      function flushQuote() {
        if (!quoteLines.length) return;
        out.push('<blockquote>' + quoteLines.join('<br>') + '</blockquote>');
        quoteLines = [];
      }

      function flushPara() {
        if (!paraLines.length) return;
        out.push('<p>' + paraLines.join('<br>') + '</p>');
        paraLines = [];
      }

      function flushAll() {
        flushPara();
        flushList();
        flushQuote();
      }

      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        var trimmed = line.trim();
        if (!trimmed) {
          flushAll();
          continue;
        }
        var fenceMatch = /^\x00FENCEBLOCK(\d+)\x00$/.exec(trimmed);
        if (fenceMatch) {
          flushAll();
          out.push(fences[Number(fenceMatch[1])] || '');
          continue;
        }
        var headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
        if (headingMatch) {
          flushAll();
          var level = headingMatch[1].length;
          out.push('<h' + level + '>' + renderInlineMarkdown(escapeUpdateHtml(headingMatch[2])) + '</h' + level + '>');
          continue;
        }
        if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
          flushAll();
          out.push('<hr>');
          continue;
        }
        var quoteMatch = /^>\s?(.*)$/.exec(trimmed);
        if (quoteMatch) {
          flushPara();
          flushList();
          quoteLines.push(renderInlineMarkdown(escapeUpdateHtml(quoteMatch[1])));
          continue;
        }
        var ulMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
        if (ulMatch) {
          flushPara();
          flushQuote();
          if (listType && listType !== 'ul') flushList();
          listType = 'ul';
          listItems.push('<li>' + renderInlineMarkdown(escapeUpdateHtml(ulMatch[1])) + '</li>');
          continue;
        }
        var olMatch = /^\d+\.\s+(.+)$/.exec(trimmed);
        if (olMatch) {
          flushPara();
          flushQuote();
          if (listType && listType !== 'ol') flushList();
          listType = 'ol';
          listItems.push('<li>' + renderInlineMarkdown(escapeUpdateHtml(olMatch[1])) + '</li>');
          continue;
        }
        flushList();
        flushQuote();
        paraLines.push(renderInlineMarkdown(escapeUpdateHtml(trimmed)));
      }
      flushAll();
      return out.join('');
    }

    function renderDialog() {
      var result = state.result;
      if (!result || !result.remote) {
        closeDialog();
        return;
      }
      injectUpdateDialogStyles();
      var remote = result.remote;
      var title = state.applying ? '正在下载' : '发现新版本 (' + remote.version + ')';
      var notes = state.error || remote.notes || 'BetterHeyboxChat 有可用更新';
      var root = host();
      root.innerHTML = '';
      var mask = document.createElement('div');
      mask.className = 'bhchat-update-mask';
      var dialog = document.createElement('div');
      dialog.className = 'bhchat-update-dialog';
      dialog.addEventListener('click', function (e) {
        if (e && e.stopPropagation) e.stopPropagation();
      });
      var head = document.createElement('div');
      head.className = 'dialog-title-group';
      head.innerHTML =
        '<div class="title"></div><div class="desc">BetterHeyboxChat 有可用更新</div>';
      head.querySelector('.title').textContent = title;
      var slot = document.createElement('div');
      slot.className = 'slot-wrapper';
      var content;
      if (state.error) {
        content = document.createElement('p');
        content.className = 'content';
        content.textContent = notes;
      } else {
        content = document.createElement('div');
        content.className = 'content bhchat-update-md';
        content.innerHTML = renderUpdateMarkdown(notes);
        content.addEventListener('click', function (e) {
          var target = e && e.target && e.target.closest ? e.target.closest('a') : null;
          if (!target) return;
          var href = target.getAttribute('href');
          if (!href) return;
          e.preventDefault();
          try {
            window.open(href, '_blank');
          } catch (err) {}
        });
      }
      slot.appendChild(content);
      var progress = null;
      if (state.applying) {
        progress = document.createElement('div');
        progress.className = 'bhchat-update-progress';
        var track = document.createElement('div');
        track.className = 'bhchat-update-progress-bar-track';
        var bar = document.createElement('div');
        bar.className = 'bhchat-update-progress-bar';
        bar.style.width = state.percent + '%';
        track.appendChild(bar);
        progress.appendChild(track);
        var pct = document.createElement('div');
        pct.className = 'bhchat-update-progress-pct';
        pct.textContent = state.percent + '%';
        progress.appendChild(pct);
      }
      var btns = document.createElement('div');
      btns.className = 'btn-wrapper';

      function makeBtn(label, kind, onClick) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'bhchat-btn bhchat-btn-' + kind;
        btn.textContent = label;
        btn.disabled = !!state.applying;
        btn.addEventListener('click', onClick);
        return btn;
      }

      btns.appendChild(
        makeBtn('忽略此版本', 'secondary', function () {
          if (state.applying) return;
          if (window.BHChat.update && window.BHChat.update.ignore) {
            Promise.resolve(window.BHChat.update.ignore(remote)).catch(function () {});
          }
          closeDialog();
        }),
      );
      btns.appendChild(
        makeBtn('稍后', 'secondary', function () {
          if (state.applying) return;
          closeDialog();
        }),
      );
      btns.appendChild(
        makeBtn('下载并安装', 'primary', function () {
          if (state.applying || !window.BHChat.update) return;
          state.applying = true;
          state.percent = 0;
          state.error = '';
          renderDialog();
          Promise.resolve(window.BHChat.update.apply(remote)).catch(function (err) {
            state.applying = false;
            state.error = (err && err.message) || '下载失败';
            renderDialog();
          });
        }),
      );

      dialog.appendChild(head);
      dialog.appendChild(slot);
      if (progress) dialog.appendChild(progress);
      dialog.appendChild(btns);
      mask.appendChild(dialog);
      root.appendChild(mask);
      setDisabled(state.applying);
    }

    window.BHChat.on('self-update', function (result) {
      if (!result || result.action !== 'dialog' || !result.available || result.ignored) return;
      if (onboardBlocksUpdate()) {
        state.queued = result;
        return;
      }
      state.result = result;
      state.applying = false;
      state.percent = 0;
      state.error = result.error || '';
      renderDialog();
    });
    window.BHChat.on('onboard-inactive', function () {
      if (!state.queued) return;
      var queued = state.queued;
      state.queued = null;
      if (!queued.available || queued.ignored) return;
      state.result = queued;
      state.applying = false;
      state.percent = 0;
      state.error = queued.error || '';
      renderDialog();
    });
    window.BHChat.on('self-update-progress', function (progress) {
      if (!state.applying) return;
      state.percent = downloadPercent(progress);
      var root = host();
      var title = root.querySelector('.title');
      if (title) title.textContent = '正在下载';
      var bar = root.querySelector('.bhchat-update-progress-bar');
      if (bar) bar.style.width = state.percent + '%';
      var pct = root.querySelector('.bhchat-update-progress-pct');
      if (pct) pct.textContent = state.percent + '%';
    });
  }

  function waitSelfUpdateUi() {
    attachSelfUpdateUi();
    if (window.BHChat && window.BHChat.on && !window.__bhchat_open_panel_hook__) {
      window.__bhchat_open_panel_hook__ = true;
      window.BHChat.on('open-panel', function (id) {
        if (!mountedSettingsCount) {
          pendingPanelId = id == null ? '' : String(id);
        }
      });
    }
    if (!window.__bhchat_update_ui__) setTimeout(waitSelfUpdateUi, 400);
  }
  waitSelfUpdateUi();

  function installOfficialUpdateCloser() {
    if (window.__bhchat_official_update_closer__) return;
    window.__bhchat_official_update_closer__ = true;

    function scan() {
      try {
        if (document.getElementsByClassName) {
          var dialogs = document.getElementsByClassName('cpt-update-dialog');
          if (!dialogs || !dialogs.length) return;
          for (var i = 0; i < dialogs.length; i++) {
            unlockOfficialUpdateDialogEl(dialogs[i]);
          }
          return;
        }
        unlockOfficialUpdateDialogs(document);
      } catch (err) {}
    }

    scan();
    window.__bhchat_unlockOfficialUpdateDialog = scan;
  }

  installOfficialUpdateCloser();

  window.__bhchat_webpack_hook__ = true;
  console.log('[BetterHeyboxChat] webpack hook installed');
})();
