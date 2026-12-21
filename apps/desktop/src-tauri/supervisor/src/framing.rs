/// Splits a byte stream into newline-terminated messages. Chunks may cut a message
/// (or a UTF-8 character) anywhere. A line longer than `max` is dropped whole.
pub struct LineFramer {
    buf: Vec<u8>,
    max: usize,
    discarding: bool,
}

#[derive(Debug, PartialEq)]
pub enum Frame {
    Line(Vec<u8>),
    /// A line exceeded the limit and was thrown away.
    Oversized,
}

impl LineFramer {
    pub fn new(max: usize) -> Self {
        LineFramer {
            buf: Vec::new(),
            max,
            discarding: false,
        }
    }

    pub fn push(&mut self, mut chunk: &[u8]) -> Vec<Frame> {
        let mut out = Vec::new();
        while let Some(end) = chunk.iter().position(|&b| b == b'\n') {
            self.take(&chunk[..end], &mut out);
            chunk = &chunk[end + 1..];
            if std::mem::take(&mut self.discarding) {
                continue;
            }
            let mut line = std::mem::take(&mut self.buf);
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            if !line.is_empty() {
                out.push(Frame::Line(line));
            }
        }
        self.take(chunk, &mut out);
        out
    }

    fn take(&mut self, part: &[u8], out: &mut Vec<Frame>) {
        if self.discarding {
            return;
        }
        if self.buf.len() + part.len() > self.max {
            self.buf = Vec::new();
            self.discarding = true;
            out.push(Frame::Oversized);
        } else {
            self.buf.extend_from_slice(part);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(frames: Vec<Frame>) -> Vec<String> {
        frames
            .into_iter()
            .map(|f| match f {
                Frame::Line(l) => String::from_utf8(l).unwrap(),
                Frame::Oversized => "<oversized>".into(),
            })
            .collect()
    }

    #[test]
    fn splits_several_messages_in_one_chunk_and_skips_blanks() {
        let mut f = LineFramer::new(100);
        assert_eq!(lines(f.push(b"a\n\nb\r\nc")), ["a", "b"]);
        assert_eq!(lines(f.push(b"\n")), ["c"]);
    }

    #[test]
    fn joins_a_message_split_at_every_byte_including_inside_utf8() {
        let message = "{\"t\":\"héllo ✓\"}\n".as_bytes();
        let mut f = LineFramer::new(100);
        let got: Vec<String> = message.iter().flat_map(|b| lines(f.push(&[*b]))).collect();
        assert_eq!(got, ["{\"t\":\"héllo ✓\"}"]);
    }

    #[test]
    fn handles_a_large_line_in_small_chunks() {
        let big = vec![b'x'; 5_000_000];
        let mut f = LineFramer::new(6_000_000);
        for chunk in big.chunks(4096) {
            assert!(f.push(chunk).is_empty());
        }
        assert_eq!(f.push(b"\n"), [Frame::Line(big)]);
    }

    #[test]
    fn drops_an_oversized_line_once_and_recovers() {
        let mut f = LineFramer::new(4);
        assert_eq!(lines(f.push(b"abc")), Vec::<String>::new());
        assert_eq!(lines(f.push(b"def")), ["<oversized>"]);
        assert_eq!(lines(f.push(b"ghi\nok\n")), ["ok"]);
    }
}
