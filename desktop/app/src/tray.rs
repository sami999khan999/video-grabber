//! The tray icon: open the window, pause or resume everything, a speed limit, the downloads
//! folder, starting with the computer, quit.

use std::sync::Arc;

use serde_json::json;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Wry};
use tauri_plugin_autostart::ManagerExt;

/// Speed limit choices, in KB/s (0 = none)
const SPEEDS: [(u64, &str); 6] = [
    (0, "No limit"),
    (256, "256 KB/s"),
    (512, "512 KB/s"),
    (1024, "1 MB/s"),
    (2048, "2 MB/s"),
    (5120, "5 MB/s"),
];

pub fn build(app: &AppHandle, running: Arc<engine::Engine>) -> tauri::Result<()> {
    let limit = running.settings.speed_limit();
    let speed_items: Vec<CheckMenuItem<Wry>> = SPEEDS
        .iter()
        .map(|(kbps, label)| CheckMenuItem::with_id(app, format!("speed:{kbps}"), *label, true, *kbps == limit, None::<&str>))
        .collect::<tauri::Result<_>>()?;
    let speed_refs: Vec<&dyn tauri::menu::IsMenuItem<Wry>> = speed_items.iter().map(|i| i as &dyn tauri::menu::IsMenuItem<Wry>).collect();
    let speed = Submenu::with_id_and_items(app, "speed", "Speed limit", true, &speed_refs)?;
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "Start with the computer",
        true,
        app.autolaunch().is_enabled().unwrap_or(false),
        None::<&str>,
    )?;

    let menu = Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "open", "Open Video Grabber", true, None::<&str>)?,
            &MenuItem::with_id(app, "grab-copied", "Grab the copied link", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "pause-all", "Pause all", true, None::<&str>)?,
            &MenuItem::with_id(app, "resume-all", "Resume all", true, None::<&str>)?,
            &speed,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "folder", "Open the downloads folder", true, None::<&str>)?,
            &autostart,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?,
        ],
    )?;

    // The ticks follow the speed limit when the wall changes it too
    {
        let items = speed_items.clone();
        let settings = running.settings.clone();
        let mut rx = settings.subscribe();
        tauri::async_runtime::spawn(async move {
            while rx.changed().await.is_ok() {
                tick_speed(&items, settings.speed_limit());
            }
        });
    }

    let engine = running.clone();
    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().cloned().expect("the app has an icon"))
        .tooltip("Video Grabber")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| {
            let id = event.id().as_ref();
            match id {
                "open" => crate::show(app, None),
                "grab-copied" => match crate::clipboard::copied_link() {
                    Some(link) => crate::show(app, Some(&link)),
                    None => crate::show(app, None),
                },
                "pause-all" => engine.manager.pause_all(),
                "resume-all" => engine.manager.resume_all(),
                "folder" => open_downloads(&engine),
                "autostart" => {
                    let launcher = app.autolaunch();
                    let on = launcher.is_enabled().unwrap_or(false);
                    let result = if on { launcher.disable() } else { launcher.enable() };
                    if let Err(e) = result {
                        tracing::warn!("Couldn't change starting with the computer: {e}");
                    }
                    let _ = autostart.set_checked(launcher.is_enabled().unwrap_or(false));
                }
                "quit" => {
                    engine.manager.save_now();
                    app.exit(0);
                }
                _ => {
                    if let Some(kbps) = id.strip_prefix("speed:").and_then(|k| k.parse::<u64>().ok()) {
                        if let Err(e) = engine.settings.update(&json!({ "speed_limit_kbps": kbps })) {
                            tracing::warn!("Couldn't set the speed limit: {e}");
                        }
                        // A click toggles the tick by itself; put them right
                        tick_speed(&speed_items, engine.settings.speed_limit());
                    }
                }
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                crate::show(tray.app_handle(), None);
            }
        })
        .build(app)?;
    Ok(())
}

fn tick_speed(items: &[CheckMenuItem<Wry>], limit: u64) {
    for (item, (kbps, _)) in items.iter().zip(SPEEDS.iter()) {
        let _ = item.set_checked(*kbps == limit);
    }
}

/// The folder all the category folders sit in (Video Grabber/ in Downloads by default)
fn open_downloads(engine: &engine::Engine) {
    let folders = engine.settings.get().folders;
    let video = std::path::PathBuf::from(&folders.video);
    let root = video.parent().filter(|p| p.ends_with("Video Grabber")).map(|p| p.to_path_buf()).unwrap_or(video);
    let _ = std::fs::create_dir_all(&root);
    if let Err(e) = engine::util::open(&root) {
        tracing::warn!("Couldn't open {}: {e}", root.display());
    }
}
