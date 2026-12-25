//! The server from the outside: real requests against a real socket, raw
//! ones that pin what a browser sees, and Conflux's own Rust client as a
//! second opinion on the sync endpoints.
//!
//! Every test binds its own server to an ephemeral localhost port; nothing
//! leaves the machine.

use cloudmill_sync::rooms::{Created, Rooms};
use cloudmill_sync::{Options, Origins, Service, PEER_HEADER};
use conflux_client::{EngineConfig, MemoryStore, SyncEngine, SyncHandle};
use conflux_core::resolver::FieldLwwResolve;
use conflux_http::HttpTransport;
use conflux_server::{MemoryServerStore, ServerStore};
use conflux_server_sqlite::SqliteServerStore;
use futures_util::StreamExt;
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

macro_rules! wait_until {
    ($what:expr, $cond:expr) => {{
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            if $cond {
                break;
            }
            if tokio::time::Instant::now() > deadline {
                panic!("timed out waiting for {}", $what);
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }};
}

/// Serve `service` on an ephemeral port and give back its base URL.
async fn listen<S: ServerStore>(service: &Arc<Service<S>>) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = service
        .router()
        .into_make_service_with_connect_info::<SocketAddr>();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

async fn serve_with(options: Options) -> (String, Arc<Service<MemoryServerStore>>) {
    let service = Service::new(
        MemoryServerStore::new(),
        Rooms::in_memory().unwrap(),
        options,
    );
    (listen(&service).await, service)
}

async fn serve() -> (String, Arc<Service<MemoryServerStore>>) {
    serve_with(Options::default()).await
}

async fn new_room(base: &str) -> Created {
    let response = reqwest::Client::new()
        .post(format!("{base}/v1/rooms"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    let body: Value = response.json().await.unwrap();
    Created {
        room: body["room"].as_str().unwrap().to_string(),
        edit: body["edit"].as_str().unwrap().to_string(),
        view: body["view"].as_str().unwrap().to_string(),
    }
}

async fn get(base: &str, path: &str, token: &str) -> reqwest::Response {
    reqwest::Client::new()
        .get(format!("{base}{path}"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
}

/// A stamp for now, as a client's clock would make it.
fn stamp() -> u64 {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    ms << 10
}

/// One op in a push of its own, written out the way the browser client does.
fn op(op_id: &str, collection: &str, id: &str, data: Option<Value>, at: u64) -> Value {
    let mut op = json!({
        "opId": op_id, "collection": collection, "id": id,
        "kind": if data.is_some() { "put" } else { "delete" },
        "updatedAt": at, "generation": 1
    });
    if let Some(data) = data {
        op["data"] = data;
    }
    json!({ "clientId": "raw", "generation": 1, "ops": [op] })
}

async fn push(base: &str, token: &str, body: &Value) -> reqwest::Response {
    reqwest::Client::new()
        .post(format!("{base}/v1/push"))
        .bearer_auth(token)
        .json(body)
        .send()
        .await
        .unwrap()
}

async fn result_of(response: reqwest::Response) -> Value {
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value = response.json().await.unwrap();
    body["outcomes"][0]["result"].clone()
}

async fn snapshot(base: &str, token: &str) -> Vec<Value> {
    let body: Value = get(base, "/v1/snapshot", token).await.json().await.unwrap();
    body["records"].as_array().unwrap().clone()
}

/// An open `/v1/live` stream, read one message at a time.
struct Live {
    body: std::pin::Pin<Box<dyn futures_util::Stream<Item = reqwest::Result<Vec<u8>>> + Send>>,
    buffer: String,
}

impl Live {
    async fn open(base: &str, token: &str, peer: &str) -> Self {
        let response = Self::request(base, token, Some(peer)).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = response
            .bytes_stream()
            .map(|chunk| chunk.map(|bytes| bytes.to_vec()));
        Self {
            body: Box::pin(body),
            buffer: String::new(),
        }
    }

    async fn request(base: &str, token: &str, peer: Option<&str>) -> reqwest::Response {
        let mut request = reqwest::Client::new()
            .get(format!("{base}/v1/live"))
            .bearer_auth(token);
        if let Some(peer) = peer {
            request = request.header(PEER_HEADER, peer);
        }
        request.send().await.unwrap()
    }

    /// The next message, or `None` if the stream ended. Keep-alive
    /// comments are skipped. Panics if nothing comes for five seconds.
    async fn next(&mut self) -> Option<Value> {
        loop {
            if let Some(end) = self.buffer.find("\n\n") {
                let frame: String = self.buffer.drain(..end + 2).collect();
                let data: String = frame
                    .lines()
                    .filter_map(|line| line.strip_prefix("data:"))
                    .collect();
                if data.is_empty() {
                    continue;
                }
                return Some(serde_json::from_str(data.trim()).unwrap());
            }
            let chunk = tokio::time::timeout(Duration::from_secs(5), self.body.next())
                .await
                .expect("nothing arrived on the stream");
            match chunk {
                Some(Ok(bytes)) => self.buffer.push_str(std::str::from_utf8(&bytes).unwrap()),
                _ => return None,
            }
        }
    }

    /// The next message of one type, skipping the others.
    async fn next_of(&mut self, kind: &str) -> Value {
        loop {
            let message = self.next().await.expect("the stream ended");
            if message["type"] == kind {
                return message;
            }
        }
    }
}

async fn say(base: &str, token: &str, peer: &str, state: Value) -> StatusCode {
    reqwest::Client::new()
        .post(format!("{base}/v1/presence"))
        .bearer_auth(token)
        .header(PEER_HEADER, peer)
        .json(&json!({ "state": state }))
        .send()
        .await
        .unwrap()
        .status()
}

const ANN: &str = "peer-key-of-ann-0001";
const BOB: &str = "peer-key-of-bob-0002";

// ----- rooms and what a token allows ------------------------------------------

#[tokio::test]
async fn a_room_is_made_without_a_token_and_each_of_its_tokens_says_what_it_allows() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;

    let edit: Value = get(&base, "/v1/room", &room.edit)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(edit, json!({ "room": room.room, "role": "edit" }));
    let view: Value = get(&base, "/v1/room", &room.view)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(view, json!({ "room": room.room, "role": "view" }));
}

#[tokio::test]
async fn nothing_is_served_without_a_token_that_opens_a_room() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let forged = room.view.replacen(".v", ".e", 1);
    for token in ["", "dev", &room.room, &forged] {
        for path in [
            "/v1/room",
            "/v1/changes",
            "/v1/snapshot",
            "/v1/events",
            "/v1/live",
        ] {
            let status = get(&base, path, token).await.status();
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{path} with {token:?}");
        }
        let status = push(
            &base,
            token,
            &op("o1", "nodes", "n1", Some(json!({})), stamp()),
        )
        .await
        .status();
        assert_eq!(status, StatusCode::UNAUTHORIZED, "push with {token:?}");
        assert_eq!(
            say(&base, token, ANN, json!({})).await,
            StatusCode::UNAUTHORIZED
        );
    }
    // and without the header at all
    let bare = reqwest::get(format!("{base}/v1/snapshot")).await.unwrap();
    assert_eq!(bare.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn the_health_check_needs_no_token() {
    let (base, _service) = serve().await;
    let response = reqwest::get(format!("{base}/healthz")).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.text().await.unwrap(), "ok");
}

#[tokio::test]
async fn a_viewing_token_reads_everything_and_writes_nothing() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let made = push(
        &base,
        &room.edit,
        &op("o1", "nodes", "n1", Some(json!({ "x": 1 })), stamp()),
    )
    .await;
    assert_eq!(result_of(made).await["kind"], "applied");

    let refused = push(
        &base,
        &room.view,
        &op("o2", "nodes", "n1", Some(json!({ "x": 2 })), stamp()),
    )
    .await;
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    let refused = push(&base, &room.view, &op("o3", "nodes", "n1", None, stamp())).await;
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);

    let seen = snapshot(&base, &room.view).await;
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0]["data"]["x"], 1);
    let page: Value = get(&base, "/v1/changes?since=0", &room.view)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(page["changes"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn one_rooms_token_never_reaches_another_room() {
    let (base, _service) = serve().await;
    let (a, b) = (new_room(&base).await, new_room(&base).await);
    push(
        &base,
        &a.edit,
        &op("o1", "nodes", "n1", Some(json!({ "in": "a" })), stamp()),
    )
    .await;
    push(
        &base,
        &b.edit,
        &op("o2", "nodes", "n1", Some(json!({ "in": "b" })), stamp()),
    )
    .await;

    assert_eq!(snapshot(&base, &a.edit).await[0]["data"]["in"], "a");
    assert_eq!(snapshot(&base, &b.view).await[0]["data"]["in"], "b");
}

#[tokio::test]
async fn making_rooms_is_limited_per_caller_and_says_how_long_to_wait() {
    let (base, _service) = serve_with(Options {
        rooms_per_minute: 2,
        ..Options::default()
    })
    .await;
    new_room(&base).await;
    new_room(&base).await;
    let third = reqwest::Client::new()
        .post(format!("{base}/v1/rooms"))
        .send()
        .await
        .unwrap();
    assert_eq!(third.status(), StatusCode::TOO_MANY_REQUESTS);
    let wait: u64 = third.headers()["retry-after"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((1..=30).contains(&wait), "{wait}");
}

#[tokio::test]
async fn behind_a_proxy_the_limit_follows_the_forwarded_address() {
    let options = Options {
        rooms_per_minute: 1,
        trust_proxy: true,
        ..Options::default()
    };
    let (base, _service) = serve_with(options).await;
    let make = |from: &'static str| {
        let base = base.clone();
        async move {
            reqwest::Client::new()
                .post(format!("{base}/v1/rooms"))
                .header("x-forwarded-for", from)
                .send()
                .await
                .unwrap()
                .status()
        }
    };
    // The proxy writes the address it saw at the end. What stands before
    // it came from the caller, who gains nothing by changing it.
    assert_eq!(make("198.51.100.1, 203.0.113.7").await, StatusCode::CREATED);
    assert_eq!(
        make("198.51.100.2, 203.0.113.7").await,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(make("203.0.113.7").await, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(make("203.0.113.7, 203.0.113.8").await, StatusCode::CREATED);
}

#[tokio::test]
async fn a_forwarded_header_of_the_callers_own_does_not_stand_in_for_the_proxys() {
    let (base, _service) = serve_with(Options {
        rooms_per_minute: 1,
        trust_proxy: true,
        ..Options::default()
    })
    .await;
    // A caller sends a header line of its own; the proxy adds a second.
    let make = |forged: &'static str| {
        let base = base.clone();
        async move {
            reqwest::Client::new()
                .post(format!("{base}/v1/rooms"))
                .header("x-forwarded-for", forged)
                .header("x-forwarded-for", "203.0.113.7")
                .send()
                .await
                .unwrap()
                .status()
        }
    };
    assert_eq!(make("198.51.100.1").await, StatusCode::CREATED);
    assert_eq!(make("198.51.100.2").await, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn without_a_trusted_proxy_a_caller_cannot_pick_its_own_address() {
    let (base, _service) = serve_with(Options {
        rooms_per_minute: 1,
        ..Options::default()
    })
    .await;
    let make = |from: &'static str| {
        let base = base.clone();
        async move {
            reqwest::Client::new()
                .post(format!("{base}/v1/rooms"))
                .header("x-forwarded-for", from)
                .send()
                .await
                .unwrap()
                .status()
        }
    };
    assert_eq!(make("203.0.113.7").await, StatusCode::CREATED);
    assert_eq!(make("203.0.113.8").await, StatusCode::TOO_MANY_REQUESTS);
}

// ----- what may be stored, and how concurrent changes combine -----------------

#[tokio::test]
async fn what_the_rules_refuse_is_refused_per_change_and_never_stored() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let unknown = push(
        &base,
        &room.edit,
        &op("o1", "accounts", "a1", Some(json!({})), stamp()),
    )
    .await;
    let unknown = result_of(unknown).await;
    assert_eq!(unknown["kind"], "refused");
    assert!(unknown["reason"]
        .as_str()
        .unwrap()
        .contains("unknown collection"));

    let scalar = push(
        &base,
        &room.edit,
        &op("o2", "nodes", "n1", Some(json!("text")), stamp()),
    )
    .await;
    assert_eq!(
        result_of(scalar).await,
        json!({ "kind": "refused", "reason": "a record must be an object" })
    );

    let future = stamp() + ((60 * 60 * 1000) << 10);
    let ahead = push(
        &base,
        &room.edit,
        &op("o3", "nodes", "n1", Some(json!({})), future),
    )
    .await;
    assert_eq!(result_of(ahead).await["kind"], "refused");

    assert!(snapshot(&base, &room.edit).await.is_empty());
}

#[tokio::test]
async fn while_the_server_is_out_of_space_nothing_new_is_taken_but_deletes_are() {
    let (base, service) = serve().await;
    let room = new_room(&base).await;
    push(
        &base,
        &room.edit,
        &op("o1", "nodes", "n1", Some(json!({ "x": 1 })), stamp()),
    )
    .await;

    service.full.store(true, Ordering::Relaxed);
    let more = push(
        &base,
        &room.edit,
        &op("o2", "nodes", "n2", Some(json!({ "x": 2 })), stamp()),
    )
    .await;
    assert_eq!(
        result_of(more).await,
        json!({ "kind": "refused", "reason": "the sync server is out of space" })
    );
    let gone = push(&base, &room.edit, &op("o3", "nodes", "n1", None, stamp())).await;
    assert_eq!(result_of(gone).await["kind"], "applied");
    let no_room = reqwest::Client::new()
        .post(format!("{base}/v1/rooms"))
        .send()
        .await
        .unwrap();
    assert_eq!(no_room.status(), StatusCode::INSUFFICIENT_STORAGE);

    service.full.store(false, Ordering::Relaxed);
    new_room(&base).await;
}

#[tokio::test]
async fn two_people_changing_different_fields_of_one_record_both_keep_their_change() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let t = stamp();
    let first = json!({ "name": "web", "at": [0, 0], "_f": { "name": t, "at": t } });
    push(&base, &room.edit, &op("o1", "nodes", "n1", Some(first), t)).await;

    // both start from the record above; one renames it, the other moves it
    let renamed = json!({ "name": "api", "at": [0, 0], "_f": { "name": t + 10, "at": t } });
    let moved = json!({ "name": "web", "at": [4, 2], "_f": { "name": t, "at": t + 20 } });
    let a = push(
        &base,
        &room.edit,
        &op("o2", "nodes", "n1", Some(renamed), t + 10),
    )
    .await;
    let b = push(
        &base,
        &room.edit,
        &op("o3", "nodes", "n1", Some(moved), t + 20),
    )
    .await;
    assert_eq!(result_of(a).await["kind"], "applied");
    assert_eq!(result_of(b).await["kind"], "applied");

    let record = &snapshot(&base, &room.edit).await[0];
    assert_eq!(record["data"]["name"], "api");
    assert_eq!(record["data"]["at"], json!([4, 2]));
}

#[tokio::test]
async fn the_later_change_to_one_field_wins_whichever_arrives_first() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let t = stamp();
    let newer = json!({ "name": "newer", "_f": { "name": t + 50 } });
    let older = json!({ "name": "older", "_f": { "name": t + 10 } });
    push(
        &base,
        &room.edit,
        &op("o1", "nodes", "n1", Some(newer), t + 50),
    )
    .await;
    push(
        &base,
        &room.edit,
        &op("o2", "nodes", "n1", Some(older), t + 10),
    )
    .await;
    assert_eq!(
        snapshot(&base, &room.edit).await[0]["data"]["name"],
        "newer"
    );
}

#[tokio::test]
async fn a_deleted_record_can_be_made_again_by_a_later_change_but_not_by_an_earlier_one() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let t = stamp();
    let data = |name: &str, at: u64| json!({ "name": name, "_f": { "name": at } });
    push(
        &base,
        &room.edit,
        &op("o1", "nodes", "n1", Some(data("first", t)), t),
    )
    .await;
    push(&base, &room.edit, &op("o2", "nodes", "n1", None, t + 100)).await;
    assert!(snapshot(&base, &room.edit).await.is_empty());

    // an edit made before the delete, arriving after it: the delete stands
    let stale = push(
        &base,
        &room.edit,
        &op("o3", "nodes", "n1", Some(data("stale", t + 50)), t + 50),
    )
    .await;
    assert_eq!(result_of(stale).await["kind"], "skipped");
    assert!(snapshot(&base, &room.edit).await.is_empty());

    // undoing the delete: a put stamped after it brings the record back
    let undone = push(
        &base,
        &room.edit,
        &op("o4", "nodes", "n1", Some(data("back", t + 200)), t + 200),
    )
    .await;
    assert_eq!(result_of(undone).await["kind"], "applied");
    assert_eq!(snapshot(&base, &room.edit).await[0]["data"]["name"], "back");
}

#[tokio::test]
async fn a_push_that_is_sent_twice_is_applied_once() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let body = op("o1", "nodes", "n1", Some(json!({ "x": 1 })), stamp());
    let first = result_of(push(&base, &room.edit, &body).await).await;
    let again = result_of(push(&base, &room.edit, &body).await).await;
    assert_eq!(first, again);
    let page: Value = get(&base, "/v1/changes?since=0", &room.edit)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(page["cursor"], 1);
}

