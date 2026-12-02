#[cfg(any(target_os = "macos", test))]
use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LaunchAtLoginStatus {
    pub enabled: bool,
    pub requires_approval: bool,
    pub supported: bool,
}

#[cfg(target_os = "macos")]
const LAUNCH_AGENT_LABEL: &str = "cn.fengshi.codex-quota-widget";

#[cfg(any(target_os = "macos", test))]
fn detect_app_bundle_path(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let app_dir = contents_dir.parent()?;
    if app_dir.extension()?.to_str()? != "app" {
        return None;
    }
    Some(app_dir.to_path_buf())
}

#[cfg(any(target_os = "macos", test))]
fn escape_xml(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

#[cfg(any(target_os = "macos", test))]
fn build_launch_agent_plist(bundle_path: &Path) -> String {
    let label = if cfg!(test) {
        "cn.fengshi.codex-quota-widget"
    } else {
        #[cfg(target_os = "macos")]
        {
            LAUNCH_AGENT_LABEL
        }
        #[cfg(not(target_os = "macos"))]
        {
            "cn.fengshi.codex-quota-widget"
        }
    };
    let escaped_bundle = escape_xml(&bundle_path.to_string_lossy());
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{label}</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/bin/open</string>
        <string>-a</string>
        <string>{escaped_bundle}</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
</dict>
</plist>
"#
    )
}

#[cfg(target_os = "macos")]
mod platform {
    use std::{
        fs, io,
        path::{Path, PathBuf},
    };

    use objc2::{
        msg_send,
        rc::Retained,
        runtime::{AnyClass, AnyObject},
    };
    use objc2_foundation::NSError;

    use super::{
        build_launch_agent_plist, detect_app_bundle_path, LaunchAtLoginStatus, LAUNCH_AGENT_LABEL,
    };

    #[link(name = "ServiceManagement", kind = "framework")]
    extern "C" {}

    const SM_APP_SERVICE_ENABLED: isize = 1;
    const SM_APP_SERVICE_REQUIRES_APPROVAL: isize = 2;

    fn fallback_plist_path() -> Option<PathBuf> {
        let home = std::env::var_os("HOME")?;
        Some(
            PathBuf::from(home)
                .join("Library")
                .join("LaunchAgents")
                .join(format!("{LAUNCH_AGENT_LABEL}.plist")),
        )
    }

    fn remove_fallback_plist() -> Result<(), String> {
        let Some(path) = fallback_plist_path() else {
            return Ok(());
        };
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("移除 LaunchAgent 失败：{err}")),
        }
    }

    fn write_fallback_plist(bundle_path: &Path) -> Result<(), String> {
        let path = fallback_plist_path().ok_or("无法定位用户 LaunchAgents 目录")?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|err| format!("创建 LaunchAgents 目录失败：{err}"))?;
        }
        fs::write(&path, build_launch_agent_plist(bundle_path))
            .map_err(|err| format!("写入 LaunchAgent 配置失败：{err}"))
    }

    fn sm_main_app() -> Option<Retained<AnyObject>> {
        let cls = AnyClass::get(c"SMAppService")?;
        // Safety: +[SMAppService mainAppService] is a class factory returning a retained/autoreleased SMAppService on macOS 13+.
        unsafe { msg_send![cls, mainAppService] }
    }

    fn sm_status(service: &AnyObject) -> isize {
        // Safety: `service` is an SMAppService instance responding to `-status`.
        unsafe { msg_send![service, status] }
    }

    fn register_sm(service: &AnyObject) -> Result<(), Retained<NSError>> {
        // Safety: `service` is an SMAppService instance responding to `-[SMAppService registerAndReturnError:]`.
        unsafe { msg_send![service, registerAndReturnError: _] }
    }

    fn unregister_sm(service: &AnyObject) -> Result<(), Retained<NSError>> {
        // Safety: `service` is an SMAppService instance responding to `-[SMAppService unregisterAndReturnError:]`.
        unsafe { msg_send![service, unregisterAndReturnError: _] }
    }

    pub fn get_status() -> LaunchAtLoginStatus {
        if let Some(svc) = sm_main_app() {
            match sm_status(&svc) {
                SM_APP_SERVICE_ENABLED => {
                    return LaunchAtLoginStatus {
                        enabled: true,
                        requires_approval: false,
                        supported: true,
                    };
                }
                SM_APP_SERVICE_REQUIRES_APPROVAL => {
                    return LaunchAtLoginStatus {
                        enabled: true,
                        requires_approval: true,
                        supported: true,
                    };
                }
                _ => {}
            }
        }
        let fallback_enabled = fallback_plist_path().is_some_and(|path| path.exists());
        LaunchAtLoginStatus {
            enabled: fallback_enabled,
            requires_approval: false,
            supported: true,
        }
    }

    pub fn set_enabled(enabled: bool) -> Result<LaunchAtLoginStatus, String> {
        if enabled {
            let exe =
                std::env::current_exe().map_err(|err| format!("无法定位当前应用路径：{err}"))?;
            let bundle = detect_app_bundle_path(&exe)
                .ok_or("开发模式下无法开启开机自启动，请安装并运行打包后的 CodexWidget.app")?;
            if let Some(svc) = sm_main_app() {
                if sm_status(&svc) == SM_APP_SERVICE_ENABLED {
                    let _ = remove_fallback_plist();
                    return Ok(LaunchAtLoginStatus {
                        enabled: true,
                        requires_approval: false,
                        supported: true,
                    });
                }
                match register_sm(&svc) {
                    Ok(()) => {
                        let _ = remove_fallback_plist();
                        let status = sm_status(&svc);
                        return Ok(LaunchAtLoginStatus {
                            enabled: true,
                            requires_approval: status == SM_APP_SERVICE_REQUIRES_APPROVAL,
                            supported: true,
                        });
                    }
                    Err(sm_err) => {
                        let sm_msg = sm_err.localizedDescription().to_string();
                        write_fallback_plist(&bundle).map_err(|fallback_err| {
                            format!("开启开机自启动失败：{sm_msg}（回退写入 LaunchAgent 亦失败：{fallback_err}）")
                        })?;
                        return Ok(LaunchAtLoginStatus {
                            enabled: true,
                            requires_approval: false,
                            supported: true,
                        });
                    }
                }
            }
            write_fallback_plist(&bundle)?;
            Ok(LaunchAtLoginStatus {
                enabled: true,
                requires_approval: false,
                supported: true,
            })
        } else {
            remove_fallback_plist()?;
            if let Some(svc) = sm_main_app() {
                let status = sm_status(&svc);
                if matches!(
                    status,
                    SM_APP_SERVICE_ENABLED | SM_APP_SERVICE_REQUIRES_APPROVAL
                ) {
                    unregister_sm(&svc).map_err(|err| {
                        format!("取消开机自启动失败：{}", err.localizedDescription())
                    })?;
                }
            }
            Ok(LaunchAtLoginStatus {
                enabled: false,
                requires_approval: false,
                supported: true,
            })
        }
    }
}

