# Vehicle Dark Current Analysis · V2.5

V2.5 includes editable measurement limits and vehicle profile fields, a configurable 1–8 CAN channel setup, per-channel DBC assignment, explicit offline/live analysis start, real no-device states, and dashboard-style Excel and PowerPoint exports.

## macOS desktop app

The native macOS WebKit app is built by `build_macos.command`. It does not need Python or Tkinter. CSV traces can be analyzed on the Mac. CANoe, Vector VN1630/VN1640 and Fluke live acquisition require the Windows bridge described below.

1. Double-click `build_macos.command` or run `zsh build_macos.command`.
2. Open `dist/Vehicle Dark Current Analysis.app`.
3. This local build is unsigned; macOS may require right-click → **Open**.

## Windows CANoe host and desktop app

CANoe 19 SP4, the two Vector units, Vector XL Driver Library, and Fluke IR-USB must be connected to the Windows PC for live acquisition. On Windows 10/11, run `BuildWindows.cmd` to create `dist/VehicleDarkCurrentAnalysis.exe`; it sets up a project-local build environment first. Python 3 and an internet connection are required for the initial build, and Microsoft Edge WebView2 Runtime is required to run the app. The Windows desktop build also hosts the authenticated bridge for CANoe/Vector/Fluke data.

1. In Vector Hardware Config, confirm the eight physical CAN channels across both VN1630/VN1640 units are visible.
2. Start the Windows desktop application, or run `StartBridge.cmd` from source. The script creates a project-local `.venv` and installs the decoder requirements before starting. For the standalone HTML workflow, keep the bridge terminal open and use the dashboard served at `http://127.0.0.1:8765` instead of opening `index.html` directly; this avoids browser file-origin restrictions and lets Offline BLF/ASC/MF4 decoding reach the local parser.
3. In the dashboard, open **Hardware bridge → Check host** to verify the bridge. A local dashboard retrieves its pairing token automatically.
4. On the Mac, open **Hardware bridge**, enter `http://<Windows-PC-IP>:8765`, paste the token, and choose **Connect hardware**.
5. Under **Configuration → Channel assignment**, select the number of networks to use (1–8), map each to a Vector port, and set its bitrate and CAN/CAN FD mode.
6. Under **Configuration → DBC file assignment**, assign each enabled channel its own DBC. Select a voltage signal if automatic recognition does not find it.
7. Enter the Fluke IR-USB COM port in the bridge connection dialog.

The Windows bridge serves the dashboard at `http://<Windows-PC-IP>:8765` on the local network. Keep it on a trusted private LAN and allow it only on the private Windows firewall profile.

## V2.5 workflow

1. Edit **Vehicle profile** from the vehicle selector; its fields are saved locally.
2. Set **Measurement limits** under Configuration. Current target, voltage range, quiet window and NM timeout are editable.
3. Choose the active CAN channel count, channel names, Vector ports, rates and CAN/CAN FD modes.
4. Assign one DBC per enabled CAN channel. The app extracts transmitter nodes, messages, signals and recognizable NM message definitions from each DBC.
5. Set **MODE** to **Offline** for a loaded capture or **Online** for live Vector hardware. Offline is the default.
6. In Offline mode, load CSV directly. ASC/BLF/MF4 files are staged first; select **Start Analysis** to decode and analyze them. Their decoder runs through the authenticated bridge service, but does not need a live CAN interface. On Windows, make sure the bridge is running; open `http://127.0.0.1:8765` when using the standalone browser build. In Online mode, connect the Windows bridge and select **Start Analysis** for live acquisition.
7. Select **Start Analysis** to begin. The button becomes enabled when the selected mode has its required DBC and source ready; loading a file alone does not start analysis.
7. Use **Reports → Export report as PowerPoint** for a single-slide dashboard. **Reports → Export report as Excel**, **File → Export summary**, and the **Excel Dashboard** button create a formatted dashboard worksheet.

When no CAN or Fluke source is connected, the home cards display **Not connected**. Reports require an analysis to have started and show unavailable data explicitly. A CAN sleep state is only confirmed when an NM message is mapped and evaluated for the configured timeout; missing NM mapping/data is shown as unconfirmed.

## Measurement behavior and limits

- Controller names are read from DBC sender nodes. NM traffic observed inside the configured timeout marks the corresponding controller/network as not sleeping. A DBC alone cannot confirm sleep.
- CSV analysis runs in the dashboard. ASC/BLF/MF4 decoding runs through the Windows bridge service with the selected per-channel DBCs; the Vector/CANoe live receiver is not needed for this offline decode. On a Mac using a Windows bridge, enter that Windows host URL and its current pairing token in **Hardware bridge**.
- Supply voltage comes from a mapped CAN signal. Current comes from the Fluke 289 or a current-related CAN signal, with the DBC unit retained.
- The bridge receives CAN passively and does not transmit CAN frames. CANoe measurement Start/Stop is a separate control.
- CAN load from passive reception is estimated from observed frames and configured bitrates. Validate bus load against CANoe and confirm bit timing, CAN FD bitrate, transceiver configuration, and logger format on the actual vehicle.
- NM timeout and current threshold are configurable engineering criteria. Validate them against the vehicle network-management and dark-current specifications.

## Project files

- `index.html`, `v2.js`, `v2.css`, `pptx.js`: dashboard and report exporters.
- `bridge/app.py`: Windows CANoe COM, Vector XL receiver, Fluke 289, and log analysis API. `bridge-requirements.txt` lists the smaller dependency set for running only the bridge.
- `desktop/VDAApp.m`: native macOS WebKit wrapper and file dialogs.
- `desktop/desktop.py`: Windows pywebview desktop shell.
- `build_macos.command`, `build_windows.ps1`: OS-specific desktop packaging.
- `demo_vehicle.dbc`, `demo_trace.csv`: example files.
