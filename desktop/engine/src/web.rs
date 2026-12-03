//! The wall UI (frontend/out, the Next.js static export) built into the binary.

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use rust_embed::RustEmbed;

#[derive(RustEmbed)]
#[folder = "../../frontend/out"]
#[allow_missing = true]
struct Assets;

fn find(path: &str) -> Option<(String, rust_embed::EmbeddedFile)> {
    let path = path.trim_start_matches('/');
    let candidates = if path.is_empty() {
        vec!["index.html".to_string()]
    } else if path.ends_with('/') {
        vec![format!("{path}index.html")]
    } else {
        vec![path.to_string(), format!("{path}.html"), format!("{path}/index.html")]
    };
    candidates.into_iter().find_map(|c| Assets::get(&c).map(|f| (c, f)))
}

pub async fn serve(req: Request) -> Response {
    let path = req.uri().path();
    let Some((name, file)) = find(path) else {
        if Assets::get("index.html").is_none() {
            return (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                "<!doctype html><title>Video Grabber</title><p>The API runs; this build has no wall UI \
                 (build frontend/ with <code>pnpm build</code> before the engine).</p>",
            )
                .into_response();
        }
        let body = Assets::get("404.html").map(|f| f.data.into_owned()).unwrap_or_else(|| b"Not Found".to_vec());
        return (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "text/html; charset=utf-8")], body).into_response();
    };
    let mime = mime_guess::from_path(&name).first_or_octet_stream();
    let cache = if name.starts_with("_next/static/") { "public, max-age=31536000, immutable" } else { "no-cache" };
    Response::builder()
        .header(header::CONTENT_TYPE, mime.as_ref())
        .header(header::CACHE_CONTROL, cache)
        .body(Body::from(file.data.into_owned()))
        .unwrap()
}
