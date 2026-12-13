use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// Zero-dependency UTC ISO-8601 millisecond timestamp (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
/// Uses Howard Hinnant's civil-from-days algorithm.
pub fn format_iso8601_utc_ms(epoch_ms: i64) -> String {
    let total_secs = epoch_ms.div_euclid(1000);
    let millis = epoch_ms.rem_euclid(1000);
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);

    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

pub fn stamp() -> String {
    format_iso8601_utc_ms(now_ms())
}

#[cfg(test)]
mod tests {
    use super::format_iso8601_utc_ms;

    #[test]
    fn formats_known_epochs_accurately() {
        assert_eq!(format_iso8601_utc_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(format_iso8601_utc_ms(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
        assert_eq!(format_iso8601_utc_ms(1_709_164_800_000), "2024-02-29T00:00:00.000Z");
    }
}
