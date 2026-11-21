use crate::path_util::normalize_path;
use crate::types::ClientInstall;
use std::path::PathBuf;
use std::thread;
use std::time::{Duration, Instant};

const PROCESS_NAME: &str = "HeyboxChat.exe";
const EXIT_TIMEOUT: Duration = Duration::from_secs(15);
const EXIT_POLL: Duration = Duration::from_millis(200);

pub fn check_heybox_running() -> Result<bool, String> {
    platform::check_process_running(PROCESS_NAME)
}

pub fn is_heybox_running() -> bool {
    check_heybox_running().unwrap_or(false)
}

pub fn stop_heybox() -> Result<(), String> {
    if !check_heybox_running()? {
        return Ok(());
    }
    platform::kill_process(PROCESS_NAME)
}

pub fn wait_for_exit(timeout: Duration) -> Result<(), String> {
    let start = Instant::now();
    while check_heybox_running()? {
        if start.elapsed() >= timeout {
            return Err("等待黑盒语音退出超时，请手动关闭后重试。".into());
        }
        thread::sleep(EXIT_POLL);
    }
    Ok(())
}

pub fn launch_heybox(install: &ClientInstall) -> Result<(), String> {
    let exe = find_client_exe(install)?;
    let work_dir = exe
        .parent()
        .ok_or_else(|| "无法确定黑盒语音工作目录。".to_string())?;

    platform::spawn_detached(&exe, work_dir)
}

pub fn find_client_exe(install: &ClientInstall) -> Result<PathBuf, String> {
    let candidates = [
        normalize_path(&install.version_dir).join("HeyboxChat.exe"),
        normalize_path(&install.install_root).join("HeyboxChat.exe"),
    ];

    for exe in candidates {
        if exe.is_file() {
            return Ok(exe);
        }
    }

    Err("找不到 HeyboxChat.exe，请确认黑盒语音安装完整。".into())
}

pub fn restart_heybox_if_was_running(
    install: &ClientInstall,
    was_running: bool,
) -> Result<(), String> {
    if was_running {
        launch_heybox(install)
    } else {
        Ok(())
    }
}

pub fn stop_if_running() -> Result<bool, String> {
    let was_running = check_heybox_running()?;
    if was_running {
        stop_heybox()?;
        wait_for_exit(EXIT_TIMEOUT)?;
    }
    Ok(was_running)
}

#[cfg(windows)]
mod platform {
    use std::os::windows::process::CommandExt;
    use std::path::Path;
    use std::process::Command;

    // 安装器是 GUI 进程时，tasklist / taskkill 这类控制台程序会各弹一个窗口。
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    pub fn check_process_running(image_name: &str) -> Result<bool, String> {
        let output = Command::new("tasklist")
            .args(["/FI", &format!("IMAGENAME eq {image_name}"), "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("无法执行 tasklist 检测黑盒语音进程状态: {e}"))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let detail = stderr.trim();
            if detail.is_empty() {
                return Err(format!(
                    "执行 tasklist 检测进程状态失败（退出码 {:?}）。",
                    output.status.code()
                ));
            }
            return Err(format!("执行 tasklist 检测进程状态失败: {detail}"));
        }

        Ok(String::from_utf8_lossy(&output.stdout)
            .to_ascii_lowercase()
            .contains(&image_name.to_ascii_lowercase()))
    }

    pub fn kill_process(image_name: &str) -> Result<(), String> {
        // 不要 /T：自更新时安装器是从黑盒语音拉起的子进程，/T 会把安装器自己也杀掉，
        // 此时文件还没写完，更新看起来就是「黑盒语音没了但版本没变」。
        // 黑盒语音的渲染/GPU 等子进程镜像名同样是 HeyboxChat.exe，按镜像名即可全部关闭。
        let status = Command::new("taskkill")
            .args(["/F", "/IM", image_name])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("关闭黑盒语音失败: {e}"))?;

        if status.success() || !check_process_running(image_name)? {
            Ok(())
        } else {
            Err("无法关闭黑盒语音，请手动退出后重试。".into())
        }
    }

    pub fn spawn_detached(exe: &Path, work_dir: &Path) -> Result<(), String> {
        // `start` 会创建与当前控制台/job 无关的独立进程，避免关闭安装器控制台时连带退出黑盒语音。
        let status = Command::new("cmd")
            .args(["/C", "start", "", "/D", &work_dir.to_string_lossy(), &exe.to_string_lossy()])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("启动黑盒语音失败: {e}"))?;

        if status.success() {
            Ok(())
        } else {
            Err("启动黑盒语音失败。".into())
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use std::path::Path;

    pub fn check_process_running(_image_name: &str) -> Result<bool, String> {
        Ok(false)
    }

    pub fn kill_process(_image_name: &str) -> Result<(), String> {
        Ok(())
    }

    pub fn spawn_detached(_exe: &Path, _work_dir: &Path) -> Result<(), String> {
        Err("当前平台暂不支持自动重启黑盒语音。".into())
    }
}
