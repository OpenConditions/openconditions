//! The process around a reader: contained first, then serving its standard
//! streams until the host closes them.

use std::io::{self, Read, Write};
use std::process::ExitCode;

use sha2::{Digest, Sha256};

use crate::contain;
use crate::service::{Identity, Importer, serve};
use crate::write::hex;

/// The part of its memory a process keeps tables in between invocations.
const TABLES_PART: u64 = 8;

/// Runs a reader. The one argument is the memory it may have, in bytes.
pub fn main<I: Importer>(importer: &I) -> ExitCode {
    match run(importer) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            // The host bounds and scrubs what it reads here; none may be listening.
            let _ = writeln!(io::stderr(), "{message}");
            ExitCode::FAILURE
        }
    }
}

fn run<I: Importer>(importer: &I) -> Result<(), String> {
    let mut arguments = std::env::args().skip(1);
    let memory = arguments.next().and_then(|bytes| bytes.parse::<u64>().ok());
    let (Some(memory), None) = (memory, arguments.next()) else {
        return Err("the one argument is the memory this process may have, in bytes".into());
    };
    let artifact = own_digest().map_err(|err| format!("reading its own file: {err}"))?;
    let containment =
        contain::enter(memory).map_err(|reason| format!("cannot be contained: {reason}"))?;
    let table_bytes = usize::try_from(memory / TABLES_PART).unwrap_or(usize::MAX);
    let identity = Identity {
        artifact,
        containment,
        table_bytes,
    };
    let (mut input, mut output) = (io::stdin().lock(), io::stdout().lock());
    serve(importer, &identity, &mut input, &mut output).map_err(|err| err.to_string())
}

/// The digest of the file this process runs from, as the kernel names it.
fn own_digest() -> io::Result<String> {
    let mut file = std::fs::File::open("/proc/self/exe")?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        match file.read(&mut buffer)? {
            0 => return Ok(hex(&hash.finalize())),
            count => hash.update(&buffer[..count]),
        }
    }
}
