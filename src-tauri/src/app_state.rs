use tokio::sync::Mutex;

#[cfg(windows)]
use crate::logging::AppLogger;
use crate::quota::{antigravity::AntigravityAccounts, QuotaService};

pub struct AppState {
    pub(crate) quota_service: Mutex<QuotaService>,
    pub(crate) antigravity_accounts: Mutex<AntigravityAccounts>,
    #[cfg(windows)]
    pub(crate) logger: AppLogger,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            quota_service: Mutex::new(QuotaService::new()),
            antigravity_accounts: Mutex::new(AntigravityAccounts::default()),
            #[cfg(windows)]
            logger: AppLogger,
        }
    }
}
