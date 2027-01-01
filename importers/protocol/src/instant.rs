//! The instants publishers write, by the one grammar of the contract
//! (`instants.ts`), whose vectors hold both sides to it.

const MS_PER_DAY: i64 = 86_400_000;
/// 0000-01-01 and the day after 9999-12-31, in days from 1970.
const YEARS: std::ops::Range<i64> = -719_528..2_932_897;

/// The day of a proleptic Gregorian date, counted from 1 January 1970.
fn day_of(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let of_era = year.rem_euclid(400);
    let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    era * 146_097 + of_era * 365 + of_era / 4 - of_era / 100 + of_year - 719_468
}

pub(crate) fn days_in(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => 0,
    }
}

/// Text taken one field after another.
pub(crate) struct Fields<'a>(pub(crate) &'a [u8]);

impl Fields<'_> {
    pub(crate) fn digits(&mut self, count: usize) -> Option<i64> {
        let (field, rest) = self.0.split_at_checked(count)?;
        if !field.iter().all(u8::is_ascii_digit) {
            return None;
        }
        self.0 = rest;
        let value = |n, digit: &u8| n * 10 + i64::from(digit - b'0');
        Some(field.iter().fold(0, value))
    }

    /// Takes `byte` when it is next, a letter in either case.
    pub(crate) fn eat(&mut self, byte: u8) -> bool {
        match self.0.split_first() {
            Some((first, rest)) if first.eq_ignore_ascii_case(&byte) => {
                self.0 = rest;
                true
            }
            _ => false,
        }
    }
}

/// The instant a text names with its offset, in milliseconds since 1970, in
/// the years a record can carry.
pub fn instant_ms(text: &str) -> Option<i64> {
    civil_ms(text).filter(|at| YEARS.contains(&at.div_euclid(MS_PER_DAY)))
}

/// As [`instant_ms`], whatever year it is in UTC.
pub(crate) fn civil_ms(text: &str) -> Option<i64> {
    let mut f = Fields(text.as_bytes());
    let year = f.digits(4)?;
    let month = f.eat(b'-').then(|| f.digits(2))??;
    let day = f.eat(b'-').then(|| f.digits(2))??;
    let hour = f.eat(b'T').then(|| f.digits(2))??;
    let minute = f.eat(b':').then(|| f.digits(2))??;
    let (mut second, mut ms, mut exact) = (0, 0, true);
    if f.eat(b':') {
        second = f.digits(2)?;
        if f.eat(b'.') {
            let count = f.0.iter().take_while(|b| b.is_ascii_digit()).count();
            let (fraction, rest) = f.0.split_at(count);
            if fraction.is_empty() {
                return None;
            }
            for place in 0..3 {
                ms = ms * 10 + fraction.get(place).map_or(0, |b| i64::from(b - b'0'));
            }
            exact = fraction.iter().all(|b| *b == b'0');
            f.0 = rest;
        }
    }
    let offset = if f.eat(b'Z') {
        0
    } else {
        let sign = if f.eat(b'+') {
            1
        } else if f.eat(b'-') {
            -1
        } else {
            return None;
        };
        let hours = f.digits(2)?;
        f.eat(b':');
        let minutes = f.digits(2)?;
        if hours > 23 || minutes > 59 {
            return None;
        }
        sign * (hours * 60 + minutes)
    };
    let midnight = hour == 24 && minute == 0 && second == 0 && exact;
    if !f.0.is_empty()
        || !(1..=days_in(year, month)).contains(&day)
        || (hour > 23 && !midnight)
        || minute > 59
        || second > 59
    {
        return None;
    }
    let minutes = hour * 60 + minute - offset;
    Some(day_of(year, month, day) * MS_PER_DAY + minutes * 60_000 + second * 1000 + ms)
}
