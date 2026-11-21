use crate::client::{restart_heybox_if_was_running, stop_if_running};
use crate::userdata;
use crate::constants::{
    BACKUP_DIR, HTML_MARKER, HTML_SNIPPET, INDEX_SNIPPET, LOADER_VERSION, MANIFEST_FILE,
    MARKER_BEGIN, MARKER_END, MIN_SUPPORTED_CLIENT_VERSION, PRELOAD_SNIPPET,
    is_supported_client_version,
};
use crate::path_util::normalize_path;
use crate::types::{ClientInstall, InstallManifest, PatchState};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

#[cfg(not(debug_assertions))]
use include_dir::{include_dir, Dir};

#[cfg(not(debug_assertions))]
static RUNTIME_DIR: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../runtime");

const FILE_IO_MAX_RETRIES: usize = 8;
const FILE_IO_RETRY_DELAY: Duration = Duration::from_millis(150);
const ERROR_SHARING_VIOLATION: i32 = 32;

pub fn read_patch_state(app_dir: &Path) -> PatchState {
    let app_dir = normalize_path(app_dir);
    let preload_path = app_dir.join("source/preload/index.js");
    let html_path = app_dir.join("webapp/index.html");
    let index_path = app_dir.join("index.js");
    let runtime_dir = app_dir.join("betterheyboxchat");
    let manifest_path = runtime_dir.join(MANIFEST_FILE);

    let preload_patched = fs::read_to_string(&preload_path)
        .map(|c| c.contains(MARKER_BEGIN))
        .unwrap_or(false);
    let html_patched = fs::read_to_string(&html_path)
        .map(|c| c.contains(HTML_MARKER))
        .unwrap_or(false);
    let runtime_present = runtime_dir.join("loader.js").is_file();

    let (index_patched, installed) = if index_path.is_file() {
        let patched = fs::read_to_string(&index_path)
            .map(|c| c.contains(MARKER_BEGIN))
            .unwrap_or(false);
        (
            patched,
            preload_patched && html_patched && runtime_present && patched,
        )
    } else {
        (false, preload_patched && html_patched && runtime_present)
    };

    let mut state = PatchState {
        installed,
        preload_patched,
        html_patched,
        index_patched,
        runtime_present,
        ..Default::default()
    };

    if let Ok(content) = fs::read_to_string(&manifest_path) {
        if let Ok(manifest) = serde_json::from_str::<InstallManifest>(&content) {
            state.loader_version = Some(manifest.loader_version);
            state.installed_at = Some(manifest.installed_at);
            state.client_version = Some(manifest.client_version);
        }
    }

    state
}

pub fn assert_client_supported(version: &str) -> Result<(), String> {
    if is_supported_client_version(version) {
        Ok(())
    } else {
        Err(format!(
            "客户端版本 {version} 暂不支持。最低支持版本：{MIN_SUPPORTED_CLIENT_VERSION} 及以上"
        ))
    }
}

pub fn install_patches(install: &ClientInstall) -> Result<(), String> {
    assert_client_supported(&install.version)?;

    let app_dir = normalize_path(&install.app_dir);
    let state = read_patch_state(&app_dir);
    if state.installed {
        return Err("BetterHeyboxChat 已安装。请使用「重装/更新」。".into());
    }

    let runtime_dir = app_dir.join("betterheyboxchat");
    fs::create_dir_all(runtime_dir.join(BACKUP_DIR)).map_err(io_err)?;

    let mut backed_up_files = Vec::new();
    patch_preload(&app_dir, &mut backed_up_files)?;
    patch_index_html(&app_dir, &mut backed_up_files)?;
    patch_index_js(&app_dir, &mut backed_up_files)?;
    ensure_env_prod(&app_dir, &mut backed_up_files)?;
    deploy_runtime(&app_dir)?;

    let manifest = InstallManifest {
        loader_version: LOADER_VERSION.to_string(),
        installed_at: chrono::Local::now().to_rfc3339(),
        client_version: install.version.clone(),
        install_root: normalize_path(&install.install_root).display().to_string(),
        app_dir: app_dir.display().to_string(),
        backed_up_files,
    };

    write_with_retry(
        &runtime_dir.join(MANIFEST_FILE),
        serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?,
    )?;

    Ok(())
}

pub fn install_patches_managed(install: &ClientInstall) -> Result<String, String> {
    with_client_restart(install, || install_patches(install), "安装", true)
}

pub fn reinstall_patches_managed(install: &ClientInstall) -> Result<String, String> {
    assert_client_supported(&install.version)?;
    with_client_restart(install, || reinstall_patches(install), "重装", true)
}

