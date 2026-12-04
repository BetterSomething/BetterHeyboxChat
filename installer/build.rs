use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let root = manifest_dir
        .parent()
        .expect("installer 应在仓库根下")
        .to_path_buf();

    println!(
        "cargo:rerun-if-changed={}",
        root.join("scripts/resolve-version.mjs").display()
    );
    println!(
        "cargo:rerun-if-changed={}",
        root.join("scripts/lib/versioning.mjs").display()
    );
    emit_rerun_for_dir(&root.join("runtime"));
    println!("cargo:rerun-if-env-changed=BHC_VERSION");

    match Command::new("node")
        .arg(root.join("scripts/resolve-version.mjs"))
        .current_dir(&root)
        .status()
    {
        Ok(status) if status.success() => {}
        Ok(status) => {
            println!(
                "cargo:warning=resolve-version.mjs exited with non-zero status: {status}"
            );
        }
        Err(err) => {
            println!("cargo:warning=failed to run resolve-version.mjs via node: {err}");
        }
    }

    let (version, channel, commit) = read_version(&root).unwrap_or_else(|| {
        (
            "dev".to_string(),
            "dev".to_string(),
            "unknown".to_string(),
        )
    });

    debug_assert_eq!(
        json_string(r#"{"v":"0.2.0+\"x\\y\""}"#, "v").as_deref(),
        Some(r#"0.2.0+"x\y""#)
    );

    println!("cargo:rustc-env=BHC_VERSION={version}");
    println!("cargo:rustc-env=BHC_CHANNEL={channel}");
    println!("cargo:rustc-env=BHC_COMMIT={commit}");

    embed_windows_icon(&manifest_dir);
}

fn embed_windows_icon(manifest_dir: &Path) {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    let ico_path = manifest_dir.join("assets/icon.ico");
    println!("cargo:rerun-if-changed={}", ico_path.display());

    let ico_bytes = fs::read(&ico_path)
        .unwrap_or_else(|err| panic!("failed to read {}: {err}", ico_path.display()));

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    if env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        let res_bytes = build_icon_res(&ico_bytes)
            .unwrap_or_else(|err| panic!("failed to build Windows icon resource: {err}"));
        let res_path = out_dir.join("bhchat-icon.res");
        fs::write(&res_path, res_bytes)
            .unwrap_or_else(|err| panic!("failed to write {}: {err}", res_path.display()));
        println!("cargo:rustc-link-arg-bins={}", res_path.display());
        return;
    }

    let rc_path = out_dir.join("bhchat-icon.rc");
    let obj_path = out_dir.join("bhchat-icon.o");
    let ico_escaped = ico_path.to_string_lossy().replace('\\', "/");
    if let Err(err) = fs::write(&rc_path, format!("1 ICON \"{ico_escaped}\"\n")) {
        println!("cargo:warning=failed to write {}: {err}", rc_path.display());
        return;
    }
    match Command::new("windres")
        .args([
            rc_path.to_string_lossy().as_ref(),
            "-O",
            "coff",
            "-o",
            obj_path.to_string_lossy().as_ref(),
        ])
        .status()
    {
        Ok(status) if status.success() => {
            println!("cargo:rustc-link-arg-bins={}", obj_path.display());
        }
        Ok(status) => {
            println!("cargo:warning=windres exited with status {status}");
        }
        Err(err) => {
            println!("cargo:warning=windres not available: {err}");
        }
    }
}

