//! The sync server behind live collaboration in CloudMill Graph.
//!
//! It is Conflux's own server with three things added round it:
//!
//! - **Rooms** ([`rooms`]): a shared blueprint is one Conflux workspace,
//!   opened by one of two links, one that may edit and one that may only
//!   look. There are no accounts.
//! - **Rules** ([`rules`]): what a client may store at all.
//! - **Presence** ([`presence`]): who is in a room now and where their
//!   pointer is. Kept in memory only, and carried to each client on the
//!   same stream as Conflux's own "something changed" signals.
//!
//! # Endpoints
//!
//! | | | |
//! | --- | --- | --- |
//! | `GET /healthz` | none | `ok` |
//! | `POST /v1/rooms` | none | make a room: `{room, edit, view}`, the two tokens |
//! | `GET /v1/room` | either token | `{room, role}`: what this token opens |
//! | `POST /v1/push` | editing token | Conflux; `403` for a viewing token |
//! | `GET /v1/changes`, `/v1/snapshot`, `/v1/events` | either token | Conflux |
//! | `GET /v1/live` | either token, and a peer key | server-sent events: Conflux's events and the room's presence |
//! | `POST /v1/presence` | either token, and a peer key | `{state}`: say something about yourself |
//!
//! A token travels as `Authorization: Bearer <token>`, a peer key as
//! `X-CloudMill-Peer: <key>`. The key is a secret each open page makes up
//! for itself; the others only ever see an id derived from it, so nobody
//! can speak as somebody else.
//!
//! # What it does not do
//!
//! It is one process with its data in one directory. Presence and the
//! change signals live in that process's memory, so two copies of it
//! behind a load balancer would not see each other's rooms.

#![warn(missing_docs)]

pub mod limit;
pub mod presence;
pub mod rooms;
pub mod rules;

use async_trait::async_trait;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Request, State};
use axum::http::header::{
    HeaderName, HeaderValue, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_MAX_AGE, ACCESS_CONTROL_REQUEST_METHOD,
    AUTHORIZATION, ORIGIN, RETRY_AFTER, VARY,
};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use conflux_server::http::Authenticator;
use conflux_server::{FieldLww, Lww, ServerStore, SyncCore, WorkspaceEvents};
use presence::{Hub, JoinError, Seat};
use rooms::{Grant, Role, Rooms};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::convert::Infallible;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::watch;

/// The header a peer key travels in.
pub const PEER_HEADER: &str = "x-cloudmill-peer";

/// The largest body the small endpoints of this server take (a presence
/// update is a name, a colour, a pointer and a selection). Conflux's push
/// keeps its own, much larger, limit.
const SMALL_BODY: usize = 16 * 1024;

/// Which pages may call this server from a browser.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Origins {
    /// Any page. For development: a token is still needed to reach a
    /// room, but any site could then make rooms on its visitors' behalf.
    Any,
    /// Only pages served from these origins, each as a browser writes
    /// it: scheme, host and port, no trailing slash.
    Only(Vec<String>),
}

impl Origins {
    /// Read a comma-separated list; `*` anywhere in it means any page.
    pub fn parse(list: &str) -> Self {
        let named: Vec<String> = list
            .split(',')
            .map(|origin| origin.trim().trim_end_matches('/').to_string())
            .filter(|origin| !origin.is_empty())
            .collect();
        if named.iter().any(|origin| origin == "*") {
            Origins::Any
        } else {
            Origins::Only(named)
        }
    }

    fn allows(&self, origin: &str) -> bool {
        match self {
            Origins::Any => true,
            Origins::Only(named) => named.iter().any(|allowed| allowed == origin),
        }
    }
}

