//! A limit on how often one caller may do something: here, make a room.
//!
//! Making a room needs no token, so it is the one thing anybody on the
//! internet can ask this server to write to disk. Each caller has an
//! allowance that fills at a steady rate up to one minute's worth; making
//! a room spends one unit, and a caller with none left is told how long
//! to wait.

use std::collections::HashMap;
use std::hash::Hash;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Callers remembered before the table is looked through for ones whose
/// allowance has long since refilled.
const PRUNE_AT: usize = 4096;

struct Bucket {
    left: f64,
    at: Instant,
}

/// An allowance per caller, keyed by whatever tells callers apart.
pub struct Limiter<K> {
    /// The most a caller can have saved up.
    burst: f64,
    /// Units regained per second.
    rate: f64,
    buckets: Mutex<HashMap<K, Bucket>>,
}

impl<K: Hash + Eq> Limiter<K> {
    /// `n` a minute for each caller, all of which may be spent at once.
    /// Zero allows nothing.
    pub fn per_minute(n: u32) -> Self {
        Self {
            burst: f64::from(n),
            rate: f64::from(n) / 60.0,
            buckets: Mutex::new(HashMap::new()),
        }
    }

    /// Spend one unit of `caller`'s allowance, or say how long until there is one.
    pub fn take(&self, caller: K) -> Result<(), Duration> {
        self.take_at(caller, Instant::now())
    }

    fn take_at(&self, caller: K, now: Instant) -> Result<(), Duration> {
        if self.burst < 1.0 {
            return Err(Duration::from_secs(60));
        }
        let mut buckets = self.buckets.lock().expect("limiter poisoned");
        if buckets.len() >= PRUNE_AT {
            // a caller whose allowance is full again is the same as one never seen
            let (burst, rate) = (self.burst, self.rate);
            buckets.retain(|_, b| b.left + now.duration_since(b.at).as_secs_f64() * rate < burst);
        }
        let bucket = buckets.entry(caller).or_insert(Bucket {
            left: self.burst,
            at: now,
        });
        let regained = now.duration_since(bucket.at).as_secs_f64() * self.rate;
        bucket.left = (bucket.left + regained).min(self.burst);
        bucket.at = now;
        if bucket.left >= 1.0 {
            bucket.left -= 1.0;
            Ok(())
        } else {
            Err(Duration::from_secs_f64((1.0 - bucket.left) / self.rate))
        }
    }

    #[cfg(test)]
    fn remembered(&self) -> usize {
        self.buckets.lock().unwrap().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_caller_may_spend_a_minutes_worth_at_once_and_then_must_wait() {
        let limiter = Limiter::per_minute(3);
        let now = Instant::now();
        for _ in 0..3 {
            assert_eq!(limiter.take_at("a", now), Ok(()));
        }
        let wait = limiter.take_at("a", now).unwrap_err();
        // one unit comes back every twenty seconds
        assert!((wait.as_secs_f64() - 20.0).abs() < 0.01, "{wait:?}");
    }

    #[test]
    fn the_allowance_comes_back_with_time_and_no_further_than_it_started() {
        let limiter = Limiter::per_minute(3);
        let now = Instant::now();
        for _ in 0..3 {
            limiter.take_at("a", now).unwrap();
        }
        assert!(limiter.take_at("a", now + Duration::from_secs(19)).is_err());
        assert_eq!(limiter.take_at("a", now + Duration::from_secs(21)), Ok(()));
        // a long absence does not save up more than a minute's worth
        let later = now + Duration::from_secs(3600);
        for _ in 0..3 {
            assert_eq!(limiter.take_at("a", later), Ok(()));
        }
        assert!(limiter.take_at("a", later).is_err());
    }

    #[test]
    fn callers_do_not_spend_each_others_allowance() {
        let limiter = Limiter::per_minute(1);
        let now = Instant::now();
        assert_eq!(limiter.take_at("a", now), Ok(()));
        assert!(limiter.take_at("a", now).is_err());
        assert_eq!(limiter.take_at("b", now), Ok(()));
    }

    #[test]
    fn a_limit_of_zero_allows_nothing() {
        let limiter = Limiter::per_minute(0);
        assert!(limiter.take("a").is_err());
        assert_eq!(limiter.remembered(), 0);
    }

    #[test]
    fn callers_whose_allowance_has_refilled_are_forgotten() {
        let limiter = Limiter::per_minute(60);
        let now = Instant::now();
        for caller in 0..PRUNE_AT {
            limiter.take_at(caller, now).unwrap();
        }
        assert_eq!(limiter.remembered(), PRUNE_AT);
        // a second each is all it takes to be whole again at one a second
        limiter
            .take_at(PRUNE_AT, now + Duration::from_secs(2))
            .unwrap();
        assert_eq!(limiter.remembered(), 1);
    }

    #[test]
    fn callers_still_short_are_kept_when_the_table_is_looked_through() {
        let limiter = Limiter::per_minute(60);
        let now = Instant::now();
        for caller in 0..PRUNE_AT {
            limiter.take_at(caller, now).unwrap();
        }
        // spend caller 0 right down, so it has not refilled a second later
        for _ in 0..59 {
            limiter.take_at(0, now).unwrap();
        }
        limiter
            .take_at(PRUNE_AT, now + Duration::from_secs(2))
            .unwrap();
        assert_eq!(limiter.remembered(), 2);
        assert!(limiter.take_at(0, now + Duration::from_secs(2)).is_ok());
    }
}
