pub const ELEVATED_FLAG: &str = "--bhchat-elevated";

pub fn is_admin() -> bool {
    is_elevated::is_elevated()
}

pub fn should_auto_elevate(is_admin: bool, already_attempted: bool) -> bool {
    !is_admin && !already_attempted
}

pub fn already_attempted_elevate() -> bool {
    std::env::args().any(|arg| arg == ELEVATED_FLAG)
}

/// 按 Windows `CommandLineToArgvW` 规则转义单个命令行参数：
/// - 空串或包含空白字符 / `"` 时需用双引号包裹；
/// - 双引号内部遇到 `"` 时，将其前方紧邻的连续 `\` 翻倍后再输出 `\"`；
/// - 收尾闭合 `"` 之前，末尾连续的 `\` 也必须翻倍，避免把闭合引号转义掉。
pub(crate) fn quote_win_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| c.is_whitespace() || c == '"') {
        return arg.to_string();
    }

    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;

    for ch in arg.chars() {
        match ch {
            '\\' => {
                backslashes += 1;
            }
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
            }
            _ => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(ch);
            }
        }
    }

    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

pub fn relaunch_params<I, S>(args: I) -> String
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut iter = args.into_iter();
    let _exe = iter.next();
    let mut parts: Vec<String> = iter
        .filter(|arg| arg.as_ref() != ELEVATED_FLAG)
        .map(|arg| quote_win_arg(arg.as_ref()))
        .collect();
    parts.push(ELEVATED_FLAG.to_string());
    parts.join(" ")
}

/// 弹出 UAC，用管理员身份再开一份安装器。
/// 成功时返回 true（调用方应退出当前进程）；用户取消或失败返回 false。
#[cfg(windows)]
pub fn request_admin_relaunch() -> bool {
    use crate::path_util::normalize_path;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    const SW_SHOWNORMAL: i32 = 1;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    fn wide(value: &str) -> Vec<u16> {
        OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let exe = match std::env::current_exe() {
        Ok(p) => normalize_path(&p),
        Err(_) => return false,
    };
    let Some(dir) = exe.parent() else {
        return false;
    };

    let params = relaunch_params(std::env::args());
    let exe_w = wide(&exe.to_string_lossy());
    let dir_w = wide(&dir.to_string_lossy());
    let verb_w = wide("runas");
    let params_w = wide(&params);

    // ShellExecuteW("runas") 会阻塞到 UAC 结束；取消时返回值 ≤ 32。
    let code = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            verb_w.as_ptr(),
            exe_w.as_ptr(),
            params_w.as_ptr(),
            dir_w.as_ptr(),
            SW_SHOWNORMAL,
        )
    };

    code > 32
}

#[cfg(not(windows))]
pub fn request_admin_relaunch() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::{quote_win_arg, relaunch_params, should_auto_elevate, ELEVATED_FLAG};

    #[test]
    fn plain_arg_stays_unquoted() {
        assert_eq!(quote_win_arg("--reinstall"), "--reinstall");
        assert_eq!(quote_win_arg(r"D:\HeyboxChat\"), r"D:\HeyboxChat\");
    }

    #[test]
    fn empty_arg_is_quoted() {
        assert_eq!(quote_win_arg(""), r#""""#);
    }

    #[test]
    fn spaces_and_trailing_backslashes_are_doubled() {
        assert_eq!(
            quote_win_arg(r"D:\Program Files\Qingfeng\HeyboxChat\"),
            r#""D:\Program Files\Qingfeng\HeyboxChat\\""#
        );
        assert_eq!(
            quote_win_arg(r"D:\My Dir\\"),
            r#""D:\My Dir\\\\""#
        );
    }

    #[test]
    fn internal_quotes_and_preceding_backslashes_follow_argv_rules() {
        assert_eq!(quote_win_arg(r#"a"b"#), r#""a\"b""#);
        assert_eq!(quote_win_arg(r#"a\"b"#), r#""a\\\"b""#);
        assert_eq!(quote_win_arg(r#"a\\"b"#), r#""a\\\\\"b""#);
        assert_eq!(
            quote_win_arg(r#"--path=D:\Program Files\"Heybox"\"#),
            r#""--path=D:\Program Files\\\"Heybox\"\\""#
        );
    }

    #[test]
    fn relaunch_params_dedupes_elevated_flag_and_quotes_paths() {
        let params = relaunch_params([
            "bhchat-installer.exe",
            "--reinstall",
            "--yes",
            ELEVATED_FLAG,
            "--path",
            r"D:\Program Files\Qingfeng\HeyboxChat\",
        ]);
        assert_eq!(
            params,
            r#"--reinstall --yes --path "D:\Program Files\Qingfeng\HeyboxChat\\" --bhchat-elevated"#
        );
        assert!(should_auto_elevate(false, false));
        assert!(!should_auto_elevate(true, false));
        assert!(!should_auto_elevate(false, true));
    }

    #[cfg(windows)]
    #[test]
    fn windows_command_line_to_argv_roundtrips_edge_cases() {
        use std::ffi::OsStr;
        use std::os::windows::ffi::{OsStrExt, OsStringExt};

        #[link(name = "shell32")]
        extern "system" {
            fn CommandLineToArgvW(lp_cmd_line: *const u16, p_num_args: *mut i32) -> *mut *mut u16;
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn LocalFree(h_mem: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
        }

        let input = [
            "bhchat-installer.exe",
            "--reinstall",
            "--yes",
            "",
            r"D:\Program Files\Qingfeng\HeyboxChat\",
            r#"--path=D:\My "Quoted"\Dir\\"#,
            r#"a\"b\\"#,
        ];
        let params = relaunch_params(input);
        let full_cmd = format!("\"bhchat-installer.exe\" {params}");
        let wide: Vec<u16> = OsStr::new(&full_cmd)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let mut argc: i32 = 0;
        let argv = unsafe { CommandLineToArgvW(wide.as_ptr(), &mut argc) };
        assert!(!argv.is_null());

        let parsed: Vec<String> = (0..argc as usize)
            .map(|idx| unsafe {
                let ptr = *argv.add(idx);
                let mut len = 0usize;
                while *ptr.add(len) != 0 {
                    len += 1;
                }
                let slice = std::slice::from_raw_parts(ptr, len);
                std::ffi::OsString::from_wide(slice)
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        unsafe {
            LocalFree(argv as *mut std::ffi::c_void);
        }

        let mut expected: Vec<String> = input.iter().map(|s| (*s).to_string()).collect();
        expected.push(ELEVATED_FLAG.to_string());
        assert_eq!(parsed, expected);
    }
}
