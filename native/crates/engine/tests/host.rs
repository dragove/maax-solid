use maax_engine::{Host, connection_config, discover};
use serde_json::json;
use std::{env, fs, path::Path, process::Command};

fn compile(name: &str, kind: &str, path: &Path) {
    let result = Command::new("rustc")
        .args(["--edition=2024", "--crate-type", kind])
        .arg(format!("tests/fixtures/{name}.rs"))
        .arg("-o")
        .arg(path)
        .status()
        .unwrap();
    assert!(result.success());
}

#[test]
fn real_child_with_fake_core_and_adb() {
    fn assert_send<T: Send>() {}
    assert_send::<Host>();
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let user = root.join("user");
    let spawn = |client| {
        Host::spawn(
            Path::new(env!("CARGO_BIN_EXE_maax-host")),
            root,
            &user,
            client,
        )
    };

    assert!(spawn("Official").is_err());
    fs::create_dir_all(root.join("resource")).unwrap();
    fs::write(root.join("resource/config.json"), "{}").unwrap();
    compile(
        "core",
        "cdylib",
        &root.join(format!(
            "{}MaaCore{}",
            env::consts::DLL_PREFIX,
            env::consts::DLL_SUFFIX
        )),
    );
    let path = root.join(format!("fake-adb{}", env::consts::EXE_SUFFIX));
    compile("adb", "bin", &path);
    let adb = path.to_str().unwrap();
    assert_eq!(discover(adb).unwrap(), ["127.0.0.1:16384", "usb"]);
    assert_eq!(connection_config("127.0.0.1:16416"), "MuMuEmulator12");
    assert_eq!(connection_config("127.0.0.1:62025"), "Nox");
    assert_eq!(connection_config("remote:62025"), "General");

    let mut host = spawn("YoStarEN").unwrap();
    let connect = |host: &mut Host, id, address| host.connect(id, adb, address, "", "maatouch");
    assert!(
        connect(&mut host, "a", "offline")
            .unwrap_err()
            .to_string()
            .contains("cannot connect")
    );
    assert!(
        connect(&mut host, "a", "failed")
            .unwrap_err()
            .to_string()
            .contains("fake refusal")
    );
    connect(&mut host, "a", "usb").unwrap();
    connect(&mut host, "b", "failed-shot").unwrap();
    let events = host.drain().unwrap();
    assert_eq!(events.len(), 4);
    assert!(
        events
            .iter()
            .any(|event| event.id == "a" && event.msg == 2 && event.details == json!({}))
    );
    assert!(
        events
            .iter()
            .any(|event| event.id == "b" && event.details["what"] == "Connect")
    );
    assert!(host.drain().unwrap().is_empty());

    let task = |name: &str| (name.to_owned(), json!({"enable":true}));
    assert!(host.start("a", &[task("Fight"), task("Bad")]).is_err());
    assert_eq!(
        host.start("a", &[task("Fight"), task("Recruit")]).unwrap(),
        [91, 92]
    );
    host.stop("a").unwrap();
    assert!(
        host.capture("b")
            .unwrap_err()
            .to_string()
            .contains("shot unavailable")
    );
    for n in 1..=10 {
        let png = host.capture("a").unwrap();
        assert_eq!(png[19], n);
    }
    let events = host.drain().unwrap();
    assert!(
        events
            .iter()
            .any(|e| e.id == "a" && e.msg == 10001 && e.details["taskid"] == 91)
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| e.id == "a" && e.details["details"]["cost"] == 27)
            .count(),
        10
    );
    host.disconnect("a").unwrap();
    assert!(host.capture("a").is_err());
    fs::remove_file(user.join("destroyed")).unwrap();
    drop(host);
    assert!(user.join("destroyed").is_file());

    let mut lost = spawn("Official").unwrap();
    assert!(connect(&mut lost, "c", "crash").is_err());
    assert!(lost.drain().is_err());
    let mut flooded = spawn("Official").unwrap();
    assert!(connect(&mut flooded, "c", "flood").is_err());
    assert!(flooded.drain().is_err());
    let mut fresh = spawn("Official").unwrap();
    connect(&mut fresh, "c", "usb").unwrap();
    assert!(fresh.drain().unwrap().iter().all(|e| e.msg != 10001));
}
