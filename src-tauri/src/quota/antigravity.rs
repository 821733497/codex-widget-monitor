use std::{collections::HashMap, fs, path::Path, time::Duration};

use anyhow::{anyhow, bail, Context, Result};
use chrono::{DateTime, Utc};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::types::{QuotaSnapshot, QuotaWindow};

const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const USER_INFO_URL: &str = "https://www.googleapis.com/oauth2/v2/userinfo";
const CLOUD_CODE_DAILY: &str = "https://daily-cloudcode-pa.googleapis.com";
const CLOUD_CODE_PROD: &str = "https://cloudcode-pa.googleapis.com";
const CLOUD_CODE_IDE_VERSION: &str = "2.25.0";
const CLOUD_CODE_CLIENT_BUILD: &str = "1003475615";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountInfo {
    pub id: String,
    pub note: String,
    pub email: String,
}

#[derive(Serialize, Deserialize)]
struct StoredAccount {
    #[serde(flatten)]
    info: AccountInfo,
    refresh_token: String,
}

impl StoredAccount {
    fn replace_token(&mut self, email: &str, refresh_token: String) -> Result<()> {
        if !self.info.email.eq_ignore_ascii_case(email) {
            bail!("新 refresh_token 属于另一个 Google 账号，请单独添加该账号");
        }
        self.refresh_token = refresh_token;
        Ok(())
    }
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: i64,
    refresh_token: Option<String>,
}

#[derive(Default)]
pub(crate) struct AntigravityAccounts {
    access_tokens: HashMap<String, (String, i64)>,
}

impl AntigravityAccounts {
    pub(crate) fn list(path: &Path) -> Result<Vec<AccountInfo>> {
        Ok(read_accounts(path)?
            .into_iter()
            .map(|item| item.info)
            .collect())
    }

    pub(crate) async fn add(
        &mut self,
        path: &Path,
        client: &Client,
        id: String,
        note: &str,
        refresh_token: &str,
    ) -> Result<AccountInfo> {
        let refresh_token = refresh_token.trim();
        if refresh_token.is_empty() {
            bail!("请填写 refresh_token");
        }
        let note = validate_note(note)?;

        let mut accounts = read_accounts(path)?;
        let (token, email) = verify_account(client, refresh_token).await?;
        let existing = accounts
            .iter()
            .position(|item| item.info.email.eq_ignore_ascii_case(&email));
        let info = AccountInfo {
            id: existing.map_or(id, |index| accounts[index].info.id.clone()),
            note: note.into(),
            email,
        };
        let stored = StoredAccount {
            info: info.clone(),
            refresh_token: token
                .refresh_token
                .clone()
                .unwrap_or_else(|| refresh_token.into()),
        };
        if let Some(index) = existing {
            accounts[index] = stored;
        } else {
            if accounts.iter().any(|item| item.info.id == info.id) {
                bail!("账号标识已存在，请重新添加");
            }
            accounts.push(stored);
        }
        write_accounts(path, &accounts)?;
        self.cache_token(&info.id, token);
        Ok(info)
    }

    pub(crate) async fn update(
        &mut self,
        path: &Path,
        id: &str,
        note: &str,
        refresh_token: Option<&str>,
        proxy: Option<&str>,
    ) -> Result<AccountInfo> {
        let note = validate_note(note)?;
        let mut accounts = read_accounts(path)?;
        let account = accounts
            .iter_mut()
            .find(|item| item.info.id == id)
            .ok_or_else(|| anyhow!("Antigravity 账号不存在"))?;
        let mut replacement = None;
        if let Some(refresh_token) = refresh_token.map(str::trim).filter(|text| !text.is_empty()) {
            let (token, email) = verify_account(&client(proxy)?, refresh_token).await?;
            account.replace_token(
                &email,
                token
                    .refresh_token
                    .clone()
                    .unwrap_or_else(|| refresh_token.into()),
            )?;
            replacement = Some(token);
        }
        account.info.note = note.into();
        let info = account.info.clone();
        write_accounts(path, &accounts)?;
        if let Some(token) = replacement {
            self.cache_token(id, token);
        }
        Ok(info)
    }

    pub(crate) fn remove(&mut self, path: &Path, id: &str) -> Result<()> {
        let mut accounts = read_accounts(path)?;
        accounts.retain(|item| item.info.id != id);
        write_accounts(path, &accounts)?;
        self.access_tokens.remove(id);
        Ok(())
    }

