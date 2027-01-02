//! What a reader gives up before it reads its first byte. The process that
//! remains can take in standard input, write to standard output and error,
//! allocate up to its ceiling and exit: it has no file, socket, process,
//! privilege or executable memory to reach for. It refuses to serve when any
//! of that cannot be had.

/// What the process runs under, for the handshake. The host reads the parts
/// the kernel reports from the kernel itself.
#[derive(Clone, Copy, Debug)]
pub struct Containment {
    /// The Landlock ABI enforced beside the system call filter; 0 where the
    /// kernel has none.
    pub landlock: u32,
}

#[cfg(not(target_os = "linux"))]
pub fn enter(_memory: u64) -> Result<Containment, String> {
    Err("this system has no containment for a native reader".into())
}

#[cfg(target_os = "linux")]
pub use linux::{confine, enter};

#[cfg(target_os = "linux")]
mod linux {
    use std::collections::BTreeMap;
    use std::io;

    use landlock::{
        ABI, Access, AccessFs, AccessNet, CompatLevel, Compatible, LandlockStatus, Ruleset,
        RulesetAttr, Scope,
    };
    use seccompiler::{
        BpfProgram, SeccompAction, SeccompCmpArgLen as Width, SeccompCmpOp as Is,
        SeccompCondition as When, SeccompFilter, SeccompRule, apply_filter,
    };

    use super::Containment;

    type Outcome<T> = Result<T, String>;

    /// Drops everything but the standard streams and `memory` bytes of address
    /// space. Call it once, before any input is read and with one thread running.
    pub fn enter(memory: u64) -> Outcome<Containment> {
        if let Some((name, _)) = std::env::vars_os().next() {
            return Err(format!(
                "the environment is not empty: it has {}",
                name.display()
            ));
        }
        close_inherited()?;
        no_new_privileges()?;
        let landlock = landlock()?;
        limit("address space", libc::RLIMIT_AS, memory)?;
        // The standard streams are the three it allows: nothing can be opened.
        limit("open files", libc::RLIMIT_NOFILE, 3)?;
        limit("processes", libc::RLIMIT_NPROC, 0)?;
        limit("file size", libc::RLIMIT_FSIZE, 0)?;
        limit("core dump", libc::RLIMIT_CORE, 0)?;
        limit("locked memory", libc::RLIMIT_MEMLOCK, 0)?;
        limit("message queues", libc::RLIMIT_MSGQUEUE, 0)?;
        let program = filter().map_err(|err| format!("the system call filter: {err}"))?;
        apply_filter(&program).map_err(|err| format!("the system call filter: {err}"))?;
        Ok(Containment { landlock })
    }

    /// Keeps this process, and the program it is about to become, from every
    /// other process and from the network, and from gaining a privilege. Anything
    /// else it may still do: for a program that is itself held by its runtime.
    pub fn confine() -> Outcome<()> {
        no_new_privileges()?;
        let program = reach().map_err(|err| format!("the system call filter: {err}"))?;
        apply_filter(&program).map_err(|err| format!("the system call filter: {err}"))
    }

    /// Refuses the system calls that reach another process, and sockets.
    fn reach() -> Result<BpfProgram, seccompiler::BackendError> {
        let own = u64::from(std::process::id());
        let isnt = |arg, value: u64| When::new(arg, Width::Dword, Is::Ne, value);
        // A process may name itself by its id, or by 0 where that means the caller.
        let another = |arg| SeccompRule::new(vec![isnt(arg, own)?]);
        let neither = |arg| SeccompRule::new(vec![isnt(arg, own)?, isnt(arg, 0)?]);
        let rules: BTreeMap<i64, Vec<SeccompRule>> = [
            // 0 is the process group here, which the parent is in.
            (libc::SYS_kill, vec![another(0)?]),
            (libc::SYS_tgkill, vec![another(0)?]),
            (libc::SYS_tkill, vec![another(0)?]),
            (libc::SYS_rt_sigqueueinfo, vec![another(0)?]),
            (libc::SYS_rt_tgsigqueueinfo, vec![another(0)?]),
            (libc::SYS_pidfd_open, vec![]),
            (libc::SYS_pidfd_getfd, vec![]),
            (libc::SYS_pidfd_send_signal, vec![]),
            (libc::SYS_ptrace, vec![]),
            (libc::SYS_process_vm_readv, vec![]),
            (libc::SYS_process_vm_writev, vec![]),
            // Both can name a whole group or user, and no runtime needs either.
            (libc::SYS_setpriority, vec![]),
            (libc::SYS_ioprio_set, vec![]),
            (libc::SYS_prlimit64, vec![neither(0)?]),
            (libc::SYS_sched_setaffinity, vec![neither(0)?]),
            (libc::SYS_sched_setattr, vec![neither(0)?]),
            (libc::SYS_sched_setparam, vec![neither(0)?]),
            (libc::SYS_sched_setscheduler, vec![neither(0)?]),
            (libc::SYS_socket, vec![]),
            // It would make the same calls out of the filter's sight.
            (libc::SYS_io_uring_setup, vec![]),
        ]
        .into_iter()
        .collect();
        SeccompFilter::new(
            rules,
            SeccompAction::Allow,
            SeccompAction::Errno(libc::EPERM.unsigned_abs()),
            std::env::consts::ARCH.try_into()?,
        )?
        .try_into()
    }

