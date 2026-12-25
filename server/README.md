# cloudmill-sync

The sync server behind live collaboration in CloudMill Graph. It is the
[Conflux](../../conflux) server with three things added round it: rooms opened
by link, rules for what may be stored, and presence.

The app works without it. Live collaboration appears in the app only when it is
built with `VITE_SYNC_URL` set to where this server can be reached.

## Run it

Conflux is not published, so this expects its repository next to this one
(`../conflux` from the root of this repository).

```bash
cd server
cargo build --release

CLOUDMILL_SYNC_DATA=/var/lib/cloudmill-sync \
CLOUDMILL_SYNC_ORIGINS=https://graph.cloud-mill.com \
./target/release/cloudmill-sync
```

Then build the app against it:

```bash
VITE_SYNC_URL=https://sync.example.com npm run build
```

The same line without the command, in `.env.production` at the root of the
repository, does it for every production build made there, so a deploy cannot
leave it out.

To try it on one machine, with nothing kept:

```bash
CLOUDMILL_SYNC_EPHEMERAL=1 CLOUDMILL_SYNC_ORIGINS=http://localhost:5183 cargo run
VITE_SYNC_URL=http://127.0.0.1:8787 npm run dev
```

## Settings

Everything is set through the environment.

| Variable                          | Default          |                                                                      |
|-----------------------------------|------------------|----------------------------------------------------------------------|
| `CLOUDMILL_SYNC_ADDR`             | `127.0.0.1:8787` | where to listen                                                      |
| `CLOUDMILL_SYNC_DATA`             | none             | the directory the data is kept in; made if missing                   |
| `CLOUDMILL_SYNC_EPHEMERAL`        | unset            | `1` keeps everything in memory instead                               |
| `CLOUDMILL_SYNC_ORIGINS`          | none             | the origins of the pages that may call, comma-separated; `*` for any |
| `CLOUDMILL_SYNC_TRUST_PROXY`      | unset            | `1` reads the caller's address from the end of `X-Forwarded-For`     |
| `CLOUDMILL_SYNC_MAX_MB`           | `0`              | the most the data directory may hold, in MiB; `0` for no limit       |
| `CLOUDMILL_SYNC_ROOMS_PER_MINUTE` | `20`             | how many rooms one address may make a minute                         |
| `CLOUDMILL_SYNC_MAX_PEERS`        | `64`             | the most people in one room at a time                                |

One of `CLOUDMILL_SYNC_DATA` and `CLOUDMILL_SYNC_EPHEMERAL` must be given: a
server that quietly kept people's work in memory would lose it at the first
restart.

## How it works

- **A shared blueprint is a room**, and a room is one Conflux workspace. Each
  component, connection, area and label is a record of its own, merged field by
  field, so two people changing different things about the same component both
  keep their change. A deletion wins over an older edit.
- **A link is the key.** There are no accounts. A room has an editing link and a
  viewing link. The server stores only a hash of each, so the data directory
  alone opens nothing. The viewing link can be worked out from the editing one,
  never the other way round.
- **Viewing is enforced here**, not only in the app: a push with a viewing link
  is answered `403`.
- **Presence** (who is here, where they point, what they have selected) lives in
  memory only and is never written down.
- **The app keeps working offline.** Every browser holds its own copy and a
  queue of what it has not yet sent. This server is where the copies meet.

## Endpoints

| Endpoint                                        | Needs                      |                                                 |
|-------------------------------------------------|----------------------------|-------------------------------------------------|
| `GET /healthz`                                  | nothing                    | `ok`                                            |
| `POST /v1/rooms`                                | nothing                    | make a room: `{room, edit, view}`               |
| `GET /v1/room`                                  | either link                | `{room, role}`: what this link opens            |
| `POST /v1/push`                                 | editing link               | Conflux; `403` for a viewing link               |
| `GET /v1/changes`, `/v1/snapshot`, `/v1/events` | either link                | Conflux                                         |
| `GET /v1/live`                                  | either link and a peer key | one stream: Conflux's events and the presence   |
| `POST /v1/presence`                             | either link and a peer key | `{state}`: say something about yourself         |

