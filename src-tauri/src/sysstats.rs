//! Machine vitals for the Orchestrator panel's System tab.
//!
//! Agents are expensive neighbours: a handful of them compiling at once is the
//! difference between a responsive machine and a stalled one, and the first sign
//! is swap, not CPU. So this reports the same handful of numbers a terminal
//! status line does -- CPU, memory, swap, disk, load, uptime -- and leaves the
//! judgement to the person reading them.
//!
//! `sysinfo` measures CPU as a delta between two refreshes, so the `System` is
//! kept alive between calls; a fresh one every poll would report nonsense.

use serde::Serialize;
use std::sync::Mutex;
use sysinfo::{Disks, System};

/// One sample of the machine's vitals. Bytes stay bytes: the UI decides whether
/// this machine's memory reads better as GB or as a percentage.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SystemStats {
    /// Whole-machine CPU use, 0-100.
    pub cpu: f32,
    pub mem_used: u64,
    pub mem_total: u64,
    /// Swap in use. On a healthy desktop this is ~0; growth here is the warning.
    pub swap_used: u64,
    pub swap_total: u64,
    /// The disk the app itself lives on, not every mount.
    pub disk_used: u64,
    pub disk_total: u64,
    /// 1-minute load average. Always 0 on Windows, which has no such concept —
    /// the UI hides it rather than drawing a permanent zero.
    pub load1: f64,
    pub uptime_secs: u64,
    /// Physical cores, so a load average means something to whoever reads it.
    pub cores: usize,
    /// Memory the OS can hand out now, which `mem_used` doesn't tell you: it
    /// counts caches the OS would give back.
    pub mem_available: u64,
    /// "normal", "warn" or "critical", the same verdict the agent guard reads.
    pub pressure: &'static str,
}

/// Kept between calls purely so CPU percentages have something to diff against.
static SYS: Mutex<Option<System>> = Mutex::new(None);

/// Sample the machine now.
#[tauri::command]
pub fn system_stats() -> SystemStats {
    let mut guard = match SYS.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(), // a poisoned lock costs a stale sample, not the panel
    };
    let sys = guard.get_or_insert_with(System::new);
    sys.refresh_cpu_usage();
    sys.refresh_memory();

    // The disk holding the current directory — the one that fills up with
    // worktrees and build output, which is the one worth watching.
    let (disk_used, disk_total) = current_disk();

    SystemStats {
        cpu: sys.global_cpu_usage(),
        mem_used: sys.used_memory(),
        mem_total: sys.total_memory(),
        swap_used: sys.used_swap(),
        swap_total: sys.total_swap(),
        disk_used,
        disk_total,
        load1: System::load_average().one,
        uptime_secs: System::uptime(),
        cores: System::physical_core_count().unwrap_or(0),
        mem_available: sys.available_memory(),
        pressure: os_pressure()
            .unwrap_or_else(|| pressure_from_available(sys.available_memory() as f64 / sys.total_memory().max(1) as f64 * 100.0)),
    }
}


/// What the agent guard reads before letting a turn start: the system's own
/// memory-pressure verdict where there is one (macOS), plus load and free
/// memory. Cheap: one sysctl and a memory refresh, no CPU delta.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MachineLoad {
    /// "normal", "warn" or "critical". macOS says it itself; elsewhere it's
    /// derived from available memory (under 15% warn, under 7% critical).
    pub pressure: &'static str,
    pub load1: f64,
    /// Logical cores, what a load average is measured against.
    pub cores: usize,
    /// Available memory as a share of the total, 0-100.
    pub mem_available_pct: f64,
}

#[tauri::command]
pub fn machine_load() -> MachineLoad {
    let mut guard = match SYS.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    let sys = guard.get_or_insert_with(System::new);
    sys.refresh_memory();
    let total = sys.total_memory().max(1) as f64;
    let avail = sys.available_memory() as f64 / total * 100.0;
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    MachineLoad {
        pressure: os_pressure().unwrap_or_else(|| pressure_from_available(avail)),
        load1: System::load_average().one,
        cores,
        mem_available_pct: avail,
    }
}

fn pressure_from_available(pct: f64) -> &'static str {
    if pct < 7.0 {
        "critical"
    } else if pct < 15.0 {
        "warn"
    } else {
        "normal"
    }
}

/// macOS's own memory-pressure level (`kern.memorystatus_vm_pressure_level`:
/// 1 normal, 2 warn, 4 critical), the same signal Activity Monitor colours by.
#[cfg(target_os = "macos")]
fn os_pressure() -> Option<&'static str> {
    let mut level: libc::c_int = 0;
    let mut len = std::mem::size_of::<libc::c_int>();
    let name = c"kern.memorystatus_vm_pressure_level";
    // SAFETY: a valid NUL-terminated name, and a buffer of the size we pass.
    let rc = unsafe {
        libc::sysctlbyname(name.as_ptr(), (&mut level as *mut libc::c_int).cast(), &mut len, std::ptr::null_mut(), 0)
    };
    if rc != 0 {
        return None;
    }
    Some(match level {
        4 => "critical",
        2 => "warn",
        _ => "normal",
    })
}

#[cfg(not(target_os = "macos"))]
fn os_pressure() -> Option<&'static str> {
    None
}

/// Used/total bytes of the disk the working directory sits on. Picks the mount
/// with the longest matching prefix, so `C:\` never wins over a deeper mount.
fn current_disk() -> (u64, u64) {
    let cwd = match std::env::current_dir() {
        Ok(c) => c,
        Err(_) => return (0, 0),
    };
    let disks = Disks::new_with_refreshed_list();
    let mut best: Option<(usize, u64, u64)> = None;
    for d in disks.list() {
        let mount = d.mount_point();
        if !cwd.starts_with(mount) {
            continue;
        }
        let depth = mount.components().count();
        let total = d.total_space();
        let used = total.saturating_sub(d.available_space());
        if best.map(|(b, _, _)| depth > b).unwrap_or(true) {
            best = Some((depth, used, total));
        }
    }
    best.map(|(_, u, t)| (u, t)).unwrap_or((0, 0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machine_load_reads_sane_values() {
        let m = machine_load();
        assert!(["normal", "warn", "critical"].contains(&m.pressure));
        assert!(m.cores >= 1);
        assert!((0.0..=100.0).contains(&m.mem_available_pct));
    }

    #[test]
    fn pressure_without_the_os_comes_from_free_memory() {
        assert_eq!(pressure_from_available(50.0), "normal");
        assert_eq!(pressure_from_available(10.0), "warn");
        assert_eq!(pressure_from_available(3.0), "critical");
    }

    #[test]
    fn a_sample_is_internally_consistent() {
        let s = system_stats();
        assert!(s.mem_total > 0, "a machine has memory");
        assert!(s.mem_used <= s.mem_total);
        assert!(s.swap_used <= s.swap_total);
        assert!(s.disk_used <= s.disk_total);
        assert!((0.0..=100.0).contains(&s.cpu), "cpu was {}", s.cpu);
    }

    #[test]
    fn the_working_disk_is_found() {
        let (used, total) = current_disk();
        assert!(total > 0, "the current directory is on some disk");
        assert!(used <= total);
    }

    #[test]
    fn repeated_samples_keep_working() {
        // The System is reused between calls; a second sample must still be sane
        // (this is what a fresh System per call would get wrong).
        let _ = system_stats();
        let s = system_stats();
        assert!(s.mem_total > 0);
        assert!((0.0..=100.0).contains(&s.cpu));
    }
}