#[cfg(windows)]
mod platform {
    use windows::{
        core::{w, PCWSTR},
        Win32::{
            Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND},
            System::Registry::{
                RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ,
                RRF_RT_REG_SZ,
            },
        },
    };

    use super::LaunchAtLoginStatus;

    const RUN_SUBKEY: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
    const VALUE_NAME: PCWSTR = w!("CodexWidget");

    pub fn get_status() -> LaunchAtLoginStatus {
        let mut size = 0u32;
        let result = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                RUN_SUBKEY,
                VALUE_NAME,
                RRF_RT_REG_SZ,
                None,
                None,
                Some(&mut size),
            )
        };
        LaunchAtLoginStatus {
            enabled: result.is_ok() && size > 2,
            requires_approval: false,
            supported: true,
        }
    }

    pub fn set_enabled(enabled: bool) -> Result<LaunchAtLoginStatus, String> {
        if enabled {
            let exe =
                std::env::current_exe().map_err(|err| format!("无法定位当前程序路径：{err}"))?;
            let command = format!("\"{}\"", exe.display());
            let utf16: Vec<u16> = command.encode_utf16().chain(std::iter::once(0)).collect();
            let byte_len = u32::try_from(utf16.len() * std::mem::size_of::<u16>())
                .map_err(|_| "开机自启动路径过长".to_string())?;
            let result = unsafe {
                RegSetKeyValueW(
                    HKEY_CURRENT_USER,
                    RUN_SUBKEY,
                    VALUE_NAME,
                    REG_SZ.0,
                    Some(utf16.as_ptr().cast()),
                    byte_len,
                )
            };
            if result.is_err() {
                return Err(format!("写入开机自启动注册表失败：{result:?}"));
            }
            Ok(LaunchAtLoginStatus {
                enabled: true,
                requires_approval: false,
                supported: true,
            })
        } else {
            let result = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, RUN_SUBKEY, VALUE_NAME) };
            if result.is_err() && result != ERROR_FILE_NOT_FOUND && result != ERROR_PATH_NOT_FOUND {
                return Err(format!("删除开机自启动注册表项失败：{result:?}"));
            }
            Ok(LaunchAtLoginStatus {
                enabled: false,
                requires_approval: false,
                supported: true,
            })
        }
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod platform {
    use super::LaunchAtLoginStatus;

    pub fn get_status() -> LaunchAtLoginStatus {
        LaunchAtLoginStatus {
            enabled: false,
            requires_approval: false,
            supported: false,
        }
    }

    pub fn set_enabled(_enabled: bool) -> Result<LaunchAtLoginStatus, String> {
        Err("当前系统暂不支持开机自启动".into())
    }
}

pub fn get_status() -> LaunchAtLoginStatus {
    platform::get_status()
}

pub fn set_enabled(enabled: bool) -> Result<LaunchAtLoginStatus, String> {
    platform::set_enabled(enabled)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 仅在应用包结构内识别捆绑路径() {
        let bundled = Path::new("/Applications/CodexWidget.app/Contents/MacOS/CodexWidget");
        assert_eq!(
            detect_app_bundle_path(bundled),
            Some(PathBuf::from("/Applications/CodexWidget.app"))
        );

        let dev_bin = Path::new("/Users/dev/project/target/debug/CodexWidget");
        assert_eq!(detect_app_bundle_path(dev_bin), None);
    }

    #[test]
    fn 生成自启动清单时正确转义特殊字符() {
        let plist = build_launch_agent_plist(Path::new(
            "/Applications/Codex & <Test> \"Widget\" 'App'.app",
        ));
        assert!(plist.contains("<string>/usr/bin/open</string>"));
        assert!(plist.contains("<string>-a</string>"));
        assert!(plist.contains(
            "<string>/Applications/Codex &amp; &lt;Test&gt; &quot;Widget&quot; &apos;App&apos;.app</string>"
        ));
        assert!(plist.contains("<key>RunAtLoad</key>\n    <true/>"));
    }
}
