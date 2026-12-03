//! A local HTTP proxy every download goes through. yt-dlp gets `--proxy http://<job>:<secret>@…`,
//! so each connection is known to belong to one job. Throttling the bytes here gives the total
//! speed limit, the "others slow down while one has priority" rule, a true speed meter, and
//! IPv4-only connections, all applying at once to running downloads.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use parking_lot::RwLock;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::config;
use crate::limits::{Limiter, Throughput, METER_WINDOW};

/// Seconds the speed shown for one download is averaged over
const RATE_WINDOW: f64 = 4.0;
const READ_CHUNK: usize = 16 * 1024;

/// What the proxy knows about one job's connections
pub struct Link {
    secret: String,
    pub meter: Throughput,
    /// The background limit for this job while another one has priority
    background: Limiter,
}

/// Shared between the proxy and the job manager
pub struct Shared {
    links: RwLock<HashMap<String, Arc<Link>>>,
    /// The job that has priority and is running; the others are held back meanwhile
    pub priority_job: RwLock<Option<String>>,
    pub limiter: Limiter,
    pub meter: Throughput,
    /// KB/s for everything together (0: none); read on every chunk so changes apply at once
    pub limit_kbps: RwLock<f64>,
    pub background_kbps: f64,
    pub port: RwLock<u16>,
}

impl Shared {
    pub fn new() -> Arc<Self> {
        Arc::new(Shared {
            links: RwLock::new(HashMap::new()),
            priority_job: RwLock::new(None),
            limiter: Limiter::new(),
            meter: Throughput::new(METER_WINDOW),
            limit_kbps: RwLock::new(0.0),
            background_kbps: config::get().background_kbps,
            port: RwLock::new(0),
        })
    }

    /// Open a job's account; the URL to hand yt-dlp as --proxy
    pub fn register(&self, job_id: &str) -> (String, Arc<Link>) {
        let secret = format!("{:032x}", rand::random::<u128>());
        let link = Arc::new(Link { secret: secret.clone(), meter: Throughput::new(RATE_WINDOW), background: Limiter::new() });
        self.links.write().insert(job_id.to_string(), link.clone());
        (format!("http://{job_id}:{secret}@127.0.0.1:{}", *self.port.read()), link)
    }

    /// Bytes per second one job's connections receive now
    pub fn link_rate(&self, job_id: &str) -> Option<f64> {
        self.links.read().get(job_id).map(|l| l.meter.rate())
    }

    pub fn unregister(&self, job_id: &str) {
        self.links.write().remove(job_id);
    }

    pub fn set_limit(&self, kbps: u64) {
        *self.limit_kbps.write() = kbps as f64;
        self.limiter.reset();
    }

    /// The limit a job other than the priority one is held to (None: not held back)
    fn background_for(&self, job_id: &str) -> Option<f64> {
        let priority = self.priority_job.read();
        match priority.as_deref() {
            Some(p) if p != job_id && self.background_kbps > 0.0 => {
                let limit = *self.limit_kbps.read();
                // Under a total limit too, so the priority download keeps most of it
                Some(if limit > 0.0 { self.background_kbps.min(limit / 8.0) } else { self.background_kbps })
            }
            _ => None,
        }
    }

    /// Count bytes that arrived for a job and wait as long as the limits say
    pub async fn throttle(&self, job_id: &str, link: Option<&Link>, n: usize) {
        self.meter.add(n);
        if let Some(link) = link {
            link.meter.add(n);
        }
        let limit = *self.limit_kbps.read();
        let mut wait = self.limiter.delay(n, limit);
        if let (Some(link), Some(bg)) = (link, self.background_for(job_id)) {
            wait = wait.max(link.background.delay(n, bg));
        }
        if !wait.is_zero() {
            tokio::time::sleep(wait.min(Duration::from_secs(5))).await;
        }
    }

    fn authorize(&self, header: Option<&str>) -> Option<(String, Arc<Link>)> {
        let value = header?.trim();
        let encoded = value.strip_prefix("Basic ").or_else(|| value.strip_prefix("basic "))?;
        let decoded = base64::engine::general_purpose::STANDARD.decode(encoded.trim()).ok()?;
        let decoded = String::from_utf8(decoded).ok()?;
        let (job, secret) = decoded.split_once(':')?;
        let link = self.links.read().get(job).cloned()?;
        (link.secret == secret).then(|| (job.to_string(), link))
    }
}

/// Bind the proxy on 127.0.0.1 (a free port) and serve it in the background.
pub async fn start(shared: Arc<Shared>) -> std::io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    *shared.port.write() = port;
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { continue };
            let shared = shared.clone();
            tokio::spawn(async move {
                let _ = handle(shared, stream).await;
            });
        }
    });
    Ok(port)
}

struct Request {
    method: String,
    target: String,
    version: String,
    headers: Vec<(String, String)>,
    /// Bytes read past the end of the header block
    rest: Vec<u8>,
}

async fn read_head(stream: &mut TcpStream) -> std::io::Result<Option<Request>> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let end = loop {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > 64 * 1024 {
            return Ok(None);
        }
    };
    let head = String::from_utf8_lossy(&buf[..end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split_whitespace();
    let (method, target, version) = (
        first.next().unwrap_or("").to_string(),
        first.next().unwrap_or("").to_string(),
        first.next().unwrap_or("HTTP/1.1").to_string(),
    );
    let headers = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .collect();
    Ok(Some(Request { method, target, version, headers, rest: buf[end..].to_vec() }))
}

fn header<'a>(req: &'a Request, name: &str) -> Option<&'a str> {
    req.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
}

