//! Runs the sync server. Everything is set through the environment:
//!
//! | Variable | Default | |
//! | --- | --- | --- |
//! | `CLOUDMILL_SYNC_ADDR` | `127.0.0.1:8787` | where to listen |
//! | `CLOUDMILL_SYNC_DATA` | none | the directory the data is kept in; made if missing |
//! | `CLOUDMILL_SYNC_EPHEMERAL` | unset | `1` keeps everything in memory instead (for trying it out and for tests) |
//! | `CLOUDMILL_SYNC_ORIGINS` | none | the origins of the pages that may call, comma-separated; `*` for any |
//! | `CLOUDMILL_SYNC_TRUST_PROXY` | unset | `1` reads the caller's address from the last entry of `X-Forwarded-For` |
//! | `CLOUDMILL_SYNC_MAX_MB` | `0` | the most the data directory may hold, in MiB; `0` for no limit |
//! | `CLOUDMILL_SYNC_ROOMS_PER_MINUTE` | `20` | how many rooms one address may make a minute |
//! | `CLOUDMILL_SYNC_MAX_PEERS` | `64` | the most people in one room at a time |
//!
//! One of `CLOUDMILL_SYNC_DATA` and `CLOUDMILL_SYNC_EPHEMERAL` must be
//! given: a server that quietly kept people's work in memory would lose
//! it at the first restart.

use cloudmill_sync::rooms::Rooms;
use cloudmill_sync::{Options, Origins, Service};
use conflux_server::{MemoryServerStore, ServerStore};
use conflux_server_sqlite::SqliteServerStore;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

type Failure = Box<dyn std::error::Error + Send + Sync>;

/// Operations the server has already answered are remembered this long,
/// so that a client that never saw the answer can ask again and be told
/// the same. A client that stays away longer puts itself right from a
/// snapshot instead.
const RECEIPTS_KEPT: Duration = Duration::from_secs(30 * 24 * 60 * 60);

fn var(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn flag(name: &str) -> bool {
    var(name).is_some_and(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
}

fn number<T: std::str::FromStr>(name: &str, default: T) -> Result<T, Failure> {
    match var(name) {
        None => Ok(default),
        Some(text) => text
            .parse()
            .map_err(|_| format!("{name} is not a number: {text:?}").into()),
    }
}

#[tokio::main]
async fn main() -> Result<(), Failure> {
    tracing_subscriber::fmt().with_target(false).init();

    let addr: SocketAddr = var("CLOUDMILL_SYNC_ADDR")
        .unwrap_or_else(|| "127.0.0.1:8787".to_string())
        .parse()
        .map_err(|_| "CLOUDMILL_SYNC_ADDR is not an address like 127.0.0.1:8787")?;
    let defaults = Options::default();
    let options = Options {
        origins: Origins::parse(&var("CLOUDMILL_SYNC_ORIGINS").unwrap_or_default()),
        trust_proxy: flag("CLOUDMILL_SYNC_TRUST_PROXY"),
        rooms_per_minute: number("CLOUDMILL_SYNC_ROOMS_PER_MINUTE", defaults.rooms_per_minute)?,
        max_peers: number("CLOUDMILL_SYNC_MAX_PEERS", defaults.max_peers)?,
        ..defaults
    };
    let budget = number::<u64>("CLOUDMILL_SYNC_MAX_MB", 0)? * 1024 * 1024;
    if options.origins == Origins::Only(Vec::new()) {
        tracing::warn!("CLOUDMILL_SYNC_ORIGINS is not set: no page in a browser will be able to call this server");
    }

    match (var("CLOUDMILL_SYNC_DATA"), flag("CLOUDMILL_SYNC_EPHEMERAL")) {
        (Some(dir), false) => {
            let dir = PathBuf::from(dir);
            std::fs::create_dir_all(&dir)?;
            let store = SqliteServerStore::open(dir.join("blueprints.db"))?
                .with_receipt_retention(RECEIPTS_KEPT);
            let rooms = Rooms::open(dir.join("rooms.db"))?;
            tracing::info!(data = %dir.display(), rooms = rooms.len(), "data directory opened");
            serve(addr, Service::new(store, rooms, options), Some((dir, budget))).await
        }
        (None, true) => {
            tracing::warn!("keeping everything in memory: it is gone when this process is");
            let store = MemoryServerStore::with_receipt_retention(RECEIPTS_KEPT);
            serve(addr, Service::new(store, Rooms::in_memory()?, options), None).await
        }
        (Some(_), true) => Err("set CLOUDMILL_SYNC_DATA or CLOUDMILL_SYNC_EPHEMERAL, not both".into()),
        (None, false) => Err("set CLOUDMILL_SYNC_DATA to the directory to keep data in (or CLOUDMILL_SYNC_EPHEMERAL=1 to keep none)".into()),
    }
}

async fn serve<S: ServerStore>(
    addr: SocketAddr,
    service: Arc<Service<S>>,
    data: Option<(PathBuf, u64)>,
) -> Result<(), Failure> {
    let sweeper = service.sweeper();
    let watcher = data.filter(|(_, budget)| *budget > 0).map(|(dir, budget)| {
        let service = service.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(30));
            loop {
                tick.tick().await;
                let dir = dir.clone();
                let used = tokio::task::spawn_blocking(move || size_of(&dir))
                    .await
                    .unwrap_or(0);
                let full = used > budget;
                if service.full.swap(full, Ordering::Relaxed) != full {
                    if full {
                        tracing::warn!(
                            used,
                            budget,
                            "over the storage budget: refusing new records and rooms"
                        );
                    } else {
                        tracing::info!(used, budget, "back under the storage budget");
                    }
                }
            }
        })
    });

    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!("listening on http://{}", listener.local_addr()?);
    let closing = service.clone();
    axum::serve(
        listener,
        service
            .router()
            .into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        stop_signal().await;
        tracing::info!("stopping");
        // open streams would otherwise hold the shutdown up for as long as their pages stay open
        closing.close();
    })
    .await?;
    sweeper.abort();
    if let Some(watcher) = watcher {
        watcher.abort();
    }
    Ok(())
}

/// The bytes of every file directly in `dir` (the databases and their
/// write-ahead logs). A file that cannot be read counts as nothing.
fn size_of(dir: &Path) -> u64 {
    std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(|entry| entry.ok()?.metadata().ok())
                .filter(|meta| meta.is_file())
                .map(|meta| meta.len())
                .sum()
        })
        .unwrap_or(0)
}

/// Resolves when the process is asked to stop: Ctrl-C, or the signal a
/// service manager or container runtime sends.
async fn stop_signal() {
    let interrupt = tokio::signal::ctrl_c();
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match signal(SignalKind::terminate()) {
            Ok(mut terminate) => {
                tokio::select! {
                    _ = interrupt => {}
                    _ = terminate.recv() => {}
                }
            }
            Err(_) => {
                let _ = interrupt.await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = interrupt.await;
    }
}
