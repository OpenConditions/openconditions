//! Numbers, white space and instants as ECMAScript reads and writes them. The
//! records of a feed must not depend on which reader made them.

use oc_importer_protocol::instant::instant_ms;

/// White space as `trim` and `\s` know it.
pub fn is_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// `Number(text)`, but not a number for text without any.
pub fn number(text: &str) -> f64 {
    let text = trim(text);
    let bytes = text.as_bytes();
    if let [b'0', prefix, digits @ ..] = bytes {
        let radix = match prefix {
            b'x' | b'X' => 16,
            b'o' | b'O' => 8,
            b'b' | b'B' => 2,
            _ => 0,
        };
        if radix > 0 {
            return whole(digits, radix);
        }
    }
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    if unsigned == "Infinity" {
        return if text.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        };
    }
    // Rust takes the same decimals, and a few words besides.
    let decimal = |b: &u8| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-');
    if unsigned.is_empty() || !bytes.iter().all(decimal) {
        return f64::NAN;
    }
    text.parse().unwrap_or(f64::NAN)
}

/// Digits in a radix that is a power of two, rounded once to the nearest double.
fn whole(digits: &[u8], radix: u32) -> f64 {
    let bits = radix.trailing_zeros();
    let (mut value, mut shifted, mut lost) = (0_u128, 0_u32, false);
    if digits.is_empty() {
        return f64::NAN;
    }
    for digit in digits {
        let Some(digit) = char::from(*digit).to_digit(radix) else {
            return f64::NAN;
        };
        if value.leading_zeros() > bits {
            value = (value << bits) | u128::from(digit);
        } else {
            shifted = shifted.saturating_add(bits);
            lost |= digit != 0;
        }
    }
    let scale = 2_f64.powi(i32::try_from(shifted).unwrap_or(i32::MAX));
    // A bit far below the last place kept settles a tie as the digits lost do.
    (value | u128::from(lost)) as f64 * scale
}

/// `parseInt(text, 10)`, for the few small numbers a reader compares it with.
pub fn leading_integer(text: &str) -> Option<u64> {
    let text = text.trim_start_matches(is_space);
    let digits = text.strip_prefix('+').unwrap_or(text);
    let end = digits.bytes().take_while(u8::is_ascii_digit).count();
    digits[..end].parse().ok()
}

const MS_PER_DAY: i64 = 86_400_000;
/// The last instant a `Date` holds, in milliseconds either side of 1970.
const LAST_MS: f64 = 8.64e15;

/// The instant a publisher's text names, white space around it taken off.
pub fn zoned_instant(text: &str) -> Option<f64> {
    instant_ms(trim(text)).map(|ms| ms as f64)
}

/// `new Date(ms).toISOString()`; none where that throws.
pub fn iso(ms: f64) -> Option<String> {
    if ms.is_nan() || ms.abs() > LAST_MS {
        return None;
    }
    let ms = ms.trunc() as i64;
    let (day, ms) = (ms.div_euclid(MS_PER_DAY), ms.rem_euclid(MS_PER_DAY));
    let shifted = day + 719_468;
    let (era, of_era) = (shifted.div_euclid(146_097), shifted.rem_euclid(146_097));
    let year = (of_era - of_era / 1460 + of_era / 36_524 - of_era / 146_096) / 365;
    let of_year = of_era - (365 * year + year / 4 - year / 100);
    let month = (5 * of_year + 2) / 153;
    let date = of_year - (153 * month + 2) / 5 + 1;
    let month = if month < 10 { month + 3 } else { month - 9 };
    let year = year + era * 400 + i64::from(month <= 2);
    let year = match year {
        0..=9999 => format!("{year:04}"),
        _ => format!("{}{:06}", if year < 0 { '-' } else { '+' }, year.abs()),
    };
    let (hour, minute) = (ms / 3_600_000, ms / 60_000 % 60);
    let (second, ms) = (ms / 1000 % 60, ms % 1000);
    Some(format!(
        "{year}-{month:02}-{date:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_numbers_as_the_language_does() {
        let same = [
            ("1", 1.0),
            (" 1.5\u{a0}", 1.5),
            (".5", 0.5),
            ("5.", 5.0),
            ("+7e-1", 0.7),
            ("0x1F", 31.0),
            ("0b11", 3.0),
            ("0o17", 15.0),
            ("-Infinity", f64::NEG_INFINITY),
            ("1e999", f64::INFINITY),
            ("0x20000000000001", 9_007_199_254_740_992.0),
            ("0x20000000000003", 9_007_199_254_740_996.0),
        ];
        for (text, value) in same {
            assert_eq!(number(text), value, "{text}");
        }
        for text in [
            "", " ", "1 2", "1,5", "inf", "nan", "infinity", "-0x1", "1_0", "e5", ".", "0x",
        ] {
            assert!(number(text).is_nan(), "{text}");
        }
    }

    #[test]
    fn writes_the_instants_it_reads() {
        for (text, written) in [
            (" 2026-12-30T07:23:00Z\n", "2026-12-30T07:23:00.000Z"),
            ("2026-12-30T07:23:00.1239+01:00", "2026-12-30T06:23:00.123Z"),
            ("0000-01-01T00:00:00Z", "0000-01-01T00:00:00.000Z"),
            ("2024-02-29T23:59:59.999Z", "2024-02-29T23:59:59.999Z"),
        ] {
            assert_eq!(
                zoned_instant(text).and_then(iso).as_deref(),
                Some(written),
                "{text}"
            );
        }
        assert_eq!(iso(f64::NAN), None);
        assert_eq!(
            iso(-62_198_755_200_000.0).as_deref(),
            Some("-000001-01-01T00:00:00.000Z")
        );
    }
}