    /// The outcome of a call that returns -1 and sets `errno` when it fails.
    fn checked(what: &str, result: libc::c_long) -> Outcome<()> {
        if result == -1 {
            return Err(format!("{what}: {}", io::Error::last_os_error()));
        }
        Ok(())
    }

    #[allow(unsafe_code)]
    fn close_inherited() -> Outcome<()> {
        // SAFETY: the call takes numbers only. Nothing in this process owns a
        // descriptor above the standard streams when containment is entered.
        let result = unsafe { libc::syscall(libc::SYS_close_range, 3, libc::c_uint::MAX, 0) };
        checked("closing inherited descriptors", result)
    }

    #[allow(unsafe_code)]
    fn no_new_privileges() -> Outcome<()> {
        // SAFETY: both options take numbers only and change this process alone.
        let results = unsafe {
            [
                libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0),
                libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0),
            ]
        };
        results
            .into_iter()
            .try_for_each(|result| checked("dropping privileges", result.into()))
    }

    #[cfg(target_env = "gnu")]
    type Resource = libc::__rlimit_resource_t;
    #[cfg(not(target_env = "gnu"))]
    type Resource = libc::c_int;

    #[allow(unsafe_code)]
    fn limit(what: &str, resource: Resource, most: u64) -> Outcome<()> {
        let most = libc::rlimit {
            rlim_cur: most,
            rlim_max: most,
        };
        // SAFETY: `most` is a live rlimit the call only reads.
        let result = unsafe { libc::setrlimit(resource, &raw const most) };
        checked(&format!("limiting {what}"), result.into())
    }

    /// Denies every file, socket and scope the running kernel's Landlock knows.
    /// A kernel without it leaves that to the system call filter alone.
    fn landlock() -> Outcome<u32> {
        let named = |err: landlock::RulesetError| format!("Landlock: {err}");
        let abi = ABI::V6;
        let status = Ruleset::default()
            .set_compatibility(CompatLevel::BestEffort)
            .handle_access(AccessFs::from_all(abi))
            .and_then(|rules| rules.handle_access(AccessNet::from_all(abi)))
            .and_then(|rules| rules.scope(Scope::from_all(abi)))
            .and_then(Ruleset::create)
            .and_then(landlock::RulesetCreated::restrict_self)
            .map_err(named)?;
        Ok(match status.landlock {
            LandlockStatus::Available { effective_abi, .. } => {
                (effective_abi as u32).min(abi as u32)
            }
            _ => 0,
        })
    }

    /// Kills the process on any system call but these.
    fn filter() -> Result<BpfProgram, seccompiler::BackendError> {
        let is = |arg, value: u64| When::new(arg, Width::Dword, Is::Eq, value);
        let descriptor =
            |fd: libc::c_int| SeccompRule::new(vec![is(0, u64::from(fd.unsigned_abs()))?]);
        // Memory may be private, anonymous and never executable.
        let private = (libc::MAP_PRIVATE | libc::MAP_ANONYMOUS).unsigned_abs();
        let unmapped = When::new(
            3,
            Width::Dword,
            Is::MaskedEq(private.into()),
            private.into(),
        )?;
        let data = |arg| {
            let exec = u64::from(libc::PROT_EXEC.unsigned_abs());
            When::new(arg, Width::Dword, Is::MaskedEq(exec), 0)
        };
        let rules: BTreeMap<i64, Vec<SeccompRule>> = [
            (libc::SYS_read, vec![descriptor(libc::STDIN_FILENO)?]),
            (
                libc::SYS_write,
                vec![
                    descriptor(libc::STDOUT_FILENO)?,
                    descriptor(libc::STDERR_FILENO)?,
                ],
            ),
            (
                libc::SYS_mmap,
                vec![SeccompRule::new(vec![data(2)?, unmapped])?],
            ),
            (libc::SYS_mprotect, vec![SeccompRule::new(vec![data(2)?])?]),
            (libc::SYS_munmap, vec![]),
            (libc::SYS_mremap, vec![]),
            (libc::SYS_madvise, vec![]),
            (libc::SYS_brk, vec![]),
            (libc::SYS_getrandom, vec![]),
            // A panic names its thread before it says what went wrong.
            (libc::SYS_gettid, vec![]),
            (libc::SYS_sigaltstack, vec![]),
            (libc::SYS_rt_sigreturn, vec![]),
            (libc::SYS_exit, vec![]),
            (libc::SYS_exit_group, vec![]),
        ]
        .into_iter()
        .collect();
        SeccompFilter::new(
            rules,
            SeccompAction::KillProcess,
            SeccompAction::Allow,
            std::env::consts::ARCH.try_into()?,
        )?
        .try_into()
    }
}