    pub(crate) async fn access_token(
        &mut self,
        path: &Path,
        client: &Client,
        id: &str,
    ) -> Result<String> {
        if let Some((token, expires_at)) = self.access_tokens.get(id) {
            if *expires_at > Utc::now().timestamp() + 60 {
                return Ok(token.clone());
            }
        }
        let mut accounts = read_accounts(path)?;
        let account = accounts
            .iter_mut()
            .find(|item| item.info.id == id)
            .ok_or_else(|| anyhow!("Antigravity 账号不存在"))?;
        let response = exchange_token(client, &account.refresh_token).await?;
        if let Some(rotated) = &response.refresh_token {
            if *rotated != account.refresh_token {
                account.refresh_token.clone_from(rotated);
                write_accounts(path, &accounts)?;
            }
        }
        let token = response.access_token.clone();
        self.cache_token(id, response);
        Ok(token)
    }

    fn cache_token(&mut self, id: &str, token: TokenResponse) {
        let expires_at = Utc::now().timestamp().saturating_add(token.expires_in);
        self.access_tokens
            .insert(id.into(), (token.access_token, expires_at));
    }
}

fn validate_note(note: &str) -> Result<&str> {
    let note = note.trim();
    if note.is_empty() {
        bail!("请填写备注");
    }
    if note.chars().count() > 80 {
        bail!("备注最多 80 个字");
    }
    Ok(note)
}

async fn verify_account(client: &Client, refresh_token: &str) -> Result<(TokenResponse, String)> {
    let token = exchange_token(client, refresh_token).await?;
    let profile = read_google_json(
        client.get(USER_INFO_URL).bearer_auth(&token.access_token),
        "读取账号信息",
    )
    .await?;
    let email = profile["email"]
        .as_str()
        .map(str::trim)
        .filter(|email| !email.is_empty())
        .ok_or_else(|| {
            anyhow!(
                "Google 未返回账号邮箱，请使用从 Cockpit Tools 导出的 Antigravity refresh_token"
            )
        })?;
    Ok((token, email.into()))
}

fn read_accounts(path: &Path) -> Result<Vec<StoredAccount>> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).context("Antigravity 账号文件格式无效"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error).context("读取 Antigravity 账号失败"),
    }
}

fn write_accounts(path: &Path, accounts: &[StoredAccount]) -> Result<()> {
    let dir = path.parent().context("Antigravity 账号目录不存在")?;
    fs::create_dir_all(dir).context("创建 Antigravity 账号目录失败")?;
    let mut file = tempfile::NamedTempFile::new_in(dir).context("创建 Antigravity 账号文件失败")?;
    serde_json::to_writer(file.as_file_mut(), accounts).context("写入 Antigravity 账号失败")?;
    file.as_file()
        .sync_all()
        .context("同步 Antigravity 账号文件失败")?;
    file.persist(path)
        .map_err(|_| anyhow!("保存 Antigravity 账号失败"))?;
    Ok(())
}

pub(crate) fn client(proxy: Option<&str>) -> Result<Client> {
    let mut builder = Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none());
    if let Some(proxy) = proxy {
        builder =
            builder.proxy(reqwest::Proxy::all(proxy).map_err(|_| anyhow!("HTTP 代理配置无效"))?);
    }
    builder.build().context("创建 Antigravity HTTP 客户端失败")
}

async fn exchange_token(client: &Client, refresh_token: &str) -> Result<TokenResponse> {
    let client_id = option_env!("COCKPIT_ANTIGRAVITY_CLIENT_ID").filter(|value| !value.is_empty());
    let client_secret =
        option_env!("COCKPIT_ANTIGRAVITY_CLIENT_SECRET").filter(|value| !value.is_empty());
    let (Some(client_id), Some(client_secret)) = (client_id, client_secret) else {
        bail!("当前构建缺少 Cockpit Antigravity OAuth 客户端配置");
    };
    let response = client
        .post(TOKEN_URL)
        .form(&[
            ("client_id", client_id),
            ("client_secret", client_secret),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ])
        .send()
        .await
        .map_err(|_| anyhow!("连接 Google OAuth 失败，请检查网络或代理"))?;

    if !response.status().is_success() {
        let status = response.status();
        let error = response.json::<Value>().await.unwrap_or_default();
        match error["error"].as_str() {
            Some("invalid_grant") => {
                bail!("refresh_token 无效或已失效，请从 Cockpit Tools 重新导出")
            }
            Some("invalid_client") | Some("unauthorized_client") => {
                bail!("Google 拒绝了当前 OAuth 客户端配置")
            }
            _ => bail!("Google OAuth 换取凭据失败（HTTP {status}）"),
        }
    }
    let mut token = response
        .json::<TokenResponse>()
        .await
        .map_err(|_| anyhow!("Google OAuth 响应格式无效"))?;
    if token.access_token.is_empty() || token.expires_in <= 0 {
        bail!("Google OAuth 未返回有效的 access_token");
    }
    token.refresh_token = token.refresh_token.filter(|value| !value.trim().is_empty());
    Ok(token)
}

