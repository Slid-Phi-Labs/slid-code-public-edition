# Slid Code smoke tests

Run from the edition root after installing dependencies. Browser tests require Python Playwright and its Chromium browser.

| Check | Coverage |
| --- | --- |
| `npm test` | 40 automated checks including approvals, file restrictions, model handoffs, microphone timing, repository actions and GitDepot |
| `python tests/control_smoke.py` | Temporary desktop workspace, nested navigation, file preview, playback samples, voice setup, inbox and compose, browser commands, app launcher, model forms, approval settings, GitHub options and mobile-width panels |
| `python tests/voice_duo.py` | Live synthesis and recognition using a synthetic microphone. Checks reconnect, single-speaker playback with a second model selected, and captions. Requires voice setup and inference access. |
| `python tests/github_browser.py` | Live GitHub reads on a public fixture, manual review, auto-approved reads, and model and MCP checks. Requires signed-in GitHub CLI and inference access. |

The browser control test intercepts external calls and actions that would change accounts or launch applications. It verifies how the UI handles fixture responses. It cannot certify external service availability. The live tests can consume provider credits.

## December 17, 2026

Both source editions passed the Node suite and control smoke test at 1366 and 390 pixels. The control test exercised 65 distinct selectors through its click helper in addition to keyboard, select and dynamically generated controls. It checked 17 GitHub operation choices and seven provider forms. It also checked named buttons for missing click handlers.

Additional desktop development checks passed for voice, an approved edit to a disposable sample, shared builds, Drive navigation, Windows vault save and removal of a temporary entry, headless navigation, Tavily, GitHub reads, Grok and MCP discovery. The phone relay was tested over loopback using a simulated network interface. No physical phone was tested.

Email delivery, publishing, workflow mutations, credential changes, launching desktop programs and direct access to every model provider were not verified live. The setup and credentials on another installation must be checked separately.

Run `python tests/conductor_browser.py` with LiveKit inference configured for a real model edit in an isolated Git fixture, review, explicit merge and return. This can consume provider credits.
