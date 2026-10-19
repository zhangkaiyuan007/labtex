//! labtex-worker: the compile executor (ARCH §6.1). Subcommands:
//!
//! ```text
//! labtex-worker serve    [--config <worker.json>] [--insecure-dev]   HTTP API on 127.0.0.1:3101 (§6.6)
//! labtex-worker selftest [--config <worker.json>] [--insecure-dev]   the checks of §10.1
//! labtex-worker fake-tex <fake engine arguments>                     the fake engine (§6.15)
//! labtex-worker tectonic-argv --work <dir> [--bin …] [--cache-dir …]  print the sandboxed tectonic argv
//! ```
//!
//! Inside the sandbox this executable is bound at `/opt/labtex/fake-tex`; started under that name it
//! is the fake engine, whatever its arguments (§6.8).

use std::path::Path;
use std::process::ExitCode;

use labtex_worker::{api, fake_tex, selftest, warm};

fn main() -> ExitCode {
    let argv: Vec<String> = std::env::args().collect();
    let invoked_as = argv
        .first()
        .and_then(|a| Path::new(a).file_name())
        .and_then(|n| n.to_str())
        .unwrap_or("");
    if invoked_as == "fake-tex" {
        return fake_tex::main(&argv[1..]);
    }
    let args = &argv[argv.len().min(1)..];
    match args.first().map(String::as_str) {
        Some("serve") => match api::serve_main(&args[1..]) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("labtex-worker: {e:#}");
                ExitCode::FAILURE
            }
        },
        Some("selftest") => selftest::main(&args[1..]),
        Some("fake-tex") => fake_tex::main(&args[1..]),
        Some("tectonic-argv") => warm::main(&args[1..]),
        _ => {
            eprintln!("usage: labtex-worker serve [--config <worker.json>] [--insecure-dev]");
            eprintln!("       labtex-worker selftest [--config <worker.json>] [--insecure-dev]");
            eprintln!("       labtex-worker fake-tex <arguments of the fake engine>");
            eprintln!(
                "       labtex-worker tectonic-argv --work <dir> [--bin <tectonic>] [--cache-dir <dir>] [--main <file>] [--stage full|fast]"
            );
            ExitCode::from(2)
        }
    }
}
