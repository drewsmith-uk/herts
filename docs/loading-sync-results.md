# Herts loading and sync measurements

The baseline used Herts `641b1ba` with the local sync and Calls changes.
Both builds kept the eight-second connection check and the 30-second background state interval.
Both used the same Calls settings for the connection sound and incoming speech.
All tests used a local Hermes fixture and synthetic records.

## Test conditions

Chromium used a 1280 × 800 desktop window and a 390 × 844 mobile window.
The mobile tests added 150 ms of network latency.
The download limit was 2,000,000 bytes per second.
The upload limit was 500,000 bytes per second.
These tests did not simulate a phone processor or a mobile radio.

Each column uses 20 trials for each window size.
All times are in milliseconds.
P95 is the 19th value after sorting the 20 measurements from lowest to highest.
A positive time change means a slower result.

- First load ends when the Conversations screen shows the specified conversation in a new browser profile.
- Reload uses the same profile after service worker installation.
- Open chat ends when the first message and the message field are visible.
- Local save ends when the Tasks command returns to the browser.
- Server confirmation ends when the first browser receives the saved task from Herts.
- Second client ends when a separate browser profile receives that task.
- Offline reload ends when the browser shows the saved messages without a connection.
- Reconnect ends when both Herts and Hermes report a connection.

The tests measure confirmation and delivery from the start of the same task change.

## Alternating trials

The main comparison used the staged browser build.
Later corrections addressed offline sharing, article removal, download retries, missing task data and list recovery.
Other corrections addressed attachment storage and scrolling during a drag.
The timing tests did not exercise those recovery paths or drag operations.
The two local installations used different ports and the same fixed bot activity times.
The test ran one trial on each build and changed the order for the next pair.
The trials ran on a shared host with variable processor load.
The tables include all samples.
Small differences can result from changes in host load.

| Test | Median before | Median after | Change | P95 before | P95 after | Change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Desktop first load | 3,963.5 | 3,641.5 | -8% | 12,835 | 6,270 | -51% |
| Desktop reload | 2,583.5 | 2,446.5 | -5% | 6,863 | 6,192 | -10% |
| Desktop open chat | 1,539 | 1,307.5 | -15% | 3,922 | 2,897 | -26% |
| Desktop local save | 324 | 94.5 | -71% | 1,455 | 313 | -78% |
| Desktop server confirmation | 913 | 401.5 | -56% | 2,423 | 1,133 | -53% |
| Desktop second client | 1,482 | 902 | -39% | 2,549 | 2,167 | -15% |
| Desktop offline reload | 2,081 | 1,495.5 | -28% | 4,078 | 3,326 | -18% |
| Desktop reconnect | 472.5 | 331 | -30% | 1,819 | 1,561 | -14% |
| Mobile first load | 5,257.5 | 5,061.5 | -4% | 11,292 | 7,236 | -36% |
| Mobile reload | 2,299 | 1,697.5 | -26% | 4,412 | 2,940 | -33% |
| Mobile open chat | 1,319 | 805.5 | -39% | 2,399 | 1,978 | -18% |
| Mobile local save | 143.5 | 62.5 | -56% | 554 | 357 | -36% |
| Mobile server confirmation | 807 | 424.5 | -47% | 1,715 | 1,213 | -29% |
| Mobile second client | 1,458 | 1,007.5 | -31% | 2,814 | 2,109 | -25% |
| Mobile offline reload | 1,464.5 | 1,394 | -5% | 4,264 | 3,803 | -11% |
| Mobile reconnect | 482.5 | 131 | -73% | 2,390 | 548 | -77% |


## Separate trials

The first comparison ran all baseline trials before the candidate trials.
It used changing bot activity times.
The candidate preceded the final changes to alias lookups, cache errors and plugin generation writes.
Some trials overlapped other checks.
Mobile load and sync results differed between runs.
Use the alternating trials to compare browser performance.

The large list test measures a separate request for 50 of 1,000 conversations.
Each request reads ten pages from the Hermes fixture.
The test includes 250 tasks, 250 reading items and 500 conversation contexts.

| Test | Median before | Median after | Change | P95 before | P95 after | Change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Desktop first load | 3,104.5 | 2,561 | -18% | 4,595 | 6,503 | +42% |
| Desktop reload | 1,314.5 | 1,444 | +10% | 4,181 | 2,448 | -41% |
| Desktop open chat | 958.5 | 684.5 | -29% | 3,284 | 1,768 | -46% |
| Desktop local save | 306.5 | 102 | -67% | 725 | 711 | -2% |
| Desktop server confirmation | 573.5 | 323 | -44% | 1,309 | 1,425 | +9% |
| Desktop second client | 857 | 725 | -15% | 2,121 | 1,555 | -27% |
| Desktop offline reload | 926.5 | 926.5 | +0% | 2,149 | 2,249 | +5% |
| Desktop reconnect | 276.5 | 172.5 | -38% | 965 | 379 | -61% |
| Mobile first load | 4,280 | 5,152 | +20% | 7,908 | 10,566 | +34% |
| Mobile reload | 1,575 | 2,114.5 | +34% | 5,565 | 4,017 | -28% |
| Mobile open chat | 880 | 888.5 | +1% | 2,143 | 2,673 | +25% |
| Mobile local save | 100.5 | 175 | +74% | 448 | 696 | +55% |
| Mobile server confirmation | 484 | 1,001.5 | +107% | 1,536 | 2,545 | +66% |
| Mobile second client | 832 | 1,648.5 | +98% | 1,677 | 2,827 | +69% |
| Mobile offline reload | 962.5 | 1,761.5 | +83% | 2,564 | 3,521 | +37% |
| Mobile reconnect | 365.5 | 197.5 | -46% | 579 | 856 | +48% |
| Large conversation list | 5,541 | 36.5 | -99% | 10,049 | 102 | -99% |

## Five minutes with changing bot activity times

| Measure | Before | After | Change |
| --- | ---: | ---: | ---: |
| Herts API requests | 863 | 522 | -40% |
| API response bytes | 965,270 | 462,901 | -52% |
| IndexedDB write operations | 1,309 | 704 | -46% |
| Activity sync requests | 350 | 0 | -100% |
| State requests | 104 | 100 | -4% |
| Context list reads | 6,218 | 240 | -96% |
| Hermes HTTP requests | 30 | 35 | +17% |

## Five minutes with constant bot activity times

| Measure | Before | After | Change |
| --- | ---: | ---: | ---: |
| Herts API requests | 807 | 300 | -63% |
| API response bytes | 896,660 | 128,588 | -86% |
| IndexedDB write operations | 1,239 | 0 | -100% |
| Activity sync requests | 321 | 0 | -100% |
| State requests | 102 | 36 | -65% |
| Context list reads | 6,215 | 134 | -98% |
| Hermes HTTP requests | 30 | 39 | +30% |

## Request and storage counts

Four visible windows showed Conversations, Tasks, Reading and an open conversation.
The tests used separate browser profiles and one Herts server.
Response sizes include completed API response bodies.
IndexedDB counts include calls to add, put, delete and clear records.
Hermes HTTP counts exclude WebSocket messages.

The old version did not check open conversations for missed messages during inactivity.
The new version checks visible conversations every 15 seconds.
This check increases Hermes traffic when no other request reads the same conversation.

The large list test reduced context list reads from approximately 2,000 to two per request.
A gateway event caused 100 article body reads before the change and none after it.

Use the [measurement instructions](testing.md#loading-and-sync-measurements) to repeat the tests.