A link's token travels as `Authorization: Bearer <token>`, a peer key as
`X-CloudMill-Peer: <key>`. The key is a secret each open page makes up for
itself. The others only ever see an id derived from it, so nobody can speak as
somebody else. The Conflux endpoints are as its `PROTOCOL.md` describes them.

## Running it for real

- **Put it behind TLS.** A link is a secret, and it travels in a header. Serve
  it through a reverse proxy that terminates HTTPS, and set
  `CLOUDMILL_SYNC_TRUST_PROXY=1` there so the limit on making rooms counts the
  real caller and not the proxy. The server believes the last entry of
  `X-Forwarded-For` and nothing before it, so the proxy must add the address
  it saw to the end (CloudFront, nginx and Caddy all do) and nothing else may
  be able to reach the server's port.
- **Use HTTP/2 at the proxy.** Each open blueprint holds one long stream. Over
  HTTP/1.1 a browser allows about six connections to one host, so a person with
  many shared blueprints open in tabs would run out.
- **Do not buffer the stream.** `/v1/live` and `/v1/events` are server-sent
  events: turn response buffering off for them and allow a long read timeout.
  The server sends a comment line every 15 seconds to keep the stream open.
- **Name your origins.** Leave `CLOUDMILL_SYNC_ORIGINS` at exactly the origins
  the app is served from. `*` is for development.
- **Back up the data directory** with the server stopped, or with SQLite's own
  online backup. It holds `rooms.db` and `blueprints.db`, each with its `-wal` and
  `-shm` files beside it while the server runs.
- **Set `CLOUDMILL_SYNC_MAX_MB`** where the disk is not yours to fill. Over
  the limit the server makes no new rooms and takes no change except a
  deletion. A change it does not take is put back in the browser that made it,
  which tells the person why. Reading still works, and the size is checked
  again every 30 seconds.
- **Stop it with `SIGTERM`.** It closes the open streams and finishes what it
  is doing. A killed server loses nothing it had already answered for: every
  answered change is on disk first.

## Deploying

`deploy/` holds what a Linux machine needs besides the binary:
`cloudmill-sync.service`, a systemd unit that runs the server as a user of its
own with the network, its data directory and nothing else, and `env.example`,
its settings. The binary built by `cargo build --release` needs glibc 2.34 or
later and nothing more.

Behind Amazon CloudFront these settings matter:

- **HTTPS only** for viewers. A redirect from HTTP would let a link travel in
  the clear once before it.
- **HTTP/2, not HTTP/3.** Over HTTP/3, CloudFront tells the origin that a
  browser has let go of a stream only when the next keep-alive goes out, so
  somebody who leaves stays on the others' screens for up to 15 seconds (13.5
  measured). Over HTTP/2 the origin is told at once.
- **No caching, and every viewer header passed on** (the managed policies
  `CachingDisabled` and `AllViewerExceptHostHeader`). The link's token, the
  peer key and the page's origin all travel in headers.
- **An origin response timeout of 60 seconds.** The keep-alive every 15
  seconds stays well inside it.
- **The origin's port open to CloudFront alone**: the security group names
  CloudFront's origin-facing prefix list and nothing else.
  `CLOUDMILL_SYNC_TRUST_PROXY=1` depends on that.

To check a deployed server through whatever stands in front of it, run the
app's own collaboration code against it from the root of the repository:

```bash
SYNC_TEST_URL=https://sync.example.com npx vitest run --config vitest.sync.config.ts
```

The tests that stop and start the server are left out. A run leaves a dozen
small rooms behind on the server.

## What it does not do

- **One process.** Presence and the change signals live in that process's
  memory, and one process owns one data directory. Two copies behind a load
  balancer would not see each other's rooms. One process on a small machine
  holds a great many rooms: what it holds per connected person is one idle
  stream.
- **No accounts, and no taking a link back.** Whoever has the editing link can
  edit. To cut somebody off, start a new session and share the new link.
- **No limit per room** on how much is stored, only the limit on one record
  (256 KiB) and on the whole directory.
- **Rooms are kept until the data directory is cleared.** Nothing deletes a
  room that nobody opens any more.

## Development

```bash
cargo test                                   # unit tests and the HTTP tests
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```

From the root of the repository, `npm run test:sync` builds this server and
runs the app's own collaboration code against it, and `npm run test:e2e` starts
it beside the app for the browser tests when it has been built.