pub fn uninstall_patches_managed(install: &ClientInstall) -> Result<String, String> {
    let app_dir = normalize_path(&install.app_dir);
    with_client_restart(install, || uninstall_patches(&app_dir), "卸载", false)
}

fn with_client_restart(
    install: &ClientInstall,
    operation: impl FnOnce() -> Result<(), String>,
    action_label: &str,
    restore_session: bool,
) -> Result<String, String> {
    with_client_restart_using(
        install,
        operation,
        action_label,
        restore_session,
        stop_if_running,
        restart_heybox_if_was_running,
        userdata::write_session_restore_intent,
    )
}

fn with_client_restart_using(
    install: &ClientInstall,
    operation: impl FnOnce() -> Result<(), String>,
    action_label: &str,
    restore_session: bool,
    stop_fn: impl FnOnce() -> Result<bool, String>,
    restart_fn: impl FnOnce(&ClientInstall, bool) -> Result<(), String>,
    restore_intent_fn: impl FnOnce(),
) -> Result<String, String> {
    let was_running = stop_fn()?;
    if let Err(err) = operation() {
        if was_running {
            let restart_res = restart_fn(install, true);
            return match restart_res {
                Ok(()) => Err(format!("{err}（已为你重新启动黑盒语音）")),
                Err(restart_err) => Err(format!(
                    "{err}（尝试自动重启黑盒语音也失败：{restart_err}）"
                )),
            };
        }
        return Err(err);
    }
    if was_running && restore_session {
        restore_intent_fn();
    }
    restart_fn(install, was_running)?;

    if was_running {
        Ok(format!("{action_label}成功！已自动重启黑盒语音。"))
    } else {
        Ok(format!("{action_label}成功！请启动黑盒语音验证。"))
    }
}

pub fn reinstall_patches(install: &ClientInstall) -> Result<(), String> {
    assert_client_supported(&install.version)?;
    let app_dir = normalize_path(&install.app_dir);
    let state = read_patch_state(&app_dir);
    if state.any_present() {
        uninstall_patches(&app_dir)?;
    }
    install_patches(install)
}

pub fn uninstall_patches(app_dir: &Path) -> Result<(), String> {
    let app_dir = normalize_path(app_dir);
    let state = read_patch_state(&app_dir);
    if !state.any_present() {
        return Err("未检测到 BetterHeyboxChat 安装。".into());
    }

    restore_file(&app_dir, Path::new("source/preload/index.js"))?;
    restore_file(&app_dir, Path::new("webapp/index.html"))?;
    restore_file(&app_dir, Path::new("index.js"))?;
    restore_env_js(&app_dir)?;

    let runtime_dir = app_dir.join("betterheyboxchat");
    if runtime_dir.exists() {
        remove_dir_all_with_retry(&runtime_dir)?;
    }

    Ok(())
}

fn patch_preload(app_dir: &Path, backed_up_files: &mut Vec<String>) -> Result<(), String> {
    let app_dir = normalize_path(app_dir);
    let file_path = app_dir.join("source/preload/index.js");
    let original = fs::read_to_string(&file_path).map_err(io_err)?;

    if original.contains(MARKER_BEGIN) {
        return Err("preload/index.js 已包含 BetterHeyboxChat 标记。".into());
    }

    backup_file(&app_dir, &file_path, backed_up_files)?;
    let patched = format!("{}\n\n{}\n", original.trim_end(), PRELOAD_SNIPPET);
    write_with_retry(&file_path, patched)?;
    Ok(())
}

fn patch_index_js(app_dir: &Path, backed_up_files: &mut Vec<String>) -> Result<(), String> {
    let app_dir = normalize_path(app_dir);
    let file_path = app_dir.join("index.js");
    if !file_path.is_file() {
        return Ok(());
    }

    let original = fs::read_to_string(&file_path).map_err(io_err)?;
    if original.contains(MARKER_BEGIN) {
        return Err("index.js 已包含 BetterHeyboxChat 标记。".into());
    }

    backup_file(&app_dir, &file_path, backed_up_files)?;
    let patched = format!("{INDEX_SNIPPET}\n\n{original}");
    write_with_retry(&file_path, patched)?;
    Ok(())
}

fn ensure_env_prod(app_dir: &Path, backed_up_files: &mut Vec<String>) -> Result<(), String> {
    let app_dir = normalize_path(app_dir);
    let file_path = app_dir.join("env.js");
    if !file_path.is_file() {
        return Ok(());
    }

    let original = fs::read_to_string(&file_path).map_err(io_err)?;
    let Some(patched) = replace_electron_env_local(&original) else {
        return Ok(());
    };

    backup_file(&app_dir, &file_path, backed_up_files)?;
    write_with_retry(&file_path, patched)?;
    Ok(())
}

