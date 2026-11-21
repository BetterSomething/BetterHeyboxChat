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
