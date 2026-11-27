fn parse_request_arg(raw: &str, mut stdin: impl std::io::Read) -> Result<serde_json::Value, String> {
    if raw == "-" {
        let mut buf = String::new();
        stdin.read_to_string(&mut buf).map_err(|error| error.to_string())?;
        serde_json::from_str(&buf).map_err(|error| error.to_string())
    } else {
        serde_json::from_str(raw).map_err(|error| error.to_string())
    }
}

fn main() {
    let mut mcp_args = std::env::args_os().skip(1);
    if mcp_args.next().as_deref() == Some(std::ffi::OsStr::new(manual_core::mcp::FLAG)) {
        let result = mcp_args.next().ok_or("Studio project path is required".to_string())
            .and_then(|root| manual_core::mcp::run(std::path::Path::new(&root), mcp_args.next().as_deref().map(std::path::Path::new)));
        if let Err(error) = result {
            eprintln!("{error}");
            std::process::exit(2);
        }
        return;
    }
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--studio-tools") {
        let result=args.get(2).zip(args.get(3)).ok_or("--studio-tools requires request and response file paths".to_string())
            .and_then(|(input,output)|manual_core::terminal_tools::run_files(std::path::Path::new(input),std::path::Path::new(output)));
        if let Err(error)=result {eprintln!("{error}");std::process::exit(2);}
        return;
    }
    if args.get(1).map(String::as_str) == Some("--pty-daemon") {
        manual_core::pty::run_daemon();
        return;
    }
    let result = if args.get(1).map(String::as_str) == Some("--request") {
        args.get(2)
            .ok_or("--request requires JSON".into())
            .and_then(|raw| parse_request_arg(raw, std::io::stdin().lock()))
            .and_then(manual_core::request)
    } else {
        let mut root = ".";
        let mut options = Vec::new();
        let mut index = 2;
        while index < args.len() {
            let key = args[index].as_str();
            if matches!(
                key,
                "--draft" | "--clear" | "--refresh" | "--check" | "--ai" | "--detect-ui" | "--crop"
            ) {
                options.push((key, ""));
                index += 1;
                continue;
            }
            let Some(value) = args.get(index + 1) else {
                eprintln!("Missing value for {key}");
                std::process::exit(2);
            };
            if key == "--root" {
                root = value;
            } else {
                options.push((key, value.as_str()));
            }
            index += 2;
        }
        match args.get(1).map(String::as_str) {
            None | Some("--help" | "-h") => {
                println!("Usage: manualctl ACTION --root PROJECT [OPTIONS]\nActions: state, editor-read, editor-save, editor-preview, screenshots-list, screenshots-recapture, scenario-run, build, ...");
                return;
            }
            Some(action) => manual_core::run(std::path::Path::new(root), action, &options),
        }
    };
    match result {
        Ok(output) => println!("{output}"),
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::parse_request_arg;

    #[test]
    fn request_arg_supports_inline_json_and_stdin_dash() {
        let inline = parse_request_arg(r#"{"root":".","action":"state"}"#, std::io::empty()).unwrap();
        assert_eq!(inline["action"], "state");

        let payload = br#"{"root":"/tmp/project","action":"editor-save","options":{"content":"hello"}}"#;
        let from_stdin = parse_request_arg("-", std::io::Cursor::new(payload.as_slice())).unwrap();
        assert_eq!(from_stdin["action"], "editor-save");
        assert_eq!(from_stdin["options"]["content"], "hello");

        assert!(parse_request_arg("-", std::io::Cursor::new(b"{not-json".as_slice())).is_err());
    }
}
