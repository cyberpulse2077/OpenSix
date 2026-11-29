//! XMA2 to PCM for the preview worker. The frame decoder is VIctory's `victory-formats` XMA module (GPL-3.0, itself following
//! FFmpeg's `wmaprodec.c`), compiled from the pinned VIctory checkout. This file only walks a stream's packets and frames.
#![allow(dead_code)]

#[path = "../../../.deps/victory/crates/victory-formats/src/xma.rs"]
mod xma;

const PACKET_BITS: usize = xma::PACKET_BYTES * 8;
/// Every packet starts with a 32-bit header.
const HEADER_BITS: usize = 32;

/// The PCM of one XMA2 stream.
pub struct Decoded {
    pub channels: usize,
    /// Interleaved signed 16-bit samples.
    pub samples: Vec<i16>,
    /// Frames read from the stream, and how many of them the decoder rejected (each becomes silence).
    pub frames: usize,
    pub damaged: usize,
}

/// Samples per channel that the decoder emits before the stream's audio starts. FFmpeg drops this many from the start of an
/// XMA2 stream: measured on 134 real game streams, whose samples then agree with FFmpeg's to within one step (the lag was
/// exactly 576 in every one). They are dropped here too, so that the audio starts where other tools start it.
pub const START_DELAY: usize = 576;

/// Decodes a mono or stereo stream of whole 2 KiB packets and returns up to `limit` samples per channel of its audio, after
/// the start delay.
pub fn decode(data: &[u8], channels: usize, rate: u32, limit: usize) -> Result<Decoded, &'static str> {
    if !(1..=2).contains(&channels) || rate == 0 {
        return Err("The XMA2 stream is not mono or stereo");
    }
    if data.is_empty() || data.len() % xma::PACKET_BYTES != 0 {
        return Err("The XMA2 data is not whole 2 KiB packets");
    }
    let packets = data.len() / xma::PACKET_BYTES;
    let first = (0..packets)
        .find(|&index| xma::packet(data, index).is_some_and(|packet| packet.frames > 0))
        .ok_or("The XMA2 stream has no frames")?;
    let header = xma::packet(data, first).ok_or("The XMA2 stream has no frames")?;
    let mut start = first * PACKET_BITS + HEADER_BITS + header.first_frame_bit as usize;
    let mut decoder = xma::Decoder::new(channels, rate);
    let mut samples = Vec::new();
    let (mut frames, mut damaged) = (0, 0);
    while let Some(frame) = xma::read_frame(data, start) {
        frames += 1;
        if decoder.decode(&frame.data, frame.bits, &mut samples).is_err() {
            damaged += 1;
        }
        if samples.len() / channels >= limit + START_DELAY {
            break;
        }
        match frame.next {
            // The next frame always lies further on; anything else is a damaged stream.
            Some(next) if next > start => start = next,
            _ => break,
        }
    }
    decoder.flush(&mut samples);
    // A stream shorter than the delay keeps what it has.
    if samples.len() / channels > START_DELAY {
        samples.drain(..START_DELAY * channels);
    }
    samples.truncate(limit * channels);
    if frames == 0 {
        return Err("The XMA2 stream holds no readable frame");
    }
    if damaged == frames {
        return Err("The XMA2 decoder rejected every frame");
    }
    Ok(Decoded { channels, samples, frames, damaged })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_what_is_not_an_xma_stream() {
        assert!(decode(&[], 1, 32_000, 1000).is_err());
        assert!(decode(&[0; 100], 1, 32_000, 1000).is_err());
        assert!(decode(&[0; xma::PACKET_BYTES], 3, 32_000, 1000).is_err());
        assert!(decode(&[0; xma::PACKET_BYTES], 1, 0, 1000).is_err());
        // Whole packets that hold no frame.
        assert_eq!(decode(&[0; xma::PACKET_BYTES * 2], 1, 32_000, 1000).err(), Some("The XMA2 stream has no frames"));
    }

    #[test]
    fn noise_never_panics_or_runs_away() {
        let mut state = 0x1234_5678_u32;
        for round in 0..64 {
            let mut data = vec![0u8; xma::PACKET_BYTES * 4];
            for byte in &mut data {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                *byte = (state >> 24) as u8;
            }
            // Make the first packet claim frames so the walk starts.
            data[0] = 0x04 | (round as u8 & 3);
            let _ = decode(&data, 1 + round % 2, 32_000, 48_000);
        }
    }
}
