"""Cross-platform desktop shell for the VDA dashboard (pywebview + native WebView)."""
from __future__ import annotations

import sys
from pathlib import Path

import webview


if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
    APP_ROOT = Path(sys._MEIPASS) / "app"
else:
    APP_ROOT = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(APP_ROOT))
if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
    sys.path.insert(0, str(Path(sys._MEIPASS)))

from bridge import app as bridge

bridge.APP_DIR = APP_ROOT


def main() -> None:
    # The Windows build hosts the authenticated CANoe/Vector bridge for Mac peers.
    # A Mac desktop build is packaged as a native WebKit app and connects directly
    # to that remote Windows host instead of launching a second local bridge.
    bridge_server = bridge.start_server() if sys.platform == "win32" else None
    page = (APP_ROOT / "index.html").resolve().as_uri()
    title = "Vehicle Dark Current Analysis · V2.5"
    window = webview.create_window(title, page, width=1580, height=1040,
                                   min_size=(980, 700), text_select=True)
    try:
        webview.start(debug=False)
    finally:
        try:
            bridge.RUNTIME.disconnect_vector()
            bridge.RUNTIME.disconnect_fluke()
            if bridge_server:
                bridge_server.shutdown()
        except Exception:
            pass


if __name__ == "__main__":
    main()
