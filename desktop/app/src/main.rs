//! Video Grabber's desktop app: the engine (same API as the Docker server) behind a window that
//! shows its web UI, a tray icon, notifications and a clipboard watch. Run by a browser with a
//! `chrome-extension://…` argument it is the native messaging host instead (see native.rs).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod clipboard;
mod native;
mod notify;
mod tray;
mod update;

use std::sync::Arc;

use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

pub const WINDOW: &str = "main";

/// The running engine, kept for the tray and for saving on quit
pub struct Running(pub Arc<engine::Engine>);

/// The window's address: the wall, with a link filled in when given
pub fn wall_url(port: u16, link: Option<&str>) -> url::Url {
    let mut url = url::Url::parse(&format!("http://127.0.0.1:{port}/")).expect("a valid address");
    if let Some(link) = link {
        url.query_pairs_mut().append_pair("url", link);
    }
    url
}

/// Bring the window up (and to a link, when given)
pub fn show(app: &AppHandle, link: Option<&str>) {
    let Some(window) = app.get_webview_window(WINDOW) else { return };
    if let (Some(link), Some(running)) = (link, app.try_state::<Running>()) {
        let _ = window.navigate(wall_url(running.0.port, Some(link)));
    }
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// What the engine's API asks of the app (`/api/app/show/`)
struct AppHooks(AppHandle);

impl engine::Hooks for AppHooks {
    fn show_window(&self, url: Option<String>) {
        let app = self.0.clone();
        let _ = self.0.run_on_main_thread(move || show(&app, url.as_deref()));
    }

    fn fullscreen(&self, on: bool) {
        if let Some(window) = self.0.get_webview_window(WINDOW) {
            let _ = window.set_fullscreen(on);
        }
    }
}

/// NVIDIA's own driver on Linux. WebKitGTK up to 2.50 draws everything on the processor there.
fn nvidia() -> bool {
    cfg!(target_os = "linux") && std::path::Path::new("/proc/driver/nvidia/version").exists()
}

/// The WebKit inside the AppImage can use an NVIDIA card after all, as long as it stays away from
/// what hangs or crashes with that driver: sharing buffers with the desktop, painting in a second
/// GL context, and GStreamer's GL output. Films play at their own frame rate this way, also full screen.
fn use_graphics_card() {
    if !nvidia() || std::env::var_os("APPDIR").is_none() {
        return;
    }
    for name in ["WEBKIT_FORCE_DMABUF_RENDERER", "WEBKIT_DMABUF_RENDERER_FORCE_SHM", "WEBKIT_SKIA_ENABLE_CPU_RENDERING", "WEBKIT_GST_DISABLE_GL_SINK"] {
        if std::env::var_os(name).is_none() {
            std::env::set_var(name, "1");
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if native::is_host_call(&args) {
        native::run_host();
        return;
    }
    // Before anything else starts: the threads to come read it
    use_graphics_card();

    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
    let cfg = engine::config::init(engine::config::Config::from_env());
    let hidden = args.iter().any(|a| a == "--hidden");

    let app = tauri::Builder::default()
        // A second launch (the start menu, the extension) brings this one's window up
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if !argv.iter().any(|a| a == "--hidden") {
                show(app, None);
            }
        }))
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            let handle = app.handle().clone();
            let port = cfg.port;

            // The Docker server (or another copy) on the same port: say so instead of failing
            let problem = if tauri::async_runtime::block_on(engine::already_running(port)) {
                Some(format!("port-taken:{port}"))
            } else {
                let hooks: Arc<dyn engine::Hooks> = Arc::new(AppHooks(handle.clone()));
                match tauri::async_runtime::block_on(engine::start(engine::Options { install_tools: false, hooks: Some(hooks) })) {
                    Ok(engine) => {
                        app.manage(Running(Arc::new(engine)));
                        None
                    }
                    Err(e) => Some(format!("error={e}")),
                }
            };

            if let Some(problem) = problem {
                tracing::error!("Not starting the engine: {problem}");
                // The bundled page explains it; closing that window quits
                let script = format!("window.__VG_PROBLEM = {};", serde_json::Value::String(problem));
                WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("index.html".into()))
                    .title("Video Grabber")
                    .inner_size(620.0, 460.0)
                    .initialization_script(&script)
                    .center()
                    .build()?;
                return Ok(());
            }

            let running = app.state::<Running>().0.clone();
            native::register();
            first_run_autostart(&handle);

            WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::External(wall_url(running.port, None)))
                // Dragging files between folders is the page's own business
                .disable_drag_drop_handler()
                // The page is also open to ordinary browsers: this is how it knows the app's window
                .initialization_script(format!("window.__VG_APP = true; window.__VG_CALM = {};", nvidia() && std::env::var_os("APPDIR").is_none()))
                .title("Video Grabber")
                .inner_size(1280.0, 840.0)
                .min_inner_size(720.0, 520.0)
                .visible(!hidden)
                .center()
                .build()?;

            tray::build(&handle, running.clone())?;
            notify::spawn(handle.clone(), running.clone());
            clipboard::spawn(handle.clone(), running.clone());
            update::spawn(handle.clone(), running.clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Closing hides it to the tray; downloads go on. Without an engine there's nothing to keep.
                if window.app_handle().try_state::<Running>().is_some() {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Video Grabber");

    app.run(|app, event| match event {
        // Windows closing never ends the app while the engine runs; Quit in the tray does
        RunEvent::ExitRequested { api, code: None, .. } if app.try_state::<Running>().is_some() => api.prevent_exit(),
        RunEvent::Exit => {
            if let Some(running) = app.try_state::<Running>() {
                running.0.manager.save_now();
            }
        }
        _ => {}
    });
}

/// Start with the computer, on by default: switched on once, at the first start
fn first_run_autostart(app: &AppHandle) {
    let marker = engine::config::get().data_dir.join(".autostart-set");
    if marker.exists() {
        return;
    }
    if let Err(e) = app.autolaunch().enable() {
        tracing::warn!("Couldn't turn on starting with the computer: {e}");
    }
    let _ = std::fs::write(marker, b"");
}
