//! A WeChat notification can only activate an existing client. Executing
//! even the auto-detected installation path can open a second login window.

pub(super) fn open_source(
    kind: &str,
    focus_wechat: impl FnOnce() -> Result<(), String>,
    open_other: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if kind == "wechat" {
        focus_wechat()
    } else {
        open_other()
    }
}

pub(super) fn is_client(exe: &str) -> bool {
    exe.eq_ignore_ascii_case("weixin.exe") || exe.eq_ignore_ascii_case("wechat.exe")
}

// Keep the first window in Z order when ranks are equal. A small visible
// notification must not outrank a minimized or tray-hidden main window.
#[derive(PartialEq, Eq, PartialOrd, Ord, Debug)]
pub(super) struct Rank {
    main: bool,
    preferred: bool,
    visible: bool,
    area: i64,
}

pub(super) struct Window<'a> {
    pub title: &'a str,
    pub class: &'a str,
    pub visible: bool,
    pub minimized: bool,
    pub auxiliary: bool,
    pub width: i64,
    pub height: i64,
}

impl Window<'_> {
    pub(super) fn rank(&self, preferred: bool) -> Option<Rank> {
        let legacy = self.class.eq_ignore_ascii_case("WeChatMainWndForPC");
        let main = legacy
            || ["微信", "WeChat", "Weixin"]
                .iter()
                .any(|name| self.title.trim().eq_ignore_ascii_case(name));
        if (!main && self.auxiliary)
            || (!legacy && !self.minimized && (self.width < 360 || self.height < 300))
        {
            return None;
        }
        Some(Rank {
            main,
            preferred,
            visible: self.visible,
            area: self.width.max(0).saturating_mul(self.height.max(0)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notification_never_executes_a_configured_path_or_launch_fallback() {
        for result in [
            Ok(()),
            Err("not running".into()),
            Err("focus refused".into()),
        ] {
            let actual = open_source(
                "wechat",
                || result.clone(),
                || panic!("launched another client"),
            );
            assert_eq!(actual, result);
        }
        for kind in ["qq", "mail", "feishu", "dingtalk", "dsh"] {
            assert!(open_source(kind, || panic!("wrong client"), || Ok(())).is_ok());
        }
    }

    #[test]
    fn finds_both_clients_and_prefers_the_main_window_even_in_the_tray() {
        assert!(is_client("Weixin.exe") && is_client("WeChat.EXE"));
        assert!(!is_client("WeChatAppEx.exe") && !is_client("WeChatHelper.exe"));
        let main = Window {
            title: "微信",
            class: "",
            visible: false,
            minimized: false,
            auxiliary: false,
            width: 900,
            height: 700,
        };
        let chat = Window {
            title: "conversation",
            visible: true,
            width: 1400,
            ..main
        };
        assert!(main.rank(false).unwrap() > chat.rank(true).unwrap());
        let legacy = Window {
            title: "",
            class: "WeChatMainWndForPC",
            ..main
        };
        assert!(legacy.rank(true).unwrap() > main.rank(false).unwrap());
        let minimized = Window {
            title: "WeChat",
            width: 160,
            height: 32,
            minimized: true,
            ..main
        };
        assert!(minimized.rank(false).is_some());
        let unnamed = Window { title: "", ..main };
        assert!(unnamed.rank(false).is_some());
        assert!(Window {
            auxiliary: true,
            ..unnamed
        }
        .rank(false)
        .is_none());
        assert!(Window { height: 84, ..chat }.rank(true).is_none());
        assert!(Window {
            height: 84,
            visible: true,
            ..main
        }
        .rank(true)
        .is_none());
    }
}
