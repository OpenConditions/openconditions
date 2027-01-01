//! Starts itself, enters containment and reaches for what it gave up. The
//! kernel must end the process at the attempt.

#![cfg(target_os = "linux")]
#![allow(clippy::print_stdout)]

use std::fs::File;
use std::io::Write;
use std::net::{TcpStream, UdpSocket};
use std::os::unix::net::UnixStream;
use std::os::unix::process::ExitStatusExt;
use std::process::{Command, Output, Stdio};

use oc_importer_protocol::contain;

const MEMORY: u64 = 64 * 1024 * 1024;
const SIGSYS: i32 = 31;
const SIGABRT: i32 = 6;

/// What a contained process may still do, and what it must not.
const ATTEMPTS: [(&str, fn()); 9] = [
    ("nothing", || {}),
    ("allocate", || {
        // More than the ceiling: the allocation fails and ends the process.
        std::hint::black_box(vec![1_u8; 2 * MEMORY as usize]);
    }),
    ("read a file", || drop(File::open("/etc/hostname"))),
    ("write a file", || drop(File::create("/tmp/contained"))),
    ("connect", || drop(TcpStream::connect("127.0.0.1:9"))),
    ("send", || drop(UdpSocket::bind("127.0.0.1:0"))),
    ("reach a local socket", || {
        drop(UnixStream::connect("/var/run/docker.sock"))
    }),
    ("start a process", || {
        drop(Command::new("/bin/true").status())
    }),
    ("start a thread", || {
        drop(std::thread::Builder::new().spawn(|| {}))
    }),
];

fn attempt(name: &str, with: impl FnOnce(&mut Command) -> &mut Command) -> Output {
    let mut command = Command::new(std::env::current_exe().expect("this test"));
    command
        .env_clear()
        .arg("--attempt")
        .arg(name)
        .stdin(Stdio::null());
    with(&mut command).output().expect("the test starts itself")
}

fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    if let [flag, name] = arguments.as_slice()
        && flag == "--attempt"
    {
        let (_, act) = ATTEMPTS
            .iter()
            .find(|(known, _)| known == name)
            .expect("a known attempt");
        match contain::enter(MEMORY) {
            Ok(contained) => println!("contained, Landlock {}", contained.landlock),
            Err(reason) => {
                eprintln!("{reason}");
                std::process::exit(3);
            }
        }
        std::io::stdout()
            .flush()
            .expect("standard output stays open");
        act();
        println!("survived");
        return;
    }

    for (name, _) in ATTEMPTS {
        let output = attempt(name, |command| command);
        let said = String::from_utf8_lossy(&output.stdout).into_owned();
        assert!(said.starts_with("contained"), "{name}: {output:?}");
        match name {
            "nothing" => assert!(
                output.status.success() && said.contains("survived"),
                "{said}"
            ),
            "allocate" => {
                // The abort itself is one more system call the filter ends.
                let signal = output.status.signal();
                assert!(
                    matches!(signal, Some(SIGSYS | SIGABRT)),
                    "{name}: {output:?}"
                );
                assert!(String::from_utf8_lossy(&output.stderr).contains("memory allocation"));
            }
            _ => assert_eq!(output.status.signal(), Some(SIGSYS), "{name}: {output:?}"),
        }
        println!("{name}: {}", said.trim().replace('\n', ", "));
    }

    let output = attempt("nothing", |command| command.env("TOKEN", "secret"));
    assert_eq!(output.status.code(), Some(3));
    let said = String::from_utf8_lossy(&output.stderr);
    assert!(
        said.contains("the environment is not empty") && !said.contains("secret"),
        "{said}"
    );
}
