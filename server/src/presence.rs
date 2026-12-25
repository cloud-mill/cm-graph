//! Presence: who is in a room now, and what each of them last said about
//! themselves (a name, a colour, where their pointer is, what they have
//! selected). None of it is kept: it lives in memory for as long as the
//! person's stream is open, and a restart forgets it all, which is right,
//! since every stream ends with the process and each client says who it is
//! again when it reconnects.
//!
//! This is deliberately not in Conflux. Conflux syncs records that must
//! not be lost; a pointer position is worthless a second later, and
//! putting it through an ordered, durable feed would only slow down the
//! data that matters.
//!
//! What a peer says about itself is opaque here: any JSON, up to a size
//! cap. The messages a room's streams carry, each one JSON object:
//!
//! - `{"type":"roster","you":id,"peers":[{"id","role","state"}]}` to a
//!   stream when it opens, and again if it fell too far behind to be sent
//!   every message: everyone else who has said something about themselves.
//! - `{"type":"presence","id","role","state"}` when a peer says something.
//! - `{"type":"left","id"}` when a peer's stream closes or it goes quiet.

use crate::rooms::Role;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

/// Messages a stream may fall behind by before it is sent the roster
/// instead of what it missed.
const BACKLOG: usize = 256;

/// A message as it goes on the wire: encoded once, shared by every stream.
pub type Message = Arc<str>;

struct Peer {
    /// Which of this peer's streams is the current one: a peer that
    /// reconnects opens its new stream before the old one is torn down.
    stream: u64,
    role: Role,
    /// `None` until the peer has said something about itself.
    state: Option<Value>,
    heard: Instant,
}

struct Room {
    peers: HashMap<String, Peer>,
    tx: broadcast::Sender<Message>,
}

/// Why a stream could not join.
#[derive(Debug, PartialEq, Eq)]
pub enum JoinError {
    /// The room already has as many peers as the server allows.
    Full,
}

/// Every room's presence. Cheap to share behind an `Arc`.
pub struct Hub {
    rooms: Mutex<HashMap<String, Room>>,
    max_peers: usize,
    next_stream: Mutex<u64>,
}

/// One stream's place in a room. Dropping it takes the peer out, unless
/// the peer has opened a newer stream since.
pub struct Seat {
    hub: Arc<Hub>,
    room: String,
    id: String,
    stream: u64,
    /// The room's messages from the moment of joining.
    pub messages: broadcast::Receiver<Message>,
}

impl Seat {
    /// The room as it is now, for this peer: sent first, and again
    /// whenever the stream has fallen behind.
    pub fn roster(&self) -> Message {
        self.hub.roster(&self.room, &self.id)
    }
}

impl Drop for Seat {
    fn drop(&mut self) {
        self.hub.leave(&self.room, &self.id, self.stream);
    }
}

impl Hub {
    /// A hub whose rooms hold at most `max_peers` each.
    pub fn new(max_peers: usize) -> Self {
        Self {
            rooms: Mutex::new(HashMap::new()),
            max_peers,
            next_stream: Mutex::new(0),
        }
    }

    /// Take a seat in a room. The peer is counted from now, but the
    /// others are told about it only once it says something.
    pub fn join(self: &Arc<Self>, room: &str, id: &str, role: Role) -> Result<Seat, JoinError> {
        let stream = {
            let mut next = self.next_stream.lock().expect("stream counter poisoned");
            *next += 1;
            *next
        };
        let mut rooms = self.rooms.lock().expect("presence table poisoned");
        let entry = rooms.entry(room.to_string()).or_insert_with(|| Room {
            peers: HashMap::new(),
            tx: broadcast::channel(BACKLOG).0,
        });
        match entry.peers.get_mut(id) {
            // the same peer again: its new stream takes over, and what it had said stands
            Some(peer) => {
                peer.stream = stream;
                peer.role = role;
                peer.heard = Instant::now();
            }
            None => {
                if entry.peers.len() >= self.max_peers {
                    if entry.peers.is_empty() {
                        rooms.remove(room);
                    }
                    return Err(JoinError::Full);
                }
                entry.peers.insert(
                    id.to_string(),
                    Peer {
                        stream,
                        role,
                        state: None,
                        heard: Instant::now(),
                    },
                );
            }
        }
        Ok(Seat {
            hub: self.clone(),
            room: room.to_string(),
            id: id.to_string(),
            stream,
            messages: entry.tx.subscribe(),
        })
    }