// ----- browsers -----------------------------------------------------------------

#[tokio::test]
async fn a_page_from_an_allowed_origin_is_answered_and_any_other_is_not() {
    let options = Options {
        origins: Origins::parse("https://graph.example, http://localhost:5183/"),
        ..Options::default()
    };
    let (base, _service) = serve_with(options).await;
    let room = new_room(&base).await;
    let preflight = |origin: &'static str| {
        let base = base.clone();
        async move {
            reqwest::Client::new()
                .request(reqwest::Method::OPTIONS, format!("{base}/v1/push"))
                .header("origin", origin)
                .header("access-control-request-method", "POST")
                .header(
                    "access-control-request-headers",
                    "authorization,content-type",
                )
                .send()
                .await
                .unwrap()
        }
    };

    let allowed = preflight("http://localhost:5183").await;
    assert_eq!(allowed.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        allowed.headers()["access-control-allow-origin"],
        "http://localhost:5183"
    );
    assert_eq!(
        allowed.headers()["access-control-allow-methods"],
        "GET, POST"
    );
    let headers = allowed.headers()["access-control-allow-headers"]
        .to_str()
        .unwrap();
    for needed in ["authorization", "content-type", PEER_HEADER] {
        assert!(headers.contains(needed), "{needed} in {headers}");
    }
    assert_eq!(allowed.headers()["vary"], "origin");

    let other = preflight("https://elsewhere.example").await;
    assert!(!other.headers().contains_key("access-control-allow-origin"));
    assert!(!other.headers().contains_key("access-control-allow-headers"));

    // the request itself carries the same answer, on errors as on successes
    let read = reqwest::Client::new()
        .get(format!("{base}/v1/snapshot"))
        .bearer_auth(&room.edit)
        .header("origin", "https://graph.example")
        .send()
        .await
        .unwrap();
    assert_eq!(
        read.headers()["access-control-allow-origin"],
        "https://graph.example"
    );
    let denied = reqwest::Client::new()
        .get(format!("{base}/v1/snapshot"))
        .header("origin", "https://graph.example")
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        denied.headers()["access-control-allow-origin"],
        "https://graph.example"
    );
    let foreign = reqwest::Client::new()
        .get(format!("{base}/v1/snapshot"))
        .bearer_auth(&room.edit)
        .header("origin", "https://elsewhere.example")
        .send()
        .await
        .unwrap();
    assert!(!foreign
        .headers()
        .contains_key("access-control-allow-origin"));
}

