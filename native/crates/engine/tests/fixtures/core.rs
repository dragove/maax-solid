//! Tiny native ABI fixture. A failed invariant terminates only the helper.
use std::{
    ffi::{CStr, c_char, c_void},
    fs,
    path::PathBuf,
    sync::{
        OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
};

type Str = *const c_char;
type Callback = extern "C" fn(i32, Str, *mut c_void);

static USER: OnceLock<PathBuf> = OnceLock::new();
static LOADS: AtomicUsize = AtomicUsize::new(0);

struct Instance {
    send: Callback,
    data: usize,
    options: usize,
    tasks: i32,
    captures: i32,
    fail_capture: bool,
}

impl Instance {
    fn emit(&self, msg: i32, data: &'static CStr) {
        let (send, arg) = (self.send, self.data);
        thread::spawn(move || send(msg, data.as_ptr(), arg as *mut c_void))
            .join()
            .unwrap();
    }
}

fn text(value: Str) -> String {
    unsafe { CStr::from_ptr(value) }
        .to_str()
        .unwrap()
        .to_owned()
}

#[unsafe(no_mangle)]
extern "C" fn AsstSetUserDir(dir: Str) -> u8 {
    println!("stdout is NOT the host protocol");
    USER.set(PathBuf::from(text(dir))).unwrap();
    u8::from(USER.get().unwrap().is_dir())
}

#[unsafe(no_mangle)]
extern "C" fn AsstLoadResource(dir: Str) -> u8 {
    let count = LOADS.fetch_add(1, Ordering::Relaxed);
    let root = USER.get().unwrap().parent().unwrap();
    let expected = if count == 0 {
        root.to_owned()
    } else {
        root.join("resource/global/YoStarEN")
    };
    u8::from(PathBuf::from(text(dir)) == expected)
}

#[unsafe(no_mangle)]
extern "C" fn AsstCreateEx(send: Callback, arg: *mut c_void) -> *mut Instance {
    Box::into_raw(Box::new(Instance {
        send,
        data: arg as usize,
        tasks: 0,
        options: 0,
        captures: 0,
        fail_capture: false,
    }))
}

#[unsafe(no_mangle)]
extern "C" fn AsstDestroy(handle: *mut Instance) {
    let instance = unsafe { Box::from_raw(handle) };
    instance.emit(5, c"{}");
    fs::write(USER.get().unwrap().join("destroyed"), "ok").unwrap();
}

#[unsafe(no_mangle)]
extern "C" fn AsstSetInstanceOption(instance: &mut Instance, key: i32, value: Str) -> u8 {
    let loads = LOADS.load(Ordering::Relaxed);
    match (key, text(value).as_str(), loads) {
        (2, "maatouch", _) | (6, "Official", 1) | (6, "YoStarEN", 2) => instance.options += 1,
        _ => return 0,
    }
    1
}

#[unsafe(no_mangle)]
extern "C" fn AsstAsyncConnect(
    instance: &mut Instance,
    adb: Str,
    address: Str,
    config: Str,
    block: u8,
) -> i32 {
    let expected_config = if text(address) == "127.0.0.1:16384" {
        "MuMuEmulator12"
    } else {
        "General"
    };
    if instance.options != 2
        || !PathBuf::from(text(adb)).is_file()
        || text(config) != expected_config
        || block != 0
    {
        return -1;
    }
    match text(address).as_str() {
        "failed" => instance.emit(2, c"{\"what\":\"ConnectFailed\",\"why\":\"fake refusal\"}"),
        "crash" => std::process::exit(23),
        "flood" => {
            for _ in 0..20_001 {
                (instance.send)(2, c"{}".as_ptr(), instance.data as *mut c_void);
            }
        }
        address => {
            instance.fail_capture = address == "failed-shot";
            instance.emit(2, c"not JSON");
            instance.emit(
                4,
                c"{\"what\":\"Connect\",\"async_call_id\":17,\"details\":{\"ret\":true}}",
            );
        }
    }
    17
}

#[unsafe(no_mangle)]
extern "C" fn AsstAppendTask(instance: &mut Instance, kind: Str, params: Str) -> i32 {
    if cfg!(desktop_test) && text(params).contains("\"stage\":\"REJECT\"") {
        return 0;
    }
    if text(kind) == "Bad" || (!cfg!(desktop_test) && text(params) != "{\"enable\":true}") {
        return 0;
    }
    if cfg!(desktop_test) && text(kind) == "Copilot" {
        assert!(text(params).contains("\"is_raid\":true"));
    }
    instance.tasks += 1;
    90 + instance.tasks
}

#[unsafe(no_mangle)]
extern "C" fn AsstStart(instance: &mut Instance) -> u8 {
    // Finish the daily plan, but leave a single assignment running until shutdown.
    if cfg!(desktop_test) && instance.tasks == 7 {
        instance.emit(
            20003,
            cr#"{"what":"OperBoxInfo","details":{"done":true,"own_opers":[{"id":"char_test","name":"测试干员","rarity":4,"elite":2,"level":60}]}}"#,
        );
        for id in 91..=97 {
            let details = std::ffi::CString::new(format!(r#"{{"taskid":{id}}}"#)).unwrap();
            for msg in [10001, 10002] {
                (instance.send)(msg, details.as_ptr(), instance.data as *mut c_void);
            }
        }
        instance.emit(3, c"{}");
        instance.tasks = 0;
        return 1;
    }
    instance.emit(10001, c"{\"taskid\":91}");
    1
}

#[unsafe(no_mangle)]
extern "C" fn AsstStop(instance: &mut Instance) -> u8 {
    instance.tasks = 0;
    1
}

#[unsafe(no_mangle)]
extern "C" fn AsstConnected(_: &Instance) -> u8 {
    1
}

#[unsafe(no_mangle)]
extern "C" fn AsstAsyncScreencap(instance: &mut Instance, block: u8) -> i32 {
    if block != 0 {
        return -1;
    }
    instance.captures += 1;
    instance.emit(
        4,
        c"{\"what\":\"Screencap\",\"async_call_id\":41,\"details\":{\"ret\":true}}",
    );
    if instance.fail_capture {
        instance.emit(4, c"{\"what\":\"Screencap\",\"async_call_id\":42,\"details\":{\"ret\":false,\"error\":\"shot unavailable\"}}");
    } else {
        instance.emit(
            4,
            c"{\"what\":\"Screencap\",\"async_call_id\":42,\"details\":{\"ret\":true,\"cost\":27}}",
        );
    }
    42
}

#[unsafe(no_mangle)]
extern "C" fn AsstGetImage(instance: &Instance, buffer: *mut u8, size: u64) -> u64 {
    if instance.fail_capture {
        std::process::exit(24);
    }
    if size == 8 * 1024 * 1024 {
        return u64::MAX;
    }
    if size != 16 * 1024 * 1024 {
        return 0;
    }
    let mut png = *b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01";
    png[19] = instance.captures as u8;
    unsafe {
        std::ptr::copy_nonoverlapping(png.as_ptr(), buffer, png.len());
    }
    png.len() as u64
}
