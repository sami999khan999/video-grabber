//! Video Grabber's engine: the same HTTP API as the Docker server, run natively. yt-dlp, ffmpeg
//! and deno run as separate programs; files go straight into the user's download folders.

pub mod api;
pub mod config;
pub mod cookies;
pub mod direct;
pub mod extension;
pub mod files;
pub mod info;
pub mod jobs;
pub mod limits;
pub mod politeness;
pub mod proxy;
pub mod schedule;
mod organize;
mod thumbs;
pub mod settings;
pub mod tools;
pub mod util;
pub mod web;
pub mod ytdlp;

use std::sync::Arc;

pub use api::Hooks;

/// A running engine
pub struct Engine {
    pub manager: Arc<jobs::Manager>,
    pub settings: Arc<settings::Store>,
    pub port: u16,
}

pub struct Options {
    /// Download missing tools in the background at start (the headless server does; the app
    /// shows a first-run screen instead)
    pub install_tools: bool,
    pub hooks: Option<Arc<dyn Hooks>>,
}

/// Is an engine already answering on this port?
pub async fn already_running(port: u16) -> bool {
    let Ok(client) = reqwest::Client::builder().timeout(std::time::Duration::from_secs(2)).build() else { return false };
    match client.get(format!("http://127.0.0.1:{port}/api/status/")).send().await {
        Ok(r) => r.json::<serde_json::Value>().await.is_ok_and(|v| v.get("max_parallel").is_some()),
        Err(_) => false,
    }
}

/// Start everything: tools, proxy, job manager, scheduler, HTTP server.
pub async fn start(options: Options) -> anyhow::Result<Engine> {
    let cfg = config::get();
    std::fs::create_dir_all(&cfg.data_dir)?;
    cookies::clean_temp();
    tools::init();
    if options.install_tools && !tools::ready() {
        tokio::spawn(async {
            if let Err(e) = tools::install(false).await {
                tracing::warn!("Couldn't install the tools: {e}");
            }
        });
    }
    tools::spawn_daily_update();

    let settings = Arc::new(settings::Store::load(cfg.data_dir.join("settings.json")));
    let proxy = proxy::Shared::new();
    proxy.set_limit(settings.speed_limit());
    proxy::start(proxy.clone()).await?;

    let manager = jobs::Manager::new(proxy.clone(), settings.clone());
    manager.start();
    schedule::spawn(manager.clone());

    // A new speed limit applies to running downloads at once
    {
        let (settings, proxy, manager) = (settings.clone(), proxy.clone(), manager.clone());
        let mut rx = settings.subscribe();
        tokio::spawn(async move {
            while rx.changed().await.is_ok() {
                proxy.set_limit(settings.speed_limit());
                manager.dispatch();
            }
        });
    }

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", cfg.port)).await?;
    let port = listener.local_addr()?.port();
    let hooks = options.hooks.unwrap_or_else(|| Arc::new(api::BrowserHooks { port }));
    let app = api::router(api::AppState { manager: manager.clone(), settings: settings.clone(), hooks });
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            tracing::error!("The API server stopped: {e}");
        }
    });
    tracing::info!("Video Grabber engine on http://127.0.0.1:{port}/ (data in {})", cfg.data_dir.display());
    Ok(Engine { manager, settings, port })
}
