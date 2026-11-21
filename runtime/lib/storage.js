/**
 * BetterHeyboxChat 本地存储封装
 * 优先 electronAPI，回退 localStorage
 */
(function (global) {
  'use strict';

  function get(key) {
    try {
      if (global.electronAPI && typeof global.electronAPI.getData === 'function') {
        return Promise.resolve(global.electronAPI.getData(key)).then(
          function (raw) {
            if (raw == null || raw === '') return null;
            return typeof raw === 'string' ? JSON.parse(raw) : raw;
          },
          function (err) {
            console.warn('[BetterHeyboxChat] storage.get failed:', key, err);
            return null;
          },
        ).catch(function (err) {
          console.warn('[BetterHeyboxChat] storage.get failed:', key, err);
          return null;
        });
      }
      var ls = global.localStorage.getItem(key);
      return Promise.resolve(ls ? JSON.parse(ls) : null);
    } catch (err) {
      console.warn('[BetterHeyboxChat] storage.get failed:', key, err);
      return Promise.resolve(null);
    }
  }

  function set(key, value) {
    try {
      var json = JSON.stringify(value);
      if (global.electronAPI && typeof global.electronAPI.setData === 'function') {
        return Promise.resolve(global.electronAPI.setData(key, json)).then(function () {
          return undefined;
        });
      }
      global.localStorage.setItem(key, json);
      return Promise.resolve();
    } catch (err) {
      console.warn('[BetterHeyboxChat] storage.set failed:', key, err);
      return Promise.reject(err);
    }
  }

  function del(key) {
    try {
      if (global.electronAPI && typeof global.electronAPI.delData === 'function') {
        return Promise.resolve(global.electronAPI.delData(key)).then(function () {
          return undefined;
        });
      }
      global.localStorage.removeItem(key);
      return Promise.resolve();
    } catch (err) {
      console.warn('[BetterHeyboxChat] storage.del failed:', key, err);
      return Promise.reject(err);
    }
  }

  global.BHChatStorage = { get: get, set: set, del: del };
})(typeof window !== 'undefined' ? window : this);
