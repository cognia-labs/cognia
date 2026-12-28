//! What a captured frame showed, small enough to keep beside its input proof.
//!
//! A desktop can change between the frame somebody aimed at and the input that
//! follows. Neither the size of the screen nor the age of the frame shows that,
//! so the input path compares the places it is about to touch.

/// Side of the square of pixels one cell averages.
const CELL: u32 = 4;
/// Controls are wider than they are high, and so is the compared place:
/// 68 x 36 pixels around the target.
const REACH_COLUMNS: u32 = 8;
const REACH_ROWS: u32 = 4;
/// Largest difference of a channel's mean that can be encoder noise.
const TOLERANCE: u8 = 16;
/// A blinking caret, a block cursor or one digit of a clock is not wider.
const CARET_COLUMNS: u32 = 3;
const MIN_CELLS: u32 = 6;
/// This many changes in a row before the aimed-at frame make a place moving.
pub const MOVING_LOOKS: usize = 2;

#[derive(Debug, PartialEq, Eq)]
pub struct FrameSketch {
    width: u32,
    height: u32,
    cells: Vec<[u8; 3]>,
}

impl FrameSketch {
    /// `samples` are rows of pixels of `channels` bytes that begin with red,
    /// green and blue.
    pub fn new(width: u32, height: u32, channels: usize, samples: &[u8]) -> Self {
        let row_bytes = width as usize * channels;
        debug_assert_eq!(samples.len(), row_bytes * height as usize);
        let columns = width.div_ceil(CELL) as usize;
        let mut cells = Vec::with_capacity(columns * height.div_ceil(CELL) as usize);
        let mut sums = vec![([0u32; 3], 0u32); columns];
        for band in samples.chunks(row_bytes.max(1) * CELL as usize) {
            sums.fill(([0; 3], 0));
            for row in band.chunks_exact(row_bytes) {
                for (x, pixel) in row.chunks_exact(channels).enumerate() {
                    let (sum, count) = &mut sums[x / CELL as usize];
                    for (sum, sample) in sum.iter_mut().zip(pixel) {
                        *sum += u32::from(*sample);
                    }
                    *count += 1;
                }
            }
            cells.extend(
                sums.iter()
                    .map(|(sum, count)| sum.map(|sum| (sum / (*count).max(1)) as u8)),
            );
        }
        Self {
            width,
            height,
            cells,
        }
    }

    pub fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    /// Whether both frames, of one size, show the same thing around a point.
    fn same_at(&self, other: &Self, (x, y): (i32, i32)) -> bool {
        let columns = self.width.div_ceil(CELL);
        let rows = self.height.div_ceil(CELL);
        let column = x.max(0) as u32 / CELL;
        let row = y.max(0) as u32 / CELL;
        let (mut changed, mut left, mut right) = (0, u32::MAX, 0);
        for row in row.saturating_sub(REACH_ROWS)..(row + REACH_ROWS + 1).min(rows) {
            for column in
                column.saturating_sub(REACH_COLUMNS)..(column + REACH_COLUMNS + 1).min(columns)
            {
                let cell = (row * columns + column) as usize;
                let differs = self.cells[cell]
                    .iter()
                    .zip(other.cells[cell])
                    .any(|(a, b)| a.abs_diff(b) > TOLERANCE);
                if differs {
                    changed += 1;
                    left = left.min(column);
                    right = right.max(column);
                }
            }
        }
        changed < MIN_CELLS || right - left < CARET_COLUMNS
    }
}

/// Whether an input aimed at `targets` in `observed` may go out while the
/// desktop shows `current`.
///
/// `earlier` are the frames before `observed`, oldest first. A place that kept
/// changing up to `observed`, like a playing video, was moving when it was
/// aimed at. That it moved on then says nothing about the target, and refusing
/// would keep it from ever being clicked.
pub fn still_aims(
    earlier: &[&FrameSketch],
    observed: &FrameSketch,
    current: &FrameSketch,
    targets: &[(i32, i32)],
) -> bool {
    if observed.dimensions() != current.dimensions() {
        return false;
    }
    let looks: Vec<&FrameSketch> = earlier.iter().copied().chain([observed]).collect();
    let moving = |target| {
        looks.len() > MOVING_LOOKS
            && looks[looks.len() - 1 - MOVING_LOOKS..]
                .windows(2)
                .all(|pair| {
                    pair[0].dimensions() == pair[1].dimensions()
                        && !pair[0].same_at(pair[1], target)
                })
    };
    targets
        .iter()
        .all(|target| observed.same_at(current, *target) || moving(*target))
}