fn patch_index_html(app_dir: &Path, backed_up_files: &mut Vec<String>) -> Result<(), String> {
    let app_dir = normalize_path(app_dir);
    let file_path = app_dir.join("webapp/index.html");
    let original = fs::read_to_string(&file_path).map_err(io_err)?;

    if original.contains(HTML_MARKER) {
        return Err("webapp/index.html 已包含 BetterHeyboxChat 标记。".into());
    }

    backup_file(&app_dir, &file_path, backed_up_files)?;

    let injected = if original.contains("<head>") {
        original.replace("<head>", &format!("<head>{HTML_SNIPPET}"))
    } else {
        format!("{HTML_SNIPPET}{original}")
    };

    write_with_retry(&file_path, injected)?;
    Ok(())
}

fn deploy_runtime(app_dir: &Path) -> Result<(), String> {
    let target_dir = normalize_path(app_dir).join("betterheyboxchat");
    fs::create_dir_all(&target_dir).map_err(io_err)?;

    #[cfg(debug_assertions)]
    {
        let source = resolve_runtime_source_dir()?;
        copy_dir_recursive(&source, &target_dir)?;
    }

    #[cfg(not(debug_assertions))]
    write_embedded_dir(&RUNTIME_DIR, &target_dir)?;

    Ok(())
}

#[cfg(debug_assertions)]
fn resolve_runtime_source_dir() -> Result<PathBuf, String> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let candidates = [manifest_dir.join("../runtime")];

    for candidate in candidates {
        let dir = normalize_path(&candidate);
        if dir.join("loader.js").is_file() {
            return Ok(dir);
        }
    }

    Err("找不到 runtime 目录（debug 模式从 installer/../runtime 读取）。".into())
}

#[cfg(debug_assertions)]
fn copy_dir_recursive(source: &Path, target: &Path) -> Result<(), String> {
    if !source.is_dir() {
        return Err(format!("runtime 源目录不存在: {}", source.display()));
    }

    for entry in fs::read_dir(source).map_err(io_err)? {
        let entry = entry.map_err(io_err)?;
        let src_path = entry.path();
        let dst_path = target.join(entry.file_name());

        if src_path.is_dir() {
            fs::create_dir_all(&dst_path).map_err(io_err)?;
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            if let Some(parent) = dst_path.parent() {
                fs::create_dir_all(parent).map_err(io_err)?;
            }
            copy_with_retry(&src_path, &dst_path)?;
        }
    }

    Ok(())
}

/// include_dir 给出的路径相对 runtime 根（例如 `lib/storage.js`），只能拼到部署根。
#[cfg(any(not(debug_assertions), test))]
fn embedded_out_path(deploy_root: &Path, file_rel: &Path) -> PathBuf {
    deploy_root.join(file_rel)
}

#[cfg(not(debug_assertions))]
fn write_embedded_dir(dir: &Dir<'_>, deploy_root: &Path) -> Result<(), String> {
    for entry in dir.entries() {
        match entry {
            include_dir::DirEntry::Dir(sub) => {
                write_embedded_dir(sub, deploy_root)?;
            }
            include_dir::DirEntry::File(file) => {
                let out_path = embedded_out_path(deploy_root, file.path());
                if let Some(parent) = out_path.parent() {
                    fs::create_dir_all(parent).map_err(io_err)?;
                }
                write_with_retry(&out_path, file.contents())?;
            }
        }
    }
    Ok(())
}

fn backup_file(
    app_dir: &Path,
    file_path: &Path,
    backed_up_files: &mut Vec<String>,
) -> Result<(), String> {
    let app_dir = normalize_path(app_dir);
    let file_path = normalize_path(file_path);
    let relative = file_path
        .strip_prefix(&app_dir)
        .map_err(|_| format!("无法计算相对路径: {} 相对于 {}", file_path.display(), app_dir.display()))?
        .to_path_buf();
    let backup_path = app_dir
        .join("betterheyboxchat")
        .join(BACKUP_DIR)
        .join(&relative);

    if let Some(parent) = backup_path.parent() {
        fs::create_dir_all(parent).map_err(io_err)?;
    }
    copy_with_retry(&file_path, &backup_path)?;
    backed_up_files.push(relative.display().to_string());
    Ok(())
}

fn restore_env_js(app_dir: &Path) -> Result<(), String> {
    let app_dir = normalize_path(app_dir);
    let target_path = app_dir.join("env.js");
    let backup_path = app_dir.join("betterheyboxchat").join(BACKUP_DIR).join("env.js");
    let content = if backup_path.is_file() {
        fs::read_to_string(&backup_path).map_err(io_err)?
    } else if target_path.is_file() {
        fs::read_to_string(&target_path).map_err(io_err)?
    } else {
        return Ok(());
    };
    let next = replace_electron_env_local(&content).unwrap_or(content);
    write_with_retry(&target_path, next)?;
    Ok(())
}

