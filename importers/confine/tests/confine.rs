//! Runs shells under the confinement and has them reach for their parent.

#![cfg(target_os = "linux")]

use std::process::{Command, Output};

fn confined(script: &str) -> Output {
    Command::new(env!("CARGO_BIN_EXE_confine"))
        .args(["/bin/bash", "-c", script])
        .output()
        .expect("the confined shell starts")
}

#[test]
fn signals_itself_and_nobody_else() {
    assert!(confined("kill -0 $$").status.success());
    // Its parent, its group and everyone it may signal: each would reach this test.
    for other in ["$PPID", "0", "-1"] {
        let output = confined(&format!("kill -0 {other}"));
        let said = String::from_utf8_lossy(&output.stderr).into_owned();
        assert!(!output.status.success(), "kill -0 {other}: {output:?}");
        assert!(said.contains("not permitted"), "kill -0 {other}: {said}");
    }
}

#[test]
fn opens_no_socket() {
    let output = confined("exec 3<>/dev/udp/127.0.0.1/9");
    let said = String::from_utf8_lossy(&output.stderr).into_owned();
    assert!(!output.status.success(), "{output:?}");
    assert!(said.contains("not permitted"), "{said}");
}

#[test]
fn keeps_its_arguments_and_gains_no_privilege() {
    let output = confined("echo \"$0\"; grep -E '^(NoNewPrivs|Seccomp):' /proc/self/status");
    let said = String::from_utf8_lossy(&output.stdout).into_owned();
    assert_eq!(said, "/bin/bash\nNoNewPrivs:\t1\nSeccomp:\t2\n");
}

#[test]
fn says_why_a_program_does_not_start() {
    let output = Command::new(env!("CARGO_BIN_EXE_confine"))
        .arg("/no/such/program")
        .output()
        .expect("it starts");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("/no/such/program"));
}
