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

  function hSelect(h, value, options, onChange) {
    return h(
      'select',
      {
        class: 'bhchat-native-select',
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

  function hBtn(h, text, kind, onClick, disabled) {
    return h(
      'button',
      {
        class: {
          'bhchat-btn': true,
          'bhchat-btn-primary': kind === 'primary',
          'bhchat-btn-secondary': kind === 'secondary',
          'bhchat-btn-danger': kind === 'danger',
          'is-disabled': !!disabled,
        },
        attrs: { type: 'button', disabled: !!disabled },
        on: { click: onClick || function () {} },
      },
      text,
    );
  }

  function hRestartDialog(h, onConfirm, onCancel, onMaskClick) {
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
            h('div', { class: 'bhchat-dialog-body' }, [
              h(
                'div',
                { class: 'bhchat-dialog-desc' },
                '将立即重启黑盒语音。通话会先断开，重启后会尽量回到原来的页面和语音频道。',
              ),
            ]),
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
          plugins: [],
          panels: [],
          activePanelId: '',
          restartStatus: '',
          restartDialog: false,
          devToolsEnabled: true,
          devToolsStatus: '',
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
        pendingRestart: function () {
          var fromPlugins = this.plugins.some(function (plugin) {
            return plugin.enabled !== plugin.loaded;
          });
          var fromRuntime = !!(
            window.BHChat &&
            typeof window.BHChat.hasPendingRestart === 'function' &&
            window.BHChat.hasPendingRestart()
          );
          return fromRuntime || fromPlugins;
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
          window.BHChat.on('panel-registered', this._onPanelRegistered);
          window.BHChat.on('plugin-enabled-changed', this._onPluginEnabledChanged);
          window.BHChat.on('self-update', this._onSelfUpdate);
          window.BHChat.on('self-update-progress', this._onUpdateProgress);
          window.BHChat.on('open-panel', this._onOpenPanel);
        }
        if (pendingPanelId) this.onOpenPanelEvent(pendingPanelId);
        this._onRestartKey = function (e) {
          if (e && e.key === 'Escape' && self.restartDialog) self.onCancelRestart();
        };
        document.addEventListener('keydown', this._onRestartKey);
      },
      activated: function () {
        this.refresh();
        this.refreshDevTools();
        this.refreshIndicator();
        this.refreshUpdate();
        if (pendingPanelId) this.onOpenPanelEvent(pendingPanelId);
      },
      beforeDestroy: function () {
        mountedSettingsCount = Math.max(0, mountedSettingsCount - 1);
        if (window.BHChat && window.BHChat.off) {
          if (this._onPanelRegistered) window.BHChat.off('panel-registered', this._onPanelRegistered);
          if (this._onPluginEnabledChanged) {
            window.BHChat.off('plugin-enabled-changed', this._onPluginEnabledChanged);
          }
          if (this._onSelfUpdate) window.BHChat.off('self-update', this._onSelfUpdate);
          if (this._onUpdateProgress) window.BHChat.off('self-update-progress', this._onUpdateProgress);
          if (this._onOpenPanel) window.BHChat.off('open-panel', this._onOpenPanel);
        }
        if (this._onRestartKey) document.removeEventListener('keydown', this._onRestartKey);
      },
      methods: {
        refresh: function () {
          this.refreshPlugins();
          this.refreshPanels();
        },
        refreshPlugins: function () {
          this.plugins =
            (window.BHChat && window.BHChat.listPlugins && window.BHChat.listPlugins()) || [];
        },
        refreshPanels: function () {
          this.panels =
            (window.BHChat && window.BHChat.listPanels && window.BHChat.listPanels()) || [];
          if (pendingPanelId && findPanel(this.panels, pendingPanelId)) {
            this.activePanelId = pendingPanelId;
            pendingPanelId = null;
          } else if (this.activePanelId && !findPanel(this.panels, this.activePanelId)) {
            this.activePanelId = '';
          }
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
        onOpenPluginSettings: function (plugin) {
          if (!plugin || !findPanel(this.panels, plugin.id)) return;
          this.activePanelId = plugin.id;
          pendingPanelId = null;
        },
        onOpenPanelEvent: function (id) {
          var targetId = id || null;
          pendingPanelId = null;
          this.refreshPanels();
          if (targetId && findPanel(this.panels, targetId)) {
            this.activePanelId = targetId;
            pendingPanelId = null;
          } else {
            this.activePanelId = '';
            pendingPanelId = targetId;
          }
        },
        onReplayOnboard: function () {
          if (window.BHChat && window.BHChat.onboard && window.BHChat.onboard.replay) {
            window.BHChat.onboard.replay();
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
      },
      render: function (h) {
        var self = this;
        var activePanel = findPanel(this.panels, this.activePanelId);
        if (activePanel) {
          var panelChildren = [
            h('p', { class: 'title' }, 'BetterHeyboxChat'),
            h('div', { class: 'cell' }, [
              h('div', { class: 'bhchat-panel-nav' }, [
                hBtn(h, '返回', 'secondary', this.onBackFromSettings),
              ]),
              h(activePanel.component),
            ]),
          ];
          if (this.restartDialog) {
            panelChildren.push(
              hRestartDialog(
                h,
                this.onConfirmRestart,
                this.onCancelRestart,
                this.onRestartDialogMaskClick,
              ),
            );
          }
          return h('div', { class: 'block betterheyboxchat-setting-block' }, panelChildren);
        }

        var pluginRows = [];
        if (!this.plugins.length) {
          pluginRows.push(h('p', { class: 'bhchat-hint' }, '暂无插件。'));
        } else {
          this.plugins.forEach(function (plugin) {
            var pending = plugin.enabled !== plugin.loaded;
            var subParts = ['v' + plugin.version];
            if (plugin.author) subParts.push(plugin.author);
            if (pending) subParts.push('重启后生效');
            var subChildren = [h('span', subParts.join(' · '))];
            if (plugin.repository) {
              var repoUrl = safeHttpUrl(plugin.repository);
              if (repoUrl) {
                subChildren.push(
                  h(
                    'a',
                    {
                      class: 'bhchat-link',
                      attrs: { href: repoUrl, target: '_blank' },
                      on: {
                        click: function (e) {
                          if (e && e.preventDefault) e.preventDefault();
                          if (e && e.stopPropagation) e.stopPropagation();
                          window.open(repoUrl, '_blank');
                        },
                      },
                    },
                    '仓库',
                  ),
                );
              }
            }
            var rowText = [
              h('div', plugin.name),
              h('div', { class: 'bhchat-row-sub' }, subChildren),
            ];
            if (plugin.desc) {
              rowText.push(h('div', { class: 'bhchat-row-desc' }, plugin.desc));
            }
            var rowActions = [];
            if (findPanel(self.panels, plugin.id)) {
              rowActions.push(
                h(
                  'button',
                  {
                    class: {
                      'bhchat-btn': true,
                      'bhchat-btn-secondary': true,
                      'bhchat-btn-compact': true,
                    },
                    attrs: { type: 'button', title: '打开插件设置' },
                    on: {
                      click: function (e) {
                        if (e && e.stopPropagation) e.stopPropagation();
                        self.onOpenPluginSettings(plugin);
                      },
                    },
                  },
                  '设置',
                ),
              );
            }
            rowActions.push(
              hSwitch(h, plugin.enabled, function () {
                self.onTogglePlugin(plugin);
              }),
            );
            pluginRows.push(
              h('div', { class: 'row' }, [
                h('div', { class: 'bhchat-row-text' }, rowText),
                h('div', { class: 'bhchat-row-actions' }, rowActions),
              ]),
            );
          });
        }

        var onlyMarketplace =
          this.plugins.length === 1 && this.plugins[0] && this.plugins[0].id === 'marketplace';
        var pluginChildren = [
          h('div', { class: 'cell-title' }, '已安装插件'),
          h('div', { class: 'bhchat-list bhchat-plugin-list no-reset-scrollbar' }, pluginRows),
        ];
        if (onlyMarketplace) {
          pluginChildren.push(
            h(
              'p',
              { class: 'bhchat-admin-tip' },
              '如果需要安装功能或卸载功能，请通过插件市场的设置进行操作',
            ),
          );
        }
        pluginChildren.push(
          h('div', { class: 'bhchat-actions' }, [
            hBtn(h, '立即重启客户端', 'danger', this.onRestart),
          ]),
        );
        if (this.pendingRestart) {
          pluginChildren.push(
            h('p', { class: 'bhchat-hint' }, '插件状态已更改，重启后生效。'),
          );
        }
        if (this.restartStatus) {
          pluginChildren.push(h('p', { class: 'bhchat-hint' }, this.restartStatus));
        }

        var dtChildren = [
          h('div', { class: 'cell-title' }, '开发者工具'),
          h('div', { class: 'bhchat-list' }, [
            h(
              'div',
              { class: 'row bhchat-row-click', on: { click: this.onToggleDevTools } },
              [h('span', '启用原生 DevTools'), hSwitch(h, this.devToolsEnabled)],
            ),
          ]),
          h('div', { class: 'bhchat-actions' }, [
            hBtn(h, '立即打开 DevTools', 'secondary', this.onOpenDevTools),
          ]),
        ];
        if (this.devToolsStatus) {
          dtChildren.push(h('p', { class: 'bhchat-hint' }, this.devToolsStatus));
        }

        var mainChildren = [
          h('p', { class: 'title' }, 'BetterHeyboxChat'),
          h('div', { class: 'cell' }, [
            h('div', { class: 'cell-title' }, '框架'),
            h('div', { class: 'bhchat-list' }, [
              h('div', { class: 'row' }, [
                h('span', '版本'),
                h('span', { class: 'bhchat-row-value' }, this.frameworkVersion),
              ]),
              h('div', { class: 'row' }, [
                h('span', '客户端'),
                h(
                  'span',
                  { class: 'bhchat-row-value' },
                  (window.BHChat && window.BHChat.clientVersion) || 'unknown',
                ),
              ]),
              h(
                'div',
                { class: 'row bhchat-row-click', on: { click: this.onToggleIndicator } },
                [h('span', '显示角标'), hSwitch(h, this.indicatorVisible)],
              ),
              h('div', { class: 'row' }, [
                h('span', '更新通道'),
                hSelect(
                  h,
                  this.updateChannel,
                  [
                    { id: 'dev', label: '开发版' },
                    { id: 'release', label: '正式版' },
                  ],
                  function (value) {
                    self.onSetUpdateChannel(value);
                  },
                ),
              ]),
              h('div', { class: 'row' }, [
                h('span', '检查更新'),
                hSelect(
                  h,
                  this.updateMode,
                  [
                    { id: 'notify', label: '检查并弹窗' },
                    { id: 'quiet', label: '检查但不弹窗' },
                    { id: 'auto', label: '检查并自动安装' },
                  ],
                  function (value) {
                    self.onSetUpdateMode(value);
                  },
                ),
              ]),
              h('div', { class: 'row' }, [
                h('span', '远端'),
                h('span', { class: 'bhchat-row-value' }, this.updateStatus || '未检查'),
              ]),
            ]),
            this.updateDownloading
              ? h('div', { class: 'bhchat-update-progress' }, [
                  h('div', { class: 'bhchat-update-progress-bar-track' }, [
                    h('div', {
                      class: 'bhchat-update-progress-bar',
                      style: { width: this.updatePercent + '%' },
                    }),
                  ]),
                  h('div', { class: 'bhchat-update-progress-pct' }, this.updatePercent + '%'),
                ])
              : null,
            h('div', { class: 'bhchat-actions' }, [
              hBtn(
                h,
                this.updateChecking ? '检查中…' : '立即检查',
                'secondary',
                this.onCheckUpdate,
                this.updateChecking,
              ),
              this.updateAvailable
                ? hBtn(h, '下载并安装', 'primary', this.onApplyUpdate, this.updateDownloading)
                : null,
              hBtn(h, '重看引导', 'secondary', this.onReplayOnboard),
            ]),
          ]),
          h('div', { class: 'cell' }, pluginChildren),
          h('div', { class: 'cell' }, dtChildren),
        ];
        if (this.restartDialog) {
          mainChildren.push(
            hRestartDialog(
              h,
              this.onConfirmRestart,
              this.onCancelRestart,
              this.onRestartDialogMaskClick,
            ),
          );
        }
        return h('div', { class: 'block betterheyboxchat-setting-block' }, mainChildren);
      },
    };
  }

  function injectNativeStyles() {
    if (document.getElementById('bhchat-native-settings-style')) return;
    var style = document.createElement('style');
    style.id = 'bhchat-native-settings-style';
    style.textContent = [
      '.cpt-update-dialog .bhchat-update-notice{margin:0 0 8px;padding:6px 10px;border-radius:6px;background:var(--opacity-1,rgba(255,170,0,.12));color:var(--tx-2,inherit);font-size:13px}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-list{border-radius:5px;overflow:hidden}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-list.bhchat-plugin-list{max-height:min(42vh,360px);overflow-x:hidden;overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--opacity-3,rgba(255,255,255,.35)) transparent}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list::-webkit-scrollbar{width:8px;height:8px}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list::-webkit-scrollbar-track{background:transparent}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list::-webkit-scrollbar-thumb{background:var(--opacity-3,rgba(255,255,255,.35));border-radius:8px}',
      'html[theme=light] .cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list,body[theme=light] .cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list{scrollbar-color:var(--opacity-3,rgba(0,0,0,.28)) transparent}',
      'html[theme=light] .cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list::-webkit-scrollbar-thumb,body[theme=light] .cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-plugin-list::-webkit-scrollbar-thumb{background:var(--opacity-3,rgba(0,0,0,.28))}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-list .row{text-align:left}',
      '.cpt-layout-config-content .right-side .block.betterheyboxchat-setting-block .bhchat-list .row+.row{box-shadow:inset 0 1px 0 var(--opacity-1,rgba(255,255,255,.06))}',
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
      '.bhchat-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 16px;border:none;border-radius:5px;font-family:inherit;font-size:14px;font-weight:700;line-height:18px;letter-spacing:.01em;cursor:pointer;user-select:none}',
      '.bhchat-btn-primary{background:var(--brand-fill,#2d7d46);color:#fff}',
      '.bhchat-btn-primary:hover{filter:brightness(1.08)}',
      '.bhchat-btn-secondary{background:var(--fill-button,#4f545c);color:var(--text-1,#f2f3f5)}',
      'html[theme=light] .bhchat-btn-secondary,body[theme=light] .bhchat-btn-secondary{background:var(--fill-button,#e4e6eb);color:var(--text-1,#32373c)}',
      '.bhchat-btn-secondary:hover{filter:brightness(1.08)}',
      '.bhchat-btn-danger{background:var(--f-error-fill,#d83c3f);color:#fff}',
      '.bhchat-btn-danger:hover{filter:brightness(1.08)}',
      '.bhchat-btn.is-disabled,.bhchat-btn:disabled{opacity:.4;cursor:not-allowed;filter:none}',
      '.betterheyboxchat-setting-block .bhchat-switch{width:26px;height:16px;flex-shrink:0;display:inline-block;position:relative;cursor:pointer}',
      '.betterheyboxchat-setting-block .bhchat-switch-core{display:block;width:100%;height:100%;border-radius:11px;background:rgba(0,0,0,.28);position:relative;transition:background-color .2s}',
      '.betterheyboxchat-setting-block .bhchat-switch-core:after{content:"";position:absolute;width:12px;height:12px;top:2px;left:2px;border-radius:50%;background:var(--text-3,#8b8e93);transition:left .2s,background-color .2s}',
      '.betterheyboxchat-setting-block .bhchat-switch.on .bhchat-switch-core{background:var(--brand-text,#7dd95e)}',
      '.betterheyboxchat-setting-block .bhchat-switch.on .bhchat-switch-core:after{left:12px;background:#fff}',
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
      '.betterheyboxchat-setting-block .bhchat-warn{color:var(--f-error-text,#f64e54);font-size:13px;line-height:20px;margin:0 0 8px}',
      '.bhchat-dialog-mask{position:fixed;inset:0;z-index:12000;display:flex;align-items:center;justify-content:center;background:var(--opacity-s5,rgba(0,0,0,.7))}',
      '.bhchat-dialog{width:min(420px,calc(100vw - 48px));max-height:min(70vh,520px);overflow:auto;padding:20px 20px 16px;border-radius:12px;background:var(--fill-1,#36393e);color:var(--text-1,#fff);box-shadow:0 12px 40px rgba(0,0,0,.4)}',
      'html[theme=light] .bhchat-dialog,body[theme=light] .bhchat-dialog{background:var(--fill-1,#fff);color:var(--text-1,#000);box-shadow:0 12px 40px rgba(0,0,0,.18)}',
      '.bhchat-dialog-title{font-size:16px;font-weight:700;line-height:22px;margin:0 0 14px;color:var(--text-1,#fff)}',
      'html[theme=light] .bhchat-dialog-title,body[theme=light] .bhchat-dialog-title{color:var(--text-1,#000)}',
      '.bhchat-dialog-body{display:flex;flex-direction:column;gap:8px}',
      '.bhchat-dialog-desc{margin:4px 0 0;font-size:13px;line-height:20px;color:var(--text-2,#d2d3d7);white-space:pre-wrap;word-break:break-word}',
      'html[theme=light] .bhchat-dialog-desc,body[theme=light] .bhchat-dialog-desc{color:var(--text-2,#32373c)}',
      '.bhchat-dialog-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:16px 0 0}',
      '.bhchat-update-mask{position:fixed;inset:0;z-index:13000;display:flex;align-items:center;justify-content:center;background:var(--opacity-s5,rgba(0,0,0,.7))}',
      '.bhchat-update-dialog{width:416px;max-width:calc(100vw - 48px);max-height:calc(100vh - 100px);padding:24px 0;border-radius:12px;background:var(--fill-1,#36393e);color:var(--text-1,#fff);display:flex;flex-direction:column}',
      'html[theme=light] .bhchat-update-dialog,body[theme=light] .bhchat-update-dialog{background:var(--fill-1,#fff);color:var(--text-1,#000)}',
      '.bhchat-update-dialog .dialog-title-group{margin-top:-24px;padding:24px 24px 12px;border-radius:12px 12px 0 0;background:var(--brand-h,#2d7d46);flex-shrink:0}',
      '.bhchat-update-dialog .dialog-title-group .title{font-weight:700;font-size:16px;line-height:22px;color:#fff}',
      '.bhchat-update-dialog .dialog-title-group .desc{margin-top:6px;font-size:13px;line-height:18px;color:hsla(0,0%,100%,.5)}',
      '.bhchat-update-dialog .slot-wrapper{padding:16px 24px 0;overflow-y:auto;min-height:0;flex:1;scrollbar-width:thin;scrollbar-color:var(--opacity-3,rgba(255,255,255,.28)) transparent}',
      '.bhchat-update-dialog .slot-wrapper::-webkit-scrollbar{display:block;width:6px}',
      '.bhchat-update-dialog .slot-wrapper::-webkit-scrollbar-track{background:transparent}',
      '.bhchat-update-dialog .slot-wrapper::-webkit-scrollbar-thumb{background:var(--opacity-3,rgba(255,255,255,.28));border-radius:3px}',
      'html[theme=light] .bhchat-update-dialog .slot-wrapper,body[theme=light] .bhchat-update-dialog .slot-wrapper{scrollbar-color:var(--opacity-3,rgba(0,0,0,.28)) transparent}',
      'html[theme=light] .bhchat-update-dialog .slot-wrapper::-webkit-scrollbar-thumb,body[theme=light] .bhchat-update-dialog .slot-wrapper::-webkit-scrollbar-thumb{background:var(--opacity-3,rgba(0,0,0,.28))}',
      '.bhchat-update-dialog .content{margin:0;font-weight:400;font-size:14px;line-height:24px;letter-spacing:.04em;color:var(--text-2,#d2d3d7);white-space:pre-wrap;word-break:break-word}',
      'html[theme=light] .bhchat-update-dialog .content,body[theme=light] .bhchat-update-dialog .content{color:var(--text-2,#32373c)}',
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

  // 3) 主包会覆盖 push — 持续重新 hook（懒加载 chunk 仍需要）
  setInterval(installPushHook, 500);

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
    var root = document.querySelector('.cpt-layout-config-content');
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

  setInterval(mountSettingsFallback, 400);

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
      var content = document.createElement('p');
      content.className = 'content';
      content.textContent = notes;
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
          pendingPanelId = id || null;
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
        unlockOfficialUpdateDialogs(document);
      } catch (err) {}
    }

    if (typeof MutationObserver === 'function') {
      var root = document.documentElement || document.body;
      if (root) {
        var observer = new MutationObserver(function (records) {
          for (var i = 0; i < records.length; i++) {
            var added = records[i].addedNodes;
            for (var j = 0; j < added.length; j++) {
              var node = added[j];
              if (!node || node.nodeType !== 1) continue;
              unlockOfficialUpdateDialogs(node);
            }
          }
        });
        observer.observe(root, { childList: true, subtree: true });
      }
    }

    scan();
    setInterval(scan, 1000);
    window.__bhchat_unlockOfficialUpdateDialog = scan;
  }

  installOfficialUpdateCloser();

  window.__bhchat_webpack_hook__ = true;
  console.log('[BetterHeyboxChat] webpack hook installed');
})();