    /// Record what a peer says about itself and tell the room. False if
    /// the peer has no seat there (its stream is not open), in which case
    /// nothing is kept: presence exists only while someone is connected.
    pub fn say(&self, room: &str, id: &str, state: Value) -> bool {
        let mut rooms = self.rooms.lock().expect("presence table poisoned");
        let Some(entry) = rooms.get_mut(room) else {
            return false;
        };
        let Some(peer) = entry.peers.get_mut(id) else {
            return false;
        };
        peer.heard = Instant::now();
        let message = json!({ "type": "presence", "id": id, "role": peer.role, "state": state });
        peer.state = Some(state);
        // no receivers is not a failure: the peer may be alone
        let _ = entry.tx.send(message.to_string().into());
        true
    }

    /// Everyone in the room who has said something, except `me`.
    fn roster(&self, room: &str, me: &str) -> Message {
        let rooms = self.rooms.lock().expect("presence table poisoned");
        let peers: Vec<Value> = rooms
            .get(room)
            .map(|entry| {
                entry
                    .peers
                    .iter()
                    .filter(|(id, _)| id.as_str() != me)
                    .filter_map(|(id, peer)| {
                        let state = peer.state.as_ref()?;
                        Some(json!({ "id": id, "role": peer.role, "state": state }))
                    })
                    .collect()
            })
            .unwrap_or_default();
        json!({ "type": "roster", "you": me, "peers": peers })
            .to_string()
            .into()
    }

    fn leave(&self, room: &str, id: &str, stream: u64) {
        let mut rooms = self.rooms.lock().expect("presence table poisoned");
        let Some(entry) = rooms.get_mut(room) else {
            return;
        };
        // an older stream of a peer that has since reconnected leaves nothing
        if entry
            .peers
            .get(id)
            .is_some_and(|peer| peer.stream == stream)
        {
            Self::remove(entry, id);
        }
        if entry.peers.is_empty() {
            rooms.remove(room);
        }
    }

    fn remove(entry: &mut Room, id: &str) {
        if let Some(peer) = entry.peers.remove(id) {
            // a peer that never said anything was never announced
            if peer.state.is_some() {
                let _ = entry
                    .tx
                    .send(json!({ "type": "left", "id": id }).to_string().into());
            }
        }
    }

    /// Forget what peers that have not been heard from for `quiet` said,
    /// and tell their rooms they left. A stream that died without closing
    /// (a laptop lid, a dropped network) is only noticed by the operating
    /// system minutes later; clients repeat themselves every few seconds,
    /// so silence is the quicker sign. A peer whose stream is still open
    /// keeps its seat and is shown again the moment it speaks.
    pub fn sweep(&self, quiet: Duration) -> usize {
        let now = Instant::now();
        let mut rooms = self.rooms.lock().expect("presence table poisoned");
        let mut gone = 0;
        for entry in rooms.values_mut() {
            for (id, peer) in entry.peers.iter_mut() {
                if peer.state.is_some() && now.duration_since(peer.heard) > quiet {
                    peer.state = None;
                    gone += 1;
                    let _ = entry
                        .tx
                        .send(json!({ "type": "left", "id": id }).to_string().into());
                }
            }
        }
        gone
    }

    /// How many peers have a seat in a room.
    pub fn count(&self, room: &str) -> usize {
        let rooms = self.rooms.lock().expect("presence table poisoned");
        rooms.get(room).map_or(0, |entry| entry.peers.len())
    }