#[tokio::test]
async fn with_no_origins_named_no_page_is_answered_and_with_a_star_every_page_is() {
    let (base, _service) = serve().await;
    let closed = reqwest::Client::new()
        .get(format!("{base}/healthz"))
        .header("origin", "https://graph.example")
        .send()
        .await
        .unwrap();
    assert!(!closed.headers().contains_key("access-control-allow-origin"));

    let (base, _service) = serve_with(Options {
        origins: Origins::parse("*"),
        ..Options::default()
    })
    .await;
    let open = reqwest::Client::new()
        .get(format!("{base}/healthz"))
        .header("origin", "https://anything.example")
        .send()
        .await
        .unwrap();
    assert_eq!(
        open.headers()["access-control-allow-origin"],
        "https://anything.example"
    );
}

// ----- the live stream: presence and change signals -------------------------------

#[tokio::test]
async fn a_stream_opens_with_the_roster_and_then_carries_what_the_others_say() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let mut ann = Live::open(&base, &room.edit, ANN).await;
    let first = ann.next().await.unwrap();
    assert_eq!(first["type"], "roster");
    assert_eq!(first["peers"], json!([]));
    let ann_id = first["you"].as_str().unwrap().to_string();
    assert_eq!(
        say(&base, &room.edit, ANN, json!({ "name": "Ann" })).await,
        StatusCode::NO_CONTENT
    );

    // bob looks on with the viewing link, and is shown ann at once
    let mut bob = Live::open(&base, &room.view, BOB).await;
    let roster = bob.next().await.unwrap();
    assert_eq!(
        roster["peers"],
        json!([{ "id": ann_id, "role": "edit", "state": { "name": "Ann" } }])
    );
    let bob_id = roster["you"].as_str().unwrap().to_string();
    assert_ne!(bob_id, ann_id);

    say(
        &base,
        &room.view,
        BOB,
        json!({ "name": "Bob", "cursor": [3, 4] }),
    )
    .await;
    let seen = loop {
        let message = ann.next_of("presence").await;
        if message["id"] == bob_id.as_str() {
            break message;
        }
    };
    assert_eq!(seen["role"], "view");
    assert_eq!(seen["state"]["cursor"], json!([3, 4]));

    drop(bob);
    assert_eq!(ann.next_of("left").await["id"], bob_id.as_str());
}

