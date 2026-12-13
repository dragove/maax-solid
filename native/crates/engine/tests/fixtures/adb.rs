use std::env;

fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
    match (args[0].as_str(), args[1].as_str()) {
        ("devices", "-l") => println!(
            "* daemon chatter\nList of devices attached\nemulator-5554\tdevice model:x\n127.0.0.1:16384\tdevice model:x\nusb\tdevice\noffline\toffline"
        ),
        ("connect", "usb" | "offline") => {
            eprintln!("cannot connect to {}", args[1]);
            std::process::exit(1);
        }
        ("connect", address) => println!("already connected to {address}"),
        ("-s", "usb") if args[2] == "get-state" => println!("device"),
        ("-s", "offline") => println!("offline"),
        ("-s", "usb") => println!("null"),
        ("-s", _) if args.last().unwrap() == "android_id" => println!("same-id"),
        _ => std::process::exit(1),
    }
}