    /// How many rooms have anyone in them.
    pub fn rooms(&self) -> usize {
        self.rooms.lock().expect("presence table poisoned").len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(message: &Message) -> Value {
        serde_json::from_str(message).unwrap()
    }

    fn next(seat: &mut Seat) -> Value {
        parsed(&seat.messages.try_recv().expect("a message was waiting"))
    }

    #[test]
    fn what_a_peer_says_reaches_the_others_in_its_room_only() {
        let hub = Arc::new(Hub::new(8));
        let mut ann = hub.join("r1", "ann", Role::Edit).unwrap();
        let mut bob = hub.join("r1", "bob", Role::View).unwrap();
        let mut eve = hub.join("r2", "eve", Role::Edit).unwrap();

        assert!(hub.say("r1", "ann", json!({ "name": "Ann" })));
        let seen = next(&mut bob);
        assert_eq!(
            seen,
            json!({ "type": "presence", "id": "ann", "role": "edit", "state": { "name": "Ann" } })
        );
        // the speaker's own stream carries it too: clients drop what is theirs by id
        assert_eq!(next(&mut ann), seen);
        assert!(eve.messages.try_recv().is_err());
    }

    #[test]
    fn the_roster_is_everyone_else_who_has_spoken() {
        let hub = Arc::new(Hub::new(8));
        let ann = hub.join("r1", "ann", Role::Edit).unwrap();
        let _bob = hub.join("r1", "bob", Role::View).unwrap();
        let _cat = hub.join("r1", "cat", Role::Edit).unwrap();
        hub.say("r1", "ann", json!(1));
        hub.say("r1", "bob", json!(2));

        let roster = parsed(&ann.roster());
        assert_eq!(roster["type"], "roster");
        assert_eq!(roster["you"], "ann");
        // not herself, and not cat, who has a seat but has said nothing
        assert_eq!(
            roster["peers"],
            json!([{ "id": "bob", "role": "view", "state": 2 }])
        );
    }

    #[test]
    fn closing_a_stream_tells_the_room_and_empties_it() {
        let hub = Arc::new(Hub::new(8));
        let ann = hub.join("r1", "ann", Role::Edit).unwrap();
        let mut bob = hub.join("r1", "bob", Role::Edit).unwrap();
        hub.say("r1", "ann", json!({}));
        let _ = next(&mut bob);

        drop(ann);
        assert_eq!(next(&mut bob), json!({ "type": "left", "id": "ann" }));
        assert_eq!(hub.count("r1"), 1);
        drop(bob);
        assert_eq!(hub.rooms(), 0, "a room nobody is in is not kept");
    }

    #[test]
    fn a_peer_that_never_spoke_leaves_without_a_word() {
        let hub = Arc::new(Hub::new(8));
        let ann = hub.join("r1", "ann", Role::Edit).unwrap();
        let mut bob = hub.join("r1", "bob", Role::Edit).unwrap();
        drop(ann);
        assert!(bob.messages.try_recv().is_err());
    }

    #[test]
    fn a_reconnecting_peer_keeps_its_seat_when_its_old_stream_closes() {
        let hub = Arc::new(Hub::new(8));
        let old = hub.join("r1", "ann", Role::Edit).unwrap();
        let mut bob = hub.join("r1", "bob", Role::Edit).unwrap();
        hub.say("r1", "ann", json!("here"));
        let _ = next(&mut bob);

        let _new = hub.join("r1", "ann", Role::Edit).unwrap();
        drop(old);
        assert!(bob.messages.try_recv().is_err(), "nobody is told she left");
        assert_eq!(hub.count("r1"), 2);
        // and what she had said is still what a newcomer is shown
        let cat = hub.join("r1", "cat", Role::Edit).unwrap();
        assert_eq!(parsed(&cat.roster())["peers"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_full_room_takes_nobody_new_but_lets_its_own_reconnect() {
        let hub = Arc::new(Hub::new(2));
        let _ann = hub.join("r1", "ann", Role::Edit).unwrap();
        let _bob = hub.join("r1", "bob", Role::Edit).unwrap();
        assert_eq!(
            hub.join("r1", "cat", Role::Edit).err(),
            Some(JoinError::Full)
        );
        assert!(hub.join("r1", "ann", Role::Edit).is_ok());
        // another room is not affected
        assert!(hub.join("r2", "cat", Role::Edit).is_ok());
    }

    #[test]
    fn a_room_that_allows_nobody_is_not_left_behind_empty() {
        let hub = Arc::new(Hub::new(0));
        assert_eq!(
            hub.join("r1", "ann", Role::Edit).err(),
            Some(JoinError::Full)
        );
        assert_eq!(hub.rooms(), 0);
    }

    #[test]
    fn speaking_without_a_seat_is_not_kept() {
        let hub = Arc::new(Hub::new(8));
        assert!(!hub.say("r1", "ann", json!(1)));
        let _bob = hub.join("r1", "bob", Role::Edit).unwrap();
        assert!(!hub.say("r1", "ann", json!(1)));
        assert_eq!(hub.count("r1"), 1);
    }

    #[test]
    fn a_peer_gone_quiet_is_taken_off_the_roster_until_it_speaks_again() {
        let hub = Arc::new(Hub::new(8));
        let _ann = hub.join("r1", "ann", Role::Edit).unwrap();
        let mut bob = hub.join("r1", "bob", Role::Edit).unwrap();
        hub.say("r1", "ann", json!("here"));
        let _ = next(&mut bob);

        assert_eq!(
            hub.sweep(Duration::from_secs(60)),
            0,
            "heard from a moment ago"
        );
        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(hub.sweep(Duration::ZERO), 1);
        assert_eq!(next(&mut bob), json!({ "type": "left", "id": "ann" }));
        assert_eq!(parsed(&bob.roster())["peers"], json!([]));
        assert_eq!(
            hub.sweep(Duration::ZERO),
            0,
            "said once, not on every sweep"
        );

        hub.say("r1", "ann", json!("back"));
        assert_eq!(next(&mut bob)["state"], "back");
    }
}