/// How the server is set up. `Default` is what `main` starts from.
#[derive(Clone, Debug)]
pub struct Options {
    /// Which pages may call from a browser.
    pub origins: Origins,
    /// The most peers in one room at a time.
    pub max_peers: usize,
    /// How many rooms one address may make per minute.
    pub rooms_per_minute: u32,
    /// Take the caller's address from the last entry of `X-Forwarded-For`,
    /// the one the proxy in front of this server wrote itself. Entries
    /// before it came in with the request and prove nothing. Only behind a
    /// proxy that adds its entry: otherwise a caller chooses its own address.
    pub trust_proxy: bool,
    /// The largest record, in bytes of JSON.
    pub max_record_bytes: usize,
    /// How far ahead of this server's clock a change may be stamped.
    pub clock_skew: Duration,
    /// How long a peer may say nothing before it is taken to have left.
    pub presence_quiet: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            origins: Origins::Only(Vec::new()),
            max_peers: 64,
            rooms_per_minute: 20,
            trust_proxy: false,
            max_record_bytes: rules::MAX_RECORD_BYTES,
            clock_skew: Duration::from_secs(5 * 60),
            presence_quiet: Duration::from_secs(45),
        }
    }
}

/// The server, without a socket: build one, take its [`router`](Self::router), serve that.
pub struct Service<S: ServerStore> {
    /// Conflux itself.
    pub core: Arc<SyncCore<S>>,
    /// Who may reach which workspace.
    pub rooms: Arc<Rooms>,
    /// Who is in each room now.
    pub hub: Arc<Hub>,
    /// Set while the data directory is over its budget: new records and
    /// new rooms are refused until it is not. See [`rules`].
    pub full: Arc<AtomicBool>,
    options: Options,
    new_rooms: limit::Limiter<IpAddr>,
    closing: watch::Sender<bool>,
}

/// Lets Conflux's router ask which workspace a token opens.
struct RoomAuth(Arc<Rooms>);

#[async_trait]
impl Authenticator for RoomAuth {
    async fn workspace(&self, bearer: Option<&str>) -> Option<String> {
        self.0.grant(bearer?).map(|grant| grant.room)
    }
}

impl<S: ServerStore> Service<S> {
    /// Put a server together over a Conflux store and a room registry.
    pub fn new(store: S, rooms: Rooms, options: Options) -> Arc<Self> {
        let full = Arc::new(AtomicBool::new(false));
        // Field by field, so two people changing different things about one
        // component both keep their change. A deleted record may be made
        // again (that is what undoing a delete is); whether it is depends,
        // like everything else, on which of the two happened later.
        let merge = FieldLww {
            fallback: Lww { resurrect: true },
        };
        let core = SyncCore::with(store, rules::validator(&options, full.clone()), merge);
        Arc::new(Self {
            core: Arc::new(core),
            rooms: Arc::new(rooms),
            hub: Arc::new(Hub::new(options.max_peers)),
            full,
            new_rooms: limit::Limiter::per_minute(options.rooms_per_minute),
            closing: watch::channel(false).0,
            options,
        })
    }

    /// Every endpoint. Serve it with
    /// `into_make_service_with_connect_info::<SocketAddr>()`, so that the
    /// limit on making rooms can tell callers apart.
    pub fn router(self: &Arc<Self>) -> Router {
        let own = Router::new()
            .route("/healthz", get(|| async { "ok" }))
            .route("/v1/rooms", post(create_room::<S>))
            .route("/v1/room", get(room::<S>))
            .route("/v1/live", get(live::<S>))
            .route("/v1/presence", post(say::<S>))
            .layer(DefaultBodyLimit::max(SMALL_BODY))
            .with_state(self.clone());
        let conflux =
            conflux_server::http::router(self.core.clone(), Arc::new(RoomAuth(self.rooms.clone())))
                .layer(middleware::from_fn_with_state(
                    self.clone(),
                    editors_only::<S>,
                ));
        own.merge(conflux)
            .layer(middleware::from_fn_with_state(self.clone(), cors::<S>))
    }