#[tokio::test]
async fn a_peers_id_is_not_its_key_and_differs_from_room_to_room() {
    let (base, _service) = serve().await;
    let (one, two) = (new_room(&base).await, new_room(&base).await);
    let in_one = Live::open(&base, &one.edit, ANN)
        .await
        .next()
        .await
        .unwrap();
    let in_two = Live::open(&base, &two.edit, ANN)
        .await
        .next()
        .await
        .unwrap();
    let (a, b) = (
        in_one["you"].as_str().unwrap(),
        in_two["you"].as_str().unwrap(),
    );
    assert_ne!(a, b);
    assert_eq!(a.len(), 16);
    assert!(!ANN.contains(a) && !a.contains(ANN));
}

#[tokio::test]
async fn nobody_can_speak_as_somebody_else() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let mut ann = Live::open(&base, &room.edit, ANN).await;
    let ann_id = ann.next().await.unwrap()["you"]
        .as_str()
        .unwrap()
        .to_string();
    let mut bob = Live::open(&base, &room.edit, BOB).await;
    let bob_id = bob.next().await.unwrap()["you"]
        .as_str()
        .unwrap()
        .to_string();

    // bob knows ann's id (everyone in the room does) and presents it as his key
    assert_eq!(
        say(&base, &room.edit, &ann_id, json!({ "name": "not ann" })).await,
        StatusCode::CONFLICT
    );
    say(&base, &room.edit, BOB, json!({ "name": "Bob" })).await;
    let seen = ann.next_of("presence").await;
    assert_eq!(seen["id"], bob_id.as_str());
    assert_eq!(seen["state"]["name"], "Bob");
}

