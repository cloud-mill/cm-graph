//! Rooms: who may reach which workspace.
//!
//! There are no accounts. A room is one shared blueprint (one Conflux
//! workspace), and whoever holds one of its two links may use it: the
//! editing link to read and write, the viewing link to read. A link is a
//! token of the form `<room>.<e|v><secret>`. The letter only says which of
//! the two secrets is meant; what the token allows is decided here, by
//! which stored secret it matches.
//!
//! The viewing secret is made from the editing one ([`view_secret`]), so
//! whoever can edit a room can also hand out its viewing link, without
//! asking the server and without the server having kept it. It does not
//! work the other way: the editing secret cannot be got from the viewing one.
//!
//! The server never keeps a secret, only a SHA-256 of it: a copy of the
//! database does not open any room. The editing secret is 192 random
//! bits, so there is nothing to gain from a slow hash.
//!
//! Every room is held in memory as well as in the database, so that
//! checking a token never waits on the disk and a token for a room that
//! does not exist costs nothing but a map lookup.

use rusqlite::Connection;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// Hex digits in a room id (128 bits).
const ROOM_LEN: usize = 32;
/// Hex digits in a secret (192 bits).
const SECRET_LEN: usize = 48;

/// What a token allows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    /// Read and write.
    Edit,
    /// Read only.
    View,
}

/// A token that was accepted: the room it opens and what it allows there.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Grant {
    /// The room, which is also the Conflux workspace id.
    pub room: String,
    /// What the holder may do.
    pub role: Role,
}

/// A room just made, with the only copy of its two tokens there will ever be.
#[derive(Clone, Debug, serde::Serialize)]
pub struct Created {
    /// The room id.
    pub room: String,
    /// The token that may read and write.
    pub edit: String,
    /// The token that may only read.
    pub view: String,
}

/// Why the registry could not do what was asked.
#[derive(Debug, thiserror::Error)]
pub enum RoomsError {
    /// The database failed.
    #[error("room database: {0}")]
    Db(#[from] rusqlite::Error),
    /// The operating system gave no random bytes.
    #[error("no randomness available: {0}")]
    Random(String),
}

struct Keys {
    edit: [u8; 32],
    view: [u8; 32],
}

/// The registry of rooms. Cheap to share behind an `Arc`.
pub struct Rooms {
    db: Mutex<Connection>,
    known: RwLock<HashMap<String, Keys>>,
}

impl Rooms {
    /// Open (or create) the registry in a file, and read every room into memory.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, RoomsError> {
        Self::with(Connection::open(path)?)
    }

    /// A registry that is gone when the process is. For tests and for
    /// running without a data directory.
    pub fn in_memory() -> Result<Self, RoomsError> {
        Self::with(Connection::open_in_memory()?)
    }

