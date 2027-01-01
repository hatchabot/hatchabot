# Live test runs

Every run of a live test, newest at the bottom. `node scripts/live.mjs run
<name>` adds the row; commit it. `scripts/promote-hook.sh` reads this
file to decide what is still due ([live-tests.md](live-tests.md)). Release = the
version the test ran against: the live install's, or the checkout's for
tests that run on their own.

| Date | Test | Result | Release | Minutes | Note |
|---|---|---|---|---|---|
| 2026-10-08 | runner-scenarios | pass | v2.147.1 | 11 | OpenClaw 2026.9.8; with --old-image; details in runner-test-runs.md |
| 2026-10-08 | upgrade-check | pass | v2.148.0 | 1 |  |
| 2026-10-08 | restore-drill | pass | v2.148.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-08 | candidate-gate | fail | v2.148.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-08 | candidate-gate | pass | v2.148.0 | 2 | OpenClaw 2026.9.8; after fixing the gate for the image agents already run |
| 2026-10-08 | regress-autonomous | pass | v2.148.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-08 | smoke-adopt | skip | v2.148.0 | 1 | recorded as pass at first (colour code hid SKIP); its .env.smoke used the pre-rename name |
| 2026-10-08 | smoke-adopt | fail | v2.148.0 | 1 | Telegram rejected the throwaway bot token (from 2026-08-23; likely revoked): needs a new one |
| 2026-10-08 | clean-install | fail | v2.148.0 | 2 | install, accounts, recovery and upgrade passed; its agent check called a system node a bundle install does not have (fixed in v2.148.1) |
| 2026-10-08 | runner-scenarios | pass | v2.148.0 | 11 | OpenClaw 2026.9.8 |
| 2026-10-08 | clean-install | pass | v2.148.1 | 8 |  |
| 2026-10-08 | candidate-gate | pass | v2.148.1 | 2 | OpenClaw 2026.9.8 |
| 2026-10-08 | regress-autonomous | pass | v2.148.1 | 7 | OpenClaw 2026.9.8 |
| 2026-10-08 | smoke-adopt | pass | v2.149.0 | 1 | web-only, no Telegram |
| 2026-10-08 | regress-autonomous | pass | v2.149.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-08 | runner-scenarios | pass | v2.149.0 | 11 | OpenClaw 2026.9.8 |
| 2026-10-08 | apps | pass | v2.150.0 | 5 | OpenClaw 2026.9.8 |
| 2026-10-08 | console | fail | v2.150.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-08 | transfer | pass | v2.150.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-08 | clean-install-ubuntu-2204 | fail | v2.150.0 | 5 |  |
| 2026-10-08 | clean-install-debian-12 | fail | v2.150.0 | 1 |  |
| 2026-10-08 | clean-install-ubuntu-2204 | fail | v2.150.0 | 13 | rerun: the first VM stopped by itself |
| 2026-10-08 | browser | fail | v2.151.0 | 4 | OpenClaw 2026.9.8 |
| 2026-10-08 | console | pass | v2.151.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-08 | browser | pass | v2.151.0 | 3 | OpenClaw 2026.9.8 |
| 2026-10-08 | console | pass | v2.151.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-08 | upgrade-check | pass | v2.151.0 | 1 |  |
| 2026-10-08 | transfer | pass | v2.151.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-08 | candidate-gate | pass | v2.151.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-08 | regress-autonomous | pass | v2.151.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-08 | runner-scenarios | pass | v2.151.0 | 11 | OpenClaw 2026.9.8 |
| 2026-10-08 | clean-install | pass | v2.151.0 | 8 |  |
| 2026-10-08 | clean-install-ubuntu-2204 | pass | v2.151.0 | 8 |  |
| 2026-10-08 | apps | pass | v2.152.0 | 5 | OpenClaw 2026.9.8 |
| 2026-10-08 | console | pass | v2.152.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-08 | browser | pass | v2.152.0 | 3 | OpenClaw 2026.9.8 |
| 2026-10-08 | restore-drill | pass | v2.152.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-08 | clean-install | pass | v2.152.0 | 8 |  |
| 2026-10-08 | clean-install-ubuntu-2204 | pass | v2.152.0 | 8 |  |
| 2026-10-09 | upgrade-check | pass | v2.153.0 | 1 |  |
| 2026-10-09 | restore-drill | pass | v2.153.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-09 | console | pass | v2.153.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-09 | browser | pass | v2.153.0 | 4 | OpenClaw 2026.9.8 |
| 2026-10-09 | apps | pass | v2.153.0 | 5 | OpenClaw 2026.9.8 |
| 2026-10-09 | transfer | pass | v2.153.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-09 | runner-scenarios | skip | v2.153.0 | 4 | OpenClaw 2026.9.8 |
| 2026-10-09 | candidate-gate | pass | v2.153.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-09 | regress-autonomous | pass | v2.153.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-09 | clean-install | pass | v2.153.0 | 2 |  |
| 2026-10-09 | clean-install-ubuntu-2204 | pass | v2.153.0 | 1 |  |
| 2026-10-09 | clean-install-debian-12 | fail | v2.153.1 | 1 |  |
| 2026-10-09 | apps | pass | v2.153.1 | 4 | OpenClaw 2026.9.8 |
| 2026-10-09 | clean-install-debian-12 | pass | v2.153.1 | 1 |  |
| 2026-10-09 | runner-scenarios | pass | v2.153.1 | 10 | OpenClaw 2026.9.8 |
| 2026-10-09 | privacy | pass | v2.153.1 | 1 | OpenClaw 2026.9.8 |
| 2026-10-09 | privacy | pass | v2.154.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-09 | upgrade-check | pass | v2.154.0 | 1 |  |
| 2026-10-09 | restore-drill | pass | v2.154.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-09 | console | pass | v2.154.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-09 | browser | pass | v2.154.0 | 3 | OpenClaw 2026.9.8 |
| 2026-10-09 | transfer | pass | v2.154.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-09 | candidate-gate | pass | v2.154.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-09 | regress-autonomous | pass | v2.154.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-09 | runner-scenarios | pass | v2.154.0 | 11 | OpenClaw 2026.9.8 |
| 2026-10-09 | clean-install | pass | v2.154.0 | 1 |  |
| 2026-10-09 | clean-install-ubuntu-2204 | pass | v2.154.0 | 1 |  |
| 2026-10-09 | clean-install-debian-12 | pass | v2.154.0 | 1 |  |
| 2026-10-09 | privacy | pass | v2.155.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-09 | runner-scenarios | pass | v2.155.0 | 11 | OpenClaw 2026.9.8 |
| 2026-10-09 | transfer | pass | v2.155.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-09 | apps | pass | v2.155.0 | 5 | OpenClaw 2026.9.8 |
| 2026-10-09 | candidate-gate | pass | v2.155.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-09 | regress-autonomous | pass | v2.155.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-09 | restore-drill | pass | v2.155.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-09 | upgrade-check | pass | v2.155.0 | 1 |  |
| 2026-10-09 | privacy | pass | v2.156.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-09 | runner-scenarios | pass | v2.156.0 | 11 | OpenClaw 2026.9.8 |
| 2026-10-09 | transfer | pass | v2.156.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-09 | regress-autonomous | pass | v2.156.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-09 | restore-drill | pass | v2.156.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-09 | upgrade-check | pass | v2.156.0 | 1 |  |
| 2026-10-09 | privacy | pass | v2.157.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-09 | runner-scenarios | pass | v2.157.0 | 11 | OpenClaw 2026.9.8 |
| 2026-10-09 | transfer | pass | v2.157.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-09 | browser | pass | v2.157.0 | 3 | OpenClaw 2026.9.8 |
| 2026-10-09 | candidate-gate | pass | v2.157.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-09 | regress-autonomous | pass | v2.157.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-09 | restore-drill | pass | v2.157.0 | 3 | OpenClaw 2026.9.8 |
| 2026-10-09 | upgrade-check | pass | v2.157.0 | 1 |  |
| 2026-10-09 | privacy | pass | v2.158.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-09 | upgrade-check | pass | v2.158.0 | 1 |  |
| 2026-10-09 | privacy | pass | v2.158.1 | 1 | OpenClaw 2026.9.8 |
| 2026-10-09 | runner-scenarios | fail | v2.158.1 | 5 | OpenClaw 2026.9.8 |
| 2026-10-09 | transfer | fail | v2.158.1 | 4 | OpenClaw 2026.9.8 |
| 2026-10-10 | apps | pass | v2.158.1 | 4 | OpenClaw 2026.9.8 |
| 2026-10-10 | restore-drill | pass | v2.158.1 | 2 | OpenClaw 2026.9.8 |
| 2026-10-10 | upgrade-check | pass | v2.158.1 | 1 |  |
| 2026-10-10 | runner-scenarios | pass | v2.158.1 | 11 | OpenClaw 2026.9.8 |
| 2026-10-10 | transfer | pass | v2.158.1 | 6 | OpenClaw 2026.9.8 |
| 2026-10-11 | upgrade-check | pass | v2.160.2 | 1 |  |
| 2026-10-11 | clean-install-ubuntu-2204 | fail | v2.160.2 | 1 |  |
| 2026-10-11 | clean-install | fail | v2.160.2 | 1 |  |
| 2026-10-11 | privacy | fail | v2.160.2 | 1 | OpenClaw 2026.9.8 |
| 2026-10-11 | clean-install-debian-12 | pass | v2.160.2 | 2 |  |
| 2026-10-11 | runner-scenarios | pass | v2.160.2 | 13 | OpenClaw 2026.9.8 |
| 2026-10-11 | transfer | pass | v2.160.2 | 5 | OpenClaw 2026.9.8 |
| 2026-10-11 | apps | fail | v2.160.2 | 5 | OpenClaw 2026.9.8 |
| 2026-10-11 | console | pass | v2.160.2 | 2 | OpenClaw 2026.9.8 |
| 2026-10-11 | browser | pass | v2.160.2 | 4 | OpenClaw 2026.9.8 |
| 2026-10-11 | candidate-gate | pass | v2.160.2 | 2 | OpenClaw 2026.9.8 |
| 2026-10-11 | regress-autonomous | pass | v2.160.2 | 6 | OpenClaw 2026.9.8 |
| 2026-10-11 | restore-drill | pass | v2.160.2 | 3 | OpenClaw 2026.9.8 |
| 2026-10-11 | smoke-adopt | pass | v2.160.2 | 1 |  |
| 2026-10-11 | privacy | pass | v2.160.3 | 1 | OpenClaw 2026.9.8 |
| 2026-10-11 | clean-install-debian-12 | fail | v2.160.3 | 2 |  |
| 2026-10-11 | clean-install | pass | v2.160.3 | 2 |  |
| 2026-10-11 | clean-install-ubuntu-2204 | pass | v2.160.3 | 2 |  |
| 2026-10-11 | transfer | pass | v2.160.3 | 6 | OpenClaw 2026.9.8 |
| 2026-10-11 | apps | fail | v2.160.3 | 1 | OpenClaw 2026.9.8 |
| 2026-10-11 | console | pass | v2.160.3 | 2 | OpenClaw 2026.9.8 |
| 2026-10-11 | browser | pass | v2.160.3 | 3 | OpenClaw 2026.9.8 |
| 2026-10-11 | clean-install-debian-12 | pass | v2.160.3 | 2 |  |
| 2026-10-11 | apps | pass | v2.160.3 | 5 | OpenClaw 2026.9.8 |
| 2026-10-12 | upgrade-check | pass | v2.162.0 | 1 |  |
| 2026-10-12 | privacy | pass | v2.162.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-12 | clean-install | pass | v2.162.0 | 2 |  |
| 2026-10-12 | clean-install-ubuntu-2204 | pass | v2.162.0 | 2 |  |
| 2026-10-12 | clean-install-debian-12 | pass | v2.162.0 | 2 |  |
| 2026-10-12 | runner-scenarios | pass | v2.162.0 | 11 | OpenClaw 2026.9.8 |
| 2026-10-12 | apps | pass | v2.162.0 | 5 | OpenClaw 2026.9.8 |
| 2026-10-12 | browser | pass | v2.162.0 | 3 | OpenClaw 2026.9.8 |
| 2026-10-12 | candidate-gate | pass | v2.162.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-12 | restore-drill | pass | v2.162.0 | 3 | OpenClaw 2026.9.8 |
| 2026-10-12 | transfer | pass | v2.162.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-12 | privacy | pass | v2.163.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-12 | runner-scenarios | pass | v2.163.0 | 10 | OpenClaw 2026.9.8 |
| 2026-10-12 | transfer | pass | v2.163.0 | 5 | OpenClaw 2026.9.8 |
| 2026-10-12 | browser | pass | v2.163.0 | 3 | OpenClaw 2026.9.8 |
| 2026-10-12 | candidate-gate | pass | v2.163.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-12 | regress-autonomous | pass | v2.163.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-27 | upgrade-check | pass | v2.169.0 | 1 |  |
| 2026-10-27 | privacy | fail | v2.169.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-27 | clean-install-debian-12 | pass | v2.169.0 | 2 |  |
| 2026-10-27 | clean-install | fail | v2.169.0 | 2 |  |
| 2026-10-27 | clean-install-ubuntu-2204 | pass | v2.169.0 | 2 |  |
| 2026-10-27 | runner-scenarios | pass | v2.169.0 | 11 | OpenClaw 2026.9.8 |
| 2026-10-27 | transfer | pass | v2.169.0 | 5 | OpenClaw 2026.9.8 |
| 2026-10-27 | apps | pass | v2.169.0 | 5 | OpenClaw 2026.9.8 |
| 2026-10-27 | console | pass | v2.169.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-27 | browser | pass | v2.169.0 | 3 | OpenClaw 2026.9.8 |
| 2026-10-27 | candidate-gate | pass | v2.169.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-27 | regress-autonomous | pass | v2.169.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-27 | restore-drill | pass | v2.169.0 | 3 | OpenClaw 2026.9.8 |
| 2026-10-27 | smoke-adopt | pass | v2.169.0 | 1 |  |
| 2026-10-27 | clean-install | pass | v2.169.0 | 2 |  |
| 2026-10-27 | privacy | pass | v2.169.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-31 | upgrade-check | pass | v2.171.0 | 1 |  |
| 2026-10-31 | privacy | pass | v2.171.0 | 1 | OpenClaw 2026.9.8 |
| 2026-10-31 | runner-scenarios | pass | v2.171.0 | 11 | OpenClaw 2026.9.8 |
| 2026-10-31 | transfer | pass | v2.171.0 | 5 | OpenClaw 2026.9.8 |
| 2026-10-31 | apps | pass | v2.171.0 | 4 | OpenClaw 2026.9.8 |
| 2026-10-31 | browser | pass | v2.171.0 | 3 | OpenClaw 2026.9.8 |
| 2026-10-31 | candidate-gate | pass | v2.171.0 | 2 | OpenClaw 2026.9.8 |
| 2026-10-31 | regress-autonomous | pass | v2.171.0 | 6 | OpenClaw 2026.9.8 |
| 2026-10-31 | restore-drill | pass | v2.171.0 | 3 | OpenClaw 2026.9.8 |
| 2026-10-31 | smoke-adopt | pass | v2.171.0 | 1 |  |
| 2026-10-31 | privacy | pass | v2.171.1 | 1 | OpenClaw 2026.9.8 |
| 2026-10-31 | clean-install-ubuntu-2204 | fail | v2.171.1 | 1 |  |
| 2026-10-31 | clean-install-debian-12 | pass | v2.171.1 | 3 |  |
| 2026-10-31 | clean-install | pass | v2.171.1 | 3 |  |
| 2026-10-31 | clean-install-ubuntu-2204 | fail | v2.171.1 | 1 |  |
| 2026-10-31 | clean-install-ubuntu-2204 | fail | v2.171.1 | 1 |  |
| 2026-10-31 | clean-install-ubuntu-2204 | fail | v2.171.1 | 1 |  |
| 2026-11-01 | clean-install-ubuntu-2204 | pass | v2.171.1 | 2 |  |
| 2026-11-04 | google-plain-request | pass | v2.172.1 | 1 | OpenClaw 2026.9.8 |
| 2026-11-04 | upgrade-check | pass | v2.172.1 | 1 |  |
| 2026-11-04 | privacy | pass | v2.172.1 | 1 | OpenClaw 2026.9.8 |
| 2026-11-04 | clean-install-ubuntu-2204 | fail | v2.172.1 | 1 |  |
| 2026-11-04 | clean-install | pass | v2.172.1 | 3 | no --ai-source: step 4, the agent regression, did not run |
| 2026-11-04 | clean-install-debian-12 | pass | v2.172.1 | 3 | no --ai-source: step 4, the agent regression, did not run |
| 2026-11-04 | runner-scenarios | pass | v2.172.1 | 13 | OpenClaw 2026.9.8 |
| 2026-11-04 | transfer | pass | v2.172.1 | 6 | OpenClaw 2026.9.8 |
| 2026-11-04 | apps | pass | v2.172.1 | 5 | OpenClaw 2026.9.8 |
| 2026-11-04 | console | pass | v2.172.1 | 2 | OpenClaw 2026.9.8 |
| 2026-11-04 | browser | pass | v2.172.1 | 6 | OpenClaw 2026.9.8 |
| 2026-11-04 | candidate-gate | pass | v2.172.1 | 3 | OpenClaw 2026.9.8 |
| 2026-11-04 | regress-autonomous | pass | v2.172.1 | 7 | OpenClaw 2026.9.8 |
| 2026-11-04 | restore-drill | pass | v2.172.1 | 3 | OpenClaw 2026.9.8 |
| 2026-11-04 | smoke-adopt | pass | v2.172.1 | 1 |  |
| 2026-11-04 | clean-install-ubuntu-2204 | pass | v2.172.1 | 2 | no --ai-source: step 4, the agent regression, did not run |
| 2026-11-06 | upgrade-check | pass | v2.173.1 | 1 |  |
| 2026-11-06 | privacy | pass | v2.173.1 | 1 | OpenClaw 2026.9.8 |
| 2026-11-06 | runner-scenarios | pass | v2.173.1 | 14 | OpenClaw 2026.9.8 |
| 2026-11-06 | transfer | pass | v2.173.1 | 7 | OpenClaw 2026.9.8 |
| 2026-11-06 | apps | pass | v2.173.1 | 6 | OpenClaw 2026.9.8 |
| 2026-11-06 | browser | pass | v2.173.1 | 5 | OpenClaw 2026.9.8 |
| 2026-11-06 | candidate-gate | pass | v2.173.1 | 3 | OpenClaw 2026.9.8 |
| 2026-11-06 | regress-autonomous | pass | v2.173.1 | 7 | OpenClaw 2026.9.8 |
| 2026-11-06 | restore-drill | pass | v2.173.1 | 6 | OpenClaw 2026.9.8 |
| 2026-11-06 | clean-install | pass | v2.173.1 | 11 |  |
| 2026-11-06 | clean-install-ubuntu-2204 | pass | v2.173.1 | 10 |  |
| 2026-11-06 | clean-install-debian-12 | pass | v2.173.1 | 10 |  |
| 2026-11-07 | privacy | pass | v2.174.0 | 1 | OpenClaw 2026.9.8 |
| 2026-11-07 | runner-scenarios | pass | v2.174.0 | 12 | OpenClaw 2026.9.8 |
| 2026-11-07 | transfer | pass | v2.174.0 | 7 | OpenClaw 2026.9.8 |
| 2026-11-07 | browser | pass | v2.174.0 | 4 | OpenClaw 2026.9.8 |
| 2026-11-07 | google-plain-request | pass | v2.174.0 | 2 | OpenClaw 2026.9.8 |
| 2026-11-07 | candidate-gate | pass | v2.174.0 | 2 | OpenClaw 2026.9.8 |
| 2026-11-07 | regress-autonomous | pass | v2.174.0 | 6 | OpenClaw 2026.9.8 |
| 2026-11-07 | restore-drill | pass | v2.174.0 | 4 | OpenClaw 2026.9.8 |
| 2026-11-07 | privacy | pass | v2.175.0 | 1 | OpenClaw 2026.9.8 |
| 2026-11-07 | google-plain-request | pass | v2.175.0 | 1 | OpenClaw 2026.9.8 |
| 2026-11-07 | candidate-gate | pass | v2.175.0 | 2 | OpenClaw 2026.9.8 |
| 2026-11-07 | regress-autonomous | pass | v2.175.0 | 7 | OpenClaw 2026.9.8 |
| 2026-11-12 | browser | pass | v2.181.0 | 3 | OpenClaw 2026.9.8 |
| 2026-11-12 | upgrade-check | pass | v2.181.0 | 1 |  |
| 2026-11-12 | privacy | fail | v2.181.0 | 1 | OpenClaw 2026.9.8 |
| 2026-11-12 | runner-scenarios | pass | v2.181.0 | 11 | OpenClaw 2026.9.8 |
| 2026-11-12 | transfer | pass | v2.181.0 | 6 | OpenClaw 2026.9.8 |
| 2026-11-12 | apps | pass | v2.181.0 | 4 | OpenClaw 2026.9.8 |
| 2026-11-12 | console | pass | v2.181.0 | 2 | OpenClaw 2026.9.8 |
| 2026-11-12 | google-plain-request | pass | v2.181.0 | 1 | OpenClaw 2026.9.8 |
| 2026-11-12 | candidate-gate | pass | v2.181.0 | 2 | OpenClaw 2026.9.8 |
| 2026-11-12 | regress-autonomous | pass | v2.181.0 | 6 | OpenClaw 2026.9.8 |
| 2026-11-12 | restore-drill | pass | v2.181.0 | 3 | OpenClaw 2026.9.8 |
| 2026-11-12 | smoke-adopt | pass | v2.181.0 | 2 |  |
| 2026-11-12 | clean-install | pass | v2.181.0 | 9 |  |
| 2026-11-12 | clean-install-ubuntu-2204 | fail | v2.181.0 | 6 |  |
| 2026-11-12 | clean-install-debian-12 | pass | v2.181.0 | 8 |  |
| 2026-11-12 | privacy | pass | v2.181.0 | 1 | OpenClaw 2026.9.8; rerun: Guest (Hatchabot's own default member name) is ignored, HB-0682 |
| 2026-11-12 | clean-install-ubuntu-2204 | pass | v2.181.0 | 8 | rerun: the first run's VM stopped by itself at load 14 |
| 2026-11-13 | privacy | pass | v2.182.0 | 1 | OpenClaw 2026.9.8 |
| 2026-11-13 | runner-scenarios | pass | v2.182.0 | 10 | OpenClaw 2026.9.8 |
| 2026-11-13 | browser | pass | v2.182.0 | 4 | OpenClaw 2026.9.8 |
| 2026-11-13 | google-plain-request | pass | v2.182.0 | 1 | OpenClaw 2026.9.8 |
| 2026-11-13 | candidate-gate | pass | v2.182.0 | 2 | OpenClaw 2026.9.8 |
| 2026-11-28 | upgrade-check | pass | v2.194.0 | 1 |  |
| 2026-11-28 | privacy | pass | v2.194.0 | 1 | OpenClaw 2026.9.8 |
| 2026-11-28 | runner-scenarios | pass | v2.194.0 | 11 | OpenClaw 2026.9.8 |
| 2026-11-28 | transfer | pass | v2.194.0 | 6 | OpenClaw 2026.9.8 |
| 2026-11-28 | apps | pass | v2.194.0 | 5 | OpenClaw 2026.9.8 |
| 2026-11-28 | console | fail | v2.194.0 | 2 | OpenClaw 2026.9.8 |
| 2026-11-28 | browser | fail | v2.194.0 | 5 | OpenClaw 2026.9.8 |
| 2026-11-28 | google-plain-request | pass | v2.194.0 | 2 | OpenClaw 2026.9.8 |
| 2026-11-28 | skills | fail | v2.194.0 | 3 | OpenClaw 2026.9.8 |
| 2026-11-28 | candidate-gate | pass | v2.194.0 | 2 | OpenClaw 2026.9.8 |
| 2026-11-28 | regress-autonomous | pass | v2.194.0 | 6 | OpenClaw 2026.9.8 |
| 2026-11-28 | restore-drill | pass | v2.194.0 | 4 | OpenClaw 2026.9.8 |
| 2026-11-28 | smoke-adopt | pass | v2.194.0 | 2 |  |
| 2026-11-29 | clean-install | pass | v2.194.0 | 8 |  |
| 2026-11-29 | clean-install-ubuntu-2204 | pass | v2.194.0 | 8 |  |
| 2026-11-29 | clean-install-debian-12 | pass | v2.194.0 | 8 |  |
| 2026-11-30 | privacy | fail | v2.195.0 | 1 | OpenClaw 2026.9.8 |
| 2026-11-30 | console | pass | v2.195.0 | 2 | OpenClaw 2026.9.8 |
| 2026-11-30 | browser | fail | v2.195.0 | 6 | OpenClaw 2026.9.8 |
| 2026-11-30 | skills | fail | v2.195.0 | 5 | OpenClaw 2026.9.8 |
| 2026-11-30 | upgrade-check | pass | v2.197.0 | 1 |  |
| 2026-11-30 | privacy | pass | v2.197.0 | 1 | OpenClaw 2026.9.8 |
| 2026-11-30 | runner-scenarios | pass | v2.197.0 | 11 | OpenClaw 2026.9.8 |
| 2026-11-30 | transfer | pass | v2.197.0 | 6 | OpenClaw 2026.9.8 |
| 2026-11-30 | apps | pass | v2.197.0 | 5 | OpenClaw 2026.9.8 |
| 2026-11-30 | console | pass | v2.197.0 | 2 | OpenClaw 2026.9.8 |
| 2026-11-30 | browser | pass | v2.197.0 | 5 | OpenClaw 2026.9.8 |
| 2026-11-30 | skills | fail | v2.197.0 | 3 | OpenClaw 2026.9.8 |
| 2026-11-30 | core-features | pass | v2.197.0 | 1 | OpenClaw 2026.9.8 |
| 2026-11-30 | candidate-gate | pass | v2.197.0 | 2 | OpenClaw 2026.9.8 |
| 2026-11-30 | regress-autonomous | pass | v2.197.0 | 6 | OpenClaw 2026.9.8 |
| 2026-11-30 | restore-drill | pass | v2.197.0 | 4 | OpenClaw 2026.9.8 |
| 2026-12-01 | privacy | pass | v2.198.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-01 | runner-scenarios | skip | v2.198.0 | 6 | OpenClaw 2026.9.8 |
| 2026-12-01 | transfer | pass | v2.198.0 | 8 | OpenClaw 2026.9.8 |
| 2026-12-01 | apps | pass | v2.198.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-01 | console | pass | v2.198.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-01 | browser | pass | v2.198.0 | 6 | OpenClaw 2026.9.8 |
| 2026-12-01 | google-plain-request | pass | v2.198.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-01 | skills | fail | v2.198.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-01 | core-features | pass | v2.198.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-01 | telegram | skip | v2.198.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-01 | candidate-gate | pass | v2.198.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-01 | regress-autonomous | pass | v2.198.0 | 6 | OpenClaw 2026.9.8 |
| 2026-12-02 | upgrade-check | pass | v2.199.0 | 1 |  |
| 2026-12-02 | privacy | fail | v2.199.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-02 | runner-scenarios | pass | v2.199.0 | 12 | OpenClaw 2026.9.8 |
| 2026-12-02 | transfer | pass | v2.199.0 | 6 | OpenClaw 2026.9.8 |
| 2026-12-02 | browser | pass | v2.199.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-02 | skills | pass | v2.199.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-02 | core-features | pass | v2.199.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-02 | telegram | skip | v2.199.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-02 | candidate-gate | pass | v2.199.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-02 | regress-autonomous | pass | v2.199.0 | 6 | OpenClaw 2026.9.8 |
| 2026-12-03 | privacy | pass | v2.199.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-05 | upgrade-check | pass | v2.201.0 | 1 |  |
| 2026-12-05 | privacy | pass | v2.201.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-05 | runner-scenarios | pass | v2.201.0 | 11 | OpenClaw 2026.9.8 |
| 2026-12-05 | transfer | pass | v2.201.0 | 6 | OpenClaw 2026.9.8 |
| 2026-12-05 | apps | pass | v2.201.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-05 | console | pass | v2.201.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-05 | browser | fail | v2.201.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-05 | google-plain-request | pass | v2.201.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-05 | skills | pass | v2.201.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-05 | core-features | pass | v2.201.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-05 | telegram | skip | v2.201.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-05 | candidate-gate | pass | v2.201.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-05 | regress-autonomous | pass | v2.201.0 | 6 | OpenClaw 2026.9.8 |
| 2026-12-05 | restore-drill | pass | v2.201.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-05 | smoke-adopt | pass | v2.201.0 | 1 |  |
| 2026-12-05 | browser | fail | v2.201.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-05 | browser | pass | v2.201.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-05 | browser | pass | v2.201.0 | 6 | OpenClaw 2026.9.8 |
| 2026-12-07 | telegram | fail | v2.203.0 | 17 | OpenClaw 2026.9.8; T1 and T2 passed; T3 not done: the owner skipped the message from the phone for now |
| 2026-12-07 | privacy | pass | v2.203.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-07 | upgrade-check | pass | v2.203.0 | 1 |  |
| 2026-12-07 | restore-drill | pass | v2.203.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-07 | candidate-gate | pass | v2.203.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-07 | regress-autonomous | pass | v2.203.0 | 6 | OpenClaw 2026.9.8 |
| 2026-12-07 | apps | pass | v2.203.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-07 | skills | pass | v2.203.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-07 | core-features | pass | v2.203.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-07 | console | pass | v2.203.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-07 | browser | pass | v2.203.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-07 | transfer | pass | v2.203.0 | 6 | OpenClaw 2026.9.8 |
| 2026-12-07 | runner-scenarios | pass | v2.203.0 | 11 | OpenClaw 2026.9.8 |
| 2026-12-07 | clean-install | pass | v2.203.0 | 8 |  |
| 2026-12-07 | clean-install-ubuntu-2204 | pass | v2.203.0 | 8 |  |
| 2026-12-07 | clean-install-debian-12 | pass | v2.203.0 | 8 |  |
| 2026-12-17 | upgrade-check | pass | v2.206.0 | 1 |  |
| 2026-12-17 | capabilities | pass | v2.206.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-17 | privacy | pass | v2.206.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-17 | runner-scenarios | pass | v2.206.0 | 11 | OpenClaw 2026.9.8 |
| 2026-12-17 | transfer | pass | v2.206.0 | 6 | OpenClaw 2026.9.8 |
| 2026-12-17 | apps | pass | v2.206.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-17 | console | pass | v2.206.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-17 | browser | pass | v2.206.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-17 | google-plain-request | pass | v2.206.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-17 | skills | pass | v2.206.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-17 | core-features | fail | v2.206.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-17 | telegram | skip | v2.206.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-17 | candidate-gate | pass | v2.206.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-17 | regress-autonomous | pass | v2.206.0 | 6 | OpenClaw 2026.9.8 |
| 2026-12-17 | restore-drill | pass | v2.206.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-17 | smoke-adopt | pass | v2.206.0 | 2 |  |
| 2026-12-17 | clean-install | pass | v2.206.0 | 8 |  |
| 2026-12-17 | clean-install-ubuntu-2204 | fail | v2.206.0 | 5 |  |
| 2026-12-17 | clean-install-debian-12 | pass | v2.206.0 | 8 |  |
| 2026-12-18 | clean-install-ubuntu-2204 | pass | v2.206.0 | 8 | rerun: the first run's VM stopped by itself at load 2 |
| 2026-12-18 | core-features | fail | v2.206.0 | 1 | OpenClaw 2026.9.8; rerun: C1 DuckDuckGo turned the machine away again, C2 the home router's DNS answers NXDOMAIN for example.com (HB-1864); C3–C5 pass |
| 2026-12-30 | upgrade-check | pass | v2.212.0 | 1 |  |
| 2026-12-30 | capabilities | pass | v2.212.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-30 | privacy | pass | v2.212.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-30 | runner-scenarios | pass | v2.212.0 | 18 | copy check from a classic store to a containerd store, ids not the same (not asserted); Install image of hatchabot-runtime:latest (the same build, by its labels) copied from a classic store to a containerd store, ids not the same (not asserted); OpenClaw 2026.9.8 |
| 2026-12-30 | transfer | pass | v2.212.0 | 11 | OpenClaw 2026.9.8 |
| 2026-12-30 | apps | fail | v2.212.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-30 | console | pass | v2.212.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-30 | browser | pass | v2.212.0 | 8 | OpenClaw 2026.9.8 |
| 2026-12-30 | google-plain-request | pass | v2.212.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-30 | skills | pass | v2.212.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-30 | core-features | fail | v2.212.0 | 3 | C1 failed; OpenClaw 2026.9.8 |
| 2026-12-30 | telegram | skip | v2.212.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-30 | candidate-gate | pass | v2.212.0 | 4 | OpenClaw 2026.9.8 |
| 2026-12-30 | regress-autonomous | pass | v2.212.0 | 7 | OpenClaw 2026.9.8 |
| 2026-12-30 | restore-drill | pass | v2.212.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-30 | smoke-adopt | pass | v2.212.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-30 | clean-install | fail | v2.212.0 | 3 |  |
| 2026-12-30 | clean-install-ubuntu-2204 | fail | v2.212.0 | 9 |  |
| 2026-12-30 | clean-install-debian-12 | fail | v2.212.0 | 9 |  |
| 2026-12-30 | apps | fail | v2.212.0 | 5 | OpenClaw 2026.9.8; rerun: the first run's six parts passed, its last request (deleting its agent) lost its connection |
| 2026-12-30 | clean-install | pass | v2.212.0 | 10 | fresh v2.212.0 on ubuntu:24.04, stable to v2.212.0 on ubuntu:24.04; OpenClaw 2026.9.8; rerun in a shell with the lxd group: without it the script garbled its backup check |
| 2026-12-30 | clean-install-ubuntu-2204 | fail | v2.212.0 | 5 | OpenClaw 2026.9.8; rerun in a shell with the lxd group: without it the script garbled its backup check; ended on an unknown version, not v2.212.0 |
| 2026-12-30 | clean-install-debian-12 | pass | v2.212.0 | 8 | fresh v2.212.0 on hb-debian-12; OpenClaw 2026.9.8; rerun in a shell with the lxd group: without it the script garbled its backup check |
| 2026-12-30 | apps | pass | v2.212.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-30 | core-features | pass | v2.212.0 | 2 | C1 skipped: duckduckgo refused the search: automated-traffic refusal (HTTP 202 to the agent, asked beside it); OpenClaw 2026.9.8 |
| 2026-12-30 | clean-install-ubuntu-2204 | pass | v2.212.0 | 9 | fresh v2.212.0 on ubuntu:22.04; rerun: the VM of the run before stopped by itself |
| 2026-12-30 | upgrade-check | pass | v2.213.0 | 1 |  |
| 2026-12-30 | capabilities | pass | v2.213.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-30 | privacy | pass | v2.213.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-30 | runner-scenarios | pass | v2.213.0 | 15 | copy check from a classic store to a containerd store, ids not the same (not asserted); Install image of hatchabot-runtime:latest (the same build, by its labels) copied from a classic store to a containerd store, ids not the same (not asserted); OpenClaw 2026.9.8 |
| 2026-12-30 | transfer | pass | v2.213.0 | 10 | OpenClaw 2026.9.8 |
| 2026-12-30 | apps | pass | v2.213.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-30 | console | pass | v2.213.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-30 | browser | pass | v2.213.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-30 | google-plain-request | pass | v2.213.0 | 1 | OpenClaw 2026.9.8 |
| 2026-12-30 | skills | pass | v2.213.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-30 | core-features | pass | v2.213.0 | 2 | C1 skipped: duckduckgo refused the search: automated-traffic refusal (HTTP 202 to the agent, asked beside it); OpenClaw 2026.9.8 |
| 2026-12-30 | telegram | skip | v2.213.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-30 | candidate-gate | pass | v2.213.0 | 2 | OpenClaw 2026.9.8 |
| 2026-12-30 | regress-autonomous | pass | v2.213.0 | 6 | OpenClaw 2026.9.8 |
| 2026-12-30 | restore-drill | pass | v2.213.0 | 5 | OpenClaw 2026.9.8 |
| 2026-12-30 | smoke-adopt | pass | v2.213.0 | 3 | OpenClaw 2026.9.8 |
| 2026-12-30 | clean-install | pass | v2.213.0 | 12 | fresh v2.213.0 on ubuntu:24.04, stable to v2.213.0 on ubuntu:24.04 |
| 2026-12-30 | clean-install-ubuntu-2204 | pass | v2.213.0 | 9 | fresh v2.213.0 on ubuntu:22.04 |
| 2026-12-30 | clean-install-debian-12 | pass | v2.213.0 | 9 | fresh v2.213.0 on hb-debian-12 |