#[tokio::test]
async fn the_same_stream_says_when_the_blueprint_changed() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let mut ann = Live::open(&base, &room.view, ANN).await;
    ann.next().await.unwrap();

    push(
        &base,
        &room.edit,
        &op("o1", "nodes", "n1", Some(json!({ "x": 1 })), stamp()),
    )
    .await;
    assert_eq!(
        ann.next_of("changed").await,
        json!({ "type": "changed", "seq": 1 })
    );
}

#[tokio::test]
async fn presence_stays_in_its_room() {
    let (base, _service) = serve().await;
    let (one, two) = (new_room(&base).await, new_room(&base).await);
    let mut ann = Live::open(&base, &one.edit, ANN).await;
    ann.next().await.unwrap();
    let mut bob = Live::open(&base, &two.edit, BOB).await;
    bob.next().await.unwrap();

    say(&base, &two.edit, BOB, json!({ "name": "Bob" })).await;
    push(
        &base,
        &two.edit,
        &op("o1", "nodes", "n1", Some(json!({})), stamp()),
    )
    .await;
    bob.next_of("changed").await;
    // ann's room saw none of it: the next thing on her stream is her own word
    say(&base, &one.edit, ANN, json!({ "name": "Ann" })).await;
    let next = ann.next().await.unwrap();
    assert_eq!(
        (next["type"].as_str(), next["state"]["name"].as_str()),
        (Some("presence"), Some("Ann"))
    );
}