    fn with(db: Connection) -> Result<Self, RoomsError> {
        // A room that was handed out must still be there after a power
        // cut: its links are the only way in, and nobody can ask for them twice.
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "synchronous", "FULL")?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS rooms (
                room       TEXT PRIMARY KEY,
                edit_hash  BLOB NOT NULL,
                view_hash  BLOB NOT NULL,
                created_at INTEGER NOT NULL
            ) WITHOUT ROWID;",
        )?;
        let mut known = HashMap::new();
        {
            let mut stmt = db.prepare("SELECT room, edit_hash, view_hash FROM rooms")?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Vec<u8>>(1)?,
                    row.get::<_, Vec<u8>>(2)?,
                ))
            })?;
            for row in rows {
                let (room, edit, view) = row?;
                // A row that was damaged opens nothing, and stops nothing else from loading.
                if let (Ok(edit), Ok(view)) = (edit.try_into(), view.try_into()) {
                    known.insert(room, Keys { edit, view });
                }
            }
        }
        Ok(Self {
            db: Mutex::new(db),
            known: RwLock::new(known),
        })
    }

    /// How many rooms there are.
    pub fn len(&self) -> usize {
        self.known.read().expect("room table poisoned").len()
    }

    /// Whether there are no rooms at all.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Make a room. It is written to the database before its tokens are
    /// returned, so a token that was given out is never one the server
    /// has forgotten. This blocks on the disk: call it off the async threads.
    pub fn create(&self) -> Result<Created, RoomsError> {
        let room = random_hex(ROOM_LEN / 2)?;
        let edit_secret = random_hex(SECRET_LEN / 2)?;
        let view_secret = view_secret(&room, &edit_secret);
        let keys = Keys {
            edit: digest(Role::Edit, &room, &edit_secret),
            view: digest(Role::View, &room, &view_secret),
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        self.db.lock().expect("room database poisoned").execute(
            "INSERT INTO rooms (room, edit_hash, view_hash, created_at) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![room, keys.edit.as_slice(), keys.view.as_slice(), now],
        )?;
        self.known
            .write()
            .expect("room table poisoned")
            .insert(room.clone(), keys);
        Ok(Created {
            edit: format!("{room}.e{edit_secret}"),
            view: format!("{room}.v{view_secret}"),
            room,
        })
    }

    /// What a bearer token allows, or `None` if it opens nothing. Never
    /// touches the disk.
    pub fn grant(&self, token: &str) -> Option<Grant> {
        let (room, rest) = token.split_once('.')?;
        if room.len() != ROOM_LEN || rest.len() != SECRET_LEN + 1 || !rest.is_ascii() {
            return None;
        }
        let (letter, secret) = rest.split_at(1);
        let role = match letter {
            "e" => Role::Edit,
            "v" => Role::View,
            _ => return None,
        };
        let known = self.known.read().expect("room table poisoned");
        let keys = known.get(room)?;
        let stored = match role {
            Role::Edit => &keys.edit,
            Role::View => &keys.view,
        };
        same(stored, &digest(role, room, secret)).then(|| Grant {
            room: room.to_string(),
            role,
        })
    }
}

/// The viewing secret of a room, from its editing secret: the first 48
/// hex digits of `SHA-256("view-of:" + room + ":" + edit secret)`. The app
/// does the same sum to show an editor the viewing link (`viewToken` in
/// src/collab/links.ts): the two must agree, and a test on each side holds
/// them to the same worked example.
pub fn view_secret(room: &str, edit_secret: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"view-of:");
    hasher.update(room.as_bytes());
    hasher.update(b":");
    hasher.update(edit_secret.as_bytes());
    hex(&hasher.finalize())[..SECRET_LEN].to_string()
}

/// What is stored for a secret. The role and the room are hashed with it,
/// so a hash copied to another row or column of the table opens nothing.
fn digest(role: Role, room: &str, secret: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(match role {
        Role::Edit => b"edit:".as_slice(),
        Role::View => b"view:".as_slice(),
    });
    hasher.update(room.as_bytes());
    hasher.update(b":");
    hasher.update(secret.as_bytes());
    hasher.finalize().into()
}