fn restore_file(app_dir: &Path, relative_path: &Path) -> Result<(), String> {
    let app_dir = normalize_path(app_dir);
    let target_path = app_dir.join(relative_path);
    let backup_path = app_dir
        .join("betterheyboxchat")
        .join(BACKUP_DIR)
        .join(relative_path);

    if relative_path.ends_with("index.html") {
        return restore_index_html(&app_dir, &target_path, &backup_path);
    }

    let rel_normalized = relative_path.to_string_lossy().replace('\\', "/");
    if rel_normalized == "source/preload/index.js" || rel_normalized == "index.js" {
        return restore_js_file(&target_path, &backup_path);
    }

    if backup_path.is_file() {
        if let Some(parent) = target_path.parent() {
            fs::create_dir_all(parent).map_err(io_err)?;
        }
        copy_with_retry(&backup_path, &target_path)?;
        return Ok(());
    }

    if !target_path.is_file() {
        return Ok(());
    }

    let content = fs::read_to_string(&target_path).map_err(io_err)?;
    let rel = relative_path.to_string_lossy();

    if rel.ends_with("env.js") {
        if let Some(patched) = replace_electron_env_local(&content) {
            write_with_retry(&target_path, patched)?;
        }
    }

    Ok(())
}

fn restore_js_file(target_path: &Path, backup_path: &Path) -> Result<(), String> {
    if target_path.is_file() {
        let live = fs::read_to_string(target_path).map_err(io_err)?;
        if live.contains(MARKER_BEGIN) && live.contains(MARKER_END) {
            let cleaned = remove_marked_block(&live, MARKER_BEGIN, MARKER_END);
            if backup_path.is_file() {
                let backup = fs::read_to_string(backup_path).map_err(io_err)?;
                if backup.trim() == cleaned.trim() {
                    copy_with_retry(backup_path, target_path)?;
                    return Ok(());
                }
            }
            if !cleaned.trim().is_empty() {
                write_with_retry(target_path, cleaned)?;
                return Ok(());
            }
            if backup_path.is_file() {
                copy_with_retry(backup_path, target_path)?;
            }
            return Ok(());
        }
        // live 不包含 MARKER_BEGIN（或标记不完整）：说明可能已被官方热修覆盖为新干净文件，保留不动。
        return Ok(());
    }

    if backup_path.is_file() {
        if let Some(parent) = target_path.parent() {
            fs::create_dir_all(parent).map_err(io_err)?;
        }
        copy_with_retry(backup_path, target_path)?;
    }

    Ok(())
}

/// 官方热更新会换掉 `index.html` 引用的入口文件并删掉旧文件，`.backup` 仍是安装当时的页面。
/// 备份里的本地脚本/样式已经不在、或当前页面已被热更新且引用的新文件还在时，保留当前页面并去掉注入。
fn restore_index_html(app_dir: &Path, target_path: &Path, backup_path: &Path) -> Result<(), String> {
    let live = if target_path.is_file() {
        Some(fs::read_to_string(target_path).map_err(io_err)?)
    } else {
        None
    };

    if backup_path.is_file() {
        let backup = fs::read_to_string(backup_path).map_err(io_err)?;
        let live_official = live.as_deref().map(html_without_snippet);
        if prefer_html_backup(&backup, live_official.as_deref(), app_dir) {
            if let Some(parent) = target_path.parent() {
                fs::create_dir_all(parent).map_err(io_err)?;
            }
            copy_with_retry(backup_path, target_path)?;
            return Ok(());
        }
    }

    if let Some(content) = live {
        if content.contains(HTML_MARKER) {
            write_with_retry(target_path, html_without_snippet(&content))?;
        }
    }
    Ok(())
}

