use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager, State};

use crate::{
    app_state::AppState,
    quota::{self, antigravity, QuotaSnapshot, Sub2ApiTestResult},
    settings::{ActiveTarget, AppSettings, SettingsService},
};

#[tauri::command]
pub(crate) async fn get_settings(app: AppHandle) -> Result<AppSettings, String> {
    SettingsService::load(&app).map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    let old_path = SettingsService::load(&app)
        .ok()
        .and_then(|value| value.codex_cli_path);
    let saved = SettingsService::save(&app, settings).map_err(|error| error.to_string())?;
    if old_path != saved.codex_cli_path {
        state.quota_service.lock().await.reset_session().await;
    }
    Ok(saved)
}

#[tauri::command]
pub(crate) async fn get_quota(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<QuotaSnapshot, String> {
    let settings = SettingsService::load(&app).map_err(|error| error.to_string())?;
    fetch_quota(&app, &state, &settings, &settings.active_target).await
}

#[tauri::command]
pub(crate) async fn get_quota_for_target(
    app: AppHandle,
    state: State<'_, AppState>,
    target: ActiveTarget,
) -> Result<QuotaSnapshot, String> {
    let settings = SettingsService::load(&app).map_err(|error| error.to_string())?;
    fetch_quota(&app, &state, &settings, &target).await
}

async fn fetch_quota(
    app: &AppHandle,
    state: &AppState,
    settings: &AppSettings,
    target: &ActiveTarget,
) -> Result<QuotaSnapshot, String> {
    if let ActiveTarget::Antigravity { account_id } = target {
        let path = antigravity_path(app)?;
        let client = antigravity::client(settings.update_proxy.as_deref())
            .map_err(|error| error.to_string())?;
        let token = state
            .antigravity_accounts
            .lock()
            .await
            .access_token(&path, &client, account_id)
            .await
            .map_err(|error| error.to_string())?;
        return antigravity::fetch_quota(&client, &token)
            .await
            .map_err(|error| error.to_string());
    }
    if let ActiveTarget::SiteKey { site_id, key_id } = target {
        let site = settings
            .sites
            .iter()
            .find(|item| &item.id == site_id)
            .ok_or("中转站不存在")?;
        let key = site
            .keys
            .iter()
            .find(|item| &item.id == key_id)
            .ok_or("API Key 不存在")?;
        return quota::fetch_sub2api_quota(
            &site.name,
            &key.name,
            &site.base_url,
            &key.key,
            settings.update_proxy.as_deref(),
        )
        .await
        .map_err(|error| error.to_string());
    }
    state
        .quota_service
        .lock()
        .await
        .get_quota(settings.codex_cli_path.as_deref().map(Path::new))
        .await
        .map_err(|error| error.to_string())
}

fn antigravity_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("antigravity-accounts.json"))
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) fn list_antigravity_accounts(
    app: AppHandle,
) -> Result<Vec<antigravity::AccountInfo>, String> {
    antigravity::AntigravityAccounts::list(&antigravity_path(&app)?)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn add_antigravity_account(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    note: String,
    refresh_token: String,
) -> Result<antigravity::AccountInfo, String> {
    let settings = SettingsService::load(&app).map_err(|error| error.to_string())?;
    let client =
        antigravity::client(settings.update_proxy.as_deref()).map_err(|error| error.to_string())?;
    state
        .antigravity_accounts
        .lock()
        .await
        .add(&antigravity_path(&app)?, &client, id, &note, &refresh_token)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn update_antigravity_account(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    note: String,
    refresh_token: Option<String>,
) -> Result<antigravity::AccountInfo, String> {
    let settings = SettingsService::load(&app).map_err(|error| error.to_string())?;
    state
        .antigravity_accounts
        .lock()
        .await
        .update(
            &antigravity_path(&app)?,
            &id,
            &note,
            refresh_token.as_deref(),
            settings.update_proxy.as_deref(),
        )
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn remove_antigravity_account(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    state
        .antigravity_accounts
        .lock()
        .await
        .remove(&antigravity_path(&app)?, &id)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn test_sub2api_connection(
    base_url: String,
    api_key: String,
    proxy: Option<String>,
) -> Result<Sub2ApiTestResult, String> {
    quota::test_sub2api_connection(&base_url, &api_key, proxy.as_deref())
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) fn show_main_window(app: AppHandle) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("设置窗口不存在")?;
    let _ = window.unminimize();
    window.show().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
pub(crate) fn restart_app(app: AppHandle) -> Result<(), String> {
    let binary = tauri::process::current_binary(&app.env())
        .map_err(|error| format!("无法定位当前应用路径：{error}"))?;
    if !binary.parent().is_some_and(Path::exists) {
        return Err(format!("重启目标目录不存在：{}", binary.display()));
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let _ = tokio::time::timeout(std::time::Duration::from_millis(500), async {
            handle
                .state::<AppState>()
                .quota_service
                .lock()
                .await
                .reset_session()
                .await;
        })
        .await;
        handle.request_restart();
    });
    Ok(())
}

#[tauri::command]
pub(crate) fn set_menubar_title(app: AppHandle, title: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        crate::taskbar::set_menubar_title(&app, &title)?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, title);
    Ok(())
}

#[tauri::command]
pub(crate) fn get_launch_at_login() -> Result<crate::autostart::LaunchAtLoginStatus, String> {
    Ok(crate::autostart::get_status())
}

#[tauri::command]
pub(crate) fn set_launch_at_login(
    app: AppHandle,
    enabled: bool,
) -> Result<crate::autostart::LaunchAtLoginStatus, String> {
    let status = crate::autostart::set_enabled(enabled)?;
    let mut settings = SettingsService::load(&app).unwrap_or_default();
    settings.launch_at_login = status.enabled;
    SettingsService::save(&app, settings).map_err(|error| error.to_string())?;
    Ok(status)
}