/// Compared without stopping at the first difference, so the time it
/// takes says nothing about how much of a guess was right.
fn same(a: &[u8; 32], b: &[u8; 32]) -> bool {
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// `bytes` random bytes from the operating system, as lowercase hex.
pub(crate) fn random_hex(bytes: usize) -> Result<String, RoomsError> {
    let mut buf = vec![0u8; bytes];
    getrandom::getrandom(&mut buf).map_err(|e| RoomsError::Random(e.to_string()))?;
    Ok(hex(&buf))
}

/// Lowercase hex.
pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 15) as usize] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_room_opens_with_each_of_its_tokens_and_nothing_else() {
        let rooms = Rooms::in_memory().unwrap();
        let made = rooms.create().unwrap();
        assert_eq!(
            rooms.grant(&made.edit),
            Some(Grant {
                room: made.room.clone(),
                role: Role::Edit
            })
        );
        assert_eq!(
            rooms.grant(&made.view),
            Some(Grant {
                room: made.room.clone(),
                role: Role::View
            })
        );
        assert_eq!(rooms.len(), 1);
    }

    #[test]
    fn the_viewing_token_can_be_worked_out_from_the_editing_one() {
        let rooms = Rooms::in_memory().unwrap();
        let made = rooms.create().unwrap();
        let secret = &made.edit.split_once('.').unwrap().1[1..];
        assert_eq!(
            made.view,
            format!("{}.v{}", made.room, view_secret(&made.room, secret))
        );
        // the worked example src/collab/links.test.ts checks the app against
        assert_eq!(
            view_secret(&"ab".repeat(16), &"cd".repeat(24)),
            "f4168058df34001cce5d393caad3bb3571e7d4be6f055adb"
        );
    }

    #[test]
    fn the_letter_in_a_token_cannot_raise_what_it_allows() {
        let rooms = Rooms::in_memory().unwrap();
        let made = rooms.create().unwrap();
        // the viewing secret, presented as if it were the editing one
        let forged = made.view.replacen(".v", ".e", 1);
        assert_eq!(rooms.grant(&forged), None);
        let forged = made.edit.replacen(".e", ".v", 1);
        assert_eq!(rooms.grant(&forged), None);
    }

    #[test]
    fn a_token_of_one_room_does_not_open_another() {
        let rooms = Rooms::in_memory().unwrap();
        let a = rooms.create().unwrap();
        let b = rooms.create().unwrap();
        let secret = a.edit.split_once('.').unwrap().1;
        assert_eq!(rooms.grant(&format!("{}.{secret}", b.room)), None);
    }

    #[test]
    fn anything_that_is_not_a_token_opens_nothing() {
        let rooms = Rooms::in_memory().unwrap();
        let made = rooms.create().unwrap();
        let unknown = format!("{}.e{}", "0".repeat(ROOM_LEN), "0".repeat(SECRET_LEN));
        let long = format!("{}0", made.edit);
        let odd = made.edit.replacen(".e", ".x", 1);
        // multi-byte text of the right length in bytes must not split a character
        let wide = format!("{}.e{}", made.room, "é".repeat(SECRET_LEN / 2));
        for token in ["", ".", "dev", &made.room, &unknown, &long, &odd, &wide] {
            assert_eq!(rooms.grant(token), None, "{token:?}");
        }
    }

    #[test]
    fn rooms_and_their_tokens_survive_reopening_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rooms.db");
        let made = Rooms::open(&path).unwrap().create().unwrap();
        let again = Rooms::open(&path).unwrap();
        assert_eq!(again.len(), 1);
        assert_eq!(again.grant(&made.edit).map(|g| g.role), Some(Role::Edit));
        assert_eq!(again.grant(&made.view).map(|g| g.role), Some(Role::View));
    }

    #[test]
    fn what_is_stored_is_not_a_secret() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rooms.db");
        let made = Rooms::open(&path).unwrap().create().unwrap();
        let secret = &made.edit.split_once('.').unwrap().1[1..];
        let db = Connection::open(&path).unwrap();
        let stored: Vec<u8> = db
            .query_row("SELECT edit_hash FROM rooms", [], |row| row.get(0))
            .unwrap();
        assert_eq!(stored.len(), 32);
        assert!(!hex(&stored).contains(secret));
        assert_ne!(stored, secret.as_bytes());
    }

    #[test]
    fn a_damaged_row_opens_nothing_and_the_rest_still_load() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rooms.db");
        let made = Rooms::open(&path).unwrap().create().unwrap();
        Connection::open(&path)
            .unwrap()
            .execute(
                "INSERT INTO rooms (room, edit_hash, view_hash, created_at) VALUES ('short', x'00', x'00', 0)",
                [],
            )
            .unwrap();
        let again = Rooms::open(&path).unwrap();
        assert_eq!(again.len(), 1);
        assert!(again.grant(&made.edit).is_some());
    }

    #[test]
    fn every_room_and_secret_is_different() {
        let rooms = Rooms::in_memory().unwrap();
        let mut seen = std::collections::HashSet::new();
        for _ in 0..200 {
            let made = rooms.create().unwrap();
            assert!(seen.insert(made.room.clone()));
            assert!(seen.insert(made.edit));
            assert!(seen.insert(made.view));
        }
    }
}