fn html_without_snippet(content: &str) -> String {
    content.replace(HTML_SNIPPET, "")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum HtmlAssetState {
    /// 没有可判断的本地相对路径。
    Uncheckable,
    Present,
    Missing,
}

fn prefer_html_backup(backup: &str, live_official: Option<&str>, app_dir: &Path) -> bool {
    if let Some(live) = live_official {
        if html_asset_state(app_dir, live) == HtmlAssetState::Present && backup.trim() != live.trim() {
            return false;
        }
    }
    if html_asset_state(app_dir, backup) != HtmlAssetState::Missing {
        return true;
    }
    match live_official {
        Some(live) if html_asset_state(app_dir, live) == HtmlAssetState::Present => false,
        _ => true,
    }
}

fn html_asset_state(app_dir: &Path, html: &str) -> HtmlAssetState {
    let refs = html_local_asset_refs(html);
    if refs.is_empty() {
        return HtmlAssetState::Uncheckable;
    }
    let webapp = app_dir.join("webapp");
    for rel in refs {
        if !webapp.join(rel).is_file() {
            return HtmlAssetState::Missing;
        }
    }
    HtmlAssetState::Present
}

fn html_local_asset_refs(html: &str) -> Vec<String> {
    let mut refs = Vec::new();
    for attr in ["src", "href"] {
        for value in html_attr_values(html, attr) {
            if let Some(rel) = local_webapp_asset(&value) {
                refs.push(rel);
            }
        }
    }
    refs
}

fn local_webapp_asset(value: &str) -> Option<String> {
    let value = value.trim();
    let path = value.split(['?', '#']).next().unwrap_or(value);
    if path.is_empty()
        || path.starts_with('#')
        || path.starts_with('/')
        || path.starts_with("//")
        || path.contains("://")
        || path.contains("..")
    {
        return None;
    }
    Some(path.replace('/', std::path::MAIN_SEPARATOR_STR))
}

fn html_attr_values(html: &str, attr: &str) -> Vec<String> {
    let lower = html.to_ascii_lowercase();
    let key = format!("{attr}=");
    let bytes = html.as_bytes();
    let mut values = Vec::new();
    let mut start = 0;
    while let Some(rel) = lower[start..].find(&key) {
        let at = start + rel;
        let preceded_ok = at == 0 || bytes[at - 1].is_ascii_whitespace();
        let mut i = at + key.len();
        if !preceded_ok {
            start = i;
            continue;
        }
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || (bytes[i] != b'"' && bytes[i] != b'\'') {
            start = i;
            continue;
        }
        let quote = bytes[i];
        i += 1;
        let value_start = i;
        while i < bytes.len() && bytes[i] != quote {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        values.push(html[value_start..i].to_string());
        start = i + 1;
    }
    values
}

fn remove_marked_block(content: &str, begin: &str, end: &str) -> String {
    let Some(start) = content.find(begin) else {
        return content.to_string();
    };
    let Some(end_rel) = content[start..].find(end) else {
        return content.to_string();
    };
    let end_abs = start + end_rel + end.len();
    let before = content[..start].trim_end();
    let after = content[end_abs..].trim_start();
    if before.is_empty() {
        after.to_string()
    } else if after.is_empty() {
        format!("{before}\n")
    } else {
        format!("{before}\n\n{after}")
    }
}

/// 匹配 `ELECTRON_ENV`（可带引号）后跟可选空白、`:`、可选空白、`'local'` 或 `"local"`，
/// 只替换值，保留键、引号和空白。若未匹配则返回 `None`。
fn replace_electron_env_local(content: &str) -> Option<String> {
    const KEY: &str = "ELECTRON_ENV";
    let bytes = content.as_bytes();
    let mut out = String::with_capacity(content.len());
    let mut cursor = 0usize;
    let mut changed = false;

    while let Some(rel) = content[cursor..].find(KEY) {
        let key_start = cursor + rel;
        let key_end = key_start + KEY.len();

        // 避免匹配标识符中间的子串（例如 MY_ELECTRON_ENV）
        let prev_is_ident = key_start > 0 && {
            let b = bytes[key_start - 1];
            b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
        };
        let next_is_ident = key_end < bytes.len() && {
            let b = bytes[key_end];
            b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
        };
        if prev_is_ident || next_is_ident {
            out.push_str(&content[cursor..key_end]);
            cursor = key_end;
            continue;
        }

        // 支持 `ELECTRON_ENV` 或 `'ELECTRON_ENV'` / `"ELECTRON_ENV"`
        let mut i = key_end;
        if key_start > 0 && (bytes[key_start - 1] == b'\'' || bytes[key_start - 1] == b'"') {
            let q = bytes[key_start - 1];
            if i < bytes.len() && bytes[i] == q {
                i += 1;
            }
        }

        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b':' {
            out.push_str(&content[cursor..key_end]);
            cursor = key_end;
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || (bytes[i] != b'\'' && bytes[i] != b'"') {
            out.push_str(&content[cursor..key_end]);
            cursor = key_end;
            continue;
        }
        let quote = bytes[i];
        let val_start = i + 1;
        let val_end = val_start + "local".len();
        if val_end < bytes.len()
            && &bytes[val_start..val_end] == b"local"
            && bytes[val_end] == quote
        {
            out.push_str(&content[cursor..val_start]);
            out.push_str("prod");
            cursor = val_end;
            changed = true;
        } else {
            out.push_str(&content[cursor..key_end]);
            cursor = key_end;
        }
    }

    if changed {
        out.push_str(&content[cursor..]);
        Some(out)
    } else {
        None
    }
}

fn is_transient_file_lock(err: &io::Error) -> bool {
    if err.raw_os_error() == Some(ERROR_SHARING_VIOLATION) {
        return true;
    }
    if err.kind() == io::ErrorKind::PermissionDenied && crate::elevate::is_admin() {
        return true;
    }
    false
}

fn retry_file_io<T>(mut op: impl FnMut() -> io::Result<T>) -> Result<T, String> {
    let mut attempt = 0usize;
    loop {
        match op() {
            Ok(val) => return Ok(val),
            Err(err) => {
                if attempt < FILE_IO_MAX_RETRIES && is_transient_file_lock(&err) {
                    attempt += 1;
                    thread::sleep(FILE_IO_RETRY_DELAY);
                    continue;
                }
                return Err(io_err(err));
            }
        }
    }
}

fn write_with_retry(path: &Path, contents: impl AsRef<[u8]>) -> Result<(), String> {
    let bytes = contents.as_ref();
    retry_file_io(|| fs::write(path, bytes))
}

fn copy_with_retry(from: &Path, to: &Path) -> Result<u64, String> {
    retry_file_io(|| fs::copy(from, to))
}

fn remove_dir_all_with_retry(path: &Path) -> Result<(), String> {
    retry_file_io(|| {
        if !path.exists() {
            return Ok(());
        }
        fs::remove_dir_all(path)
    })
}

fn io_err(err: io::Error) -> String {
    if err.raw_os_error() == Some(ERROR_SHARING_VIOLATION) {
        "文件仍被黑盒语音进程占用，请等待几秒或手动退出客户端后重试。".to_string()
    } else if err.kind() == io::ErrorKind::PermissionDenied {
        "权限不足，请以管理员身份运行安装器。".to_string()
    } else {
        err.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn fixture(name: &str) -> PathBuf {
        let root =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(format!("../.tmp-rust-test-{name}"));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("webapp/js")).unwrap();
        fs::create_dir_all(root.join("source/preload")).unwrap();
        fs::create_dir_all(root.join("betterheyboxchat/.backup/webapp")).unwrap();
        root
    }

    fn page(script: &str) -> String {
        format!(
            r#"<html><head><script defer="defer" src="{script}"></script></head><body></body></html>"#
        )
    }

    #[test]
    fn restore_keeps_hotfixed_html_when_backup_assets_are_gone() {
        let app = fixture("patch-html-stale");
        fs::write(app.join("webapp/js/new.js"), "new").unwrap();
        let live = format!(
            "<head>{}{}",
            HTML_SNIPPET,
            page("js/new.js").trim_start_matches("<html><head>")
        );
        let live = format!("<html>{live}");
        fs::write(app.join("webapp/index.html"), &live).unwrap();
        fs::write(
            app.join("betterheyboxchat/.backup/webapp/index.html"),
            page("js/old.js"),
        )
        .unwrap();

        restore_file(&app, Path::new("webapp/index.html")).unwrap();
        let restored = fs::read_to_string(app.join("webapp/index.html")).unwrap();
        assert!(restored.contains("js/new.js"), "{restored}");
        assert!(!restored.contains("js/old.js"), "{restored}");
        assert!(!restored.contains(HTML_MARKER), "{restored}");
        fs::remove_dir_all(&app).unwrap();
    }

    #[test]
    fn restore_keeps_hotfixed_html_when_both_old_and_new_assets_coexist() {
        let app = fixture("patch-html-coexist");
        fs::write(app.join("webapp/js/old.js"), "old").unwrap();
        fs::write(app.join("webapp/js/new.js"), "new").unwrap();
        // 官方热更新写入了引用 js/new.js 的新页面，且旧 js/old.js 尚未清理
        let live_injected = format!(
            "<html><head>{}{}",
            HTML_SNIPPET,
            page("js/new.js").trim_start_matches("<html><head>")
        );
        fs::write(app.join("webapp/index.html"), &live_injected).unwrap();
        fs::write(
            app.join("betterheyboxchat/.backup/webapp/index.html"),
            page("js/old.js"),
        )
        .unwrap();

        restore_file(&app, Path::new("webapp/index.html")).unwrap();
        let restored = fs::read_to_string(app.join("webapp/index.html")).unwrap();
        assert!(restored.contains("js/new.js"), "{restored}");
        assert!(!restored.contains("js/old.js"), "{restored}");
        assert!(!restored.contains(HTML_MARKER), "{restored}");
        fs::remove_dir_all(&app).unwrap();
    }

    #[test]
    fn restore_uses_backup_when_live_html_unmodified_since_install() {
        let app = fixture("patch-html-same");
        fs::write(app.join("webapp/js/old.js"), "old").unwrap();
        let backup_html = page("js/old.js");
        let live_injected = format!(
            "<html><head>{}{}",
            HTML_SNIPPET,
            backup_html.trim_start_matches("<html><head>")
        );
        fs::write(app.join("webapp/index.html"), &live_injected).unwrap();
        fs::write(
            app.join("betterheyboxchat/.backup/webapp/index.html"),
            &backup_html,
        )
        .unwrap();

        restore_file(&app, Path::new("webapp/index.html")).unwrap();
        let restored = fs::read_to_string(app.join("webapp/index.html")).unwrap();
        assert_eq!(restored, backup_html);
        fs::remove_dir_all(&app).unwrap();
    }

    #[test]
    fn restore_uses_backup_when_live_assets_missing_and_backup_assets_exist() {
        let app = fixture("patch-html-broken-live");
        fs::write(app.join("webapp/js/old.js"), "old").unwrap();
        // live 引用的 new.js 不存在，而 backup 引用的 old.js 仍在
        fs::write(app.join("webapp/index.html"), page("js/new.js")).unwrap();
        fs::write(
            app.join("betterheyboxchat/.backup/webapp/index.html"),
            page("js/old.js"),
        )
        .unwrap();

        restore_file(&app, Path::new("webapp/index.html")).unwrap();
        let restored = fs::read_to_string(app.join("webapp/index.html")).unwrap();
        assert!(restored.contains("js/old.js"), "{restored}");
        assert!(!restored.contains("js/new.js"), "{restored}");
        fs::remove_dir_all(&app).unwrap();
    }

    #[test]
    fn reinstall_preserves_hotfixed_preload_and_index_js() {
        let app = fixture("patch-js-hotfix");
        fs::write(app.join("webapp/js/app.js"), "console.log('app');").unwrap();
        fs::write(app.join("webapp/index.html"), page("js/app.js")).unwrap();
        fs::write(
            app.join("source/preload/index.js"),
            "const preloadVersion = 1;\n",
        )
        .unwrap();
        fs::write(app.join("index.js"), "const mainVersion = 1;\n").unwrap();

        let install = ClientInstall {
            install_root: app.clone(),
            version: "1.60.0".to_string(),
            version_dir: app.clone(),
            app_dir: app.clone(),
            package_name: "heybox-chat-electron".to_string(),
            electron_version: Some("43.4.1".to_string()),
        };

        install_patches(&install).unwrap();
        assert!(read_patch_state(&app).installed);

        // 模拟场景 1：preload 保留了注入但官方追加了热修代码；index.js 被官方整文件覆盖成新干净版本
        let hotfixed_preload = format!("const preloadVersion = 2;\n\n{PRELOAD_SNIPPET}\n");
        fs::write(app.join("source/preload/index.js"), &hotfixed_preload).unwrap();
        fs::write(app.join("index.js"), "const mainVersion = 2;\n").unwrap();

        // index.js 不再包含标记 -> installed 为 false，但 any_present 为 true
        let mid_state = read_patch_state(&app);
        assert!(!mid_state.installed);
        assert!(!mid_state.index_patched);
        assert!(mid_state.any_present());

        reinstall_patches(&install).unwrap();

        let after_preload = fs::read_to_string(app.join("source/preload/index.js")).unwrap();
        let after_index = fs::read_to_string(app.join("index.js")).unwrap();
        assert!(
            after_preload.contains("preloadVersion = 2"),
            "preload 热修被旧备份覆盖: {after_preload}"
        );
        assert!(!after_preload.contains("preloadVersion = 1"));
        assert!(after_preload.contains(MARKER_BEGIN));

        assert!(
            after_index.contains("mainVersion = 2"),
            "index.js 热修被旧备份覆盖: {after_index}"
        );
        assert!(!after_index.contains("mainVersion = 1"));
        assert!(after_index.contains(MARKER_BEGIN));
        assert!(read_patch_state(&app).installed);

        fs::remove_dir_all(&app).unwrap();
    }

    #[test]
    fn env_js_flexible_whitespace_and_quotes() {
        assert_eq!(
            replace_electron_env_local("module.exports = { ELECTRON_ENV: 'local' };").as_deref(),
            Some("module.exports = { ELECTRON_ENV: 'prod' };")
        );
        assert_eq!(
            replace_electron_env_local("module.exports = {\n  ELECTRON_ENV :  \"local\",\n};")
                .as_deref(),
            Some("module.exports = {\n  ELECTRON_ENV :  \"prod\",\n};")
        );
        assert_eq!(
            replace_electron_env_local("module.exports = { 'ELECTRON_ENV':\t'local' };").as_deref(),
            Some("module.exports = { 'ELECTRON_ENV':\t'prod' };")
        );
        assert!(replace_electron_env_local(r#"{"ELECTRON_ENV":"本地环境"}"#).is_none());
        assert_eq!(
            replace_electron_env_local(r#"{"ELECTRON_ENV":"local"}"#).as_deref(),
            Some(r#"{"ELECTRON_ENV":"prod"}"#)
        );
        assert!(replace_electron_env_local("module.exports = { ELECTRON_ENV: 'prod' };").is_none());
        assert!(
            replace_electron_env_local("module.exports = { MY_ELECTRON_ENV: 'local' };").is_none()
        );
    }

    #[test]
    fn reinstall_rejects_unsupported_version_without_uninstalling() {
        let app = fixture("unsupported-reinstall");
        let loader = app.join("betterheyboxchat/loader.js");
        fs::write(&loader, "keep").unwrap();
        let install = ClientInstall {
            install_root: app.clone(), version: "1.55.0".into(), version_dir: app.clone(),
            app_dir: app.clone(), package_name: "heybox-chat-electron".into(), electron_version: None,
        };
        assert!(reinstall_patches(&install).unwrap_err().contains("暂不支持"));
        assert_eq!(fs::read_to_string(loader).unwrap(), "keep");
        fs::remove_dir_all(app).unwrap();
    }

    #[test]
    fn io_err_identifies_sharing_violation_and_retries() {
        let lock_err = io::Error::from_raw_os_error(ERROR_SHARING_VIOLATION);
        let msg = io_err(lock_err);
        assert_eq!(
            msg,
            "文件仍被黑盒语音进程占用，请等待几秒或手动退出客户端后重试。"
        );

        let tries = AtomicUsize::new(0);
        let val = retry_file_io(|| {
            let n = tries.fetch_add(1, Ordering::SeqCst);
            if n < 2 {
                Err(io::Error::from_raw_os_error(ERROR_SHARING_VIOLATION))
            } else {
                Ok(42usize)
            }
        })
        .unwrap();
        assert_eq!(val, 42);
        assert_eq!(tries.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn with_client_restart_relaunches_heybox_when_operation_fails() {
        let install = ClientInstall {
            install_root: PathBuf::from("G:/HeyboxChat"),
            version: "1.60.0".to_string(),
            version_dir: PathBuf::from("G:/HeyboxChat/1.60.0"),
            app_dir: PathBuf::from("G:/HeyboxChat/1.60.0/resources/versions/1.60.0/app"),
            package_name: "heybox-chat-electron".to_string(),
            electron_version: Some("43.4.1".to_string()),
        };

        let restarted = AtomicUsize::new(0);
        let err = with_client_restart_using(
            &install,
            || Err("写入失败".to_string()),
            "重装",
            true,
            || Ok(true),
            |_inst, was_running| {
                assert!(was_running);
                restarted.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
            || panic!("失败时不应写恢复意图"),
        )
        .unwrap_err();
        assert_eq!(restarted.load(Ordering::SeqCst), 1);
        assert_eq!(err, "写入失败（已为你重新启动黑盒语音）");

        let both_err = with_client_restart_using(
            &install,
            || Err("写入失败".to_string()),
            "重装",
            true,
            || Ok(true),
            |_inst, _was_running| Err("找不到 HeyboxChat.exe".to_string()),
            || {},
        )
        .unwrap_err();
        assert!(both_err.contains("写入失败"));
        assert!(both_err.contains("找不到 HeyboxChat.exe"));
    }

    #[test]
    fn partial_install_can_be_uninstalled_and_reinstall_propagates_uninstall_error() {
        let app = fixture("patch-partial");
        // 只有 preload 被注入，index.html 和 runtime 都不存在 -> 半安装残留
        fs::write(
            app.join("source/preload/index.js"),
            format!("console.log('orig');\n\n{PRELOAD_SNIPPET}\n"),
        )
        .unwrap();

        let state = read_patch_state(&app);
        assert!(!state.installed);
        assert!(state.preload_patched);
        assert!(state.any_present());

        uninstall_patches(&app).unwrap();
        let after = read_patch_state(&app);
        assert!(!after.any_present());
        let preload_after = fs::read_to_string(app.join("source/preload/index.js")).unwrap();
        assert_eq!(preload_after, "console.log('orig');\n");

        fs::remove_dir_all(&app).unwrap();
    }

    #[test]
    fn embedded_out_path_joins_relative_to_deploy_root() {
        let root = Path::new("betterheyboxchat");
        assert_eq!(
            embedded_out_path(root, Path::new("lib/storage.js")),
            Path::new("betterheyboxchat").join("lib/storage.js")
        );
    }
}
