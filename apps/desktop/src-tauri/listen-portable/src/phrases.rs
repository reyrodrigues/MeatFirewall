//! Cuts sound into phrases by loudness alone, so that the model only runs while somebody speaks.
//! The same rules as the Mac helper's.

pub enum Step<'a> {
    /// What has been said until now, now and then.
    SoFar(&'a [f32]),
    /// A phrase, and the pause after it.
    Said(&'a [f32]),
}

/// 40 ms.
const PER_SECOND: usize = 25;
/// Kept from before the phrase was noticed, so its first syllable is there: 0.6 s.
const BEFORE: usize = 15;
/// A pause this long ends it: 0.6 s.
const PAUSE: usize = 15;
const LONGEST: usize = 30 * PER_SECOND;
const SO_FAR_EVERY: usize = 15;
/// Sliding window for `SoFar` partials: 3 s, keeping partial decode O(1) while `Said` covers the full phrase.
/// During long dictations (>3 s), live captions show only the last ~3 s and may start mid-word.
const SO_FAR_WINDOW: usize = 3 * PER_SECOND;

struct Ear {
    floor: f32,
}

impl Ear {
    fn is_loud(&mut self, frame: &[f32]) -> bool {
        let level = (frame.iter().map(|s| s * s).sum::<f32>() / frame.len().max(1) as f32).sqrt();
        // Follows a quieter room at once and a louder one slowly.
        self.floor = if level < self.floor {
            level.max(0.0005)
        } else {
            (self.floor * 1.005).min(0.05)
        };
        level > (self.floor * 3.0).max(0.004)
    }
}

pub struct Phrases {
    frame: usize,
    ear: Ear,
    /// Not yet a whole frame.
    rest: Vec<f32>,
    /// The phrase, or what came just before one.
    sound: Vec<f32>,
    speaking: bool,
    loud_run: usize,
    quiet: usize,
    length: usize,
}

impl Phrases {
    pub fn new(rate: u32) -> Self {
        Self {
            frame: (rate as usize / PER_SECOND).max(1),
            ear: Ear { floor: 0.003 },
            rest: vec![],
            sound: vec![],
            speaking: false,
            loud_run: 0,
            quiet: 0,
            length: 0,
        }
    }

    pub fn push(&mut self, samples: &[f32], take: &mut impl FnMut(Step)) {
        self.rest.extend_from_slice(samples);
        let rest = std::mem::take(&mut self.rest);
        let mut frames = rest.chunks_exact(self.frame);
        for frame in &mut frames {
            self.hear(frame, take);
        }
        self.rest = frames.remainder().to_vec();
    }

    fn hear(&mut self, frame: &[f32], take: &mut impl FnMut(Step)) {
        let loud = self.ear.is_loud(frame);
        self.sound.extend_from_slice(frame);
        if !self.speaking {
            let keep = BEFORE * self.frame;
            if self.sound.len() > keep {
                self.sound.drain(..self.sound.len() - keep);
            }
            self.loud_run = if loud { self.loud_run + 1 } else { 0 };
            // Two in a row: a click is one.
            if self.loud_run >= 2 {
                (self.speaking, self.quiet, self.length) = (true, 0, 0);
            }
            return;
        }
        self.length += 1;
        self.quiet = if loud { 0 } else { self.quiet + 1 };
        if self.quiet >= PAUSE || self.length >= LONGEST {
            self.end(take);
        } else if self.length.is_multiple_of(SO_FAR_EVERY) {
            let start = self.sound.len().saturating_sub(SO_FAR_WINDOW * self.frame);
            take(Step::SoFar(&self.sound[start..]));
        }
    }

    pub fn end(&mut self, take: &mut impl FnMut(Step)) {
        if self.speaking {
            take(Step::Said(&self.sound));
        }
        self.sound.clear();
        (self.speaking, self.loud_run) = (false, 0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 16_000;
    fn tone(seconds: f32, level: f32) -> Vec<f32> {
        (0..(seconds * RATE as f32) as usize)
            .map(|i| (i as f32 * 0.2).sin() * level)
            .collect()
    }
    /// The length in seconds of every phrase found, fed in pieces of `piece` samples.
    fn said(sound: &[f32], piece: usize) -> Vec<f32> {
        let (mut phrases, mut found) = (Phrases::new(RATE), vec![]);
        let mut take = |step: Step| {
            if let Step::Said(audio) = step {
                found.push(audio.len() as f32 / RATE as f32);
            }
        };
        for part in sound.chunks(piece) {
            phrases.push(part, &mut take);
        }
        phrases.end(&mut take);
        found
    }

    #[test]
    fn two_phrases_whatever_the_size_of_the_pieces() {
        let sound = [
            tone(1.0, 0.001),
            tone(0.5, 0.2),
            tone(1.0, 0.001),
            tone(0.8, 0.2),
            tone(1.0, 0.001),
        ]
        .concat();
        let found = said(&sound, 640);
        assert_eq!(found.len(), 2);
        assert!(found[0] > 1.0 && found[0] < 1.8, "{found:?}");
        assert_eq!(found, said(&sound, 160));
        assert_eq!(found, said(&sound, 5_001));
    }

    #[test]
    fn silence_and_a_click_are_nothing() {
        assert!(said(&tone(3.0, 0.001), 640).is_empty());
        assert!(said(&[tone(1.0, 0.0), tone(0.03, 0.5), tone(1.0, 0.0)].concat(), 640).is_empty());
    }

    #[test]
    fn someone_who_does_not_stop_is_cut_at_30_seconds() {
        assert_eq!(said(&tone(45.0, 0.5), 640).len(), 2);
    }

    #[test]
    fn partials_stay_bounded_while_final_phrase_keeps_everything() {
        let sound = tone(30.0, 0.5);
        let mut phrases = Phrases::new(RATE);
        let max_partial = SO_FAR_WINDOW * (RATE as usize / PER_SECOND);
        let mut partials = vec![];
        let mut finals = vec![];
        let mut take = |step: Step| match step {
            Step::SoFar(audio) => partials.push(audio.len()),
            Step::Said(audio) => finals.push(audio.len()),
        };
        for part in sound.chunks(640) {
            phrases.push(part, &mut take);
        }
        phrases.end(&mut take);
        assert!(partials.len() > 10, "expected many partials, got {}", partials.len());
        assert!(
            partials.iter().all(|&len| len <= max_partial),
            "partial exceeded 3 s window: {partials:?}"
        );
        assert_eq!(*partials.last().unwrap(), max_partial);
        assert!(!finals.is_empty());
        assert!(
            finals[0] >= 29 * RATE as usize,
            "final phrase should cover ~30 s, got {}",
            finals[0]
        );
    }
}
