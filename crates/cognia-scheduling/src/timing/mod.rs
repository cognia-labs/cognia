//! Generic timer-firing primitive shared by the app scheduler's alarm daemon
//! (`crate::scheduler::daemon`) and the workflow cron daemon
//! (`crate::workflow::triggers::cron_daemon`). See `alarm_daemon` for details.

pub mod alarm_daemon;

pub use alarm_daemon::{Alarm, AlarmDaemonCore, DueEmitter};

use std::collections::BTreeSet;

/// Translate standard cron weekday numbering (0/7=Sunday, 1=Monday) to the
/// Rust cron crate's Quartz numbering (1=Sunday, 2=Monday, ..., 7=Saturday).
/// Numeric lists/ranges/steps are expanded over the seven-day domain so
/// expressions such as `1-5`, `1,3,5`, and `*/2` retain their UI semantics.
pub(crate) fn normalize_day_of_week(field: &str) -> Result<String, String> {
    if field == "*"
        || field
            .chars()
            .any(|character| character.is_ascii_alphabetic())
    {
        return Ok(field.to_string());
    }

    Ok(weekday_numbers(field, WeekdayDialect::Workflow)?
        .into_iter()
        .map(|weekday| (weekday + 1).to_string())
        .collect::<Vec<_>>()
        .join(","))
}

enum WeekdayDialect {
    Workflow,
    #[cfg(any(target_os = "linux", target_os = "windows", test))]
    App,
}

#[cfg(any(target_os = "linux", target_os = "windows", test))]
pub(crate) fn system_weekdays(field: &str) -> Result<BTreeSet<u8>, String> {
    weekday_numbers(field, WeekdayDialect::App)
}

fn weekday_numbers(field: &str, dialect: WeekdayDialect) -> Result<BTreeSet<u8>, String> {
    let mut weekdays = BTreeSet::new();
    let app = match dialect {
        WeekdayDialect::Workflow => false,
        #[cfg(any(target_os = "linux", target_os = "windows", test))]
        WeekdayDialect::App => true,
    };
    for segment in field.split(',') {
        let (base, step) = match segment.split_once('/') {
            Some((base, value)) => {
                let step = value
                    .parse::<usize>()
                    .ok()
                    .filter(|n| *n > 0)
                    .ok_or_else(|| format!("invalid cron weekday step '{segment}'"))?;
                (base, step)
            }
            None => (segment, 1),
        };
        let (start, end) = if base == "*" || (app && base == "?") {
            (0, 6)
        } else if let Some((start, end)) = base.split_once('-') {
            (parse_standard_weekday(start)?, parse_standard_weekday(end)?)
        } else {
            let n = parse_standard_weekday(base)?;
            // The app expands n/step through 7. A workflow's numeric n/step
            // is the single day n, as in its stored deployment grammar.
            (n, if app && segment.contains('/') { 7 } else { n })
        };
        if start > end {
            return Err(format!("invalid cron weekday range '{base}'"));
        }
        weekdays.extend((start..=end).step_by(step).map(|value| value % 7));
    }
    Ok(weekdays)
}

fn parse_standard_weekday(value: &str) -> Result<u8, String> {
    if let Some(day) = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
        .iter()
        .position(|name| name.eq_ignore_ascii_case(value))
    {
        return Ok(day as u8);
    }
    value
        .parse::<u8>()
        .ok()
        .filter(|n| *n <= 7)
        .ok_or_else(|| format!("invalid cron weekday '{value}'"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_steps_and_mixed_names_do_not_change_workflow_numbering() {
        assert_eq!(normalize_day_of_week("1/2").unwrap(), "2");
        assert_eq!(normalize_day_of_week("1,FRI").unwrap(), "1,FRI");
        assert_eq!(
            system_weekdays("1/2").unwrap(),
            BTreeSet::from([0, 1, 3, 5])
        );
        assert_eq!(system_weekdays("1,FRI").unwrap(), BTreeSet::from([1, 5]));
    }

    #[test]
    fn weekday_step_expands_from_range_start() {
        assert_eq!(normalize_day_of_week("1-5/2").unwrap(), "2,4,6");
        assert!(normalize_day_of_week("*/0").is_err());
    }
}
