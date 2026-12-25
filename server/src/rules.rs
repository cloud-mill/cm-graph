//! What a client may store.
//!
//! Conflux asks a validator about every change before it is merged, and a
//! change that is refused is dropped for good (the client that sent it puts
//! itself right from a snapshot). So this refuses only what must never be
//! stored, whoever sends it: records in collections a blueprint does not
//! have, records too big to be one, ids that are not ids, clocks set far
//! into the future (under last-writer-wins such a clock would win every
//! disagreement from then on), and anything new while the disk is over
//! its budget.
//!
//! It does not check that a record makes a sensible component or
//! connection. The app repairs whatever it reads, as it does for a file
//! or a link, and a room is only ever written by people who were given
//! its editing link.

use crate::Options;
use conflux_core::types::{OpKind, Operation};
use conflux_server::{BasicValidator, FnValidator, MaxClockSkew, Validator};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// The collections of a shared blueprint: one record for the blueprint
/// itself (its name and region), and one per component, connection, area
/// and label.
pub const COLLECTIONS: [&str; 5] = ["meta", "nodes", "edges", "areas", "labels"];

/// The default cap on one record, in bytes of JSON. A component with long
/// notes is a few kilobytes and a connection with a planned path a few
/// more; this is far above either and far below what would hurt.
pub const MAX_RECORD_BYTES: usize = 256 * 1024;

/// The longest id, in bytes. The app's own are ten characters; a
/// blueprint imported from a file keeps whatever ids the file had.
pub const MAX_ID_BYTES: usize = 128;

/// The rules, as Conflux takes them.
pub fn validator(options: &Options, full: Arc<AtomicBool>) -> impl Validator {
    let basic = BasicValidator {
        max_bytes: options.max_record_bytes,
        ..BasicValidator::with_collections(COLLECTIONS)
    };
    let shape = FnValidator(move |op: &Operation| shape(op, full.load(Ordering::Relaxed)));
    (basic, (MaxClockSkew::new(options.clock_skew), shape))
}

fn shape(op: &Operation, full: bool) -> Result<(), String> {
    if op.id.len() > MAX_ID_BYTES {
        return Err(format!("id longer than {MAX_ID_BYTES} bytes"));
    }
    if op.id.chars().any(char::is_control) {
        return Err("id with a control character".to_string());
    }
    if op.kind == OpKind::Put {
        // every collection is merged field by field, which needs fields
        if !op.data.as_ref().is_some_and(serde_json::Value::is_object) {
            return Err("a record must be an object".to_string());
        }
        // deletes still go through: they are how space is given back
        if full {
            return Err("the sync server is out of space".to_string());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use conflux_core::hlc::system_now_ms;
    use serde_json::{json, Value};

    fn op(collection: &str, id: &str, kind: OpKind, data: Option<Value>) -> Operation {
        Operation {
            op_id: "op-1".into(),
            collection: collection.into(),
            id: id.into(),
            kind,
            data,
            updated_at: system_now_ms() << 10,
            generation: 1,
        }
    }

    fn put(collection: &str, id: &str, data: Value) -> Operation {
        op(collection, id, OpKind::Put, Some(data))
    }

    fn rules(full: bool) -> impl Validator {
        validator(&Options::default(), Arc::new(AtomicBool::new(full)))
    }

    #[test]
    fn a_record_of_each_collection_of_a_blueprint_passes() {
        for collection in COLLECTIONS {
            assert_eq!(
                rules(false).validate(&put(collection, "n1", json!({ "x": 1 }))),
                Ok(())
            );
        }
    }

    #[test]
    fn a_collection_a_blueprint_does_not_have_is_refused() {
        let refused = rules(false).validate(&put("accounts", "n1", json!({})));
        assert!(refused.unwrap_err().contains("unknown collection"));
    }

    #[test]
    fn a_record_that_is_not_an_object_is_refused() {
        for data in [json!(null), json!(7), json!("text"), json!([1, 2])] {
            let refused = rules(false).validate(&put("nodes", "n1", data));
            assert_eq!(refused.unwrap_err(), "a record must be an object");
        }
    }

    #[test]
    fn a_record_over_the_size_cap_is_refused_and_one_at_it_passes() {
        let options = Options {
            max_record_bytes: 64,
            ..Options::default()
        };
        let rules = validator(&options, Arc::new(AtomicBool::new(false)));
        // {"notes":"…"} is 12 bytes of JSON round the text
        let fits = put("nodes", "n1", json!({ "notes": "x".repeat(52) }));
        let over = put("nodes", "n1", json!({ "notes": "x".repeat(53) }));
        assert_eq!(rules.validate(&fits), Ok(()));
        assert!(rules.validate(&over).unwrap_err().contains("exceeds cap"));
    }

    #[test]
    fn an_id_from_an_imported_file_passes_and_one_that_is_not_an_id_does_not() {
        let rules = rules(false);
        for id in [
            "a",
            "web server 1",
            "näme.with/odd:chars",
            &"x".repeat(MAX_ID_BYTES),
        ] {
            assert_eq!(
                rules.validate(&put("nodes", id, json!({}))),
                Ok(()),
                "{id:?}"
            );
        }
        assert!(rules.validate(&put("nodes", "", json!({}))).is_err());
        assert!(rules
            .validate(&put("nodes", &"x".repeat(MAX_ID_BYTES + 1), json!({})))
            .is_err());
        assert!(rules
            .validate(&put("nodes", "line\nbreak", json!({})))
            .is_err());
    }

    #[test]
    fn a_clock_far_in_the_future_is_refused() {
        let mut ahead = put("nodes", "n1", json!({}));
        ahead.updated_at = (system_now_ms() + 60 * 60 * 1000) << 10;
        assert!(rules(false)
            .validate(&ahead)
            .unwrap_err()
            .contains("ahead of the server clock"));
        // a few seconds of drift is ordinary
        let mut near = put("nodes", "n1", json!({}));
        near.updated_at = (system_now_ms() + 5_000) << 10;
        assert_eq!(rules(false).validate(&near), Ok(()));
    }

    #[test]
    fn a_full_server_refuses_what_is_new_and_still_takes_deletes() {
        let rules = rules(true);
        let refused = rules.validate(&put("nodes", "n1", json!({})));
        assert_eq!(refused.unwrap_err(), "the sync server is out of space");
        assert_eq!(
            rules.validate(&op("nodes", "n1", OpKind::Delete, None)),
            Ok(())
        );
    }
}