/// 将 `.ico` 直接封装为 Win32 `.res` 二进制，不依赖外部 `rc.exe`。
fn build_icon_res(ico: &[u8]) -> Result<Vec<u8>, String> {
    const RT_ICON: u16 = 3;
    const RT_GROUP_ICON: u16 = 14;
    const LANG_NEUTRAL: u16 = 0;

    if ico.len() < 6 {
        return Err("ico header too short".into());
    }
    let reserved = u16::from_le_bytes([ico[0], ico[1]]);
    let ico_type = u16::from_le_bytes([ico[2], ico[3]]);
    let count = u16::from_le_bytes([ico[4], ico[5]]) as usize;
    if reserved != 0 || ico_type != 1 || count == 0 {
        return Err("invalid ico header".into());
    }
    let dir_end = 6 + count * 16;
    if ico.len() < dir_end {
        return Err("ico directory truncated".into());
    }

    let mut out = Vec::with_capacity(ico.len() + 256);
    // Win32 .res 固定 32 字节空资源头
    append_res_record(&mut out, 0, 0, 0, LANG_NEUTRAL, &[]);

    let mut group_data = Vec::with_capacity(6 + count * 14);
    group_data.extend_from_slice(&0u16.to_le_bytes());
    group_data.extend_from_slice(&1u16.to_le_bytes());
    group_data.extend_from_slice(&(count as u16).to_le_bytes());

    for idx in 0..count {
        let entry_start = 6 + idx * 16;
        let entry = &ico[entry_start..entry_start + 16];
        let size = u32::from_le_bytes([entry[8], entry[9], entry[10], entry[11]]) as usize;
        let offset = u32::from_le_bytes([entry[12], entry[13], entry[14], entry[15]]) as usize;
        let end = offset
            .checked_add(size)
            .ok_or_else(|| "ico image offset overflow".to_string())?;
        if end > ico.len() {
            return Err("ico image data out of bounds".into());
        }

        let icon_id = u16::try_from(idx + 1).map_err(|_| "too many icon frames".to_string())?;
        append_res_record(&mut out, RT_ICON, icon_id, 0x1010, LANG_NEUTRAL, &ico[offset..end]);

        // GRPICONDIRENTRY = ICONDIRENTRY 前 12 字节 + 2 字节资源 ID
        group_data.extend_from_slice(&entry[..12]);
        group_data.extend_from_slice(&icon_id.to_le_bytes());
    }

    append_res_record(&mut out, RT_GROUP_ICON, 1, 0x1030, LANG_NEUTRAL, &group_data);
    Ok(out)
}

fn append_res_record(
    out: &mut Vec<u8>,
    type_id: u16,
    name_id: u16,
    memory_flags: u16,
    lang_id: u16,
    data: &[u8],
) {
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out.extend_from_slice(&32u32.to_le_bytes()); // HeaderSize
    out.extend_from_slice(&0xFFFFu16.to_le_bytes());
    out.extend_from_slice(&type_id.to_le_bytes());
    out.extend_from_slice(&0xFFFFu16.to_le_bytes());
    out.extend_from_slice(&name_id.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // DataVersion
    out.extend_from_slice(&memory_flags.to_le_bytes());
    out.extend_from_slice(&lang_id.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // Version
    out.extend_from_slice(&0u32.to_le_bytes()); // Characteristics
    out.extend_from_slice(data);
    while out.len() % 4 != 0 {
        out.push(0);
    }
}

fn read_version(root: &Path) -> Option<(String, String, String)> {
    let text = fs::read_to_string(root.join("runtime/version.json")).ok()?;
    Some((
        json_string(&text, "version")?,
        json_string(&text, "channel").unwrap_or_else(|| "dev".into()),
        json_string(&text, "commit").unwrap_or_else(|| "unknown".into()),
    ))
}

fn json_string(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let start = json.find(&needle)?;
    let after = &json[start + needle.len()..];
    let colon = after.find(':')?;
    let rest = after[colon + 1..].trim_start();
    if !rest.starts_with('"') {
        return None;
    }
    let inner = &rest[1..];
    let mut out = String::new();
    let mut chars = inner.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => return Some(out),
            '\\' => {
                let escaped = chars.next()?;
                match escaped {
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    '/' => out.push('/'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    other => {
                        out.push('\\');
                        out.push(other);
                    }
                }
            }
            other => out.push(other),
        }
    }
    None
}

fn emit_rerun_for_dir(dir: &Path) {
    println!("cargo:rerun-if-changed={}", dir.display());
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        // version.js / version.json 由 build.rs 每次运行时写回，不放进 rerun 避免每次无改动也重编
        if name_str == "version.js" || name_str == "version.json" {
            continue;
        }
        if path.is_dir() {
            emit_rerun_for_dir(&path);
        } else {
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }
}