#[cfg(test)]
mod tests {
    use super::*;

    const WIDTH: u32 = 320;
    const HEIGHT: u32 = 200;
    const TARGET: (i32, i32) = (160, 100);

    /// A grey desktop with solid rectangles `(x, y, width, height, grey)`.
    fn frame(boxes: &[(u32, u32, u32, u32, u8)]) -> FrameSketch {
        let mut pixels = vec![200u8; (WIDTH * HEIGHT * 4) as usize];
        for (x, y, width, height, grey) in boxes {
            for row in *y..y + height {
                for column in *x..x + width {
                    let at = ((row * WIDTH + column) * 4) as usize;
                    pixels[at..at + 3].fill(*grey);
                }
            }
        }
        FrameSketch::new(WIDTH, HEIGHT, 4, &pixels)
    }

    #[test]
    fn a_replaced_target_needs_a_new_look_and_an_unchanged_one_does_not() {
        let button = frame(&[(130, 90, 60, 20, 90)]);
        assert!(still_aims(
            &[],
            &button,
            &frame(&[(130, 90, 60, 20, 90)]),
            &[TARGET]
        ));
        // The button is gone, or a label of two letters says something else.
        assert!(!still_aims(&[], &button, &frame(&[]), &[TARGET]));
        let ok = frame(&[(152, 95, 6, 10, 20), (161, 95, 6, 10, 20)]);
        let no = frame(&[
            (150, 95, 3, 10, 20),
            (156, 95, 3, 10, 20),
            (163, 95, 8, 10, 20),
        ]);
        assert!(!still_aims(&[], &ok, &no, &[TARGET]));
    }

    #[test]
    fn a_clock_elsewhere_and_a_caret_or_digit_at_the_target_do_not_block() {
        let before = frame(&[]);
        for change in [
            // A clock in the corner, a caret across two cells, a block cursor.
            (270, 4, 40, 12, 20),
            (159, 90, 2, 20, 0),
            (157, 92, 9, 17, 0),
        ] {
            assert!(
                still_aims(&[], &before, &frame(&[change]), &[TARGET]),
                "{change:?}"
            );
        }
    }

    #[test]
    fn encoder_noise_is_not_a_change() {
        let noisy = frame(&[(0, 0, WIDTH, HEIGHT, 210)]);
        assert!(still_aims(&[], &frame(&[]), &noisy, &[TARGET]));
    }

    #[test]
    fn a_drag_checks_both_ends() {
        let before = frame(&[]);
        let end = frame(&[(20, 20, 60, 20, 20)]);
        assert!(still_aims(&[], &before, &end, &[TARGET]));
        assert!(!still_aims(&[], &before, &end, &[TARGET, (40, 30)]));
    }

    #[test]
    fn another_size_is_another_screen_even_without_a_target() {
        let small = FrameSketch::new(20, 10, 3, &[0; 600]);
        assert!(!still_aims(&[], &small, &frame(&[]), &[]));
    }

    #[test]
    fn a_place_that_kept_moving_can_still_be_clicked() {
        let video = |grey| frame(&[(100, 60, 120, 80, grey)]);
        let (first, second, third, next) = (video(0), video(60), video(120), video(180));
        assert!(still_aims(&[&first, &second], &third, &next, &[TARGET]));
        // One change before the look is a window that just opened, not a video.
        assert!(!still_aims(&[&second, &second], &third, &next, &[TARGET]));
        assert!(!still_aims(&[&second], &third, &next, &[TARGET]));
        // It moves there, not at the other end of the drag.
        assert!(!still_aims(
            &[&first, &second],
            &third,
            &frame(&[(100, 60, 120, 80, 180), (0, 0, 60, 20, 0)]),
            &[TARGET, (30, 10)]
        ));
    }

    #[test]
    fn edges_and_partial_cells_stay_inside_the_frame() {
        let black = FrameSketch::new(5, 3, 3, &[0; 45]);
        let white = FrameSketch::new(5, 3, 3, &[255; 45]);
        for target in [(0, 0), (4, 2), (-1, 900)] {
            assert!(still_aims(&[], &black, &black, &[target]));
            // Too small to tell a change from a caret.
            assert!(still_aims(&[], &black, &white, &[target]));
        }
    }
}