    /// Take peers that have gone quiet off their rooms' rosters, every few
    /// seconds, until the returned task is aborted or the server closes.
    pub fn sweeper(self: &Arc<Self>) -> tokio::task::JoinHandle<()> {
        let service = self.clone();
        let mut closing = self.closing.subscribe();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(5));
            loop {
                tokio::select! {
                    _ = tick.tick() => { service.hub.sweep(service.options.presence_quiet); }
                    _ = closing.changed() => return,
                }
            }
        })
    }

    /// End every open stream, so that a server waiting for its connections
    /// to finish before it exits is not kept waiting by them.
    pub fn close(&self) {
        self.closing.send_replace(true);
    }

    fn grant(&self, headers: &HeaderMap) -> Option<Grant> {
        let token = headers
            .get(AUTHORIZATION)?
            .to_str()
            .ok()?
            .strip_prefix("Bearer ")?;
        self.rooms.grant(token)
    }

    /// The id the rest of a room knows this caller by. Derived from the
    /// key and the room, so the same page has a different id in every
    /// room and the id says nothing about the key.
    fn peer(&self, room: &str, headers: &HeaderMap) -> Option<String> {
        let key = headers.get(PEER_HEADER)?.to_str().ok()?;
        let plain = |b: u8| b.is_ascii_alphanumeric() || b == b'-' || b == b'_';
        if !(16..=64).contains(&key.len()) || !key.bytes().all(plain) {
            return None;
        }
        let mut hasher = Sha256::new();
        hasher.update(b"peer:");
        hasher.update(room.as_bytes());
        hasher.update(b":");
        hasher.update(key.as_bytes());
        Some(rooms::hex(&hasher.finalize()[..8]))
    }

    fn caller(&self, request: &Request) -> IpAddr {
        let forwarded = || {
            // the last entry of the last such header: whatever a caller sent of its own, the proxy wrote after it
            let list = request
                .headers()
                .get_all("x-forwarded-for")
                .iter()
                .next_back()?;
            list.to_str()
                .ok()?
                .rsplit(',')
                .next()?
                .trim()
                .parse::<IpAddr>()
                .ok()
        };
        let direct = || {
            let info = request.extensions().get::<ConnectInfo<SocketAddr>>()?;
            Some(info.0.ip())
        };
        let found = if self.options.trust_proxy {
            forwarded().or_else(direct)
        } else {
            direct()
        };
        // no address at all: everyone shares one allowance, which errs on the side of the limit
        found.unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
    }
}

