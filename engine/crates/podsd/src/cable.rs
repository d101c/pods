// SPDX-License-Identifier: GPL-3.0-or-later
//! The charging case on a USB cable. Plugged into a computer, a case shows
//! up as a USB device of Apple named "AirPod Case"; it says nothing useful
//! over that link, but its presence tells that the case is being charged
//! here, which the closed case does not advertise over Bluetooth.

use std::path::Path;

const APPLE_VENDOR: &str = "05ac";
const CASE_PRODUCT: &str = "airpod";

/// True for the `idVendor` and `product` attributes of a charging case.
pub fn is_case(vendor: &str, product: &str) -> bool {
    vendor.trim().eq_ignore_ascii_case(APPLE_VENDOR)
        && product.trim().to_ascii_lowercase().contains(CASE_PRODUCT)
}

/// Looks through `usb_root` (normally `/sys/bus/usb/devices`) for a
/// charging case. Reads attributes only; never opens the device.
pub fn scan(usb_root: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(usb_root) else {
        return false;
    };
    entries.filter_map(Result::ok).any(|e| {
        let dir = e.path();
        match (
            std::fs::read_to_string(dir.join("idVendor")),
            std::fs::read_to_string(dir.join("product")),
        ) {
            (Ok(vendor), Ok(product)) => is_case(&vendor, &product),
            _ => false,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn device(root: &Path, name: &str, vendor: &str, product: Option<&str>) {
        let dir = root.join(name);
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("idVendor"), vendor).unwrap();
        if let Some(product) = product {
            std::fs::write(dir.join("product"), product).unwrap();
        }
    }

    #[test]
    fn a_case_is_an_apple_device_named_airpod() {
        assert!(is_case("05ac\n", "AirPod Case\n"));
        assert!(is_case("05AC", "AirPods Pro Case"));
        assert!(!is_case("05ac", "Magic Keyboard"));
        assert!(!is_case("1234", "AirPod Case"));
    }

    #[test]
    fn scan_finds_the_case_among_other_devices() {
        let root = tempfile::tempdir().unwrap();
        device(root.path(), "usb1", "1d6b", Some("xHCI Host Controller\n"));
        device(root.path(), "1-6", "05ac", Some("Magic Keyboard\n"));
        device(root.path(), "1-8", "04f2", None);
        std::fs::create_dir(root.path().join("1-6:1.0")).unwrap();
        assert!(!scan(root.path()));

        device(root.path(), "1-3", "05ac", Some("AirPod Case\n"));
        assert!(scan(root.path()));
        std::fs::remove_dir_all(root.path().join("1-3")).unwrap();
        assert!(!scan(root.path()));
    }

    #[test]
    fn a_missing_root_means_no_case() {
        assert!(!scan(Path::new("/nonexistent/usb/devices")));
    }
}
