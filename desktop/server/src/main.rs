//! The engine without a window: for development, CI and the API contract tests.

use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .init();
    let cfg = engine::config::init(engine::config::Config::from_env());
    if engine::already_running(cfg.port).await {
        eprintln!("Video Grabber is already running on port {}.", cfg.port);
        return Ok(());
    }
    let engine = engine::start(engine::Options { install_tools: true, hooks: None }).await?;
    tokio::signal::ctrl_c().await?;
    engine.manager.save_now();
    Ok(())
}