/// Browsers ask before sending a request with an `Authorization` header
/// from another origin, and read the answer only if the server names
/// their origin. An origin that is not allowed gets its answer without
/// that header, so the browser keeps it from the page.
async fn cors<S: ServerStore>(
    State(service): State<Arc<Service<S>>>,
    request: Request,
    next: Next,
) -> Response {
    let origin = request
        .headers()
        .get(ORIGIN)
        .filter(|origin| {
            origin
                .to_str()
                .is_ok_and(|origin| service.options.origins.allows(origin))
        })
        .cloned();
    let asking = request.method() == Method::OPTIONS
        && request
            .headers()
            .contains_key(ACCESS_CONTROL_REQUEST_METHOD);
    let mut response = if asking {
        let mut response = StatusCode::NO_CONTENT.into_response();
        if origin.is_some() {
            let headers = response.headers_mut();
            headers.insert(
                ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, POST"),
            );
            headers.insert(
                ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("authorization, content-type, x-cloudmill-peer"),
            );
            headers.insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
        }
        response
    } else {
        next.run(request).await
    };
    if let Some(origin) = origin {
        response
            .headers_mut()
            .insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    // the answer depends on who asked: a cache must not hand one origin's to another
    response
        .headers_mut()
        .append(VARY, HeaderValue::from_static("origin"));
    response
}

/// A viewing token reads everything Conflux serves and writes nothing.
/// Conflux's router knows only which workspace a token opens, so the one
/// request that writes is turned away here, before it reaches it.
async fn editors_only<S: ServerStore>(
    State(service): State<Arc<Service<S>>>,
    request: Request,
    next: Next,
) -> Response {
    let writes = request.method() == Method::POST && request.uri().path() == "/v1/push";
    if writes
        && service
            .grant(request.headers())
            .is_some_and(|grant| grant.role == Role::View)
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(request).await
}

async fn create_room<S: ServerStore>(
    State(service): State<Arc<Service<S>>>,
    request: Request,
) -> Response {
    if service.full.load(Ordering::Relaxed) {
        return StatusCode::INSUFFICIENT_STORAGE.into_response();
    }
    if let Err(wait) = service.new_rooms.take(service.caller(&request)) {
        let seconds = wait.as_secs().max(1).to_string();
        let mut response = StatusCode::TOO_MANY_REQUESTS.into_response();
        if let Ok(value) = HeaderValue::from_str(&seconds) {
            response.headers_mut().insert(RETRY_AFTER, value);
        }
        return response;
    }
    let rooms = service.rooms.clone();
    // the registry writes to disk and waits for it
    match tokio::task::spawn_blocking(move || rooms.create()).await {
        Ok(Ok(made)) => (StatusCode::CREATED, Json(made)).into_response(),
        Ok(Err(e)) => {
            tracing::error!(error = %e, "a room could not be made");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
        Err(e) => {
            tracing::error!(error = %e, "making a room was cut short");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn room<S: ServerStore>(
    State(service): State<Arc<Service<S>>>,
    headers: HeaderMap,
) -> Response {
    match service.grant(&headers) {
        Some(grant) => Json(json!({ "room": grant.room, "role": grant.role })).into_response(),
        None => StatusCode::UNAUTHORIZED.into_response(),
    }
}

/// What one open stream holds on to.
struct Live {
    /// The roster, owed before anything else.
    first: Option<presence::Message>,
    seat: Seat,
    sync: WorkspaceEvents,
    closing: watch::Receiver<bool>,
}

impl Live {
    /// The next thing to send, or `None` when the stream is over.
    async fn next(&mut self) -> Option<Event> {
        if let Some(first) = self.first.take() {
            return Some(Event::default().data(&*first));
        }
        tokio::select! {
            said = self.seat.messages.recv() => match said {
                Ok(message) => Some(Event::default().data(&*message)),
                // Too far behind to be sent what it missed: the room as it is now replaces it all
                Err(RecvError::Lagged(_)) => Some(Event::default().data(&*self.seat.roster())),
                Err(RecvError::Closed) => None,
            },
            event = self.sync.recv() => {
                let event = event?;
                Some(Event::default().json_data(&event).unwrap_or_else(|_| Event::default().data("{}")))
            }
            _ = self.closing.changed() => None,
        }
    }
}

/// One stream for everything a page needs to hear: Conflux's signals for
/// its workspace and the room's presence. A browser allows a page only a
/// handful of connections to one server, and a stream holds one for as
/// long as the page is open, so there is one stream and not two.
async fn live<S: ServerStore>(
    State(service): State<Arc<Service<S>>>,
    headers: HeaderMap,
) -> Response {
    let Some(grant) = service.grant(&headers) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let Some(id) = service.peer(&grant.room, &headers) else {
        return (StatusCode::BAD_REQUEST, "a peer key is needed").into_response();
    };
    // Subscribed before the response starts, as Conflux's own stream is:
    // nothing that happens after the client sees its 200 can be missed.
    let sync = service.core.subscribe(&grant.room);
    let seat = match service.hub.join(&grant.room, &id, grant.role) {
        Ok(seat) => seat,
        Err(JoinError::Full) => {
            return (StatusCode::TOO_MANY_REQUESTS, "the room is full").into_response()
        }
    };
    let live = Live {
        first: Some(seat.roster()),
        seat,
        sync,
        closing: service.closing.subscribe(),
    };
    let stream = futures_util::stream::unfold(live, |mut live| async move {
        let event = live.next().await?;
        Some((Ok::<Event, Infallible>(event), live))
    });
    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

#[derive(serde::Deserialize)]
struct Said {
    state: Value,
}

async fn say<S: ServerStore>(
    State(service): State<Arc<Service<S>>>,
    headers: HeaderMap,
    Json(said): Json<Said>,
) -> Response {
    let Some(grant) = service.grant(&headers) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let Some(id) = service.peer(&grant.room, &headers) else {
        return (StatusCode::BAD_REQUEST, "a peer key is needed").into_response();
    };
    if service.hub.say(&grant.room, &id, said.state) {
        StatusCode::NO_CONTENT.into_response()
    } else {
        // Its stream is not open (yet, or any more). Not an error the
        // client can do anything about but open one, which it is doing.
        StatusCode::CONFLICT.into_response()
    }
}

/// The name of the peer header, for building requests in tests.
pub fn peer_header() -> HeaderName {
    HeaderName::from_static(PEER_HEADER)
}
