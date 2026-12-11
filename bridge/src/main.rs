use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::env;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, Sender};
use std::thread;
use std::time::{Duration, Instant};
use url::Url;

const OUTPUT_LIMIT: usize = 16_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Work {
    id: String,
    script: String,
    cwd: Option<PathBuf>,
    grant_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Lease {
    id: String,
    remaining_ms: u64,
}

#[derive(Deserialize)]
struct Poll {
    lease: Option<Lease>,
    command: Option<Work>,
}

#[derive(Deserialize)]
struct Hello {
    session: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Outcome {
    stdout: String,
    stderr: String,
    exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Serialize)]
struct Report {
    id: String,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Outcome>,
}

struct Connection {
    agent: ureq::Agent,
    base: String,
    token: String,
    session: String,
}

impl Connection {
    fn post<T: DeserializeOwned>(&self, route: &str, body: Value) -> Result<T, ureq::Error> {
        self.agent
            .post(&format!("{}/bridge/{route}", self.base))
            .set("Authorization", &format!("Bearer {}", self.token))
            .send_json(body)?
            .into_json()
            .map_err(Into::into)
    }

    fn report(&self, item: &Report) -> Result<Value, ureq::Error> {
        let mut payload = serde_json::to_value(item).expect("report can be serialized");
        payload["session"] = json!(self.session);
        self.post("report", payload)
    }
}

fn local_base(raw: &str) -> Result<String, String> {
    let url = Url::parse(raw).map_err(|error| error.to_string())?;
    if url.scheme() != "http"
        || !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("KICK_BRIDGE_URL must be an HTTP loopback URL".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

fn local_deadline(previous: Option<Instant>, request_started: Instant, remaining_ms: u64) -> Instant {
    let advertised = request_started + Duration::from_millis(remaining_ms.min(3_600_000));
    previous.map_or(advertised, |old| old.min(advertised))
}

fn collect(reader: Option<impl Read>) -> String {
    let mut bytes = Vec::new();
    if let Some(mut reader) = reader {
        let mut chunk = [0; 4096];
        while let Ok(count) = reader.read(&mut chunk) {
            if count == 0 {
                break;
            }
            let keep = count.min(OUTPUT_LIMIT.saturating_sub(bytes.len()));
            bytes.extend_from_slice(&chunk[..keep]);
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn rejected(id: String, error: String) -> Report {
    Report {
        id,
        status: "rejected",
        result: Some(Outcome {
            stdout: String::new(),
            stderr: String::new(),
            exit_code: None,
            error: Some(error),
        }),
    }
}

fn launch(work: Work, deadline: Option<Instant>, shell: &str, result: Sender<Report>) -> Report {
    let mut command = Command::new(shell);
    if cfg!(windows) {
        command.args(["-NoProfile", "-NonInteractive", "-Command", &work.script]);
    } else {
        command.args(["-c", &work.script]);
    }
    if let Some(cwd) = work.cwd {
        command.current_dir(cwd);
    }
    for (name, _) in env::vars_os() {
        if is_shell_credential(&name.to_string_lossy()) {
            command.env_remove(name);
        }
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if !deadline.is_some_and(|until| Instant::now() < until) {
        return rejected(work.id, "Direct grant expired before launch".into());
    }

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return rejected(work.id, format!("Could not launch host shell: {error}")),
    };
    let id = work.id.clone();
    thread::spawn(move || {
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let stdout = thread::spawn(move || collect(stdout));
        let stderr = thread::spawn(move || collect(stderr));
        let exited = child.wait();
        let outcome = Outcome {
            stdout: stdout.join().unwrap_or_default(),
            stderr: stderr.join().unwrap_or_default(),
            exit_code: exited.as_ref().ok().and_then(|status| status.code()),
            error: exited.err().map(|error| error.to_string()),
        };
        let _ = result.send(Report {
            id,
            status: "completed",
            result: Some(outcome),
        });
    });
    Report {
        id: work.id,
        status: "running",
        result: None,
    }
}

fn is_shell_credential(name: &str) -> bool {
    let name = name.to_ascii_uppercase();
    name.starts_with("KICK_")
        || name.starts_with("AWS_")
        || name.starts_with("AZURE_")
        || name == "GOOGLE_APPLICATION_CREDENTIALS"
        || name == "SSH_AUTH_SOCK"
        || name == "BASH_ENV"
        || name == "ENV"
        || ["_TOKEN", "_API_KEY", "_ACCESS_KEY", "_SECRET", "_PASSWORD"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let base = local_base(
        &env::var("KICK_BRIDGE_URL").unwrap_or_else(|_| "http://127.0.0.1:3000/api/kick".into()),
    )?;
    let token = env::var("KICK_BRIDGE_TOKEN")?;
    if token.len() < 24 {
        return Err("KICK_BRIDGE_TOKEN must contain at least 24 characters".into());
    }
    let configured_shell = if cfg!(windows) {
        "powershell.exe".into()
    } else {
        env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into())
    };
    let mut connection = Connection {
        agent: ureq::AgentBuilder::new()
            .redirects(0)
            .timeout(Duration::from_secs(3))
            .build(),
        base,
        token,
        session: String::new(),
    };
    let cwd = env::current_dir()?;
    let hello: Hello = connection.post(
        "hello",
        json!({
            "platform": env::consts::OS,
            "shell": configured_shell,
            "cwd": cwd,
        }),
    )?;
    connection.session = hello.session;
    eprintln!("Kick Direct bridge connected on {}.", env::consts::OS);
    let (sender, receiver) = mpsc::channel();
    let mut reports = VecDeque::new();
    let mut busy = false;
    let mut lease_deadline: Option<(String, Instant)> = None;
    loop {
        for report in receiver.try_iter() {
            reports.push_back(report);
            busy = false;
        }
        while let Some(report) = reports.front() {
            match connection.report(report) {
                Ok(_) => { reports.pop_front(); }
                Err(ureq::Error::Status(409, _)) => return Err("Bridge session was replaced".into()),
                Err(ureq::Error::Status(404, _)) => {
                    eprintln!("Kick no longer recognizes a command result.");
                    reports.pop_front();
                }
                Err(_) => break,
            }
        }
        let request_started = Instant::now();
        match connection.post::<Poll>(
            "claim",
            json!({ "session": connection.session, "ready": !busy && reports.is_empty() }),
        ) {
            Ok(poll) => {
                lease_deadline = poll.lease.map(|lease| {
                    let old = lease_deadline.as_ref()
                        .filter(|(id, _)| id == &lease.id)
                        .map(|(_, deadline)| *deadline);
                    (lease.id, local_deadline(old, request_started, lease.remaining_ms))
                });
                if let Some(work) = poll.command {
                    let deadline = lease_deadline.as_ref()
                        .filter(|(id, _)| id == &work.grant_id)
                        .map(|(_, deadline)| *deadline);
                    let report = if busy {
                        rejected(work.id, "The bridge already has a running command".into())
                    } else {
                        launch(work, deadline, &configured_shell, sender.clone())
                    };
                    busy |= report.status == "running";
                    reports.push_back(report);
                }
            }
            Err(ureq::Error::Status(409, _)) => return Err("Bridge session was replaced".into()),
            Err(ureq::Error::Status(401, _)) => return Err("Bridge token was rejected".into()),
            Err(_) => thread::sleep(Duration::from_secs(1)),
        }
        thread::sleep(Duration::from_millis(200));
    }
}

fn main() {
    if let Err(error) = run() {
        eprintln!("Kick bridge: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admission_is_conservative_at_deadline() {
        let sent = Instant::now();
        let deadline = local_deadline(None, sent, 100);
        assert!(sent + Duration::from_millis(99) < deadline);
        assert_eq!(sent + Duration::from_millis(100), deadline);
        assert_eq!(local_deadline(None, sent, 0), sent);
        assert_eq!(local_deadline(Some(deadline), sent + Duration::from_millis(25), 100), deadline);
    }

    #[test]
    fn credentials_and_nonlocal_bridge_urls_are_rejected() {
        assert!(local_base("http://127.0.0.1:3000/api/kick").is_ok());
        assert!(local_base("http://[::1]:3000/api/kick").is_ok());
        assert!(local_base("https://example.com").is_err());
        assert!(local_base("http://user@localhost/").is_err());
    }

    #[test]
    fn command_output_is_bounded() {
        let bytes = vec![b'x'; OUTPUT_LIMIT * 2];
        assert_eq!(collect(Some(std::io::Cursor::new(bytes))).len(), OUTPUT_LIMIT);
    }

    #[test]
    fn shell_excludes_service_credentials() {
        for name in ["kick_telegram_bot_token", "KICK_WEB_PASSWORD_FILE", "OPENAI_API_KEY",
            "GH_TOKEN", "AWS_SESSION_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS"] {
            assert!(is_shell_credential(name), "{name}");
        }
        for name in ["PATH", "SHELL", "SystemRoot", "USERPROFILE"] {
            assert!(!is_shell_credential(name), "{name}");
        }
    }
}