async fn connect(host: &str, port: u16) -> std::io::Result<TcpStream> {
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, port)).await?.collect();
    let force_v4 = config::get().force_ipv4;
    let mut last = std::io::Error::new(std::io::ErrorKind::NotFound, format!("No address for {host}"));
    for addr in addrs.iter().filter(|a| !force_v4 || a.is_ipv4()) {
        match tokio::time::timeout(Duration::from_secs(20), TcpStream::connect(addr)).await {
            Ok(Ok(stream)) => {
                let _ = stream.set_nodelay(true);
                return Ok(stream);
            }
            Ok(Err(e)) => last = e,
            Err(_) => last = std::io::Error::new(std::io::ErrorKind::TimedOut, "Connection timed out"),
        }
    }
    Err(last)
}

/// A small receive buffer while a limit is set, so the kernel doesn't take in megabytes at
/// full speed and then stand still while the limiter catches up
fn shrink_receive_buffer(stream: &TcpStream) {
    let sock = socket2::SockRef::from(stream);
    let _ = sock.set_recv_buffer_size(256 * 1024);
}

async fn handle(shared: Arc<Shared>, mut client: TcpStream) -> std::io::Result<()> {
    let _ = client.set_nodelay(true);
    let Some(req) = read_head(&mut client).await? else { return Ok(()) };
    let Some((job_id, link)) = shared.authorize(header(&req, "Proxy-Authorization")) else {
        client
            .write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"video-grabber\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await?;
        return Ok(());
    };

    if req.method.eq_ignore_ascii_case("CONNECT") {
        let (host, port) = split_host_port(&req.target, 443);
        let upstream = match connect(&host, port).await {
            Ok(s) => s,
            Err(e) => {
                let body = e.to_string();
                client
                    .write_all(format!("HTTP/1.1 502 Bad Gateway\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes())
                    .await?;
                return Ok(());
            }
        };
        if *shared.limit_kbps.read() > 0.0 || shared.priority_job.read().is_some() {
            shrink_receive_buffer(&upstream);
        }
        client.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").await?;
        let mut upstream = upstream;
        if !req.rest.is_empty() {
            upstream.write_all(&req.rest).await?;
        }
        return pipe(shared, job_id, link, client, upstream).await;
    }

    // A plain http:// request: forward it, asking the server to close afterwards so the next
    // request (maybe to another host) comes as a fresh one
    let Ok(url) = url::Url::parse(&req.target) else {
        client.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
        return Ok(());
    };
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']).to_string();
    let port = url.port_or_known_default().unwrap_or(80);
    let mut upstream = match connect(&host, port).await {
        Ok(s) => s,
        Err(_) => {
            client.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
            return Ok(());
        }
    };
    let path = match url.query() {
        Some(q) => format!("{}?{q}", url.path()),
        None => url.path().to_string(),
    };
    let mut head = format!("{} {} {}\r\n", req.method, path, req.version);
    for (k, v) in &req.headers {
        let lower = k.to_ascii_lowercase();
        if lower.starts_with("proxy-") || lower == "connection" || lower == "keep-alive" {
            continue;
        }
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("Connection: close\r\n\r\n");
    upstream.write_all(head.as_bytes()).await?;
    if !req.rest.is_empty() {
        upstream.write_all(&req.rest).await?;
    }
    pipe(shared, job_id, link, client, upstream).await
}

fn split_host_port(target: &str, default: u16) -> (String, u16) {
    if let Some(rest) = target.strip_prefix('[') {
        // [v6]:port
        if let Some((host, port)) = rest.split_once("]:") {
            return (host.to_string(), port.parse().unwrap_or(default));
        }
        return (rest.trim_end_matches(']').to_string(), default);
    }
    match target.rsplit_once(':') {
        Some((host, port)) => (host.to_string(), port.parse().unwrap_or(default)),
        None => (target.to_string(), default),
    }
}

/// Copy both ways; what comes from the server is counted and throttled.
async fn pipe(shared: Arc<Shared>, job_id: String, link: Arc<Link>, client: TcpStream, upstream: TcpStream) -> std::io::Result<()> {
    let (mut cr, mut cw) = client.into_split();
    let (mut ur, mut uw) = upstream.into_split();
    let up = async move {
        let _ = copy_plain(&mut cr, &mut uw).await;
        let _ = uw.shutdown().await;
    };
    let down = async move {
        let mut buf = vec![0u8; READ_CHUNK];
        loop {
            let n = match ur.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            if cw.write_all(&buf[..n]).await.is_err() {
                break;
            }
            shared.throttle(&job_id, Some(&link), n).await;
        }
        let _ = cw.shutdown().await;
    };
    tokio::join!(up, down);
    Ok(())
}

async fn copy_plain<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(r: &mut R, w: &mut W) -> std::io::Result<()> {
    tokio::io::copy(r, w).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_ports() {
        assert_eq!(split_host_port("example.com:443", 1), ("example.com".into(), 443));
        assert_eq!(split_host_port("[::1]:8080", 1), ("::1".into(), 8080));
        assert_eq!(split_host_port("example.com", 443), ("example.com".into(), 443));
    }

    #[tokio::test]
    async fn auth_is_checked() {
        let shared = Shared::new();
        let (url, _) = shared.register("job1");
        let creds = url.trim_start_matches("http://").split('@').next().unwrap();
        let header = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(creds));
        assert!(shared.authorize(Some(&header)).is_some());
        let bad = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode("job1:nope"));
        assert!(shared.authorize(Some(&bad)).is_none());
        shared.unregister("job1");
        assert!(shared.authorize(Some(&header)).is_none());
    }
}