async fn read_google_json(request: reqwest::RequestBuilder, operation: &str) -> Result<Value> {
    let response = request
        .send()
        .await
        .map_err(|_| anyhow!("{operation}失败，请检查网络或代理"))?;
    let status = response.status();
    match status {
        StatusCode::UNAUTHORIZED => bail!("{operation}失败，Google 拒绝了账号凭据（HTTP 401）"),
        StatusCode::FORBIDDEN => {
            bail!("{operation}失败，请检查账号的 Antigravity 访问权限（HTTP 403）")
        }
        _ if !status.is_success() => bail!("{operation}失败（HTTP {status}）"),
        _ => response
            .json()
            .await
            .map_err(|_| anyhow!("{operation}的响应格式无效")),
    }
}

pub(crate) async fn fetch_quota(client: &Client, access_token: &str) -> Result<QuotaSnapshot> {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        other => other,
    };
    let platform = format!("{os}_{arch}").to_ascii_uppercase();
    let project_request = json!({
        "mode": "FULL_ELIGIBILITY_CHECK",
        "metadata": {
            "ideName": "antigravity",
            "ideType": "ANTIGRAVITY",
            "ideVersion": CLOUD_CODE_IDE_VERSION,
            "pluginType": "GEMINI",
            "platform": platform,
            "updateChannel": "stable",
        },
    });
    let project_info = read_google_json(
        client
            .post(format!("{CLOUD_CODE_DAILY}/v1internal:loadCodeAssist"))
            .bearer_auth(access_token)
            .header(
                reqwest::header::USER_AGENT,
                format!("antigravity/{CLOUD_CODE_IDE_VERSION} {os}/{arch} google-api-nodejs-client/10.3.0"),
            )
            .header("x-goog-api-client", "gl-node/22.21.1")
            .json(&project_request),
        "读取 Antigravity 项目信息",
    )
    .await;
    let (host, project) = quota_summary_route(project_info.as_ref().ok());
    let payload = project.map_or_else(|| json!({}), |id| json!({"project": id}));
    let user_agent = format!(
        "antigravity/{CLOUD_CODE_IDE_VERSION} (aidev_client; os_type={os}; arch={arch}; cl={CLOUD_CODE_CLIENT_BUILD})"
    );
    let summary = read_google_json(
        client
            .post(format!("{host}/v1internal:retrieveUserQuotaSummary"))
            .bearer_auth(access_token)
            .header(reqwest::header::USER_AGENT, user_agent)
            .json(&payload),
        "读取 Gemini 额度",
    )
    .await
    .map_err(|error| match project_info {
        Ok(_) => error,
        Err(project_error) => anyhow!("{error}（{project_error}）"),
    })?;
    parse_quota(&summary).context("Google 未返回此账号的 Gemini 池额度")
}

fn quota_summary_route(metadata: Option<&Value>) -> (&'static str, Option<&str>) {
    let project = metadata.and_then(|data| data.get("cloudaicompanionProject"));
    let project = project
        .and_then(|value| value.as_str().or_else(|| value["id"].as_str()))
        .map(str::trim)
        .filter(|id| !id.is_empty() && *id != "aicode-consumers");
    let uses_gcp = metadata.and_then(|data| {
        data["currentTier"]["usesGcpTos"].as_bool().or_else(|| {
            let default_tier = data["allowedTiers"]
                .as_array()?
                .iter()
                .find(|tier| tier["isDefault"].as_bool() == Some(true))?;
            default_tier["usesGcpTos"].as_bool()
        })
    });
    let host = if project.is_some() && uses_gcp == Some(true) {
        CLOUD_CODE_PROD
    } else {
        CLOUD_CODE_DAILY
    };
    (host, project)
}