#[tokio::test]
async fn a_stream_needs_a_peer_key_and_speaking_needs_an_open_stream() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let none = Live::request(&base, &room.edit, None).await;
    assert_eq!(none.status(), StatusCode::BAD_REQUEST);
    for bad in ["short", "has spaces in the key!", &"k".repeat(65)] {
        let status = Live::request(&base, &room.edit, Some(bad)).await.status();
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad:?}");
    }
    assert_eq!(
        say(&base, &room.edit, ANN, json!({})).await,
        StatusCode::CONFLICT
    );
}

#[tokio::test]
async fn a_full_room_turns_a_newcomer_away_until_someone_leaves() {
    let (base, service) = serve_with(Options {
        max_peers: 1,
        ..Options::default()
    })
    .await;
    let room = new_room(&base).await;
    let ann = Live::open(&base, &room.edit, ANN).await;
    let refused = Live::request(&base, &room.edit, Some(BOB)).await;
    assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);

    drop(ann);
    wait_until!("ann's seat is given up", service.hub.count(&room.room) == 0);
    let mut bob = Live::open(&base, &room.edit, BOB).await;
    assert_eq!(bob.next().await.unwrap()["type"], "roster");
}

#[tokio::test]
async fn a_word_too_long_is_not_taken() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let mut ann = Live::open(&base, &room.edit, ANN).await;
    ann.next().await.unwrap();
    let status = say(
        &base,
        &room.edit,
        ANN,
        json!({ "name": "x".repeat(32 * 1024) }),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn a_peer_gone_quiet_is_taken_off_the_roster() {
    let options = Options {
        presence_quiet: Duration::from_millis(50),
        ..Options::default()
    };
    let (base, service) = serve_with(options).await;
    let room = new_room(&base).await;
    let mut ann = Live::open(&base, &room.edit, ANN).await;
    ann.next().await.unwrap();
    let mut bob = Live::open(&base, &room.edit, BOB).await;
    let bob_id = bob.next().await.unwrap()["you"]
        .as_str()
        .unwrap()
        .to_string();
    say(&base, &room.edit, BOB, json!({ "name": "Bob" })).await;
    ann.next_of("presence").await;

    // what the sweeper does every few seconds, done now
    tokio::time::sleep(Duration::from_millis(80)).await;
    service.hub.sweep(Duration::from_millis(50));
    assert_eq!(ann.next_of("left").await["id"], bob_id.as_str());
}

#[tokio::test]
async fn closing_the_server_ends_every_open_stream() {
    let (base, service) = serve().await;
    let room = new_room(&base).await;
    let mut ann = Live::open(&base, &room.edit, ANN).await;
    ann.next().await.unwrap();
    service.close();
    assert_eq!(ann.next().await, None);
    wait_until!("the seat is given up", service.hub.rooms() == 0);
}

// ----- Conflux's own client, end to end -------------------------------------------

fn engine_config() -> EngineConfig {
    EngineConfig {
        flush_debounce: Duration::from_millis(5),
        retry_initial: Duration::from_millis(50),
        retry_max: Duration::from_millis(300),
        reconcile_interval: Duration::from_secs(120),
        field_merged: cloudmill_sync::rules::COLLECTIONS
            .iter()
            .map(|c| c.to_string())
            .collect(),
        ..EngineConfig::default()
    }
}

async fn engine(base: &str, token: &str) -> SyncHandle {
    SyncEngine::builder()
        .store(MemoryStore::new())
        .transport(HttpTransport::new(base).bearer(token))
        .resolver(FieldLwwResolve)
        .config(engine_config())
        .spawn()
        .await
        .unwrap()
}

async fn shows(replica: &SyncHandle, id: &str) -> Option<Value> {
    replica
        .get("nodes", id)
        .await
        .unwrap()
        .map(|record| record.data)
}

fn field(data: &Option<Value>, name: &str) -> Value {
    data.as_ref()
        .map(|d| d[name].clone())
        .unwrap_or(Value::Null)
}

#[tokio::test]
async fn editors_converge_and_a_viewer_follows_without_being_able_to_change_anything() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let ann = engine(&base, &room.edit).await;
    let bob = engine(&base, &room.edit).await;
    let eve = engine(&base, &room.view).await;

    ann.put("nodes", "n1", json!({ "name": "web", "at": [0, 0] }))
        .await
        .unwrap();
    wait_until!("bob sees it", shows(&bob, "n1").await.is_some());
    wait_until!("the viewer sees it", shows(&eve, "n1").await.is_some());

    // each changes a different field of the record the other is also holding
    ann.put("nodes", "n1", json!({ "name": "api", "at": [0, 0] }))
        .await
        .unwrap();
    bob.put("nodes", "n1", json!({ "name": "web", "at": [6, 2] }))
        .await
        .unwrap();
    for (who, replica) in [("ann", &ann), ("bob", &bob), ("the viewer", &eve)] {
        wait_until!(format!("{who} shows both changes"), {
            let data = shows(replica, "n1").await;
            field(&data, "name") == "api" && field(&data, "at") == json!([6, 2])
        });
    }

    // the viewer's own change stays on its side of the wire
    eve.put("nodes", "n2", json!({ "name": "mine" }))
        .await
        .unwrap();
    bob.put("nodes", "n3", json!({ "name": "marker" }))
        .await
        .unwrap();
    wait_until!("ann sees bob's marker", shows(&ann, "n3").await.is_some());
    assert!(shows(&ann, "n2").await.is_none());
    let stored = snapshot(&base, &room.edit).await;
    assert!(stored.iter().all(|record| record["id"] != "n2"));

    for replica in [ann, bob, eve] {
        replica.shutdown().await;
    }
}

