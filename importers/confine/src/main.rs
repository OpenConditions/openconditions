//! `confine PROGRAM [ARGUMENT...]` gives up what a reader for another runtime
//! has no use for and becomes that program. Node's permission model keeps a
//! reader from files, sockets and processes, but not from signalling the
//! service that started it, which has the same user.

use std::io::{self, Write};
use std::process::ExitCode;

fn main() -> ExitCode {
    let mut arguments = std::env::args_os().skip(1);
    let reason = match arguments.next() {
        Some(program) => become_confined(&program, arguments),
        None => "the arguments are a program and its own".into(),
    };
    // Only reached when the program was not started.
    let _ = writeln!(io::stderr(), "{reason}");
    ExitCode::FAILURE
}

#[cfg(target_os = "linux")]
fn become_confined(
    program: &std::ffi::OsStr,
    arguments: impl Iterator<Item = std::ffi::OsString>,
) -> String {
    use std::os::unix::process::CommandExt;
    if let Err(reason) = oc_importer_protocol::contain::confine() {
        return format!("cannot be confined: {reason}");
    }
    let error = std::process::Command::new(program).args(arguments).exec();
    format!("{}: {error}", program.display())
}

#[cfg(not(target_os = "linux"))]
fn become_confined(
    _program: &std::ffi::OsStr,
    _arguments: impl Iterator<Item = std::ffi::OsString>,
) -> String {
    "this system cannot confine a program".into()
}