fn parse_quota(summary: &Value) -> Option<QuotaSnapshot> {
    let mut primary = None;
    let mut secondary = None;
    for group in summary["groups"].as_array().into_iter().flatten() {
        for bucket in group["buckets"].as_array().into_iter().flatten() {
            let (slot, minutes) = match bucket["bucketId"].as_str() {
                Some("gemini-5h" | "gemini:5h") => (&mut primary, 300),
                Some("gemini-weekly" | "gemini:weekly") => (&mut secondary, 10080),
                _ => continue,
            };
            let Some(fraction) = bucket["remainingFraction"].as_f64() else {
                continue;
            };
            let remaining_percent = (fraction.clamp(0.0, 1.0) * 100.0) as u8;
            let resets_at = bucket["resetTime"]
                .as_str()
                .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
                .map(|time| time.to_rfc3339());
            *slot = Some(QuotaWindow {
                used_percent: 100 - remaining_percent,
                remaining_percent,
                window_duration_mins: Some(minutes),
                resets_at,
            });
        }
    }
    let tightest = primary
        .iter()
        .chain(secondary.iter())
        .min_by_key(|window| window.remaining_percent)?;
    Some(QuotaSnapshot {
        limit_id: "antigravity-gemini".into(),
        limit_name: "Gemini".into(),
        plan_type: String::new(),
        reached_type: None,
        credits: None,
        remaining_percent: Some(tightest.remaining_percent),
        used_percent: Some(tightest.used_percent),
        resets_at: tightest.resets_at.clone(),
        primary,
        secondary,
        fetched_at: Utc::now().to_rfc3339(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 个人账号和显式_gcp_账号使用不同查询环境() {
        let consumer = json!({
            "cloudaicompanionProject": "aicode-consumers",
            "currentTier": { "usesGcpTos": true }
        });
        let enterprise = json!({
            "cloudaicompanionProject": { "id": "team-project" },
            "allowedTiers": [{ "isDefault": true, "usesGcpTos": true }]
        });
        assert_eq!(
            quota_summary_route(Some(&consumer)),
            (CLOUD_CODE_DAILY, None)
        );
        assert_eq!(
            quota_summary_route(Some(&enterprise)),
            (CLOUD_CODE_PROD, Some("team-project"))
        );
    }

    #[test]
    fn 只解析_shared_gemini_池且保留零额度() {
        let summary = json!({"groups": [{"buckets": [
            {"bucketId": "3p-5h", "remainingFraction": 1.0},
            {"bucketId": "gemini-carbon-wtu-weekly", "remainingFraction": 1.0},
            {"bucketId": "gemini:5h", "remainingFraction": 0.839, "resetTime": "2026-12-01T12:00:00Z"},
            {"bucketId": "gemini-weekly", "remainingFraction": 0.0}
        ]}]});
        let quota = parse_quota(&summary).unwrap();
        let primary = quota.primary.unwrap();
        assert_eq!(primary.remaining_percent, 83);
        assert_eq!(
            primary.resets_at.as_deref(),
            Some("2026-12-01T12:00:00+00:00")
        );
        assert_eq!(quota.secondary.unwrap().remaining_percent, 0);
        assert_eq!(quota.remaining_percent, Some(0));
    }

    #[test]
    fn 只有_claude_窗口时不生成_gemini_额度() {
        assert!(parse_quota(&json!({"groups": [{"buckets": [
            {"bucketId": "3p-5h", "remainingFraction": 1.0},
            {"bucketId": "3p-weekly", "remainingFraction": 0.7},
        ]}]}))
        .is_none());
    }

    #[test]
    fn 替换令牌时校验账号归属() {
        let mut account = StoredAccount {
            info: AccountInfo {
                id: "one".into(),
                note: "测试".into(),
                email: "test@example.com".into(),
            },
            refresh_token: "old-stub".into(),
        };
        assert!(account
            .replace_token("another@example.com", "wrong-stub".into())
            .is_err());
        assert_eq!(account.refresh_token, "old-stub");
        account
            .replace_token("Test@example.com", "new-stub".into())
            .unwrap();
        assert_eq!(account.refresh_token, "new-stub");
    }

    #[tokio::test]
    async fn 只改备注时保留账号标识和凭据() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("accounts.json");
        write_accounts(
            &path,
            &[StoredAccount {
                info: AccountInfo {
                    id: "one".into(),
                    note: "旧备注".into(),
                    email: "test@example.com".into(),
                },
                refresh_token: "old-stub".into(),
            }],
        )
        .unwrap();
        let mut service = AntigravityAccounts::default();
        let updated = service
            .update(&path, "one", "  新备注  ", Some("  "), Some("://"))
            .await
            .unwrap();
        assert_eq!(updated.id, "one");
        assert_eq!(updated.email, "test@example.com");
        assert_eq!(updated.note, "新备注");
        let saved = read_accounts(&path).unwrap().remove(0);
        assert_eq!(saved.info.note, "新备注");
        assert_eq!(saved.refresh_token, "old-stub");
        assert!(service
            .update(&path, "absent", "备注", None, None)
            .await
            .is_err());
        assert_eq!(read_accounts(&path).unwrap().len(), 1);
    }

    #[test]
    fn 账号列表只序列化展示字段() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("antigravity-accounts.json");
        let info = AccountInfo {
            id: "one".into(),
            note: "测试".into(),
            email: "test@example.com".into(),
        };
        write_accounts(
            &path,
            &[StoredAccount {
                info,
                refresh_token: "stub-token".into(),
            }],
        )
        .unwrap();
        let visible = serde_json::to_value(AntigravityAccounts::list(&path).unwrap()).unwrap();
        assert_eq!(
            visible,
            json!([{"id": "one", "note": "测试", "email": "test@example.com"}])
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        AntigravityAccounts::default().remove(&path, "one").unwrap();
        assert!(AntigravityAccounts::list(&path).unwrap().is_empty());
    }
}