#[tokio::test]
async fn deleting_and_undoing_the_delete_reaches_everyone() {
    let (base, _service) = serve().await;
    let room = new_room(&base).await;
    let ann = engine(&base, &room.edit).await;
    let bob = engine(&base, &room.edit).await;

    ann.put("nodes", "n1", json!({ "name": "web" }))
        .await
        .unwrap();
    wait_until!("bob sees it", shows(&bob, "n1").await.is_some());
    ann.delete("nodes", "n1").await.unwrap();
    wait_until!("bob sees it go", shows(&bob, "n1").await.is_none());
    ann.put("nodes", "n1", json!({ "name": "web" }))
        .await
        .unwrap();
    wait_until!("bob sees it come back", shows(&bob, "n1").await.is_some());
    assert_eq!(snapshot(&base, &room.edit).await.len(), 1);

    ann.shutdown().await;
    bob.shutdown().await;
}

// ----- kept on disk ---------------------------------------------------------------

#[tokio::test]
async fn rooms_and_their_blueprints_are_there_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let open = || {
        let store = SqliteServerStore::open(dir.path().join("blueprints.db")).unwrap();
        let rooms = Rooms::open(dir.path().join("rooms.db")).unwrap();
        Service::new(store, rooms, Options::default())
    };

    let first = open();
    let base = listen(&first).await;
    let room = new_room(&base).await;
    let ann = engine(&base, &room.edit).await;
    ann.put("nodes", "n1", json!({ "name": "web" }))
        .await
        .unwrap();
    ann.put("nodes", "n2", json!({ "name": "db" }))
        .await
        .unwrap();
    wait_until!(
        "both are on the server",
        snapshot(&base, &room.edit).await.len() == 2
    );
    ann.shutdown().await;
    first.close();
    drop(first);

    // a new process over the same directory, on a new port
    let second = open();
    let base = listen(&second).await;
    let role: Value = get(&base, "/v1/room", &room.view)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(role["role"], "view");
    let stored = snapshot(&base, &room.edit).await;
    assert_eq!(stored.len(), 2);

    // the feed carries on from where it was, so a replica that had read it all is not sent it again
    let page: Value = get(&base, "/v1/changes?since=2", &room.edit)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(page["changes"], json!([]));
    let next = push(
        &base,
        &room.edit,
        &op(
            "o9",
            "nodes",
            "n3",
            Some(json!({ "name": "cache" })),
            stamp(),
        ),
    )
    .await;
    assert_eq!(
        result_of(next).await,
        json!({ "kind": "applied", "seq": 3 })
    );
}
